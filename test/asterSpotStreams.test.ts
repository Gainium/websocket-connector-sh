/**
 * Aster spot streams: hosts, price/candle channels for the `aster` leg next
 * to `asterUsdm`, the spot listenKey stream and spot report normalisation.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * Fixtures:
 * - `fixtures/aster/spot-ws-market-frames.json`: real testnet captures from
 *   `sstream` (`!ticker@arr` ASTERUSDT/BTCUSDT rows, an open and a closed
 *   `asterusdt@kline_1m` combined-stream frame).
 * - `fixtures/aster/spot-userStream-events.json`: every frame one real spot
 *   listenKey stream delivered (client order ids shortened) for an ASTERUSDT
 *   LIMIT BUY placed far below the market and cancelled, a MARKET BUY by
 *   quote amount (fee charged in ASTER), a MARKET SELL of what it bought (fee
 *   in USDT), and a 1 USDT perps → spot → perps transfer. Aster's
 *   `executionReport` has no `C`; it adds `ap`, `ot`, `ba`, `qa` and `h`.
 *
 * Nothing here opens a socket or reaches Redis or Aster.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import {
  asterHosts,
  asterSignedRequest,
  asterSpotHosts,
} from '../src/utils/asterSign'
import { AsterUserStream, convertAsterSpot } from '../src/utils/asterUserStream'
import UserConnector from '../src/userStream'
import AsterConnector, {
  asterCandleStreamUrls,
  asterKlineFromFrame,
  asterTickersFromFrame,
  isAsterStreamSymbol,
} from '../src/price/aster'
import { ExchangeEnum, mapPaperToReal } from '../src/utils/common'

const fixture = (name: string) =>
  JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', 'aster', name), 'utf8'),
  )
const market = fixture('spot-ws-market-frames.json')
const userFrames: any[] = fixture('spot-userStream-events.json')
const reports = userFrames.filter((f) => f.e === 'executionReport')
const accountFrames = userFrames.filter(
  (f) => f.e === 'outboundAccountPosition',
)
const frame = (c: string, X: string) =>
  reports.find((f) => f.c === c && f.X === X)

/** Throwaway key (never funded), the same vector as the perps tests. */
const PK = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
const ADDRESS = '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23'

// ---- ids + hosts ------------------------------------------------------------

test('spot ids: aster / paperAster, paper maps to the real feed', () => {
  assert.equal(ExchangeEnum.aster, 'aster')
  assert.equal(ExchangeEnum.paperAster, 'paperAster')
  assert.equal(mapPaperToReal(ExchangeEnum.paperAster), ExchangeEnum.aster)
  // Perps unchanged.
  assert.equal(
    mapPaperToReal(ExchangeEnum.paperAsterUsdm),
    ExchangeEnum.asterUsdm,
  )
})

test('spot hosts: sapi / sstream, same chain ids and env switch as perps', () => {
  assert.deepEqual(asterSpotHosts(true), {
    rest: 'https://sapi.asterdex-testnet.com',
    ws: 'wss://sstream.asterdex-testnet.com',
    chainId: 714,
    testnet: true,
  })
  assert.deepEqual(asterSpotHosts(false), {
    rest: 'https://sapi.asterdex.com',
    ws: 'wss://sstream.asterdex.com',
    chainId: 1666,
    testnet: false,
  })
  assert.equal(asterSpotHosts(true).chainId, asterHosts(true).chainId)
})

test('signed GET sends no form Content-Type (sapi refuses it); POST does', async () => {
  const seen: { method: string; headers?: Record<string, string> }[] = []
  const fetchImpl = (async (_url: string, init: any) => {
    seen.push({ method: init.method, headers: init.headers })
    return { ok: true, status: 200, text: async () => '{}' }
  }) as unknown as typeof fetch
  const creds = { user: '0xUser', signerKey: PK }
  await asterSignedRequest(
    'GET',
    '/api/v3/account',
    {},
    creds,
    asterSpotHosts(true),
    fetchImpl,
  )
  await asterSignedRequest(
    'POST',
    '/api/v3/listenKey',
    {},
    creds,
    asterSpotHosts(true),
    fetchImpl,
  )
  assert.equal(seen[0].headers, undefined)
  assert.equal(
    seen[1].headers?.['Content-Type'],
    'application/x-www-form-urlencoded',
  )
})

// ---- price / candles --------------------------------------------------------

/** A connector with both legs and no sockets, timers or Redis. */
function fakeConnector(markets = [ExchangeEnum.asterUsdm, ExchangeEnum.aster]) {
  const published: { channel: string; msg: any }[] = []
  const self: any = Object.create(AsterConnector.prototype)
  const legs = new Map()
  for (const exchange of markets) {
    legs.set(exchange, {
      exchange,
      label: exchange,
      hosts:
        exchange === ExchangeEnum.aster
          ? asterSpotHosts(true)
          : asterHosts(true),
      tickerSocket: null,
      candleSockets: [],
      candleTimer: null,
      candleDialGen: 0,
    })
  }
  Object.assign(self, {
    legs,
    mainData: Object.fromEntries(
      markets.map((m) => [
        m,
        { lastData: 0, lastDataTrade: 0, connectTime: 0 },
      ]),
    ),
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

test('spot drops any symbol with `_` (event / prediction markets) and non-ASCII; perps ASCII only', () => {
  const spot = ExchangeEnum.aster
  assert.equal(isAsterStreamSymbol('ASTERUSDT', spot), true)
  assert.equal(
    isAsterStreamSymbol('BTC_UP_DOWN_15M_1797277500_NUSDT', spot),
    false,
  )
  assert.equal(isAsterStreamSymbol('EVENT4_ARG_WIN_Y', spot), false)
  assert.equal(isAsterStreamSymbol('EVENT4_ARG_WIN_N', spot), false)
  assert.equal(isAsterStreamSymbol('龙虾USDT', spot), false)
  assert.equal(isAsterStreamSymbol(undefined, spot), false)
  // Perps keep the ASCII rule only.
  assert.equal(isAsterStreamSymbol('BTCUSDT', ExchangeEnum.asterUsdm), true)
  assert.equal(isAsterStreamSymbol('A_B', ExchangeEnum.asterUsdm), true)
  assert.equal(isAsterStreamSymbol('龙虾USDT', ExchangeEnum.asterUsdm), false)
})

test('captured spot ticker frame → trade@{symbol}@aster; EVENT4_ and _UP_DOWN_ symbols dropped', async () => {
  const { self, published } = fakeConnector()
  const frame = [
    ...market.ticker,
    { ...market.ticker[0], s: 'BTC_UP_DOWN_15M_1797277500_NUSDT' },
    { ...market.ticker[0], s: 'EVENT4_ARG_WIN_Y' },
  ]
  self.onTickerFrame(frame, ExchangeEnum.aster)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(
    published.map((p) => p.channel),
    ['trade@ASTERUSDT@aster', 'trade@BTCUSDT@aster'],
  )
  const aster = published[0].msg
  assert.equal(aster.exchange, 'aster')
  assert.equal(aster.symbol, 'ASTERUSDT')
  assert.equal(aster.price, Number(market.ticker[0].c))
  assert.ok(self.mainData.aster.lastData > 0, 'spot liveness recorded')
  assert.equal(self.mainData.asterUsdm.lastData, 0, 'perps untouched')
  assert.equal(asterTickersFromFrame(frame, ExchangeEnum.aster).length, 2)
  // The same frame on the perps leg keeps underscore symbols (ASCII rule only).
  assert.equal(asterTickersFromFrame(frame, ExchangeEnum.asterUsdm).length, 4)
})

test('captured closed spot kline → ASTERUSDT@aster@1mCandle; open kline is liveness only', () => {
  const { self, published } = fakeConnector()
  self.onCandleFrame(market.klineOpen, ExchangeEnum.aster)
  assert.equal(published.length, 0)
  assert.ok(self.mainData.aster.lastDataTrade > 0)
  assert.equal(self.mainData.asterUsdm.lastDataTrade, 0)

  const seen: any[] = []
  const origTrade = self.cbWsTrade
  self.cbWsTrade = (trade: any, exchange: string) => {
    seen.push({ trade, exchange })
    return origTrade.call(self, trade, exchange)
  }
  self.onCandleFrame(market.klineClosed, ExchangeEnum.aster)
  const k = market.klineClosed.data.k
  assert.equal(published.length, 1)
  assert.equal(published[0].channel, 'ASTERUSDT@aster@1mCandle')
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
  // archive/preload.ts keys on (exchange, trade.s, trade.k.i): the spot
  // connector's getCandles serves `aster` + the native symbol.
  assert.equal(seen[0].exchange, 'aster')
  assert.equal(seen[0].trade.s, 'ASTERUSDT')
  assert.equal(seen[0].trade.k.i, '1m')

  const upDown = JSON.parse(JSON.stringify(market.klineClosed))
  upDown.data.s = upDown.data.k.s = 'BTC_UP_DOWN_5M_1797277500_NUSDT'
  assert.equal(asterKlineFromFrame(upDown, ExchangeEnum.aster), null)
  const event = JSON.parse(JSON.stringify(market.klineClosed))
  event.data.s = event.data.k.s = 'EVENT4_ARG_WIN_N'
  const before = published.length
  self.onCandleFrame(event, ExchangeEnum.aster)
  assert.equal(published.length, before, 'no EVENT4_ candle published')
  assert.equal(asterKlineFromFrame(event, ExchangeEnum.aster), null)
})

test('candle subscriptions: spot and perps keep separate sets; paper maps to real', () => {
  const { self } = fakeConnector()
  const dials: string[] = []
  self.scheduleCandleDial = (exchange: string) => dials.push(exchange)
  const sub = (symbol: string, exchange: ExchangeEnum) =>
    self.subscribeCandleCb({ symbol, exchange, interval: '1m' })
  sub('ASTERUSDT', ExchangeEnum.paperAster)
  sub('ASTERUSDT', ExchangeEnum.aster) // duplicate
  sub('BTC_UP_DOWN_15M_1797277500_NUSDT', ExchangeEnum.aster)
  sub('EVENT4_ARG_WIN_Y', ExchangeEnum.paperAster)
  sub('BTCUSDT', ExchangeEnum.asterUsdm)
  sub('BTCUSDT', ExchangeEnum.binance)
  assert.deepEqual(
    [...self.subscribedCandlesMap.get(ExchangeEnum.aster)],
    ['ASTERUSDT@aster@1mCandle'],
  )
  assert.deepEqual(
    [...self.subscribedCandlesMap.get(ExchangeEnum.asterUsdm)],
    ['BTCUSDT@asterUsdm@1mCandle'],
  )
  assert.deepEqual(dials, ['aster', 'asterUsdm'])

  // A connector running only the perps leg ignores spot subscriptions.
  const perpsOnly = fakeConnector([ExchangeEnum.asterUsdm]).self
  perpsOnly.scheduleCandleDial = () => assert.fail('no spot leg to dial')
  perpsOnly.subscribeCandleCb({
    symbol: 'ASTERUSDT',
    exchange: ExchangeEnum.aster,
    interval: '1m',
  })
  assert.equal(
    perpsOnly.subscribedCandlesMap.get(ExchangeEnum.aster),
    undefined,
  )
})

test('each leg dials its own host: spot candles on sstream, perps on fstream', async () => {
  const { self } = fakeConnector()
  const opened: { leg: string; url: string; kind: string }[] = []
  self.openSocket = (leg: any, s: any) =>
    opened.push({ leg: leg.exchange, url: s.url, kind: s.kind })
  self.subscribedCandlesMap.set(
    ExchangeEnum.aster,
    new Set(['ASTERUSDT@aster@1mCandle', 'BTCUSDT@aster@5mCandle']),
  )
  self.subscribedCandlesMap.set(
    ExchangeEnum.asterUsdm,
    new Set(['BTCUSDT@asterUsdm@1mCandle']),
  )
  await Promise.all([
    self.dialCandles(self.legs.get(ExchangeEnum.aster)),
    self.dialCandles(self.legs.get(ExchangeEnum.asterUsdm)),
  ])
  self.openTicker(ExchangeEnum.aster)
  assert.deepEqual(opened, [
    {
      leg: 'aster',
      url: 'wss://sstream.asterdex-testnet.com/stream?streams=asterusdt@kline_1m/btcusdt@kline_5m',
      kind: 'candle',
    },
    {
      leg: 'asterUsdm',
      url: 'wss://fstream.asterdex-testnet.com/stream?streams=btcusdt@kline_1m',
      kind: 'candle',
    },
    {
      leg: 'aster',
      url: 'wss://sstream.asterdex-testnet.com/ws/!ticker@arr',
      kind: 'ticker',
    },
  ])
  assert.equal(
    asterCandleStreamUrls('wss://sstream.asterdex.com', [
      ['ASTERUSDT', '1h'],
    ])[0],
    'wss://sstream.asterdex.com/stream?streams=asterusdt@kline_1h',
  )
})

test('stalls: a spot price stall re-dials only the spot ticker; a candle stall re-dials both legs', () => {
  const { self } = fakeConnector()
  const tickers: string[] = []
  const candles: string[] = []
  self.openTicker = (e: string) => tickers.push(e)
  self.scheduleCandleDial = (e: string, delay: number) => {
    assert.equal(delay, 0)
    candles.push(e)
  }
  assert.equal(self.handleStall(ExchangeEnum.aster, 'price'), true)
  assert.deepEqual(tickers, ['aster'])
  assert.equal(self.handleStall(ExchangeEnum.asterUsdm, 'candle'), true)
  assert.deepEqual(candles.sort(), ['aster', 'asterUsdm'])
  assert.equal(self.handleStall(ExchangeEnum.binance, 'price'), false)
})

// ---- user stream ------------------------------------------------------------

test('captured LIMIT NEW → CANCELED: CANCELED carries the client id the engine reads', () => {
  const rawCancel = frame('smoke-asters-limit', 'CANCELED')
  assert.equal(rawCancel.C, undefined, 'the venue sends no C')
  const placed = convertAsterSpot(frame('smoke-asters-limit', 'NEW')) as any
  assert.equal(placed.eventType, 'executionReport')
  assert.equal(placed.symbol, 'ASTERUSDT')
  assert.equal(placed.side, 'BUY')
  assert.equal(placed.orderType, 'LIMIT')
  assert.equal(placed.newClientOrderId, 'smoke-asters-limit')
  assert.equal(placed.orderStatus, 'NEW')
  assert.equal(placed.executionType, 'NEW')
  assert.equal(placed.orderId, 1671441322)
  assert.equal(placed.price, '0.30679')
  assert.equal(placed.quantity, '24.45')

  // main-app getOrderStatus(): CANCELED → originalClientOrderId.
  const cancelled = convertAsterSpot(rawCancel) as any
  assert.equal(cancelled.orderStatus, 'CANCELED')
  assert.equal(cancelled.executionType, 'CANCELED')
  assert.equal(cancelled.orderId, 1671441322)
  assert.equal(cancelled.originalClientOrderId, 'smoke-asters-limit')
  // A `C` the venue may send one day wins, as on Binance.
  const withC = convertAsterSpot({
    ...rawCancel,
    c: 'cancel-req',
    C: 'smoke-asters-limit',
  }) as any
  assert.equal(withC.originalClientOrderId, 'smoke-asters-limit')
  assert.equal(withC.newClientOrderId, 'cancel-req')
})

test('captured MARKET fills keep the venue fee and its asset: ASTER on the buy, USDT on the sell', () => {
  // A MARKET order answers NEW first (a buy by quote amount: q 0, Q 7).
  const buyNew = convertAsterSpot(frame('smoke-astersm-buy', 'NEW')) as any
  assert.equal(buyNew.orderType, 'MARKET')
  assert.equal(buyNew.quantity, '0')
  assert.equal(buyNew.quoteOrderQuantity, '7')
  assert.equal(buyNew.commissionAsset, undefined)

  const buy = convertAsterSpot(frame('smoke-astersm-buy', 'FILLED')) as any
  assert.equal(buy.executionType, 'TRADE')
  assert.equal(buy.orderId, 1671441338)
  assert.equal(buy.lastTradeQuantity, '18.25')
  assert.equal(buy.totalTradeQuantity, '18.25')
  assert.equal(buy.priceLastTrade, '0.38352')
  assert.equal(buy.totalQuoteTradeQuantity, '6.99924000')
  assert.equal(buy.lastQuoteTransacted, '6.99924000')
  assert.equal(buy.commission, '0.01733750')
  assert.equal(buy.commissionAsset, 'ASTER')
  assert.equal(buy.tradeId, 37173595)

  const sell = convertAsterSpot(frame('smoke-astersm-sell', 'FILLED')) as any
  assert.equal(sell.side, 'SELL')
  assert.equal(sell.quantity, '18.23')
  assert.equal(sell.totalTradeQuantity, '18.23')
  assert.equal(sell.priceLastTrade, '0.38333')
  assert.equal(sell.commission, '0.00698811')
  assert.equal(sell.commissionAsset, 'USDT')
})

test('captured outboundAccountPosition frames normalise to balances', () => {
  const converted = accountFrames.map((f) => convertAsterSpot(f) as any)
  assert.equal(converted.length, 8)
  assert.ok(converted.every((c) => c.eventType === 'outboundAccountPosition'))
  // After the MARKET buy: USDT and the ASTER it bought, net of the fee.
  assert.deepEqual(converted[3].balances, [
    { asset: 'USDT', free: '119.62017394', locked: '0' },
    { asset: 'ASTER', free: '18.23540760', locked: '0' },
  ])
  assert.equal(converted[3].eventTime, accountFrames[3].E)
  assert.equal(converted[3].lastAccountUpdate, accountFrames[3].u)
  // A frame without `u` falls back to `T`.
  const { u: _u, ...noU } = accountFrames[0]
  assert.equal((convertAsterSpot(noU) as any).lastAccountUpdate, noU.T)
  assert.equal(convertAsterSpot({ e: 'somethingElse' }), null)
  assert.equal(convertAsterSpot(null), null)
})

class FakeSocket extends EventEmitter {
  closed = false
  constructor(public url: string) {
    super()
    setImmediate(() => this.emit('open'))
  }
  ping() {
    setImmediate(() => this.emit('pong'))
  }
  close() {
    if (this.closed) return
    this.closed = true
    setImmediate(() => this.emit('close', 1000))
  }
  terminate() {
    this.close()
  }
}

test('AsterUserStream spot: signed POST/PUT /api/v3/listenKey on sapi, socket on sstream', async () => {
  const calls: { method: string; url: string }[] = []
  const fetchImpl = (async (url: string, init: { method: string }) => {
    calls.push({ method: init.method, url })
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(init.method === 'POST' ? { listenKey: 'spot-key' } : {}),
    }
  }) as unknown as typeof fetch
  const sockets: FakeSocket[] = []
  const stream = new AsterUserStream({
    market: 'spot',
    creds: { user: '0xUser', signerKey: PK },
    hosts: asterSpotHosts(true),
    fetchImpl,
    createSocket: (url) => {
      const s = new FakeSocket(url)
      sockets.push(s)
      return s as any
    },
  })
  await stream.start()
  assert.equal(sockets[0].url, 'wss://sstream.asterdex-testnet.com/ws/spot-key')
  const post = new URL(calls[0].url)
  assert.equal(calls[0].method, 'POST')
  assert.equal(post.origin, 'https://sapi.asterdex-testnet.com')
  assert.equal(post.pathname, '/api/v3/listenKey')
  assert.equal(post.searchParams.get('user'), '0xUser')
  assert.equal(post.searchParams.get('signer'), ADDRESS)
  assert.match(post.searchParams.get('signature') ?? '', /^0x[0-9a-f]{130}$/)
  await stream.keepalive()
  assert.equal(calls[1].method, 'PUT')
  assert.equal(new URL(calls[1].url).pathname, '/api/v3/listenKey')
  stream.stop()
  assert.equal(sockets[0].closed, true)

  // Perps default unchanged.
  const perps = new AsterUserStream({
    creds: { user: '0xUser', signerKey: PK },
  }) as any
  assert.equal(perps.listenKeyPath, '/fapi/v3/listenKey')
})

test('UserConnector aster branch: opens a spot AsterUserStream and relays spot reports', async () => {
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
          provider: ExchangeEnum.aster,
          key: '0xUser',
          secret: PK,
          passphrase: ADDRESS,
        },
      },
      'room-aster-spot',
    )
    const instance = started[0]
    assert.ok(instance, 'AsterUserStream was started')
    assert.equal(instance.opts.market, 'spot')
    assert.equal(instance.listenKeyPath, '/api/v3/listenKey')
    assert.deepEqual(instance.opts.creds, {
      user: '0xUser',
      signer: ADDRESS,
      signerKey: PK,
    })
    assert.equal(uc.subscribersMap.get('room-aster-spot'), 1)
    instance.emit('message', frame('smoke-asters-limit', 'NEW'))
    instance.emit('message', frame('smoke-asters-limit', 'CANCELED'))
    instance.emit('message', accountFrames[0])
    assert.deepEqual(
      relayed.map((r) => r.eventType + ':' + (r.orderStatus ?? '')),
      [
        'executionReport:NEW',
        'executionReport:CANCELED',
        'outboundAccountPosition:',
      ],
    )
    assert.equal(relayed[1].originalClientOrderId, 'smoke-asters-limit')
    uc.closeStreamCallback('room-aster-spot')
    assert.equal(stopped, 1)
  } finally {
    proto.start = origStart
    proto.stop = origStop
  }
})
