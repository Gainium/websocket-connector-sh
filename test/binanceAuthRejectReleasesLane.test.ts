/**
 * A Binance key rejected during the initial subscribe must not hold the shared
 * Binance open lane for the 60s connect timeout (spec 026).
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * After a restart every account re-requests its stream, and the opens for
 * binance, binanceUS, binanceUsdm and binanceCoinm all serialise on one
 * `openStreambinance` mutex. A WS-API subscribe Binance refuses (-2015) reports
 * the rejection on the client's `exception` event within a second or two, but
 * its `start()` never settles, so before the fix each attempt held the lane for
 * the full 60s and the breaker needed three of them per key. Healthy accounts
 * queued behind that waited ~30 minutes.
 *
 * These drive the REAL `openStreamCallback`, decorator and mutex included. Only
 * the WS-API stream factory is replaced, with a fake client that behaves the
 * way the venue was observed to: the rejected key emits the -2015 exception and
 * never resolves `start()`, the healthy key resolves.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import * as wsApiUserStream from '../src/binance-custom/wsApiUserStream'
import UserConnector from '../src/userStream'
import { ExchangeEnum } from '../src/utils/common'

const SECRET = (tag: string) =>
  `-----BEGIN PRIVATE KEY-----\n${tag}\n-----END PRIVATE KEY-----`

/** The exception payload shape the prod log shows for a rejected key. */
const REJECTED = {
  wsKey: 'mainWSAPI',
  status: 401,
  error: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' },
}

const stopped: string[] = []
;(wsApiUserStream as any).createBinanceWsApiUserStream = (options: any) => {
  const client: any = new EventEmitter()
  const rejected = options.api_key.startsWith('bad')
  return {
    client,
    start: () =>
      rejected
        ? new Promise<void>(() => {
            setTimeout(() => client.emit('exception', REJECTED), 20)
          })
        : new Promise<void>((resolve) => setTimeout(resolve, 10)),
    stop: () => {
      stopped.push(options.api_key)
    },
  }
}

function makeConnector() {
  const c: any = Object.create(UserConnector.prototype)
  const logs: string[] = []
  const paced: string[] = []
  const notices: string[] = []
  Object.assign(c, {
    users: [],
    subscribersMap: new Map(),
    binanceErrors: new Map(),
    binanceAuthErrors: new Map(),
    authCooldownUntil: new Map(),
    authCooldownSkipsSuppressed: new Map(),
    authCooldownStrikes: new Map(),
    authLastRejectAt: new Map(),
    authCooldownCredFp: new Map(),
    authRetryTimers: new Map(),
    subscribeMsgsMap: new Map(),
    lastEventAt: new Map(),
    testMode: true,
    logUserState: () => undefined,
    logger: (m: unknown) => logs.push(String(m)),
    paceAfterOpen: async (p: string) => {
      paced.push(p)
    },
    publishAuthRejectNotice: (_p: string, userId: string) =>
      notices.push(userId),
    scheduleAuthSelfHeal: () => undefined,
    releaseAuthCooldownLogLatch: () => undefined,
  })
  return { c, logs, paced, notices }
}

const open = (c: any, userId: string, key: string, room: string) =>
  c.openStreamCallback(
    {
      userId,
      api: { key, secret: SECRET(key), provider: ExchangeEnum.binance },
    },
    room,
  )

test('a rejected key releases the binance lane at once, so a healthy account queued behind it opens', async () => {
  const { c, logs, paced } = makeConnector()
  const t0 = Date.now()

  // Same lane: both are binance-family opens, the rejected one is first.
  const bad = open(c, 'user-bad', 'bad-key', 'room-bad')
  const good = open(c, 'user-good', 'good-key', 'room-good')

  const winner = await Promise.race([
    good.then(() => 'healthy open finished'),
    new Promise((r) => setTimeout(() => r('lane still held after 3s'), 3000)),
  ])
  assert.equal(winner, 'healthy open finished')
  await bad
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 3000, `took ${elapsed}ms`)

  assert.equal(c.subscribersMap.get('room-good'), 1, 'healthy stream registered')
  assert.equal(c.subscribersMap.has('room-bad'), false, 'rejected room not registered')
  assert.ok(
    logs.some((l) => /room-bad user-bad Binance rejected the key during subscribe \(code -2015\)/.test(l)),
    'the failed open says why',
  )
  assert.ok(stopped.includes('bad-key'), 'the rejected client is closed')
  assert.equal(
    logs.filter((l) => l.includes('Binance connection timeout')).length,
    0,
    'no connect timeout was needed',
  )
  // Pacing after a successful open is untouched; a failed open never paced.
  assert.deepEqual(paced, [ExchangeEnum.binance])
})

test('the breaker threshold is unchanged and now arms within seconds', async () => {
  const { c, logs, notices } = makeConnector()
  const t0 = Date.now()

  // Attempts 1 and 2 only count; 3 arms the cooldown (USER_STREAM_AUTH_FAIL_THRESHOLD=3).
  await open(c, 'user-bad', 'bad-key-2', 'room-bad-2')
  await open(c, 'user-bad', 'bad-key-2', 'room-bad-2')
  assert.equal(c.authCooldownUntil.has('room-bad-2'), false, 'not armed after 2')
  await open(c, 'user-bad', 'bad-key-2', 'room-bad-2')
  // The handler arms after it releases the open; let it finish.
  await new Promise((r) => setTimeout(r, 50))

  assert.ok((c.authCooldownUntil.get('room-bad-2') ?? 0) > Date.now(), 'armed after 3')
  assert.ok(logs.some((l) => /circuit-broken for 1800s \(strike 1\)/.test(l)))
  assert.deepEqual(notices, ['user-bad'])
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 3000, `three rejected attempts took ${elapsed}ms, was ~180s`)

  // A fourth request is absorbed by the cooldown gate without opening.
  const before = stopped.length
  await open(c, 'user-bad', 'bad-key-2', 'room-bad-2')
  assert.equal(stopped.length, before, 'no new client while circuit-broken')
})
