/**
 * Aster perpetuals (USDⓈ-M) price + candle connector.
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
 * Symbols whose names are not plain ASCII are dropped: the adapter filters
 * them out of exchange info in v1, so nothing can trade them, and a non-ASCII
 * Redis channel name is a hazard for every consumer.
 */
import WebSocket from 'ws'
import { ExchangeEnum, mapPaperToReal } from '../utils/common'
import logger from '../utils/logger'
import sleep from '../utils/sleep'
import CommonConnector from './common'
import { asterHosts, type AsterHosts } from '../utils/asterSign'
import type { SubscribeCandlePayload, Ticker } from './types'

/** Aster: max streams per connection. */
export const ASTER_STREAMS_PER_CONNECTION = 200

export const isAsterAsciiSymbol = (s: unknown): s is string =>
  typeof s === 'string' && /^[\x21-\x7e]+$/.test(s)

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
export const asterTickersFromFrame = (frame: unknown): Ticker[] => {
  if (!Array.isArray(frame)) return []
  return (frame as AsterTickerRaw[])
    .filter(
      (d) =>
        (d?.e === '24hrTicker' || d?.e === '24hrMiniTicker') &&
        isAsterAsciiSymbol(d.s),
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
export const asterKlineFromFrame = (frame: unknown): AsterKlineRaw | null => {
  const f = frame as { stream?: string; data?: unknown } | null
  const d = (f && f.stream && f.data ? f.data : frame) as AsterKlineRaw | null
  if (!d || d.e !== 'kline' || !d.k || !isAsterAsciiSymbol(d.s)) {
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

class AsterConnector extends CommonConnector {
  private hosts: AsterHosts
  private tickerSocket: Socket | null = null
  private candleSockets: Socket[] = []
  private candleTimer: NodeJS.Timeout | null = null
  private candleDialGen = 0
  private stopped = false

  constructor(
    private subscribedCandlesMap: Map<ExchangeEnum, Set<string>> = new Map(),
    hosts?: AsterHosts,
  ) {
    super()
    this.hosts = hosts ?? asterHosts()
    this.mainData = { [ExchangeEnum.asterUsdm]: this.base }
    logger.info(
      `Aster Worker | >🚀 Price <-> Backend stream (${this.hosts.ws})`,
    )
  }

  async init() {
    this.stopped = false
    if (!this.isCandle || this.isAll) {
      this.openTicker()
    }
    if (this.isCandle || this.isAll) {
      this.scheduleCandleDial(0)
    }
  }

  private openSocket(s: Socket) {
    if (s.stopped || this.stopped) return
    const ws = new WebSocket(s.url)
    s.ws = ws
    ws.on('open', () =>
      logger.info(
        `ASTERUSDM ${s.kind} opened ${s.url.slice(0, 100)}${s.url.length > 100 ? '…' : ''}`,
      ),
    )
    ws.on('message', (raw: WebSocket.RawData) => {
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (s.kind === 'ticker') this.onTickerFrame(frame)
      else this.onCandleFrame(frame)
    })
    ws.on('error', (err: Error) =>
      logger.error(`ASTERUSDM ${s.kind} error: ${err?.message ?? err}`),
    )
    ws.on('close', (code: number) => {
      if (s.ws === ws) s.ws = null
      if (s.stopped || this.stopped) return
      logger.info(`ASTERUSDM ${s.kind} closed (${code}), re-dialling`)
      s.timer = setTimeout(() => {
        s.timer = null
        this.openSocket(s)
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

  private openTicker() {
    this.closeSocket(this.tickerSocket)
    this.tickerSocket = {
      url: `${this.hosts.ws}/ws/!ticker@arr`,
      kind: 'ticker',
      ws: null,
      stopped: false,
      timer: null,
    }
    this.openSocket(this.tickerSocket)
  }

  onTickerFrame(frame: unknown) {
    const tickers = asterTickersFromFrame(frame)
    if (tickers.length) {
      void this.cbWs(tickers, ExchangeEnum.asterUsdm)
    }
  }

  onCandleFrame(frame: unknown) {
    const d = asterKlineFromFrame(frame)
    if (!d) return
    // Liveness on every kline frame; publish closed candles only, as the
    // Binance branch does.
    this.noteCandleActivity(ExchangeEnum.asterUsdm)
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
      ExchangeEnum.asterUsdm,
    )
  }

  override subscribeCandleCb({
    symbol,
    exchange: _exchange,
    interval,
  }: SubscribeCandlePayload) {
    if (!this.isCandle && !this.isAll) return
    const exchange = mapPaperToReal(_exchange, false)
    if (exchange !== ExchangeEnum.asterUsdm || !isAsterAsciiSymbol(symbol)) {
      return
    }
    const room = this.getCandleRoomName(symbol, exchange, interval)
    const set = this.subscribedCandlesMap.get(exchange) ?? new Set()
    if (set.has(room)) return
    set.add(room)
    this.subscribedCandlesMap.set(exchange, set)
    this.scheduleCandleDial()
  }

  /** Debounced: a burst of subscriptions becomes one re-dial. */
  private scheduleCandleDial(delay = 5000) {
    if (this.candleTimer) clearTimeout(this.candleTimer)
    this.candleTimer = setTimeout(() => {
      this.candleTimer = null
      void this.dialCandles()
    }, delay)
  }

  private async dialCandles() {
    const gen = ++this.candleDialGen
    this.candleSockets.forEach((s) => this.closeSocket(s))
    this.candleSockets = []
    const rooms = [
      ...(this.subscribedCandlesMap.get(ExchangeEnum.asterUsdm) ?? new Set()),
    ].map((r) => this.splitCandleRoomName(r) as [string, string])
    const urls = asterCandleStreamUrls(this.hosts.ws, rooms)
    for (const url of urls) {
      if (gen !== this.candleDialGen || this.stopped) return
      const s: Socket = {
        url,
        kind: 'candle',
        ws: null,
        stopped: false,
        timer: null,
      }
      this.candleSockets.push(s)
      this.openSocket(s)
      await sleep(1000)
    }
  }

  protected override handleStall(
    exchange: ExchangeEnum,
    kind: 'price' | 'candle' | 'connect',
  ): boolean {
    if (exchange !== ExchangeEnum.asterUsdm) return false
    logger.info(`ASTERUSDM ${kind} stall: re-dialling`)
    if (kind === 'candle') {
      this.scheduleCandleDial(0)
    } else {
      this.openTicker()
    }
    return true
  }

  stop() {
    super.stop()
    this.stopped = true
    if (this.candleTimer) clearTimeout(this.candleTimer)
    this.candleTimer = null
    this.closeSocket(this.tickerSocket)
    this.tickerSocket = null
    this.candleSockets.forEach((s) => this.closeSocket(s))
    this.candleSockets = []
  }
}

export default AsterConnector
