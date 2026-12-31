/**
 * Spec 039: waiting tickers must not fill the worker or age without a limit.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * `cbWs` runs against a fake `this` whose Redis replies only when told to.
 * The backlog is shared by the whole thread, so every test answers all its
 * publishes before it ends.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import CommonConnector from '../src/price/common'
import { ExchangeEnum } from '../src/utils/common'
import logger from '../src/utils/logger'

const proto = CommonConnector.prototype as any
const e = ExchangeEnum.bitget
const LIMIT = 5000

type Sent = { channel: string; msg: any }

function fake() {
  const sent: Sent[] = []
  let waiting: (() => void)[] = []
  const redis = {
    stalled: false,
    instance: undefined as any,
    publish: (channel: string, msg: string): any => {
      sent.push({ channel, msg: JSON.parse(msg) })
      return redis.stalled
        ? new Promise<void>((resolve) => waiting.push(resolve))
        : Promise.resolve(1)
    },
  }
  const self: any = {
    mainData: { [e]: { lastData: 0, connectTime: 0 } },
    targetedRestarts: new Map(),
    tickerTail: new Map(),
    tickerYieldEvery: 200,
    redis,
  }
  for (const m of [
    'cbWs',
    'publishTickers',
    'cbWsTrade',
    'noteCandleActivity',
    'getCandleRoomName',
    'reportStall',
  ]) {
    self[m] = proto[m].bind(self)
  }
  /** Answer the oldest `n` publishes. */
  const reply = async (n: number) => {
    const now = waiting.slice(0, n)
    waiting = waiting.slice(n)
    now.forEach((r) => r())
    await new Promise((r) => setImmediate(r))
  }
  const recover = async () => {
    redis.stalled = false
    while (waiting.length) await reply(waiting.length)
  }
  return { self, sent, redis, reply, recover }
}

const ticker = (symbol: string, price: number) =>
  [
    {
      eventType: 't',
      eventTime: 1,
      symbol,
      curDayClose: `${price}`,
      volume: '3',
      bestAskQnt: '2',
      bestBidQnt: '2',
    },
  ] as any

/** `n` single-ticker frames over `symbols` symbols; the price is the sequence. */
const feed = (self: any, n: number, symbols: number, from = 1) =>
  Promise.all(
    Array.from({ length: n }, (_, i) =>
      self.cbWs(ticker(`S${i % symbols}`, from + i), e),
    ),
  )

const lastPerChannel = (sent: Sent[]) => {
  const last = new Map<string, number>()
  for (const { channel, msg } of sent) {
    assert.ok(
      (last.get(channel) ?? 0) < msg.price,
      `${channel}: ${msg.price} published after ${last.get(channel)}`,
    )
    last.set(channel, msg.price)
  }
  return last
}

const warn = logger.warn
let lines: string[] = []
test.beforeEach(() => {
  lines = []
  logger.warn = (...m: any[]) => void lines.push(m.join(' '))
})
test.afterEach(() => {
  logger.warn = warn
})

test('§4.1 a Redis that keeps up gets every ticker, in order', async () => {
  const { self, sent } = fake()
  for (let i = 0; i < 30; i++) await feed(self, 1000, 7, 1 + i * 1000)
  assert.deepEqual(
    sent.map((s) => s.msg.price),
    Array.from({ length: 30000 }, (_, i) => i + 1),
  )
  assert.equal(lines.length, 0)
})

test('§4.1 a burst below the limit is published at once, whole', async () => {
  const { self, sent, redis, recover } = fake()
  redis.stalled = true
  await feed(self, LIMIT, 10)
  assert.equal(sent.length, LIMIT)
  assert.equal(lines.length, 0)
  await recover()
  assert.equal(sent.length, LIMIT)
})

test('§4.2 §4.3 §4.6 a stalled Redis holds a bounded backlog, then gets the newest prices', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 })
  const { self, sent, redis, reply, recover } = fake()
  redis.stalled = true
  await feed(self, LIMIT + 5000, 10)
  assert.equal(sent.length, LIMIT, 'unanswered publishes stay at the limit')

  assert.equal(lines.length, 1, 'one line per minute')
  assert.match(lines[0], /bitget/)
  assert.match(lines[0], /heap \d+ of \d+ MB/)
  t.mock.timers.tick(60_000)
  await feed(self, 20, 10, LIMIT + 5001)
  assert.equal(lines.length, 2)

  // Replies let the held tickers out one for one, still within the limit.
  await reply(3)
  assert.equal(sent.length, LIMIT + 3)
  // Newer tickers of released and of still held symbols, mid-recovery.
  await feed(self, 10, 10, LIMIT + 6001)
  assert.equal(sent.length, LIMIT + 3)

  await recover()
  const last = lastPerChannel(sent)
  for (let i = 0; i < 10; i++) {
    assert.equal(last.get(`trade@S${i}@${e}`), LIMIT + 6001 + i)
  }

  // Back to normal: nothing is held or skipped any more.
  const before = sent.length
  await feed(self, 500, 10, LIMIT + 7000)
  assert.equal(sent.length, before + 500)
})

test('§4.8 a held ticker keeps the time it reached the worker', async (t) => {
  const start = Date.now() + 7_200_000
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const { self, sent, redis, recover } = fake()
  redis.stalled = true
  await feed(self, LIMIT, 10)
  t.mock.timers.tick(1000)
  await feed(self, 1, 10, LIMIT + 1)
  t.mock.timers.tick(9000)
  await recover()
  assert.equal(sent.length, LIMIT + 1)
  assert.equal(sent.at(-1)!.msg.price, LIMIT + 1)
  assert.equal(sent.at(-1)!.msg.eventTime, start + 1000)
})

test('§4.4 candles and service events are not held back by a ticker backlog', async () => {
  const { self, sent, redis, recover } = fake()
  redis.stalled = true
  await feed(self, LIMIT + 100, 10)
  const before = sent.length
  for (let i = 0; i < 50; i++) {
    self.cbWsTrade(
      { s: 'S1', k: { i: '1m', t: i, o: 1, h: 1, l: 1, c: i, v: 1 } },
      e,
    )
  }
  self.reportStall(e, 'price', 60)
  assert.equal(sent.length, before + 51)
  assert.equal(sent.at(-1)!.channel, 'serviceLog')
  await recover()
})

test('§4.5 publishes that fail free their place', async () => {
  const { self, redis } = fake()
  let calls = 0
  redis.publish = () => {
    calls++
    return Promise.reject(new Error('lost'))
  }
  for (let i = 0; i < 3; i++) await feed(self, LIMIT / 2, 10)
  await new Promise((r) => setImmediate(r))
  assert.equal(calls, LIMIT * 1.5)
})

test('§4.5 a replaced Redis client starts with no unanswered publishes', async () => {
  const { self, sent, redis, recover } = fake()
  redis.instance = { client: 1 }
  redis.stalled = true
  await feed(self, LIMIT + 100, 10)
  assert.equal(sent.length, LIMIT)

  // The old client never answers. The new one gets the held prices first.
  redis.instance = { client: 2 }
  redis.stalled = false
  await feed(self, 10, 10, LIMIT + 1001)
  const last = lastPerChannel(sent)
  for (let i = 0; i < 10; i++) {
    assert.equal(last.get(`trade@S${i}@${e}`), LIMIT + 1001 + i)
  }
  assert.equal(sent.length, LIMIT + 20)

  // Late answers of the old client do not free places of the new one.
  await recover()
  redis.stalled = true
  await feed(self, LIMIT + 50, 10, LIMIT + 2001)
  assert.equal(sent.length, 2 * LIMIT + 20)
  await recover()
})
