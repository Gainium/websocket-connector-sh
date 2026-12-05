import {
  ExchangeEnum,
  mapPaperToReal,
  obsoleteWsLoggerOptions,
} from '../utils/common'
import logger from '../utils/logger'
import { IdMute, IdMutex } from '../utils/mutex'
import {
  BitgetInstTypeV2,
  WsInstIdChannelsV2,
  WsTopicSubscribeEventArgsV2,
} from 'bitget-api'
import { WebsocketClientV2 as WSClient } from '../../bitget-custom/websocket-client-v2'
import { WebsocketClientV3Public } from '../../bitget-custom/websocket-client-v3-public'
import {
  bitgetRealityKlineInterval,
  getBitgetRealitySymbols,
} from '../utils/bitgetReality'
import {
  bitgetInverseKlineInterval,
  bitgetInversePlatformSymbol,
  bitgetInverseVenueSymbol,
  getBitgetInversePerps,
  splitBitgetCoinmMarkets,
} from '../utils/bitgetInverse'
import getAllExchangeInfo from '../utils/exchange'
import CommonConnector from './common'
import { findSilentClients } from './clientSilence'

import type {
  Ticker,
  StreamType,
  SubscribeCandlePayload,
  Market,
} from './types'

const mutex = new IdMutex()

type BitgetTicker = {
  instId: string
  lastPr: string
  open24h: string
  high24h: string
  low24h: string
  change24h: string
  bidPr: string
  askPr: string
  bidSz: string
  askSz: string
  baseVolume: string
  quoteVolume: string
  openUtc: string
  changeUtc24h: string
  ts: string
}

const demo = process.env.BITGETENV === 'demo'

type MapValue = {
  instType: BitgetInstTypeV2
  channel: WsInstIdChannelsV2
  instId: string
}

type BitgetClient = {
  client: WSClient
  subs: number
  id: number
}[]

/**
 * Topics per socket. A chunk goes to a socket only if it fits whole, so this
 * is a hard cap; the old `subs < 900` test let a socket reach 1000.
 */
export const maxSubs = 800

/** The fullest socket that still has room for `n` more topics. */
export function pickBitgetClient<T extends { subs: number }>(
  pool: T[],
  n: number,
  cap = maxSubs,
): T | undefined {
  return pool
    .filter((c) => c.subs + n <= cap)
    .sort((a, b) => b.subs - a.subs)[0]
}

const chunkSize = 200

/**
 * Topics per USDT/USDC-futures ticker socket. These tickers push several times a
 * second each. The venue resets a v2 public socket carrying hundreds of them
 * (close 1006, every ~30 s), and recommends fewer than 50 channels per
 * connection. Chunks are this size too, so a chunk always fits a fresh socket.
 */
export const usdmTickerMaxSubs = 50

/**
 * A socket that delivered no market data this long after it (re)opened, while
 * another Bitget socket of the same stream type did, is recreated. Its first
 * subscribe batch is sent on open, so a healthy socket delivers well inside it.
 */
const clientSilenceTimeout = 2 * 60 * 1000

/** Fewer subscriptions than this can legitimately go quiet; not judged. */
const clientSilenceMinSubs = 25

type V2PoolName =
  | 'bitgetClient'
  | 'bitgetClientUsdm'
  | 'bitgetClientCoinm'
  | 'bitgetClientCandle'
  | 'bitgetClientCandleUsdm'
  | 'bitgetClientCandleCoinm'

const v2Pools: {
  name: V2PoolName
  exchange: ExchangeEnum
  type: StreamType
}[] = [
  { name: 'bitgetClient', exchange: ExchangeEnum.bitget, type: 'ticker' },
  {
    name: 'bitgetClientUsdm',
    exchange: ExchangeEnum.bitgetUsdm,
    type: 'ticker',
  },
  {
    name: 'bitgetClientCoinm',
    exchange: ExchangeEnum.bitgetCoinm,
    type: 'ticker',
  },
  { name: 'bitgetClientCandle', exchange: ExchangeEnum.bitget, type: 'candle' },
  {
    name: 'bitgetClientCandleUsdm',
    exchange: ExchangeEnum.bitgetUsdm,
    type: 'candle',
  },
  {
    name: 'bitgetClientCandleCoinm',
    exchange: ExchangeEnum.bitgetCoinm,
    type: 'candle',
  },
]

class BitgetConnector extends CommonConnector {
  /**
   * Market data per v2 socket. Declared before the pools: their initialisers
   * create the first sockets, which register here.
   */
  private clientActivity: WeakMap<
    WSClient,
    { lastData: number; createdAt: number }
  > = new WeakMap()
  private bitgetClient: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitget, 'ticker'),
      subs: 0,
      id: 0,
    },
  ]
  private bitgetClientUsdm: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitgetUsdm, 'ticker'),
      subs: 0,
      id: 0,
    },
  ]
  private bitgetClientCoinm: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitgetCoinm, 'ticker'),
      subs: 0,
      id: 0,
    },
  ]
  private bitgetClientCandle: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitget, 'candle'),
      subs: 0,
      id: 0,
    },
  ]
  private bitgetClientCandleUsdm: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitgetUsdm, 'candle'),
      subs: 0,
      id: 0,
    },
  ]
  private bitgetClientCandleCoinm: BitgetClient = [
    {
      client: this.getBitgetClient(ExchangeEnum.bitgetCoinm, 'candle'),
      subs: 0,
      id: 0,
    },
  ]
  /**
   * Reality stock token candles. v2 accepts `candle*` subscriptions for them
   * and never pushes; the v3 `kline` topic does. See utils/bitgetReality.ts.
   */
  private bitgetClientCandleReality: {
    client: WebsocketClientV3Public
    subs: number
    id: number
  }[] = [{ client: this.getBitgetRealityClient(), subs: 0, id: 0 }]
  /**
   * Inverse perpetuals (`BTCUSD`). The venue moved them to its unified line,
   * where v2 quotes neither their tickers nor their candles; both come from
   * the v3 topics under the `_CM` name. See utils/bitgetInverse.ts.
   */
  private bitgetClientV3CoinmTicker: {
    client: WebsocketClientV3Public
    subs: number
    id: number
  }[] = []
  private bitgetClientV3CoinmCandle: {
    client: WebsocketClientV3Public
    subs: number
    id: number
  }[] = []
  /** `${symbol}|${v3 interval}` → the v2 channel name main-app subscribed. */
  private realityChannels: Map<string, string> = new Map()
  /** The same, for the inverse perpetuals, keyed by their venue name. */
  private inverseChannels: Map<string, string> = new Map()
  private timer: Map<Market, NodeJS.Timeout | null> = new Map()
  private inQueueCandles: Map<Market, Map<string, MapValue>> = new Map()

  constructor(
    private subscribedCandlesMap: Map<ExchangeEnum, Set<string>> = new Map(),
  ) {
    super()
    this.bitgetRestartCb = this.bitgetRestartCb.bind(this)
    this.bitgetTickerCb = this.bitgetTickerCb.bind(this)
    this.bitgetCandleCb = this.bitgetCandleCb.bind(this)
    logger.info(`Bitget Worker | >🚀 Price <-> Backend stream`)
  }

  private bitgetTickerCb(e: ExchangeEnum) {
    return (msg: any) => {
      if (msg.arg?.channel === 'ticker' && msg.action === 'snapshot') {
        this.cbWs([this.convertBitgetTicker(msg.ts, msg.data[0])], e)
      }
    }
  }

  private bitgetCandleCb(e: ExchangeEnum) {
    return (msg: any) => {
      if (msg.arg?.channel.startsWith('candle') && msg.action === 'update') {
        this.cbWsTrade(
          {
            e: 'kline',
            E: msg.ts,
            s: msg.arg.instId,
            k: {
              o: msg.data[0][1],
              h: msg.data[0][2],
              l: msg.data[0][3],
              c: msg.data[0][4],
              v: msg.data[0][6],
              i: msg.arg.channel,
              t: msg.data[0][0],
            },
          },
          e,
        )
      }
    }
  }

  private bitgetRealityCandleCb(msg: any) {
    if (msg.arg?.topic !== 'kline' || msg.action !== 'update') {
      return
    }
    const channel = this.realityChannels.get(
      `${msg.arg.symbol}|${msg.arg.interval}`,
    )
    const candle = msg.data?.[msg.data.length - 1]
    if (!channel || !candle) {
      return
    }
    // Published on the v2 channel name, so main-app's subscription for the
    // pair is unchanged. `turnover` is the quote volume, as v2's is.
    this.cbWsTrade(
      {
        e: 'kline',
        E: msg.ts,
        s: msg.arg.symbol,
        k: {
          o: candle.open,
          h: candle.high,
          l: candle.low,
          c: candle.close,
          v: candle.turnover,
          i: channel,
          t: +candle.start,
        },
      },
      ExchangeEnum.bitget,
    )
  }

  /**
   * The v3 public push for an inverse perpetual — ticker or candle. Both are
   * published under the platform's own pair name (`BTCUSD`), on the same
   * channels the classic stream used, so nothing downstream has to know the
   * product moved.
   */
  private bitgetInverseCb(msg: any) {
    const symbol = bitgetInversePlatformSymbol(`${msg?.arg?.symbol ?? ''}`)
    if (!symbol) {
      return
    }
    if (msg.arg?.topic === 'ticker' && msg.action === 'snapshot') {
      const t = msg.data?.[0]
      if (!t) {
        return
      }
      this.cbWs(
        [
          {
            eventType: '24hrMiniTicker',
            eventTime: msg.ts,
            curDayClose: t.lastPrice,
            open: t.openPrice24h,
            high: t.highPrice24h,
            low: t.lowPrice24h,
            volume: t.volume24h,
            volumeQuote: t.turnover24h,
            symbol,
            bestBid: t.bid1Price,
            bestAsk: t.ask1Price,
            bestAskQnt: t.ask1Size,
            bestBidQnt: t.bid1Size,
          },
        ],
        ExchangeEnum.bitgetCoinm,
      )
      return
    }
    if (msg.arg?.topic !== 'kline' || msg.action !== 'update') {
      return
    }
    const channel = this.inverseChannels.get(
      `${msg.arg.symbol}|${msg.arg.interval}`,
    )
    const candle = msg.data?.[msg.data.length - 1]
    if (!channel || !candle) {
      return
    }
    this.cbWsTrade(
      {
        e: 'kline',
        E: msg.ts,
        s: symbol,
        k: {
          o: candle.open,
          h: candle.high,
          l: candle.low,
          c: candle.close,
          // `turnover` is the quote volume, as the classic stream's was.
          v: candle.turnover,
          i: channel,
          t: +candle.start,
        },
      },
      ExchangeEnum.bitgetCoinm,
    )
  }

  private getBitgetInverseClient(
    type: StreamType,
    current?: WebsocketClientV3Public,
  ) {
    if (current) {
      current.removeAllListeners()
      current.closeAll(false)
      current.on('exception', () => null)
    }
    const client = new WebsocketClientV3Public(
      { reconnectTimeout: this.wsReconnect },
      obsoleteWsLoggerOptions,
    )
    client.on('update', (msg) => this.bitgetInverseCb(msg))
    client.on('open', this.commonWsOpenCb(ExchangeEnum.bitgetCoinm, type))
    client.logLabel = `BITGETCOINM v3 ${type}`
    client.on(
      'exception',
      this.bitgetRestartCb(ExchangeEnum.bitgetCoinm, client),
    )
    client.on(
      'reconnected',
      this.commonWsReconnectCb(ExchangeEnum.bitgetCoinm, type),
    )
    return client
  }

  /** One ticker subscription per inverse perpetual, on the v3 topic. */
  private subscribeBitgetInverseTickers(symbols: string[]) {
    for (const symbol of symbols) {
      const topic = {
        instType: 'coin-futures' as const,
        topic: 'ticker' as const,
        symbol: bitgetInverseVenueSymbol(symbol),
      }
      const cl = pickBitgetClient(this.bitgetClientV3CoinmTicker, 1)
      if (cl) {
        cl.client.subscribe(topic)
        cl.subs += 1
        continue
      }
      const client = this.getBitgetInverseClient('ticker')
      client.subscribe(topic)
      const last =
        this.bitgetClientV3CoinmTicker.sort((a, b) => b.id - a.id)[0]?.id ?? 0
      this.bitgetClientV3CoinmTicker.push({ client, subs: 1, id: last + 1 })
    }
  }

  private subscribeBitgetInverseCandle(symbol: string, channel: string) {
    const interval = bitgetInverseKlineInterval(channel)
    if (!interval) {
      logger.info(
        `Bitget inverse ${symbol} has no ${channel} stream; closed candles come from the REST back-fill`,
      )
      return
    }
    const venue = bitgetInverseVenueSymbol(symbol)
    const key = `${venue}|${interval}`
    if (this.inverseChannels.has(key)) {
      return
    }
    this.inverseChannels.set(key, channel)
    if (!this.mainData[ExchangeEnum.bitgetCoinm]) {
      this.mainData[ExchangeEnum.bitgetCoinm] = this.base
    }
    const topic = {
      instType: 'coin-futures' as const,
      topic: 'kline' as const,
      symbol: venue,
      interval,
    }
    const cl = pickBitgetClient(this.bitgetClientV3CoinmCandle, 1)
    if (cl) {
      cl.client.subscribe(topic)
      cl.subs += 1
      return
    }
    const client = this.getBitgetInverseClient('candle')
    client.subscribe(topic)
    const last =
      this.bitgetClientV3CoinmCandle.sort((a, b) => b.id - a.id)[0]?.id ?? 0
    this.bitgetClientV3CoinmCandle.push({ client, subs: 1, id: last + 1 })
  }

  private getBitgetRealityClient(current?: WebsocketClientV3Public) {
    if (current) {
      current.removeAllListeners()
      current.closeAll(false)
      current.on('exception', () => null)
    }
    const client = new WebsocketClientV3Public(
      { reconnectTimeout: this.wsReconnect },
      obsoleteWsLoggerOptions,
    )
    client.on('update', (msg) => this.bitgetRealityCandleCb(msg))
    client.on('open', this.commonWsOpenCb(ExchangeEnum.bitget, 'candle'))
    client.logLabel = 'BITGET v3 reality candle'
    client.on('exception', this.bitgetRestartCb(ExchangeEnum.bitget, client))
    client.on(
      'reconnected',
      this.commonWsReconnectCb(ExchangeEnum.bitget, 'candle'),
    )
    return client
  }

  private bitgetGetCallback(e: ExchangeEnum, type: StreamType) {
    if (type === 'candle') {
      return this.bitgetCandleCb(e)
    }
    return this.bitgetTickerCb(e)
  }

  private getBitgetClient(
    exchange: ExchangeEnum,
    type: StreamType,
    current?: WSClient,
  ) {
    if (current) {
      current.removeAllListeners()
      current.closeAll(false)
      current.on('exception', () => null)
    }
    const settings = {
      reconnectTimeout: this.wsReconnect,
      market: 'v5' as const,
    }
    const client = new WSClient(settings, obsoleteWsLoggerOptions)
    client.logLabel = `${exchange.toUpperCase()} ${type}`
    const activity = { lastData: 0, createdAt: Date.now() }
    this.clientActivity.set(client, activity)
    client.on('update', (msg: any) => {
      if (msg?.arg && msg.action) {
        activity.lastData = Date.now()
      }
    })
    client.on('update', this.bitgetGetCallback(exchange, type))
    client.on('open', this.commonWsOpenCb(exchange, type))
    client.on('exception', (data: any) =>
      this.dropRejectedTopic(client, exchange, data),
    )
    client.on('exception', this.bitgetRestartCb(exchange, client))
    client.on('reconnected', this.commonWsReconnectCb(exchange, type))
    return client
  }

  override subscribeCandleCb({
    symbol,
    exchange: _exchange,
    interval,
  }: SubscribeCandlePayload) {
    if (!this.isCandle && !this.isAll) {
      return
    }
    const exchange = mapPaperToReal(_exchange, false)
    const data = this.getCandleRoomName(symbol, exchange, interval)
    const set = this.subscribedCandlesMap.get(exchange) ?? new Set()
    let process = false
    if (!set.has(data)) {
      set.add(data)
      this.subscribedCandlesMap.set(exchange, set)
      process = true
    }
    if (process) {
      if ([ExchangeEnum.bitget, ExchangeEnum.paperBitget].includes(exchange)) {
        this.connectBitgetCandleStreams(symbol, interval, 'spot')
      }
      if (
        [ExchangeEnum.bitgetUsdm, ExchangeEnum.paperBitgetUsdm].includes(
          exchange,
        )
      ) {
        this.connectBitgetCandleStreams(symbol, interval, 'linear')
      }
      if (
        [ExchangeEnum.bitgetCoinm, ExchangeEnum.paperBitgetCoinm].includes(
          exchange,
        )
      ) {
        this.connectBitgetCandleStreams(symbol, interval, 'inverse')
      }
    }
  }

  async init() {
    if (!this.isCandle || this.isAll) {
      this.initBitgetWS()
    }
    if (this.isCandle || this.isAll) {
      this.reconnectBitgetCandleStream()
    }
  }

  private stopBitget() {
    this.bitgetClient = this.bitgetClient.map((bg) => ({
      client: this.getBitgetClient(ExchangeEnum.bitget, 'ticker', bg.client),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientUsdm = this.bitgetClientUsdm.map((bg) => ({
      client: this.getBitgetClient(
        ExchangeEnum.bitgetUsdm,
        'ticker',
        bg.client,
      ),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientCoinm = this.bitgetClientCoinm.map((bg) => ({
      client: this.getBitgetClient(
        ExchangeEnum.bitgetCoinm,
        'ticker',
        bg.client,
      ),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientCandle = this.bitgetClientCandle.map((bg) => ({
      client: this.getBitgetClient(ExchangeEnum.bitget, 'candle', bg.client),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientCandleUsdm = this.bitgetClientCandleUsdm.map((bg) => ({
      client: this.getBitgetClient(
        ExchangeEnum.bitgetUsdm,
        'candle',
        bg.client,
      ),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientCandleCoinm = this.bitgetClientCandleCoinm.map((bg) => ({
      client: this.getBitgetClient(
        ExchangeEnum.bitgetCoinm,
        'candle',
        bg.client,
      ),
      subs: 0,
      id: bg.id,
    }))
    this.bitgetClientCandleReality = this.bitgetClientCandleReality.map(
      (bg) => ({
        client: this.getBitgetRealityClient(bg.client),
        subs: 0,
        id: bg.id,
      }),
    )
    this.realityChannels.clear()
    this.bitgetClientV3CoinmTicker = this.bitgetClientV3CoinmTicker.map(
      (bg) => ({
        client: this.getBitgetInverseClient('ticker', bg.client),
        subs: 0,
        id: bg.id,
      }),
    )
    this.bitgetClientV3CoinmCandle = this.bitgetClientV3CoinmCandle.map(
      (bg) => ({
        client: this.getBitgetInverseClient('candle', bg.client),
        subs: 0,
        id: bg.id,
      }),
    )
    this.inverseChannels.clear()
  }

  /**
   * A venue error on a socket. With the socket that raised it, only that
   * socket is rebuilt: a "Service upgrade in progress" notice is addressed to
   * one connection, and rebuilding all of them dropped every Bitget stream
   * for each one. Without one (the init catch path) everything restarts.
   */
  private bitgetRestartCb(
    e?: ExchangeEnum,
    client?: WSClient | WebsocketClientV3Public,
  ) {
    return (data?: any) => {
      let skip = false

      if (e && data) {
        const msg = data.error ?? data.msg
        skip =
          `${msg}`.indexOf('request too many') !== -1 ||
          `${msg}`.indexOf(`doesn't exist`) !== -1
        logger.error(
          `${e.toUpperCase()} error: ${`${data.wsKey}`.slice(0, 100)} ${
            msg ?? JSON.stringify(data ?? {})
          }`,
        )
      }
      if (skip) {
        return
      }
      if (client) {
        this.restartOneClient(client)
        return
      }
      this.stopBitget()
      this.init()
    }
  }

  /** Rebuild the one socket `client` with its own subscriptions. */
  private restartOneClient(client: WSClient | WebsocketClientV3Public) {
    for (const pool of v2Pools) {
      const entry = this[pool.name].find((c) => c.client === client)
      if (entry) {
        this.recreateClient(pool, entry.id)
        return
      }
    }
    const v3Pools = [
      {
        name: 'bitgetClientCandleReality',
        make: (c: WebsocketClientV3Public) => this.getBitgetRealityClient(c),
      },
      {
        name: 'bitgetClientV3CoinmTicker',
        make: (c: WebsocketClientV3Public) =>
          this.getBitgetInverseClient('ticker', c),
      },
      {
        name: 'bitgetClientV3CoinmCandle',
        make: (c: WebsocketClientV3Public) =>
          this.getBitgetInverseClient('candle', c),
      },
    ] as const
    for (const pool of v3Pools) {
      const entry = this[pool.name].find((c) => c.client === client)
      if (!entry) {
        continue
      }
      const store = entry.client.getWsStore()
      const topics = store
        .getKeys()
        .flatMap((k) => [...store.getTopics(k)].flat())
      const fresh = pool.make(entry.client)
      if (topics.length) {
        fresh.subscribe(topics)
      }
      this[pool.name] = this[pool.name].map((c) =>
        c.id === entry.id ? { client: fresh, subs: c.subs, id: c.id } : c,
      )
      return
    }
  }

  /**
   * The exchange-wide watchdog cannot see one Bitget socket going silent: the
   * markets are spread over several sockets of up to `maxSubs` each, and the
   * others keep the exchange's timestamp fresh. Each v2 socket is judged
   * against the other sockets of its stream type (clientSilence.ts), and a
   * silent one is recreated with its own subscriptions.
   */
  protected override checkClientStalls(now: number) {
    for (const type of ['ticker', 'candle'] as const) {
      const entries = v2Pools
        .filter((p) => p.type === type)
        .flatMap((pool) =>
          this[pool.name].map((entry) => ({
            pool,
            entry,
            key: `${pool.name}#${entry.id}`,
          })),
        )
      const activity = entries.map(({ entry, key }) => {
        const a = this.clientActivity.get(entry.client)
        const lastData = a?.lastData ?? 0
        if (lastData > 0 && now - lastData <= clientSilenceTimeout) {
          this.noteClientData(key)
        }
        return {
          id: key,
          subs: entry.subs,
          lastData,
          since: Math.max(a?.createdAt ?? 0, entry.client.lastOpenAt),
          lastFrame: entry.client.lastFrameAt,
        }
      })
      const silent = findSilentClients(activity, now, {
        timeout: clientSilenceTimeout,
        peerWindow: this.timeout,
        minSubs: clientSilenceMinSubs,
      })
      for (const s of silent) {
        const found = entries.find((e) => e.key === s.id)
        if (!found) {
          continue
        }
        this.handleClientStall(
          found.pool.exchange,
          type === 'candle' ? 'candle' : 'price',
          s.id,
          s.staleSeconds,
          `${s.id}, ${found.entry.subs} subs, ${
            s.socketAlive
              ? 'socket answering but no data'
              : 'socket not answering'
          }`,
        )
        this.recreateClient(found.pool, found.entry.id)
      }
    }
  }

  /**
   * Bitget refuses a subscription to an instrument it no longer lists. Forget
   * it, so it is not sent again with every resubscription of this socket.
   */
  private dropRejectedTopic(
    client: WSClient,
    exchange: ExchangeEnum,
    data: any,
  ) {
    const arg = data?.arg
    if (
      !arg?.instId ||
      `${data?.error ?? data?.msg}`.indexOf(`doesn't exist`) === -1
    ) {
      return
    }
    const store = client.getWsStore()
    let dropped = false
    for (const key of store.getKeys()) {
      for (const chunk of store.getTopics(key)) {
        for (let i = chunk.length - 1; i >= 0; i--) {
          const t = chunk[i] as { instId?: string; channel?: string }
          if (t.instId === arg.instId && t.channel === arg.channel) {
            chunk.splice(i, 1)
            dropped = true
          }
        }
      }
    }
    if (dropped) {
      logger.info(
        `${exchange.toUpperCase()} dropped ${arg.channel} ${arg.instId}: not listed by the venue`,
      )
    }
  }

  /** Replace one v2 socket with a fresh one carrying the same subscriptions. */
  private recreateClient(pool: (typeof v2Pools)[number], id: number) {
    const entry = this[pool.name].find((e) => e.id === id)
    if (!entry) {
      return
    }
    const store = entry.client.getWsStore()
    const topics = store
      .getKeys()
      .flatMap((k) => [...store.getTopics(k)].flat())
    const client = this.getBitgetClient(pool.exchange, pool.type, entry.client)
    if (topics.length) {
      client.subscribe(topics)
    }
    this[pool.name] = this[pool.name].map((e) =>
      e.id === id ? { client, subs: e.subs, id } : e,
    )
  }

  @IdMute(mutex, () => 'initBitgetWS')
  private async initBitgetWS() {
    try {
      let i = 0
      /** usdm */
      const marketsUsdm = await getAllExchangeInfo(ExchangeEnum.bitgetUsdm)
      if (!this.mainData[ExchangeEnum.bitgetUsdm]) {
        this.mainData[ExchangeEnum.bitgetUsdm] = this.base
      }
      i = 0
      let chunks = marketsUsdm.reduce((acc, curr, i) => {
        const index = Math.floor(i / usdmTickerMaxSubs)
        if (!acc[index]) {
          acc[index] = []
        }
        acc[index].push({
          instType: curr.endsWith('USDC')
            ? demo
              ? 'SUSDC-FUTURES'
              : 'USDC-FUTURES'
            : demo
              ? 'SUSDT-FUTURES'
              : 'USDT-FUTURES',
          instId: curr,
          channel: 'ticker',
        })
        return acc
      }, [] as WsTopicSubscribeEventArgsV2[][])
      for (const chunk of chunks) {
        const cl = pickBitgetClient(
          this.bitgetClientUsdm,
          chunk.length,
          usdmTickerMaxSubs,
        )
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClientUsdm = this.bitgetClientUsdm.map((c) =>
            c.id === cl.id ? { ...cl } : c,
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitgetUsdm, 'ticker')
          cl.subscribe(chunk)
          const last =
            this.bitgetClientUsdm.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClientUsdm.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
        i++
        logger.info(
          `Subscribed to chunk ${i} of ${chunks.length} bitget USDM markets`,
        )
      }
      /** coinm */
      const allCoinmMarkets = await getAllExchangeInfo(ExchangeEnum.bitgetCoinm)
      if (!this.mainData[ExchangeEnum.bitgetCoinm]) {
        this.mainData[ExchangeEnum.bitgetCoinm] = this.base
      }
      // The perpetuals are quoted only on v3, and the market list above is
      // built from the classic contract listing, which no longer carries
      // them at all — so they are added from the venue's own v3 listing
      // rather than filtered out of this one (utils/bitgetInverse.ts).
      const { classic: marketsCoinm, inverse: inverseMarkets } =
        splitBitgetCoinmMarkets(allCoinmMarkets, await getBitgetInversePerps())
      if (inverseMarkets.length) {
        this.subscribeBitgetInverseTickers(inverseMarkets)
        logger.info(
          `Subscribed to ${inverseMarkets.length} bitget inverse perpetual tickers on v3`,
        )
      }
      i = 0
      chunks = marketsCoinm.reduce((acc, curr, i) => {
        const index = Math.floor(i / chunkSize)
        if (!acc[index]) {
          acc[index] = []
        }
        acc[index].push({
          instType: demo ? 'SCOIN-FUTURES' : 'COIN-FUTURES',
          instId: curr,
          channel: 'ticker',
        })
        return acc
      }, [] as WsTopicSubscribeEventArgsV2[][])
      for (const chunk of chunks) {
        const cl = pickBitgetClient(this.bitgetClientCoinm, chunk.length)
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClientCoinm = this.bitgetClientCoinm.map((c) =>
            c.id === cl.id ? { ...cl } : c,
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitgetCoinm, 'ticker')
          cl.subscribe(chunk)
          const last =
            this.bitgetClientCoinm.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClientCoinm.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
        i++
        logger.info(
          `Subscribed to chunk ${i} of ${chunks.length} bitget COINM markets`,
        )
      }
      /** spot */
      const markets = await getAllExchangeInfo(ExchangeEnum.bitget)
      if (!this.mainData[ExchangeEnum.bitget]) {
        this.mainData[ExchangeEnum.bitget] = this.base
      }

      i = 0
      chunks = markets.reduce((acc, curr, i) => {
        const index = Math.floor(i / chunkSize)
        if (!acc[index]) {
          acc[index] = []
        }
        acc[index].push({
          instType: 'SPOT',
          instId: curr,
          channel: 'ticker',
        })
        return acc
      }, [] as WsTopicSubscribeEventArgsV2[][])
      for (const chunk of chunks) {
        const cl = pickBitgetClient(this.bitgetClient, chunk.length)
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClient = this.bitgetClient.map((c) =>
            c.id === cl.id ? { ...cl } : c,
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitget, 'ticker')
          cl.subscribe(chunk)
          const last = this.bitgetClient.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClient.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
        i++
        logger.info(
          `Subscribed to chunk ${i} of ${chunks.length} bitget markets`,
        )
      }
    } catch {
      this.bitgetRestartCb()()
    }
  }

  private async reconnectBitgetCandleStream() {
    /** spot */
    const allSpot =
      this.subscribedCandlesMap.get(ExchangeEnum.bitget) ?? new Set()
    const storeSpot: string[][] = []
    allSpot.forEach((s) => {
      if (s.indexOf('tickers') === -1) {
        storeSpot.push(this.splitCandleRoomName(s))
      }
    })
    storeSpot.forEach(([symbol, interval]) =>
      this.connectBitgetCandleStreams(symbol, interval, 'spot'),
    )
    /** usdm */
    const allUsdm =
      this.subscribedCandlesMap.get(ExchangeEnum.bitgetUsdm) ?? new Set()
    const storeUsdm: string[][] = []
    allUsdm.forEach((s) => {
      if (s.indexOf('tickers') === -1) {
        storeUsdm.push(this.splitCandleRoomName(s))
      }
    })
    storeUsdm.forEach(([symbol, interval]) =>
      this.connectBitgetCandleStreams(symbol, interval, 'linear'),
    )
    /** coinm */
    const allCoinm =
      this.subscribedCandlesMap.get(ExchangeEnum.bitgetCoinm) ?? new Set()
    const storeCoinm: string[][] = []
    allCoinm.forEach((s) => {
      if (s.indexOf('tickers') === -1) {
        storeCoinm.push(this.splitCandleRoomName(s))
      }
    })
    storeCoinm.forEach(([symbol, interval]) =>
      this.connectBitgetCandleStreams(symbol, interval, 'inverse'),
    )
  }

  @IdMute(mutex, () => 'connectBitget')
  private async connectBitgetCandleStreams(
    symbol: string,
    interval: string,
    market: 'spot' | 'linear' | 'inverse',
    timer = false,
  ) {
    const instType =
      market === 'spot'
        ? 'SPOT'
        : market === 'linear'
          ? symbol.endsWith('USDC') || symbol.endsWith('PERP')
            ? demo
              ? 'SUSDC-FUTURES'
              : 'USDC-FUTURES'
            : demo
              ? 'SUSDT-FUTURES'
              : 'USDT-FUTURES'
          : demo
            ? 'SCOIN-FUTURES'
            : 'COIN-FUTURES'
    if (
      !timer &&
      market === 'spot' &&
      (await getBitgetRealitySymbols()).has(symbol)
    ) {
      this.subscribeBitgetRealityCandle(symbol, interval)
      return
    }
    if (
      !timer &&
      market === 'inverse' &&
      (await getBitgetInversePerps()).has(symbol)
    ) {
      this.subscribeBitgetInverseCandle(symbol, interval)
      return
    }
    const t = this.timer.get(market)
    if (t) {
      clearTimeout(t)
      this.timer.set(market, null)
    }
    if (!timer) {
      const get = this.inQueueCandles.get(market) ?? new Map()
      get.set(`${symbol}-${interval}-${market}`, {
        instType,
        channel: interval,
        instId: symbol,
      })
      this.inQueueCandles.set(market, get)
      const t = setTimeout(() => {
        this.connectBitgetCandleStreams('', '', market, true)
      }, 5000)
      this.timer.set(market, t)
      return
    }
    const get = this.inQueueCandles.get(market) ?? new Map()
    const subscribeChannels = ([...(get?.values() ?? [])] as MapValue[]).map(
      (d) => ({
        instType: d.instType,
        channel: d.channel,
        instId: d.instId,
      }),
    )
    for (const k of get?.keys() ?? []) {
      const get2 = this.inQueueCandles.get(market)
      get2?.delete(k)
    }
    const chunks = subscribeChannels.reduce((acc, curr, i) => {
      const index = Math.floor(i / chunkSize)
      if (!acc[index]) {
        acc[index] = []
      }
      acc[index].push(curr)
      return acc
    }, [] as MapValue[][])
    if (market === 'spot') {
      if (!this.mainData[ExchangeEnum.bitget]) {
        this.mainData[ExchangeEnum.bitget] = this.base
      }
      for (const chunk of chunks) {
        const cl = pickBitgetClient(this.bitgetClientCandle, chunk.length)
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClientCandle = this.bitgetClientCandle.map((c) =>
            c.id === cl.id ? { ...cl } : c,
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitget, 'candle')
          cl.subscribe(chunk)
          const last =
            this.bitgetClientCandle.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClientCandle.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
      }
    }
    if (market === 'linear') {
      if (!this.mainData[ExchangeEnum.bitgetUsdm]) {
        this.mainData[ExchangeEnum.bitgetUsdm] = this.base
      }
      for (const chunk of chunks) {
        const cl = pickBitgetClient(this.bitgetClientCandleUsdm, chunk.length)
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClientCandleUsdm = this.bitgetClientCandleUsdm.map((c) =>
            c.id === cl.id ? { ...cl } : c,
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitgetUsdm, 'candle')
          cl.subscribe(chunk)
          const last =
            this.bitgetClientCandleUsdm.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClientCandleUsdm.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
      }
    }
    if (market === 'inverse') {
      if (!this.mainData[ExchangeEnum.bitgetCoinm]) {
        this.mainData[ExchangeEnum.bitgetCoinm] = this.base
      }
      for (const chunk of chunks) {
        const cl = pickBitgetClient(this.bitgetClientCandleCoinm, chunk.length)
        if (cl) {
          cl.client.subscribe(chunk)
          cl.subs += chunk.length
          this.bitgetClientCandleCoinm = this.bitgetClientCandleCoinm.map(
            (c) => (c.id === cl.id ? { ...cl } : c),
          )
        } else {
          const cl = this.getBitgetClient(ExchangeEnum.bitgetCoinm, 'candle')
          cl.subscribe(chunk)
          const last =
            this.bitgetClientCandleCoinm.sort((a, b) => b.id - a.id)[0]?.id ?? 0
          this.bitgetClientCandleCoinm.push({
            client: cl,
            subs: chunk.length,
            id: last + 1,
          })
        }
      }
    }
  }

  private subscribeBitgetRealityCandle(symbol: string, channel: string) {
    const interval = bitgetRealityKlineInterval(channel)
    if (!interval) {
      logger.info(
        `Bitget Reality ${symbol} has no ${channel} stream; closed candles come from the REST back-fill`,
      )
      return
    }
    const key = `${symbol}|${interval}`
    if (this.realityChannels.has(key)) {
      return
    }
    this.realityChannels.set(key, channel)
    if (!this.mainData[ExchangeEnum.bitget]) {
      this.mainData[ExchangeEnum.bitget] = this.base
    }
    const topic = {
      instType: 'spot' as const,
      topic: 'kline' as const,
      symbol,
      interval,
    }
    const cl = pickBitgetClient(this.bitgetClientCandleReality, 1)
    if (cl) {
      cl.client.subscribe(topic)
      cl.subs += 1
      return
    }
    const client = this.getBitgetRealityClient()
    client.subscribe(topic)
    const last =
      this.bitgetClientCandleReality.sort((a, b) => b.id - a.id)[0]?.id ?? 0
    this.bitgetClientCandleReality.push({ client, subs: 1, id: last + 1 })
  }

  override stop() {
    super.stop()
    this.stopBitget()
  }

  private convertBitgetTicker(ts: number, msg: BitgetTicker): Ticker {
    return {
      eventType: '24hrMiniTicker',
      eventTime: ts,
      curDayClose: msg.lastPr,
      open: msg.open24h,
      high: msg.high24h,
      low: msg.low24h,
      volume: msg.baseVolume,
      volumeQuote: msg.quoteVolume,
      symbol: msg.instId,
      bestBid: msg.bidPr,
      bestAsk: msg.askPr,
      bestAskQnt: msg.askSz,
      bestBidQnt: msg.bidSz,
    }
  }
}

export default BitgetConnector
