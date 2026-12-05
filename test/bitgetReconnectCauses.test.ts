/**
 * Bitget public sockets reconnecting every half-minute, with no visible cause.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * Spec 029. The client logger is muted in the price service and the close
 * handler logged no code, so a drop left only "reconnected v2Public". Nothing
 * here opens a socket: the client runs against a fake socket and the
 * connector methods against a fake `this`.
 */

import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import BitgetConnector, { maxSubs, pickBitgetClient } from '../src/price/bitget'
import { WebsocketClientV2 } from '../bitget-custom/websocket-client-v2'
import {
  CLOSE_LOG_INTERVAL_MS,
  closeCause,
  newCloseTally,
  recordClose,
} from '../bitget-custom/closeTally'
import serviceLogger from '../src/utils/logger'
import { ExchangeEnum } from '../src/utils/common'
import * as exchangeModule from '../src/utils/exchange'

// §2.1 — every unexpected close is counted and its cause is named.
test('closes are counted per key and logged at most once a minute with their causes', () => {
  const t = newCloseTally()
  const first = recordClose(t, closeCause({ code: 1006 }, false), 1_000)
  assert.match(first!, /closed \(code 1006\), reconnect #1/)
  assert.equal(recordClose(t, closeCause({ code: 1006 }, false), 30_000), null)
  assert.equal(recordClose(t, closeCause(undefined, true), 40_000), null)
  const next = recordClose(
    t,
    closeCause({ code: 1000, reason: 'Bye' }, false),
    1_000 + CLOSE_LOG_INTERVAL_MS,
  )
  assert.match(next!, /reconnect #4/)
  assert.match(next!, /code 1006 x1/)
  assert.match(next!, /pong timeout x1/)
  assert.match(next!, /code 1000 "Bye" x1/)
})

// §2.1 — the line goes through the service logger, not the muted library one.
test('an unexpected close is logged through the service logger with code and key', () => {
  const lines: string[] = []
  const info = mock.method(serviceLogger, 'info', (m: string) => lines.push(m))
  try {
    const muted = {
      silly: () => null,
      debug: () => null,
      notice: () => null,
      info: () => null,
      warning: () => null,
      error: () => null,
    }
    const client = new WebsocketClientV2({}, muted as any) as any
    client.logLabel = 'BITGET ticker'
    client.on('reconnect', () => null)
    client.reconnectWithDelay = () => null
    client.onWsClose({ code: 1006, reason: '' }, 'v2Public')
    assert.equal(lines.length, 1)
    assert.match(lines[0], /BITGET ticker v2Public closed \(code 1006\)/)
  } finally {
    info.mock.restore()
  }
})

// §2.2 — a missed pong within 1 s is not a dead socket.
test('the pong timeout outlasts an event-loop stall', () => {
  const client = new WebsocketClientV2({}) as any
  assert.ok(client.options.pongTimeout >= 5000, `${client.options.pongTimeout}`)
})

// §2.3 — a socket never carries more than the packing cap.
test('a chunk goes to a socket only when it fits under the cap', () => {
  assert.ok(maxSubs <= 800)
  const pool = [
    { id: 0, subs: 700 },
    { id: 1, subs: 400 },
  ]
  assert.equal(pickBitgetClient(pool, 200)?.id, 1)
  assert.equal(pickBitgetClient(pool, 100)?.id, 0)
  assert.equal(pickBitgetClient([{ id: 0, subs: 600 }], 201), undefined)
})

// §2.4 — a venue error on one socket rebuilds that socket only.
const proto = BitgetConnector.prototype as any

function fakeClient(topics: object[][] = []) {
  const subscribed: object[][] = []
  return {
    subscribed,
    getWsStore: () => ({
      getKeys: () => ['v2Public'],
      getTopics: () => new Set(topics),
    }),
    subscribe: (t: object[]) => subscribed.push(t),
  }
}

function fakeConnector() {
  const self: any = {
    bitgetClient: [
      { client: fakeClient([[{ instId: 'A' }]]), subs: 200, id: 0 },
      { client: fakeClient([[{ instId: 'B' }]]), subs: 200, id: 1 },
    ],
    bitgetClientUsdm: [{ client: fakeClient(), subs: 0, id: 0 }],
    bitgetClientCoinm: [],
    bitgetClientCandle: [],
    bitgetClientCandleUsdm: [],
    bitgetClientCandleCoinm: [],
    bitgetClientCandleReality: [
      { client: fakeClient([[{ symbol: 'X' }]]), subs: 1, id: 0 },
    ],
    bitgetClientV3CoinmTicker: [],
    bitgetClientV3CoinmCandle: [],
    created: [] as string[],
    full: 0,
  }
  self.getBitgetClient = (e: string, type: string) => {
    self.created.push(`${e}:${type}`)
    return fakeClient()
  }
  self.getBitgetRealityClient = () => {
    self.created.push('reality')
    return fakeClient()
  }
  self.getBitgetInverseClient = (type: string) => {
    self.created.push(`inverse:${type}`)
    return fakeClient()
  }
  self.stopBitget = () => self.full++
  self.init = () => null
  for (const m of ['bitgetRestartCb', 'recreateClient', 'restartOneClient']) {
    self[m] = proto[m].bind(self)
  }
  return self
}

const upgrade = {
  event: 'error',
  wsKey: 'v2Public',
  msg: 'Service upgrade in progress. Connection reset imminent',
}

test('a service-upgrade error recreates only the socket that received it', () => {
  const self = fakeConnector()
  const hit = self.bitgetClient[1].client
  self.bitgetRestartCb(ExchangeEnum.bitget, hit)(upgrade)
  assert.equal(self.full, 0)
  assert.deepEqual(self.created, ['bitget:ticker'])
  assert.notEqual(self.bitgetClient[1].client, hit)
  assert.equal(self.bitgetClient[1].subs, 200)
  assert.deepEqual(self.bitgetClient[1].client.subscribed, [[{ instId: 'B' }]])
  assert.equal(self.bitgetClient[0].client.subscribed.length, 0)
})

test('a v3 socket error recreates that v3 socket with its topics', () => {
  const self = fakeConnector()
  const hit = self.bitgetClientCandleReality[0].client
  self.bitgetRestartCb(ExchangeEnum.bitget, hit)(upgrade)
  assert.equal(self.full, 0)
  assert.deepEqual(self.created, ['reality'])
  assert.deepEqual(self.bitgetClientCandleReality[0].client.subscribed, [
    [{ symbol: 'X' }],
  ])
})

test('the argument-less catch-path call still rebuilds everything', () => {
  const self = fakeConnector()
  self.bitgetRestartCb()()
  assert.equal(self.full, 1)
})

// Spec 030 §2.1–2.3 — the USDM ticker pool packs at most the venue's stable
// channel count per socket; spot and COIN-M keep the 800 cap.
test('every USDM ticker socket carries at most 50 topics', async () => {
  const usdm = Array.from({ length: 914 }, (_, i) => `C${i}USDT`)
  const spot = Array.from({ length: 1000 }, (_, i) => `S${i}USDT`)
  const info = mock.method(
    exchangeModule as any,
    'default',
    async (e: string) =>
      e === ExchangeEnum.bitgetUsdm
        ? usdm
        : e === ExchangeEnum.bitget
          ? spot
          : [],
  )
  const silence = mock.method(serviceLogger, 'info', () => undefined)
  const fake = () => {
    const c = { topics: 0, subscribe: (t: object[]) => (c.topics += t.length) }
    return c
  }
  const self: any = {
    mainData: {},
    base: {},
    bitgetClient: [{ client: fake(), subs: 0, id: 0 }],
    bitgetClientUsdm: [{ client: fake(), subs: 0, id: 0 }],
    bitgetClientCoinm: [{ client: fake(), subs: 0, id: 0 }],
    getBitgetClient: () => fake(),
    subscribeBitgetInverseTickers: () => undefined,
    bitgetRestartCb: () => () => {
      throw new Error('init failed')
    },
  }
  try {
    await (BitgetConnector.prototype as any).initBitgetWS.call(self)
  } finally {
    info.mock.restore()
    silence.mock.restore()
  }
  const usdmSocks = self.bitgetClientUsdm.map((c: any) => c.client.topics)
  assert.equal(
    usdmSocks.reduce((a: number, b: number) => a + b, 0),
    914,
  )
  assert.ok(Math.max(...usdmSocks) <= 50, `USDM sockets: ${usdmSocks}`)
  assert.equal(usdmSocks.length, Math.ceil(914 / 50))
  const spotSocks = self.bitgetClient.map((c: any) => c.client.topics)
  assert.deepEqual(spotSocks, [800, 200])
})
