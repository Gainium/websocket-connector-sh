/**
 * Aster price + candle connector: perpetuals (USDⓈ-M, `asterUsdm`) and spot
 * (`aster`), one leg per market in the same worker.
 *
 * Aster's market streams are Binance-USDⓈ-M shaped: `!ticker@arr` for all
 * tickers, `<symbol>@kline_<interval>` for candles, combined streams at
 * `/stream?streams=a/b`. They are republished on the canonical channels through
 * `CommonConnector` (`cbWs` → `trade@{symbol}@asterUsdm`, `cbWsTrade` →
 * `{symbol}@asterUsdm@{interval}Candle`), exactly as the Binance usdm branch
 * does, so the market-archive write-through patch sees closed candles with the
 * exchange id `asterUsdm` and Aster's native symbol (`BTCUSDT`) — the same
 * strings the connector's `getCandles` serves for backfill.
 *
 * Venue limits (Aster docs): 200 streams per connection, 10 incoming messages
 * per second, a connection lives 24 h, the server pings every 5 min (`ws`
 * answers pongs itself). Streams are put in the URL, never sent as SUBSCRIBE
 * messages, and chunks are dialled 1 s apart. Every socket re-dials itself
 * after an unexpected close (which covers the 24 h cut).
 *
 * Spot (`sstream` host) has the same stream names and frame shapes as perps
 * (`!ticker@arr` full 24h tickers, `<symbol>@kline_<interval>`, combined
 * streams), so both legs share every parser here; only the host and the
 * exchange id differ. `ASTERENV=demo` switches both legs to the testnet.
 *
 * Symbols whose names are not plain ASCII are dropped: the adapter filters
 * them out of exchange info in v1, so nothing can trade them, and a non-ASCII
 * Redis channel name is a hazard for every consumer. On the spot leg any
 * symbol containing `_` is dropped as well: those are short-lived event and
 * prediction markets (`BTC_UP_DOWN_15M_<ts>_NUSDT`, `EVENT4_<TEAM>_WIN_Y`)
 * that the adapter filters out of spot exchange info. Perps keep the ASCII
 * rule only.
 */
import WebSocket from 'ws'
import { ExchangeEnum, mapPaperToReal } from '../utils/common'
import logger from '../utils/logger'
import sleep from '../utils/sleep'
import CommonConnector from './common'
import { asterHosts, asterSpotHosts, type AsterHosts } from '../utils/asterSign'
import type { SubscribeCandlePayload, Ticker } from './types'

/** Aster: max streams per connection. */
export const ASTER_STREAMS_PER_CONNECTION = 200

export const isAsterAsciiSymbol = (s: unknown): s is string =>
  typeof s === 'string' && /^[\x21-\x7e]+$/.test(s)

/**
 * A symbol the given market's stream publishes: plain ASCII on both legs, and
 * on spot no `_` (event / prediction markets, never traded).
 */
export const isAsterStreamSymbol = (
  s: unknown,
  exchange: ExchangeEnum = ExchangeEnum.asterUsdm,
): s is string =>
  isAsterAsciiSymbol(s) && (exchange !== ExchangeEnum.aster || !s.includes('_'))

/** The two Aster markets this connector streams. */
export type AsterMarketExchange = ExchangeEnum.asterUsdm | ExchangeEnum.aster

export const isAsterMarket = (e: unknown): e is AsterMarketExchange =>
  e === ExchangeEnum.asterUsdm || e === ExchangeEnum.aster

type AsterTickerRaw = {
  e: string
  E: number
  s: string
  c: string
  o: string
  h: string
  l: string
  v: string
  q: string
}

type AsterKlineRaw = {
  e: 'kline'
  E: number
  s: string
  k: {
    t: number
    T: number
    s: string
    i: string
    o: string
    c: string
    h: string
    l: string
    v: string
    x: boolean
  }
}

/** `!ticker@arr` frame → the shared `Ticker` shape (ASCII symbols only). */
export const asterTickersFromFrame = (
  frame: unknown,
  exchange: ExchangeEnum = ExchangeEnum.asterUsdm,
): Ticker[] => {
  if (!Array.isArray(frame)) return []
  return (frame as AsterTickerRaw[])
    .filter(
      (d) =>
        (d?.e === '24hrTicker' || d?.e === '24hrMiniTicker') &&
        isAsterStreamSymbol(d.s, exchange),
    )
    .map((d) => ({
      eventType: d.e,
      eventTime: d.E,
      symbol: d.s,
      curDayClose: `${d.c}`,
      bestBid: `${d.c}`,
      bestBidQnt: `${d.q}`,
      bestAsk: `${d.c}`,
      bestAskQnt: `${d.q}`,
      open: `${d.o}`,
      high: `${d.h}`,
      low: `${d.l}`,
      volume: `${d.v}`,
      volumeQuote: `${d.q}`,
    }))
}

/** A combined-stream or raw kline frame → its kline payload, if any. */
export const asterKlineFromFrame = (
  frame: unknown,
  exchange: ExchangeEnum = ExchangeEnum.asterUsdm,
): AsterKlineRaw | null => {
  const f = frame as { stream?: string; data?: unknown } | null
  const d = (f && f.stream && f.data ? f.data : frame) as AsterKlineRaw | null
  if (!d || d.e !== 'kline' || !d.k || !isAsterStreamSymbol(d.s, exchange)) {
    return null
  }
  return d
}

/** Combined-stream URLs for a set of candle room names, 200 per socket. */
export const asterCandleStreamUrls = (
  wsHost: string,
  rooms: Iterable<[string, string]>,
  chunkSize = ASTER_STREAMS_PER_CONNECTION,
) => {
  const streams: string[] = []
  for (const [symbol, interval] of rooms) {
    streams.push(`${symbol.toLowerCase()}@kline_${interval}`)
  }
  const urls: string[] = []
  for (let i = 0; i < streams.length; i += chunkSize) {
    urls.push(
      `${wsHost}/stream?streams=${streams.slice(i, i + chunkSize).join('/')}`,
    )
  }
  return urls
}

type Socket = {
  url: string
  kind: 'ticker' | 'candle'
  ws: WebSocket | null
  stopped: boolean
  timer: NodeJS.Timeout | null
}

/** One market's sockets and candle dial state. */
type Leg = {
  exchange: AsterMarketExchange
  /** Log prefix. */
  label: string
  hosts: AsterHosts
  tickerSocket: Socket | null
  candleSockets: Socket[]
  candleTimer: NodeJS.Timeout | null
  candleDialGen: number
}

class AsterConnector extends CommonConnector {
  private legs: Map<AsterMarketExchange, Leg> = new Map()
  private stopped = false

  /**
   * @param hosts perps hosts (default by `ASTERENV`)
   * @param spotHosts spot hosts (default by `ASTERENV`)
   * @param markets which legs to run (default both)
   */
  constructor(
    private subscribedCandlesMap: Map<ExchangeEnum, Set<string>> = new Map(),
    hosts?: AsterHosts,
    spotHosts?: AsterHosts,
    markets: AsterMarketExchange[] = [
      ExchangeEnum.asterUsdm,
      ExchangeEnum.aster,
    ],
  ) {
    super()
    for (const exchange of markets) {
      const legHosts =
        exchange === ExchangeEnum.aster
          ? (spotHosts ?? asterSpotHosts())
          : (hosts ?? asterHosts())
      this.legs.set(exchange, {
        exchange,
        label: exchange === ExchangeEnum.aster ? 'ASTER' : 'ASTERUSDM',
        hosts: legHosts,
        tickerSocket: null,
        candleSockets: [],
        candleTimer: null,
        candleDialGen: 0,
      })
      this.mainData[exchange] = this.base
      logger.info(
        `Aster Worker | >🚀 ${exchange} Price <-> Backend stream (${legHosts.ws})`,
      )
    }
  }

  async init() {
    this.stopped = false
    for (const leg of this.legs.values()) {
      if (!this.isCandle || this.isAll) {
        this.openTicker(leg.exchange)
      }
      if (this.isCandle || this.isAll) {
        this.scheduleCandleDial(leg.exchange, 0)
      }
    }
  }

  private openSocket(leg: Leg, s: Socket) {
    if (s.stopped || this.stopped) return
    const ws = new WebSocket(s.url)
    s.ws = ws
    ws.on('open', () =>
      logger.info(
        `${leg.label} ${s.kind} opened ${s.url.slice(0, 100)}${s.url.length > 100 ? '…' : ''}`,
      ),
    )
    ws.on('message', (raw: WebSocket.RawData) => {
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (s.kind === 'ticker') this.onTickerFrame(frame, leg.exchange)
      else this.onCandleFrame(frame, leg.exchange)
    })
    ws.on('error', (err: Error) =>
      logger.error(`${leg.label} ${s.kind} error: ${err?.message ?? err}`),
    )
    ws.on('close', (code: number) => {
      if (s.ws === ws) s.ws = null
      if (s.stopped || this.stopped) return
      logger.info(`${leg.label} ${s.kind} closed (${code}), re-dialling`)
      s.timer = setTimeout(() => {
        s.timer = null
        this.openSocket(leg, s)
      }, this.wsReconnect)
    })
  }

  private closeSocket(s: Socket | null) {
    if (!s) return
    s.stopped = true
    if (s.timer) clearTimeout(s.timer)
    s.timer = null
    const ws = s.ws
    s.ws = null
    if (ws) {
      ws.removeAllListeners('message')
      ws.on('error', () => null)
      try {
        ws.close()
      } catch {
        ws.terminate()
      }
    }
  }

  private openTicker(exchange: AsterMarketExchange) {
    const leg = this.legs.get(exchange)
    if (!leg) return
    this.closeSocket(leg.tickerSocket)
    leg.tickerSocket = {
      url: `${leg.hosts.ws}/ws/!ticker@arr`,
      kind: 'ticker',
      ws: null,
      stopped: false,
      timer: null,
    }
    this.openSocket(leg, leg.tickerSocket)
  }

  onTickerFrame(
    frame: unknown,
    exchange: AsterMarketExchange = ExchangeEnum.asterUsdm,
  ) {
    const tickers = asterTickersFromFrame(frame, exchange)
    if (tickers.length) {
      void this.cbWs(tickers, exchange)
    }
  }

  onCandleFrame(
    frame: unknown,
    exchange: AsterMarketExchange = ExchangeEnum.asterUsdm,
  ) {
    const d = asterKlineFromFrame(frame, exchange)
    if (!d) return
    // Liveness on every kline frame; publish closed candles only, as the
    // Binance branch does.
    this.noteCandleActivity(exchange)
    if (!d.k.x) return
    this.cbWsTrade(
      {
        e: d.e,
        E: d.E,
        s: d.s,
        k: {
          t: d.k.t,
          i: d.k.i,
          o: `${d.k.o}`,
          h: `${d.k.h}`,
          l: `${d.k.l}`,
          c: `${d.k.c}`,
          v: `${d.k.v}`,
        },
      },
      exchange,
    )
  }

  override subscribeCandleCb({
    symbol,
    exchange: _exchange,
    interval,
  }: SubscribeCandlePayload) {
    if (!this.isCandle && !this.isAll) return
    const exchange = mapPaperToReal(_exchange, false)
    if (!isAsterMarket(exchange) || !isAsterStreamSymbol(symbol, exchange)) {
      return
    }
    if (this.legs && !this.legs.has(exchange)) return
    const room = this.getCandleRoomName(symbol, exchange, interval)
    const set = this.subscribedCandlesMap.get(exchange) ?? new Set()
    if (set.has(room)) return
    set.add(room)
    this.subscribedCandlesMap.set(exchange, set)
    this.scheduleCandleDial(exchange)
  }

  /** Debounced per market: a burst of subscriptions becomes one re-dial. */
  private scheduleCandleDial(exchange: AsterMarketExchange, delay = 5000) {
    const leg = this.legs.get(exchange)
    if (!leg) return
    if (leg.candleTimer) clearTimeout(leg.candleTimer)
    leg.candleTimer = setTimeout(() => {
      leg.candleTimer = null
      void this.dialCandles(leg)
    }, delay)
  }

  private async dialCandles(leg: Leg) {
    const gen = ++leg.candleDialGen
    leg.candleSockets.forEach((s) => this.closeSocket(s))
    leg.candleSockets = []
    const rooms = [
      ...(this.subscribedCandlesMap.get(leg.exchange) ?? new Set()),
    ].map((r) => this.splitCandleRoomName(r) as [string, string])
    const urls = asterCandleStreamUrls(leg.hosts.ws, rooms)
    for (const url of urls) {
      if (gen !== leg.candleDialGen || this.stopped) return
      const s: Socket = {
        url,
        kind: 'candle',
        ws: null,
        stopped: false,
        timer: null,
      }
      leg.candleSockets.push(s)
      this.openSocket(leg, s)
      await sleep(1000)
    }
  }

  /**
   * Price stalls are judged per market: re-dial that market's ticker. Candle
   * and connect stalls are judged across both markets by the watchdog, so
   * every leg's candles / tickers are re-dialled.
   */
  protected override handleStall(
    exchange: ExchangeEnum,
    kind: 'price' | 'candle' | 'connect',
  ): boolean {
    if (!isAsterMarket(exchange) || !this.legs.has(exchange)) return false
    logger.info(`${this.legs.get(exchange)?.label} ${kind} stall: re-dialling`)
    if (kind === 'candle') {
      for (const leg of this.legs.values()) {
        this.scheduleCandleDial(leg.exchange, 0)
      }
    } else if (kind === 'connect') {
      for (const leg of this.legs.values()) this.openTicker(leg.exchange)
    } else {
      this.openTicker(exchange)
    }
    return true
  }

  stop() {
    super.stop()
    this.stopped = true
    for (const leg of this.legs.values()) {
      if (leg.candleTimer) clearTimeout(leg.candleTimer)
      leg.candleTimer = null
      this.closeSocket(leg.tickerSocket)
      leg.tickerSocket = null
      leg.candleSockets.forEach((s) => this.closeSocket(s))
      leg.candleSockets = []
    }
  }
}

export default AsterConnector
