/**
 * Spec 025: a user-stream reconnect counts toward the `userStreamFlap` alert
 * only when the stream has NOT recovered within USER_STREAM_FLAP_RECOVERY_MS
 * (default 60s). Binance (and Bybit) drop and restore healthy user streams in
 * ~2s many times a day; counting those recoveries paged on idle accounts.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * Drives the real start / recovered / forced-restart methods against a fake
 * `this`, with node:test's mocked setTimeout + Date.
 */

import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import UserConnector from '../src/userStream'

const SEC = 1000
const MIN = 60 * SEC
const proto = UserConnector.prototype as any

function makeHarness() {
  const published: any[] = []
  const fake: any = {
    streamFlaps: new Map<string, number[]>(),
    pendingReconnects: new Map<string, NodeJS.Timeout>(),
    binanceAuthErrors: new Map<string, number[]>(),
    authCooldownUntil: new Map<string, number>(),
    users: [{ id: 'room' }],
    redis: {
      publish: (_ch: string, msg: string) => {
        published.push(JSON.parse(msg))
      },
    },
  }
  for (const m of [
    'noteReconnect',
    'noteReconnectStart',
    'noteReconnectRecovered',
    'noteForcedRestart',
    'flapSuppressed',
  ]) {
    fake[m] = proto[m]
  }
  return { fake, published }
}

function withTimers(fn: () => void) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000_000_000 })
  try {
    fn()
  } finally {
    mock.timers.reset()
  }
}

for (const exchange of ['binanceUsdm', 'bybit', 'bitget', 'kraken']) {
  test(`${exchange}: 4 reconnects that each recover in 2s raise no alert`, () => {
    const { fake, published } = makeHarness()
    withTimers(() => {
      for (let i = 0; i < 4; i++) {
        fake.noteReconnectStart('room', exchange)
        mock.timers.tick(2 * SEC)
        fake.noteReconnectRecovered('room', exchange)
        mock.timers.tick(2 * MIN)
      }
      mock.timers.tick(10 * MIN)
    })
    assert.equal(published.length, 0)
    assert.equal(fake.pendingReconnects.size, 0)
  })

  test(`${exchange}: 4 reconnects that never recover raise one alert`, () => {
    const { fake, published } = makeHarness()
    withTimers(() => {
      for (let i = 0; i < 4; i++) {
        fake.noteReconnectStart('room', exchange)
        mock.timers.tick(2 * MIN)
      }
    })
    assert.equal(published.length, 1)
    assert.equal(published[0].userStreamFlap.exchange, exchange)
    assert.equal(published[0].userStreamFlap.reconnects, 4)
  })
}

test('a recovery that lands after the deadline still counted the drop once', () => {
  const { fake, published } = makeHarness()
  withTimers(() => {
    for (let i = 0; i < 4; i++) {
      fake.noteReconnectStart('room', 'binanceUsdm')
      mock.timers.tick(90 * SEC)
      fake.noteReconnectRecovered('room', 'binanceUsdm')
      mock.timers.tick(30 * SEC)
    }
  })
  assert.equal(published.length, 1)
})

test('repeated reconnect starts while down keep the first deadline', () => {
  const { fake, published } = makeHarness()
  withTimers(() => {
    fake.noteReconnectStart('room', 'bybit')
    for (let i = 0; i < 10; i++) {
      mock.timers.tick(5 * SEC)
      fake.noteReconnectStart('room', 'bybit')
    }
    fake.noteReconnectRecovered('room', 'bybit')
    mock.timers.tick(5 * MIN)
  })
  // 50s down then back: recovered inside 60s, nothing counted
  assert.equal(published.length, 0)
  assert.equal(fake.streamFlaps.size, 0)
})

test('auth-cooldown rooms never alert, even unrecovered', () => {
  const { fake, published } = makeHarness()
  withTimers(() => {
    fake.authCooldownUntil.set('room', Date.now() + 60 * MIN)
    for (let i = 0; i < 4; i++) {
      fake.noteReconnectStart('room', 'binanceUsdm')
      mock.timers.tick(2 * MIN)
    }
  })
  assert.equal(published.length, 0)
})

test('a room torn down while reconnecting does not count', () => {
  const { fake, published } = makeHarness()
  withTimers(() => {
    for (let i = 0; i < 4; i++) {
      fake.noteReconnectStart('room', 'binanceUsdm')
      fake.users = []
      mock.timers.tick(2 * MIN)
    }
  })
  assert.equal(published.length, 0)
})

test('forced error-threshold restarts still count directly', () => {
  const { fake, published } = makeHarness()
  withTimers(() => {
    for (let i = 0; i < 4; i++) {
      fake.noteForcedRestart('room', 'okx')
      mock.timers.tick(2 * MIN)
    }
  })
  assert.equal(published.length, 1)
})
