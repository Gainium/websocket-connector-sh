/**
 * Aster perpetuals streams: signing, user-stream normalisation, price/candle
 * channels.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * Fixtures are real testnet captures, not hand-written shapes:
 * - `fixtures/aster/userStream-events.json`: the frames one listenKey stream
 *   delivered for a limit order placed + cancelled and two market orders
 *   (fees charged in ASTER).
 * - `fixtures/aster/ws-market-frames.json`: one `!ticker@arr` frame (BTC/ETH
 *   rows) and an open + a closed `btcusdt@kline_1m` combined-stream frame.
 *
 * Nothing here opens a socket or reaches Redis or Aster.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import {
  asterAddressOf,
  asterHosts,
  asterSignedRequest,
  isAsterAuthReject,
  signAsterMessage,
  signAsterQuery,
} from '../src/utils/asterSign'
import { AsterUserStream } from '../src/utils/asterUserStream'
import { convertFutures } from '../src/utils/binance'
import UserConnector from '../src/userStream'
import AsterConnector, {
  asterCandleStreamUrls,
  asterTickersFromFrame,
} from '../src/price/aster'
import { ExchangeEnum, mapPaperToReal } from '../src/utils/common'

const fixture = (name: string) =>
  JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'aster', name), 'utf8'),
  )
const userEvents: any[] = fixture('userStream-events.json')
const market = fixture('ws-market-frames.json')

// ---- signing ---------------------------------------------------------------

/**
 * Reference vector produced by ethers v6 `Wallet.signTypedData` with Aster's
 * domain (`AsterSignTransaction`, version 1, chainId 714, verifyingContract
 * 0x0) and `Message{msg:string}` — a throwaway key, never funded.
 */
const VECTOR = {
  pk: '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318',
  address: '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23',
  msg: 'listenKey=&user=0x1111111111111111111111111111111111111111&signer=0x2c7536E3605D9C16a7a3D7b1898e529396a65c23&nonce=1797260527150123',
  sig: '0x7295557598abce84d8e53961bee0a2da10c23e0b8014d18be1c54b669344b3d03725c923ab4e72d185ea2840a5d69955150457f7bf0ef8691c487f4f5f44fd031c',
}

test('EIP-712 Message signature matches ethers byte for byte', () => {
  assert.equal(signAsterMessage(VECTOR.pk, VECTOR.msg, 714), VECTOR.sig)
  assert.equal(asterAddressOf(VECTOR.pk), VECTOR.address)
  // A different chain id must give a different signature (testnet ≠ mainnet).
  assert.notEqual(signAsterMessage(VECTOR.pk, VECTOR.msg, 1666), VECTOR.sig)
})

test('signed query: params, then user, signer, nonce; signature over exactly that', () => {
  const creds = { user: '0xUser', signer: '0xSigner', signerKey: VECTOR.pk }
  const q = signAsterQuery(creds, { symbol: 'BTCUSDT', side: 'BUY' }, 714, 42)
  const [body, sig] = q.split('&signature=')
  assert.equal(
    body,
    'symbol=BTCUSDT&side=BUY&user=0xUser&signer=0xSigner&nonce=42',
  )
  assert.equal(sig, signAsterMessage(VECTOR.pk, body, 714))
  // Signer derived from the key when not given.
  const derived = signAsterQuery(
    { user: '0xUser', signerKey: VECTOR.pk },
    {},
    714,
    1,
  )
  assert.match(
    derived,
    new RegExp(`signer=${VECTOR.address}&nonce=1&signature=0x`),
  )
})

test('hosts: ASTERENV=demo → testnet with chain 714, otherwise mainnet 1666', () => {
  assert.deepEqual(asterHosts(true), {
    rest: 'https://fapi.asterdex-testnet.com',
    ws: 'wss://fstream.asterdex-testnet.com',
    chainId: 714,
    testnet: true,
  })
  assert.equal(asterHosts(false).ws, 'wss://fstream.asterdex.com')
  assert.equal(asterHosts(false).chainId, 1666)
})

test('auth refusals are classified by message, -1000 Nonce used is not auth', () => {
  assert.equal(isAsterAuthReject({ code: -1000, msg: 'No agent found' }), true)
  assert.equal(isAsterAuthReject({ code: -1000, msg: 'Nonce used' }), false)
  assert.equal(
    isAsterAuthReject({ status: 400, msg: 'Signature check failed' }),
    true,
  )
  assert.equal(
    isAsterAuthReject({
      code: -5050,
      msg: 'This function can only be used after deposit',
    }),
    true,
  )
  assert.equal(
    isAsterAuthReject({ code: -2019, msg: 'Margin is insufficient.' }),
    false,
  )
})

test('a Nonce used refusal is re-signed once with a fresh nonce', async () => {
  const urls: string[] = []
  const replies = [
    { status: 400, body: { code: -1000, msg: 'Nonce used' } },
    { status: 200, body: { listenKey: 'abc' } },
  ]
  const fetchImpl = (async (url: string) => {
    urls.push(url)
    const r = replies.shift()!
    return {
      ok: r.status === 200,
      status: r.status,
      text: async () => JSON.stringify(r.body),
    }
  }) as unknown as typeof fetch
  const res = await asterSignedRequest<{ listenKey: string }>(
    'POST',
    '/fapi/v3/listenKey',
    {},
    { user: '0xUser', signerKey: VECTOR.pk },
    asterHosts(true),
    fetchImpl,
  )
  assert.equal(res.listenKey, 'abc')
  assert.equal(urls.length, 2)
  const nonce = (u: string) => new URL(u).searchParams.get('nonce')
  assert.notEqual(nonce(urls[0]), nonce(urls[1]))
  assert.ok(
    urls.every((u) =>
      u.startsWith('https://fapi.asterdex-testnet.com/fapi/v3/listenKey?'),
    ),
  )
})

// ---- user stream -----------------------------------------------------------

test('captured ORDER_TRADE_UPDATE frames normalise to the Binance usdm report', () => {
  const reports = userEvents.map((e) => convertFutures(e) as any)
  const orders = reports.filter((r) => r.eventType === 'ORDER_TRADE_UPDATE')
  assert.deepEqual(
    orders.map((r) => [r.orderType, r.executionType, r.orderStatus]),
    [
      ['LIMIT', 'NEW', 'NEW'],
      ['LIMIT', 'CANCELED', 'CANCELED'],
      ['MARKET', 'NEW', 'NEW'],
      ['MARKET', 'TRADE', 'FILLED'],
      ['MARKET', 'NEW', 'NEW'],
      ['MARKET', 'TRADE', 'FILLED'],
    ],
  )
  const [limitNew, limitCancel] = orders
  assert.equal(limitNew.symbol, 'BTCUSDT')
  assert.equal(limitNew.orderId, 2511188592)
  assert.equal(limitNew.clientOrderId, 'gmxneihvqyk9g')
  assert.equal(limitNew.price, '45392.90')
  assert.equal(limitNew.quantity, '0.001')
  assert.equal(limitNew.positionSide, 'BOTH')
  assert.equal(limitCancel.orderId, limitNew.orderId)
  // Distinct dedupe ids per state change.
  assert.equal(
    new Set(orders.map((o) => o.uniqueMessageId)).size,
    orders.length,
  )
})

test('fills keep the venue fee and its ASTER asset untouched', () => {
  const fills = userEvents
    .map((e) => convertFutures(e) as any)
    .filter(
      (r) => r.eventType === 'ORDER_TRADE_UPDATE' && r.orderStatus === 'FILLED',
    )
  assert.deepEqual(
    fills.map((f) => [
      f.commission,
      f.commissionAsset,
      f.lastTradeQuantity,
      f.priceLastTrade,
      f.averagePrice,
    ]),
    [
      ['0.04546519', 'ASTER', '0.001', '46880.60', '46880.60000'],
      [
        '0.04546364',
        'ASTER',
        '0.001',
        fills[1].priceLastTrade,
        fills[1].averagePrice,
      ],
    ],
  )
  const accounts = userEvents
    .map((e) => convertFutures(e) as any)
    .filter((r) => r.eventType === 'ACCOUNT_UPDATE')
  assert.deepEqual(
    accounts[0].balances.map((b: any) => b.asset),
    ['ASTER'],
  )
  assert.deepEqual(
    accounts[1].balances.map((b: any) => b.asset),
    ['USDT', 'ASTER'],
  )
  assert.equal(accounts[0].positions[0].symbol, 'BTCUSDT')
})

test('a partial fill (derived from the captured fill frame) normalises as PARTIALLY_FILLED', () => {
  const filled = userEvents.find((e) => e.o?.X === 'FILLED')
  const partial = {
    ...filled,
    o: {
      ...filled.o,
      q: '0.002',
      X: 'PARTIALLY_FILLED',
      l: '0.001',
      z: '0.001',
    },
  }
  const r = convertFutures(partial) as any
  assert.equal(r.orderStatus, 'PARTIALLY_FILLED')
  assert.equal(r.executionType, 'TRADE')
  assert.equal(r.totalTradeQuantity, '0.001')
  assert.equal(r.commissionAsset, 'ASTER')
})

test('UserConnector asterUsdm branch: opens through AsterUserStream and relays normalised events', async () => {
  const proto = AsterUserStream.prototype as any
  const origStart = proto.start
  const origStop = proto.stop
  const started: any[] = []
  let stopped = 0
  proto.start = async function () {
    started.push(this)
  }
  proto.stop = function () {
    stopped++
  }
  try {
    const uc = new UserConnector(true) as any
    const relayed: any[] = []
    uc.userStreamEvent = (_id: string, m: any) => m && relayed.push(m)
    uc.paceAfterOpen = async () => undefined
    await uc.openStreamCallback(
      {
        userId: 'u1',
        api: {
          provider: ExchangeEnum.asterUsdm,
          key: '0xUser',
          secret: VECTOR.pk,
          passphrase: VECTOR.address,
        },
      },
      'room-aster',
    )
    const instance = started[0]
    assert.ok(instance, 'AsterUserStream was started')
    assert.deepEqual(instance.opts.creds, {
      user: '0xUser',
      signer: VECTOR.address,
      signerKey: VECTOR.pk,
    })
    assert.equal(uc.subscribersMap.get('room-aster'), 1)
    for (const e of userEvents) instance.emit('message', e)
    assert.deepEqual(
      relayed.map((r) =>
        r.eventType === 'ORDER_TRADE_UPDATE' ? r.orderStatus : r.eventType,
      ),
      [
        'NEW',
        'CANCELED',
        'NEW',
        'ACCOUNT_UPDATE',
        'FILLED',
        'NEW',
        'ACCOUNT_UPDATE',
        'FILLED',
      ],
    )
    assert.equal(relayed[4].commissionAsset, 'ASTER')
    uc.closeStreamCallback('room-aster')
    assert.equal(stopped, 1)
  } finally {
    proto.start = origStart
    proto.stop = origStop
  }
})

test('UserConnector asterUsdm: two refusals for one dead agent arm the breaker once', async () => {
  const proto = AsterUserStream.prototype as any
  const origStart = proto.start
  const origStop = proto.stop
  const started: any[] = []
  proto.start = async function () {
    started.push(this)
  }
  proto.stop = function () {}
  try {
    const uc = new UserConnector(true) as any
    uc.userStreamEvent = () => undefined
    uc.paceAfterOpen = async () => undefined
    const notices: string[] = []
    const heals: number[] = []
    uc.publishAuthRejectNotice = (_e: string, _u: string, reason: string) =>
      notices.push(reason)
    uc.scheduleAuthSelfHeal = (_id: string, subs: number) => heals.push(subs)
    await uc.openStreamCallback(
      {
        userId: 'u2',
        api: {
          provider: ExchangeEnum.asterUsdm,
          key: '0xUser',
          secret: VECTOR.pk,
        },
      },
      'room-dead',
    )
    const stream = started[0]
    // Keepalive and reconnect both refused, back to back.
    stream.emit('exception', {
      message: 'No agent found',
      code: -1000,
      auth: true,
    })
    stream.emit('exception', {
      message: 'No agent found',
      code: -1000,
      auth: true,
    })
    await wait(20)
    assert.equal(notices.length, 1)
    assert.equal(heals.length, 1)
    assert.equal(uc.authCooldownStrikes.get('room-dead'), 1)
    assert.equal(uc.subscribersMap.has('room-dead'), false)
  } finally {
    proto.start = origStart
    proto.stop = origStop
  }
})

/** A stand-in socket: emits `open` on the next tick, `close` when closed. */
class FakeSocket extends EventEmitter {
  closed = false
  terminated = false
  pings = 0
  /** false = a half-open peer: pings vanish, no pong ever comes back. */
  answersPing = true
  constructor(
    public url: string,
    opens = true,
  ) {
    super()
    if (opens) setImmediate(() => this.emit('open'))
  }
  ping() {
    this.pings++
    if (this.answersPing) setImmediate(() => this.emit('pong'))
  }
  close() {
    if (this.closed) return
    this.closed = true
    setImmediate(() => this.emit('close', 1000))
  }
  terminate() {
    this.terminated = true
    this.close()
  }
}

const TEST_PK = VECTOR.pk
const okKey = (key = 'k') =>
  ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ listenKey: key }),
  }) as any
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a listenKey POST that answers after the open timeout never opens a second socket', async () => {
  const sockets: FakeSocket[] = []
  let call = 0
  const fetchImpl = (async () => {
    call++
    // The first reconnect's POST hangs past openTimeoutMs, then answers.
    if (call === 2) await wait(120)
    return okKey()
  }) as any
  const s = new AsterUserStream({
    creds: { user: '0x1', signerKey: TEST_PK },
    fetchImpl,
    reconnectMs: 5,
    maxReconnectMs: 5,
    openTimeoutMs: 50,
    keepaliveMs: 1e9,
    pingMs: 1e9,
    createSocket: (u) => {
      const w = new FakeSocket(u)
      sockets.push(w)
      return w as any
    },
  })
  let msgs = 0
  s.on('message', () => msgs++)
  s.on('exception', () => null)
  await s.start()
  sockets[0].closed = true // venue drop
  sockets[0].emit('close', 1006)
  await wait(300)
  // Exactly one live socket at any time: the late POST's attempt was dropped.
  assert.equal(sockets.filter((w) => !w.closed).length, 1)
  s.stop()
  const live = sockets.filter((w) => !w.closed)
  for (const w of sockets) {
    w.emit(
      'message',
      Buffer.from('{"e":"ORDER_TRADE_UPDATE","E":1,"T":1,"o":{}}'),
    )
  }
  assert.equal(live.length, 0)
  assert.equal(msgs, 0, 'no frame reaches the owner after stop()')
})

test('a REST call that hangs is aborted by its timeout', async () => {
  // Never answers on its own; only an abort ends it.
  const fetchImpl = ((_u: string, init: { signal?: AbortSignal }) =>
    new Promise((_, reject) =>
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
    )) as any
  const t = Date.now()
  // AbortSignal.timeout's timer is unref'd; keep the test's loop alive.
  const hold = setInterval(() => null, 1000)
  try {
    await assert.rejects(
      asterSignedRequest(
        'POST',
        '/fapi/v3/listenKey',
        {},
        { user: '0x1', signerKey: TEST_PK },
        asterHosts(true),
        fetchImpl,
        40,
      ),
      (err: any) => err?.name === 'TimeoutError',
    )
  } finally {
    clearInterval(hold)
  }
  assert.ok(Date.now() - t < 1000)
})

test('a half-open socket (no pong, no frames) is terminated and re-dialled', async () => {
  const sockets: FakeSocket[] = []
  const s = new AsterUserStream({
    creds: { user: '0x1', signerKey: TEST_PK },
    fetchImpl: (async () => okKey()) as any,
    reconnectMs: 5,
    keepaliveMs: 1e9,
    pingMs: 10,
    pongTimeoutMs: 60,
    createSocket: (u) => {
      const w = new FakeSocket(u)
      sockets.push(w)
      return w as any
    },
  })
  s.on('exception', () => null)
  const reconnected = new Promise((r) => s.once('reconnected', r))
  await s.start()
  // A healthy socket answering pings is left alone.
  await wait(120)
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].terminated, false)
  assert.ok(sockets[0].pings > 3)
  // The peer vanishes without a FIN.
  sockets[0].answersPing = false
  await reconnected
  assert.equal(sockets[0].terminated, true)
  assert.equal(sockets.length, 2)
  s.stop()
})

test('a failed first handshake rejects without reporting a reconnect', async () => {
  const sockets: FakeSocket[] = []
  const s = new AsterUserStream({
    creds: { user: '0x1', signerKey: TEST_PK },
    fetchImpl: (async () => okKey()) as any,
    reconnectMs: 5,
    keepaliveMs: 1e9,
    pingMs: 1e9,
    createSocket: (u) => {
      const w = new FakeSocket(u, false)
      sockets.push(w)
      setImmediate(() => w.close()) // refused before open
      return w as any
    },
  })
  let reconnecting = 0
  s.on('reconnecting', () => reconnecting++)
  s.on('exception', () => null)
  await assert.rejects(s.start(), /closed before open/)
  await wait(50)
  assert.equal(reconnecting, 0)
  assert.equal(sockets.length, 1)
  s.stop()
})

test('AsterUserStream: signed listenKey, /ws/<key>, re-created after listenKeyExpired', async () => {
  const calls: { method: string; url: string }[] = []
  const keys = ['key-1', 'key-2']
  const fetchImpl = (async (url: string, init: { method: string }) => {
    calls.push({ method: init.method, url })
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(
          init.method === 'POST' ? { listenKey: keys.shift() } : {},
        ),
    }
  }) as unknown as typeof fetch
  const sockets: FakeSocket[] = []
  const stream = new AsterUserStream({
    creds: { user: '0xUser', signerKey: VECTOR.pk },
    hosts: asterHosts(true),
    reconnectMs: 5,
    fetchImpl,
    createSocket: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      return s as any
    },
  })
  const messages: any[] = []
  stream.on('message', (m) => messages.push(m))
  const reconnected = new Promise((r) => stream.once('reconnected', r))
  await stream.start()
  assert.equal(sockets[0].url, 'wss://fstream.asterdex-testnet.com/ws/key-1')
  const post = new URL(calls[0].url)
  assert.equal(calls[0].method, 'POST')
  assert.equal(post.pathname, '/fapi/v3/listenKey')
  assert.equal(post.searchParams.get('user'), '0xUser')
  assert.equal(post.searchParams.get('signer'), VECTOR.address)
  assert.match(post.searchParams.get('signature') ?? '', /^0x[0-9a-f]{130}$/)

  // Order ids above 2^53 survive parsing (shared lossless parser).
  sockets[0].emit(
    'message',
    Buffer.from(
      JSON.stringify(userEvents[0]).replace(
        '2511188592',
        '8389766269723522123',
      ),
    ),
  )
  assert.equal(`${messages[0].o.i}`, '8389766269723522123')

  sockets[0].emit('message', Buffer.from('{"e":"listenKeyExpired","E":1}'))
  await reconnected
  assert.equal(sockets.length, 2)
  assert.equal(sockets[1].url, 'wss://fstream.asterdex-testnet.com/ws/key-2')
  assert.equal(calls.filter((c) => c.method === 'POST').length, 2)
  stream.stop()
  assert.equal(sockets[1].closed, true)
})

test('AsterUserStream: an agent refusal at open rejects as auth and does not retry', async () => {
  let posts = 0
  const fetchImpl = (async () => {
    posts++
    return {
      ok: false,
      status: 400,
      text: async () => '{"code":-1000,"msg":"No agent found"}',
    }
  }) as unknown as typeof fetch
  const stream = new AsterUserStream({
    creds: { user: '0xUser', signerKey: VECTOR.pk },
    hosts: asterHosts(true),
    reconnectMs: 5,
    fetchImpl,
    createSocket: () => {
      throw new Error('must not dial')
    },
  })
  const ex: any[] = []
  stream.on('exception', (e) => ex.push(e))
  await assert.rejects(stream.start(), (err: any) => isAsterAuthReject(err))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(posts, 1)
  assert.equal(ex[0].auth, true)
  stream.stop()
})

// ---- price / candles --------------------------------------------------------

function fakeConnector() {
  const published: { channel: string; msg: any }[] = []
  const self: any = Object.create(AsterConnector.prototype)
  Object.assign(self, {
    mainData: {
      [ExchangeEnum.asterUsdm]: {
        lastData: 0,
        lastDataTrade: 0,
        connectTime: 0,
      },
    },
    targetedRestarts: new Map(),
    tickerTail: new Map(),
    tickerYieldEvery: 200,
    isCandle: true,
    isAll: true,
    subscribedCandlesMap: new Map(),
    redis: {
      publish: (channel: string, msg: string) => {
        published.push({ channel, msg: JSON.parse(msg) })
      },
    },
  })
  return { self, published }
}

test('ticker frame → trade@{symbol}@asterUsdm, non-ASCII symbols dropped', async () => {
  const { self, published } = fakeConnector()
  const frame = [...market.ticker, { ...market.ticker[0], s: '我踏马来了USDT' }]
  self.onTickerFrame(frame)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(
    published.map((p) => p.channel),
    ['trade@BTCUSDT@asterUsdm', 'trade@ETHUSDT@asterUsdm'],
  )
  const btc = published[0].msg
  assert.equal(btc.price, Number(market.ticker[0].c))
  assert.equal(btc.exchange, 'asterUsdm')
  assert.equal(btc.symbol, 'BTCUSDT')
  assert.equal(asterTickersFromFrame({ not: 'an array' }).length, 0)
})

test('closed kline → {symbol}@asterUsdm@{interval}Candle; open kline is liveness only', () => {
  const { self, published } = fakeConnector()
  self.onCandleFrame(market.klineOpen)
  assert.equal(published.length, 0)
  assert.ok(
    self.mainData.asterUsdm.lastDataTrade > 0,
    'open frame counts as liveness',
  )

  self.onCandleFrame(market.klineClosed)
  assert.equal(published.length, 1)
  const k = market.klineClosed.data.k
  assert.equal(published[0].channel, 'BTCUSDT@asterUsdm@1mCandle')
  assert.deepEqual(
    { ...published[0].msg, uniqueMessageId: undefined },
    {
      start: k.t,
      open: k.o,
      high: k.h,
      low: k.l,
      close: k.c,
      volume: k.v,
      uniqueMessageId: undefined,
    },
  )
})

test('the closed candle reaches cbWsTrade with the strings the archive write-through keys on', () => {
  const { self } = fakeConnector()
  const seen: any[] = []
  self.cbWsTrade = (trade: any, exchange: string) =>
    seen.push({ trade, exchange })
  self.onCandleFrame(market.klineClosed)
  // archive/preload.ts keys on (exchange, trade.s, trade.k.i): these must match
  // the connector's getCandles (exchange id `asterUsdm`, native symbol).
  assert.equal(seen[0].exchange, 'asterUsdm')
  assert.equal(seen[0].trade.s, 'BTCUSDT')
  assert.equal(seen[0].trade.k.i, '1m')
  assert.equal(seen[0].trade.k.t, market.klineClosed.data.k.t)
})

test('candle subscriptions: paper maps to real, 200 streams per socket, lowercase stream names', () => {
  assert.equal(
    mapPaperToReal(ExchangeEnum.paperAsterUsdm),
    ExchangeEnum.asterUsdm,
  )
  const { self } = fakeConnector()
  let dials = 0
  self.scheduleCandleDial = () => dials++
  self.getCandleRoomName = AsterConnector.prototype.getCandleRoomName
  self.subscribeCandleCb({
    symbol: 'BTCUSDT',
    exchange: ExchangeEnum.paperAsterUsdm,
    interval: '1m',
  })
  self.subscribeCandleCb({
    symbol: 'BTCUSDT',
    exchange: ExchangeEnum.asterUsdm,
    interval: '1m',
  })
  self.subscribeCandleCb({
    symbol: '龙虾USDT',
    exchange: ExchangeEnum.asterUsdm,
    interval: '1m',
  })
  self.subscribeCandleCb({
    symbol: 'BTCUSDT',
    exchange: ExchangeEnum.binanceUsdm,
    interval: '1m',
  })
  assert.deepEqual(
    [...self.subscribedCandlesMap.get(ExchangeEnum.asterUsdm)],
    ['BTCUSDT@asterUsdm@1mCandle'],
  )
  assert.equal(dials, 1)

  const rooms = Array.from(
    { length: 401 },
    (_, i) => [`S${i}USDT`, '1m'] as [string, string],
  )
  const urls = asterCandleStreamUrls(
    'wss://fstream.asterdex-testnet.com',
    rooms,
  )
  assert.equal(urls.length, 3)
  assert.equal(urls[0].split('?streams=')[1].split('/').length, 200)
  assert.equal(urls[2].split('?streams=')[1], 's400usdt@kline_1m')
  assert.ok(
    urls[0].startsWith(
      'wss://fstream.asterdex-testnet.com/stream?streams=s0usdt@kline_1m/',
    ),
  )
})
