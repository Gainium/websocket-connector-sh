import { convert, convertFutures } from './utils/binance'
import {
  krakenOpenOrderFill,
  krakenOpenOrdersRemovalIsFill,
  isKrakenLiquidationFill,
} from './utils/krakenOpenOrders'
import { WebsocketClient } from 'binance'
import { withLosslessOrderIds } from './binance-custom'
import { createBinanceWsApiUserStream } from './binance-custom/wsApiUserStream'
import * as hl from '@nktkas/hyperliquid'
import KucoinApi from '@gainium/kucoin-api'
import Coinbase, {
  OrderSide,
  OrderStatus,
  WebSocketChannelName,
  WebSocketEvent,
  WebsocketUserMessage,
} from 'coinbase-advanced-node'
import crypto from 'crypto'
import EventEmitter from 'events'
import { CategoryV5 } from 'bybit-api'
import { WebsocketClient as BybitClient } from '../bybit-custom/websocket-client'
import { WebsocketClient as OKXClient, WsChannelArgInstType } from 'okx-api'
import { WebsocketClientV2 as BitgetClient, BitgetInstTypeV2 } from 'bitget-api'
import {
  WebsocketClient as KrakenWsClient,
  DerivativesClient as KrakenDerivativesClient,
} from '@siebly/kraken-api'
import {
  KrakenFillTotals,
  KrakenRestFill,
  krakenQty,
  mergeKrakenRestFills,
  addKrakenFillFee,
  krakenFillFeeFields,
} from './utils/krakenFillSettle'

/**
 * Monkeypatch @siebly/kraken-api BaseWSClient to prevent unhandled rejections
 * from `requestSubscribeTopics`.
 *
 * Bug: BaseWSClient.onWsOpen() calls `this.requestSubscribeTopics(wsKey, privateReqs)`
 * WITHOUT await and WITHOUT .catch(). The wrapping try/catch is useless on an
 * unawaited async call. When Kraken's REST GetWebSocketsToken fails (e.g. 401
 * "Permission denied" for a revoked/edited API key), the rejection escapes the
 * library entirely and lands in process.on('unhandledRejection'), which would
 * trigger our global self-restart logic.
 *
 * Fix: wrap requestSubscribeTopics on the prototype so any rejection is
 * re-emitted as an 'exception' event on the client instance, which our
 * per-account listener below picks up and logs with userId context.
 */
{
  // KrakenWsClient extends BaseWSClient — patch the parent prototype so the
  // wrapper applies to every instance and is shared across spot/futures.
  const baseProto = Object.getPrototypeOf(KrakenWsClient.prototype) as any
  if (baseProto && !baseProto.__gainiumRequestSubscribePatched) {
    const original = baseProto.requestSubscribeTopics
    if (typeof original === 'function') {
      baseProto.requestSubscribeTopics = async function (
        this: any,
        wsKey: any,
        reqs: any,
      ) {
        try {
          return await original.call(this, wsKey, reqs)
        } catch (err: any) {
          try {
            this.emit('exception', {
              ...(typeof err === 'object' && err !== null ? err : {}),
              message:
                err?.body?.error?.join?.(',') ||
                err?.message ||
                'requestSubscribeTopics failed',
              wsKey,
              source: 'requestSubscribeTopics',
              originalError: err,
            })
          } catch {
            /* swallow — never let the patch itself throw */
          }
          return undefined
        }
      }
      baseProto.__gainiumRequestSubscribePatched = true
    }
  }
}
import { connectPaper } from './utils/paperTradingWS'
import logger from './utils/logger'
import { streamLogLine } from './utils/streamLogLine'
import { IdMute, IdMutex } from './utils/mutex'
import sleep from './utils/sleep'
import {
  BaseReturn,
  KucoinSymbol,
  ReturnBad,
  StatusEnum,
  getKrakenSymbolMaps,
  getKucoinSymbolsByMarket,
  resetKrakenMaps,
} from './utils/exchange'
import { convertSymbol, convertSymbolToKucoin } from './utils/kucoin'
import { createKucoinFeeSettler } from './utils/kucoinFeeSettle'
import { ExchangeEnum, mapPaperToReal, wsLoggerOptions } from './utils/common'
// Exchange SDKs staple the signed request / outbound auth frame onto what they
// hand us on an error path. Everything derived from an SDK error or an SDK
// logger callback goes through `safeStringify`, never `JSON.stringify`.
import { safeStringify } from './utils/redact'
import {
  isAdminConfigEnabled,
  isExchangeEnabled,
  onAdminConfigChange,
} from './utils/adminConfig'
import RedisClient, { RedisWrapper } from './utils/redis'
import { v4 } from 'uuid'
import Rabbit from './utils/rabbit'
import { CommonOrder, rabbitUsersStreamKey, serviceLogRedis } from '../type'
import { RestClientV5 } from 'bybit-api'
import ExpirableMap from './utils/expirableMap'
import HyperliquidBalancer, {
  workerQueueName,
  type WorkerOpenResponse,
} from './utils/hyperliquidBalancer'
import {
  hyperliquidIpStatus,
  installHyperliquidIpRotation,
  releaseHyperliquidIp,
  reserveHyperliquidIp,
} from './utils/hyperliquidIpRotation'
import { HyperliquidUserClient } from './utils/hyperliquidUserClient'
import HyperliquidSymbolMap, {
  aliasHyperliquidToken,
} from './utils/hyperliquidSymbols'
import {
  fetchHyperliquidOrderFills,
  hyperliquidFillHistoryCovers,
  HyperliquidFillParkResolver,
  ingestUserFills,
  type ParkContext,
} from './utils/hyperliquidFillPark'
import { exchangeUrl } from './utils/env'
import {
  OKX_EEA_PRIVATE_WS_URL,
  OKX_US_PRIVATE_WS_URL,
} from './utils/okxWsPort'
import axios from 'axios'
import { WebsocketClientUta as BitgetUtaClient } from '../bitget-custom/websocket-client-uta'
import {
  BitgetAccountMode,
  detectBitgetAccountMode,
} from './utils/bitgetAccountMode'
import {
  bitgetInversePlatformSymbol,
  bitgetInverseQtyUnit,
} from './utils/bitgetInverse'
import { netFeeLines, signedFeeCost } from './utils/feeCost'
import {
  AsterUserStream,
  convertAsterSpot,
  type AsterStreamException,
} from './utils/asterUserStream'
import { isAsterAuthReject, type AsterRestError } from './utils/asterSign'

const mutex = new IdMutex()

export type PaperExchangeType =
  | ExchangeEnum.paperFtx
  | ExchangeEnum.paperBybit
  | ExchangeEnum.paperBinance
  | ExchangeEnum.paperKucoin
  | ExchangeEnum.paperBinanceCoinm
  | ExchangeEnum.paperBinanceUsdm
  | ExchangeEnum.paperBybitCoinm
  | ExchangeEnum.paperBybitUsdm
  | ExchangeEnum.paperOkx
  | ExchangeEnum.paperOkxLinear
  | ExchangeEnum.paperOkxInverse
  | ExchangeEnum.paperCoinbase
  | ExchangeEnum.paperKucoinInverse
  | ExchangeEnum.paperKucoinLinear
  | ExchangeEnum.paperBitget
  | ExchangeEnum.paperBitgetCoinm
  | ExchangeEnum.paperBitgetCoinm
  | ExchangeEnum.paperMexc
  | ExchangeEnum.paperHyperliquid
  | ExchangeEnum.paperHyperliquidLinear
  | ExchangeEnum.paperKraken
  | ExchangeEnum.paperKrakenUsdm
  | ExchangeEnum.paperAsterUsdm
  | ExchangeEnum.paperAster

export const paperExchanges = [
  ExchangeEnum.paperFtx,
  ExchangeEnum.paperBybit,
  ExchangeEnum.paperBinance,
  ExchangeEnum.paperKucoin,
  ExchangeEnum.paperBinanceCoinm,
  ExchangeEnum.paperBinanceUsdm,
  ExchangeEnum.paperBybitUsdm,
  ExchangeEnum.paperBybitCoinm,
  ExchangeEnum.paperOkx,
  ExchangeEnum.paperOkxInverse,
  ExchangeEnum.paperOkxLinear,
  ExchangeEnum.paperCoinbase,
  ExchangeEnum.paperKucoinInverse,
  ExchangeEnum.paperKucoinLinear,
  ExchangeEnum.paperBitget,
  ExchangeEnum.paperBitgetUsdm,
  ExchangeEnum.paperBitgetCoinm,
  ExchangeEnum.paperMexc,
  ExchangeEnum.paperHyperliquid,
  ExchangeEnum.paperHyperliquidLinear,
  ExchangeEnum.paperKraken,
  ExchangeEnum.paperKrakenUsdm,
  ExchangeEnum.paperAsterUsdm,
  ExchangeEnum.paperAster,
]

export enum BybitHost {
  eu = 'eu',
  com = 'com',
  nl = 'nl',
  tr = 'tr',
  kz = 'kz',
  ge = 'ge',
}

export const bybitHostMap: Record<BybitHost, string> = {
  [BybitHost.eu]: 'wss://stream.bybit.eu/v5/private',
  [BybitHost.com]: 'wss://stream.bybit.com/v5/private',
  [BybitHost.nl]: 'wss://stream.bybit.nl/v5/private',
  [BybitHost.tr]: 'wss://stream.bybit-tr.com/v5/private',
  [BybitHost.kz]: 'wss://stream.bybit.kz/v5/private',
  [BybitHost.ge]: 'wss://stream.bybitgeorgia.ge/v5/private',
}

export const bybitHostAPIMap: Record<BybitHost, string> = {
  [BybitHost.eu]: 'https://api.bybit.eu',
  [BybitHost.com]: 'https://api.bybit.com',
  [BybitHost.nl]: 'https://api.bybit.eu',
  [BybitHost.tr]: 'https://api.bybit-tr.com',
  [BybitHost.kz]: 'https://api.bybit.kz',
  [BybitHost.ge]: 'https://api.bybitgeorgia.ge',
}

export interface AssetBalance {
  asset: string
  free: string
  /** Absent when the venue reports no hold figure (Kraken spot v2). */
  locked?: string
  /**
   * The venue's OWN figure for how much of this asset is currently spendable,
   * when it publishes one. Optional and additive: every producer that has no
   * such figure simply omits it, and a consumer that does not know the field
   * keeps working unchanged.
   *
   * This exists because `free`/`locked` cannot describe a pooled
   * cross-collateral account. On Kraken Futures' flex account every currency
   * margins every contract, so there is no per-currency reservation to report
   * and `free` carries the wallet quantity with `locked` at 0. The difference
   * `free - venueAvailable` is then the margin the venue has actually
   * committed — the only figure that reveals a position the engine is not
   * tracking, which is otherwise invisible until an order is rejected.
   */
  venueAvailable?: string
}

export interface OutboundAccountPosition {
  balances: AssetBalance[]
  eventTime: number
  eventType: 'outboundAccountPosition'
  lastAccountUpdate: number
  uniqueMessageId?: string
}

export interface BalanceUpdate {
  asset: string
  balanceDelta: string
  clearTime: number
  eventTime: number
  eventType: 'balanceUpdate'
}

export type OrderStatus_LT =
  | 'CANCELED'
  | 'FILLED'
  | 'NEW'
  | 'PARTIALLY_FILLED'
  | 'EXPIRED'
  | 'PENDING_CANCEL'
  | 'REJECTED'

export type FuturesOrderType_LT =
  | 'LIMIT'
  | 'MARKET'
  | 'STOP'
  | 'TAKE_PROFIT'
  | 'STOP_MARKET'
  | 'TAKE_PROFIT_MARKET'
  | 'TRAILING_STOP_MARKET'

export type OrderSide_LT = 'BUY' | 'SELL'

export interface ExecutionReport {
  creationTime: number // Order creation time
  eventTime: number
  eventType: 'executionReport'
  newClientOrderId: string // Client order ID
  orderId: number | string // Order ID
  orderStatus: OrderStatus_LT // Current order status
  orderTime: number // Transaction time
  orderType: FuturesOrderType_LT // Order type
  originalClientOrderId: string | null // Original client order ID; This is the ID of the order being canceled
  price: string // Order price
  quantity: string // Order quantity
  side: OrderSide_LT // Side
  symbol: string // Symbol
  totalQuoteTradeQuantity: string // Cumulative quote asset transacted quantity
  totalTradeQuantity: string // Cumulative filled quantity
  uniqueMessageId?: string
  liquidation?: boolean
  feePaid?: string
  feeAsset?: string
  /**
   * WHICH side of the pair the fee came out of. Only paper-trading sets this
   * today — it always knows the side deterministically and never sets
   * `feeAsset` (spec 003) — but it lives on the shared `ExecutionReport`
   * shape, not a paper-only type, the same way `feeAsset` does for every
   * real venue.
   */
  feeSide?: 'base' | 'quote'
  feeBreakdown?: { asset: string; amount: string }[]
  feePaidUsd?: string
  /**
   * The venue's own reason for cancelling the order, verbatim (Bybit v5
   * `cancelType`, Bitget v2 futures `cancelReason`, Hyperliquid's order
   * status such as `reduceOnlyCanceled`). Absent when the venue
   * gives none. Consumers only log it — it changes no order handling.
   */
  cancelReason?: string
}

export type UserDataStreamEvent =
  OutboundAccountPosition | ExecutionReport | BalanceUpdate

export enum CoinbaseKeysType {
  legacy = 'legacy',
  cloud = 'cloud',
}

/**
 * The `orders` channel instTypes an OKX connection must subscribe to. A linear
 * connection trades global perpetuals (`SWAP`) and, on OKX Europe, X-Perps,
 * which OKX lists under `FUTURES` (`ruleType=xperp`). Subscribing to `SWAP`
 * alone delivered no X-Perp order update at all, so every X-Perp fill reached
 * the bot only through the REST reconcile sweep, minutes late.
 */
export const okxOrderInstTypes = (
  provider: ExchangeEnum,
): WsChannelArgInstType[] =>
  provider === ExchangeEnum.okx
    ? ['SPOT']
    : provider === ExchangeEnum.okxLinear
      ? ['SWAP', 'FUTURES']
      : ['SWAP']

export enum OKXSource {
  my = 'my',
  app = 'app',
  com = 'com',
}

type OpenStreamInput = {
  userId: string
  api: {
    key: string
    secret: string
    passphrase?: string
    bybitHost?: BybitHost
    provider: ExchangeEnum
    environment?: 'live' | 'sandbox'
    keysType?: CoinbaseKeysType
    okxSource?: OKXSource
  }
}

type User = {
  close: () => void
  timer: NodeJS.Timeout | null
  pending: boolean
  id: string
  provider: ExchangeEnum
}

type BybitOrderMessage = {
  id: string
  topic: string
  creationTime: string
  data: {
    createType: string
    symbol: string
    orderId: string
    side: string
    orderType: string
    cancelType: string
    price: string
    qty: string
    orderIv: string
    timeInForce: string
    orderStatus: string
    orderLinkId: string
    lastPriceOnCreated: string
    reduceOnly: boolean
    leavesQty: string
    leavesValue: string
    cumExecQty: string
    cumExecValue: string
    avgPrice: string
    blockTradeId: string
    positionIdx: number
    cumExecFee: string
    createdTime: string
    updatedTime: string
    rejectReason: string
    stopOrderType: string
    tpslMode: string
    triggerPrice: string
    takeProfit: string
    stopLoss: string
    tpTriggerBy: string
    slTriggerBy: string
    tpLimitPrice: string
    slLimitPrice: string
    triggerDirection: number
    triggerBy: string
    closeOnTrigger: boolean
    category: string
    placeType: string
    smpType: string
    smpGroup: number
    smpOrderId: string
    feeCurrency: string
  }[]
}

type BitgetSpotOrder = {
  instId: string
  orderId: string
  clientOid: string
  size: string
  newSize: string
  notional: string
  orderType: string
  force: string
  side: string
  fillPrice: string
  tradeId: string
  baseVolume: string
  fillTime: string
  fillFee: string
  fillFeeCoin: string
  tradeScope: string
  accBaseVolume: string
  priceAvg: string
  price: string
  status: string
  cTime: string
  uTime: string
  stpMode: string
  feeDetail: {
    feeCoin: string
    fee: string
  }[]
  enterPointSource: string
  /** v2 futures `orders` channel only: `normal_cancel` / `stp_cancel`. */
  cancelReason?: string
}

/** A Unified Trading Account (v3) `order` push — one shape for every category. */
type BitgetUtaOrder = {
  category: string
  symbol: string
  orderId: string
  clientOid: string
  price: string
  qty: string
  orderType: string
  side: string
  cumExecQty: string
  cumExecValue: string
  avgPrice: string
  orderStatus: string
  feeDetail?: { feeCoin: string; fee: string }[]
  createdTime: string
  updatedTime: string
}

/** A Unified Trading Account (v3) `account` push. */
type BitgetUtaAccount = {
  totalEquity?: string
  unrealisedPnL?: string
  coin?: {
    coin: string
    equity?: string
    usdValue?: string
    balance: string
    available: string
    locked?: string
  }[]
}

type BitgetSpotBalance = {
  coin: string
  available: string
  frozen: string
  locked: string
  limitAvailable: string
  uTime: string
}

type BitgetFuturesBalance = {
  marginCoin: string
  frozen: string
  available: string
  maxOpenPosAvailable: string
  maxTransferOut: string
  equity: string
  usdtEquity: string
}

export type PaperOrderMessage = {
  _id: string
  price: number
  filledAmount: number
  filledQuoteAmount: number
  amount: number
  type: string
  symbol: string
  externalId: string
  status: OrderStatus_LT
  createdAt: string
  updatedAt: string
  side: string
  quoteAmount: number
  exchange: string
  // Reported by paper-trading's UserGateway.sendOrderToClient since spec 003
  // (`paperOrderFee`) — absent means no fee was charged, never a claim of
  // zero (mirrors every real venue's convention).
  feePaid?: string
  feeSide?: 'base' | 'quote'
  // A symbol configured for third-asset fee testing (paper-trading spec
  // 004) reports this instead of `feeSide` — never both, same as a real
  // venue's `feeAsset`/`feeSide` (spec 006).
  feeAsset?: string
}

export type OKXAccountMsg = {
  adjEq: string
  borrowFroz: string
  details: {
    availBal: string
    availEq: string
    borrowFroz: string
    cashBal: string
    ccy: string
    coinUsdPrice: string
    crossLiab: string
    disEq: string
    eq: string
    eqUsd: string
    fixedBal: string
    frozenBal: string
    interest: string
    isoEq: string
    isoLiab: string
    isoUpl: string
    liab: string
    maxLoan: string
    mgnRatio: string
    notionalLever: string
    ordFrozen: string
    spotInUseAmt: string
    spotIsoBal: string
    stgyEq: string
    twap: string
    uTime: string
    upl: string
    uplLiab: string
  }[]
  imr: string
  isoEq: string
  mgnRatio: string
  mmr: string
  notionalUsd: string
  ordFroz: string
  totalEq: string
  uTime: string
}

export type OKXOrderMsg = {
  accFillSz: string
  algoClOrdId: string
  algoId: string
  amendResult: string
  amendSource: string
  attachAlgoClOrdId: string
  attachAlgoOrds: any[]
  avgPx: string
  cTime: string
  cancelSource: string
  category: string
  ccy: string
  clOrdId: string
  code: string
  execType: string
  fee: string
  feeCcy: string
  fillFee: string
  fillFeeCcy: string
  fillFwdPx: string
  fillMarkPx: string
  fillMarkVol: string
  fillNotionalUsd: string
  fillPnl: string
  fillPx: string
  fillPxUsd: string
  fillPxVol: string
  fillSz: string
  fillTime: string
  instId: string
  instType: string
  lastPx: string
  lever: string
  msg: string
  notionalUsd: string
  ordId: string
  ordType: string
  pnl: string
  posSide: string
  px: string
  pxType: string
  pxUsd: string
  pxVol: string
  quickMgnType: string
  rebate: string
  rebateCcy: string
  reduceOnly: string
  reqId: string
  side: string
  slOrdPx: string
  slTriggerPx: string
  slTriggerPxType: string
  source: string
  state: string
  stpId: string
  stpMode: string
  sz: string
  tag: string
  tdMode: string
  tgtCcy: string
  tpOrdPx: string
  tpTriggerPx: string
  tpTriggerPxType: string
  tradeId: string
  uTime: string
}

export type BybitOutboundAccountInfo = {
  id: string
  topic: string
  creationTime: string
  data: {
    accountIMRate: string
    accountMMRate: string
    totalEquity: string
    totalWalletBalance: string
    totalMarginBalance: string
    totalAvailableBalance: string
    totalPerpUPL: string
    totalInitialMargin: string
    totalMaintenanceMargin: string
    coin: {
      coin: string
      equity: string
      usdValue: string
      walletBalance: string
      availableToWithdraw: string
      availableToBorrow: string
      borrowAmount: string
      accruedInterest: string
      totalOrderIM: string
      totalPositionIM: string
      totalPositionMM: string
      unrealisedPnl: string
      cumRealisedPnl: string
      bonus: string
      collateralSwitch: boolean
      marginCollateral: boolean
      locked: string
      free: string
    }[]
    accountLTV: string
    accountType: 'CONTRACT' | 'UNIFIED' | 'SPOT'
  }[]
}

export type PaperOutboundAccountInfo = PaperBalance

export type PaperBalance = {
  balance: { asset: string; free: number; locked: number }[]
}

let HYPERLIQUID_USER_CAP = 10

export const hyperliquidExpirableMap = new ExpirableMap<string, hl.Fill[]>(
  5 * 60 * 60 * 1000,
  true,
)

// Running per-order fill totals for Kraken futures, keyed by connection id AND
// exchange order id (krakenFillKey). The `fills` feed is incremental; the
// ExecutionReport contract is cumulative.
// See prepareKrakenOrderMsg. Entries expire on their own so an order whose last
// fill we never see cannot leak.
const krakenFillTotals = new ExpirableMap<string, KrakenFillTotals>(
  60 * 60 * 1000,
)

/**
 * The krakenFillTotals key. Two connections of one user can hold keys to the
 * SAME Kraken futures account, and both sockets deliver every fill of it. Each
 * connection has its own bots and its own subscribers, so each must settle and
 * report the order itself: keyed by order id alone, whichever connection
 * settled first claimed the order and the other skipped its FILLED as already
 * reported, leaving its bots to the fill-failsafe sweep minutes later and
 * without the fee. De-duplication of a redelivered fill still holds within
 * one connection.
 */
const krakenFillKey = (connectionId: string, orderKey: string) =>
  `${connectionId}:${orderKey}`

// Settling a completed Kraken futures order on REST (see utils/krakenFillSettle):
// how long to let the venue's fill history catch up with the fill that closed
// the order, and how long the REST call may take before the stream's own total
// is reported instead.
const KRAKEN_FILL_SETTLE_DELAY_MS =
  Number(process.env.KRAKEN_FILL_SETTLE_DELAY_MS) || 1000
const KRAKEN_FILL_SETTLE_TIMEOUT_MS =
  Number(process.env.KRAKEN_FILL_SETTLE_TIMEOUT_MS) || 5000

/** The order's fills from REST, or `null` when the lookup failed. */
type KrakenFillSettler = (orderId: string) => Promise<KrakenRestFill[] | null>

/**
 * One `fills` message can carry a whole batch, and Kraken delivers it
 * NEWEST-FIRST. The accumulator above only produces the CUMULATIVE executed
 * quantity if it sums the batch in the order the chunks actually executed, so
 * the batch is ordered before it is mapped (spec 009 §4.1).
 *
 * Mapping in delivery order put the chunk that closed the order first, so the
 * relay emitted FILLED carrying the SMALLEST running total and the true totals
 * behind it as PARTIALLY_FILLED — which app-sh discards as `already processed`.
 *
 * `seq` is the tiebreak, not the primary key: the chunks of one taker fill
 * commonly share a millisecond, but `seq` is a per-connection counter that
 * resets across reconnects. Missing values compare equal and `sort` is stable,
 * so a batch Kraken gave us no ordering for keeps its delivery order. Returns
 * a copy — the caller's message is not ours to reorder.
 */
const chronologicalKrakenFills = <T extends { time?: number; seq?: number }>(
  fills: T[],
): T[] =>
  [...fills].sort(
    (a, b) => (a.time || 0) - (b.time || 0) || (a.seq || 0) - (b.seq || 0),
  )

// Running per-order fee totals for Kraken spot, keyed by exchange order id.
// The v2 `executions` channel's `fees[]` is treated as per-fill (spec 003
// §2.1/§3.1 — the docs don't say whether it accumulates, so under-forwarding
// is the conservative default), so it's summed here the same way
// `krakenFillTotals` sums futures fill quantity — deduped by `exec_id` so a
// redelivered event cannot double-count. `fee_usd_equiv` is NOT summed here:
// it's documented as already an order-level running total and is forwarded
// as-is at the call site.
const krakenSpotFeeTotals = new ExpirableMap<
  string,
  { amounts: Record<string, number>; execIds: Set<string> }
>(60 * 60 * 1000)

// Last known symbol per Kraken spot order, keyed by exchange order id.
// Kraken's v2 `executions` channel only names the pair on the DETAIL frames
// (`pending_new`, `trade`, and the snapshot). The summary frames that announce
// the terminal state — `exec_type` `filled`/`canceled`/`amended` — carry ids
// and totals only, so without this the report that books the fill went out
// with `symbol: ''`; app-sh then missed `getExchangeInfo` and priced the fill
// through MathHelper.round's 2-decimal default (spec 007 §1.2b).
// TTL is 24h rather than the 1h its two neighbours above use: those track a
// fill/fee run, this has to outlive an order RESTING on the book — a GTC grid
// order cancelled hours after placement never sends a second symbol-bearing
// frame. One short string per entry, self-evicting.
const KRAKEN_SPOT_SYMBOL_TTL_MS =
  Number(process.env.KRAKEN_SPOT_SYMBOL_TTL_MS) || 24 * 60 * 60 * 1000
const krakenSpotOrderSymbols = new ExpirableMap<string, string>(
  KRAKEN_SPOT_SYMBOL_TTL_MS,
)

// Park-and-retry for the HL two-channel fill join (see hyperliquidFillPark.ts).
// Grace window: how long a FILLED orderUpdate waits for its `userFills` to
// arrive before falling back to a REST lookup. Size cap bounds the map.
const HL_FILL_PARK_GRACE_MS = Number(process.env.HL_FILL_PARK_GRACE_MS) || 5000
const HL_FILL_PARK_MAX_SIZE = Number(process.env.HL_FILL_PARK_MAX_SIZE) || 5000
// REST attempts (including the first) before a parked fill falls back to
// limitPx, and the base backoff between them (doubles each attempt). Retrying
// keeps a transient balancer blip from costing us the real fill price.
const HL_FILL_REST_RETRIES = Number(process.env.HL_FILL_REST_RETRIES) || 3
const HL_FILL_REST_RETRY_DELAY_MS =
  Number(process.env.HL_FILL_REST_RETRY_DELAY_MS) || 1000
// Fill-history check for a cancel whose `sz` shrank (spec 020): request
// timeout, and slack past `statusTimestamp` for the lookup window.
const HL_FILL_HISTORY_TIMEOUT_MS =
  Number(process.env.HL_FILL_HISTORY_TIMEOUT_MS) || 5000
const HL_FILL_HISTORY_SLACK_MS = 5000
// A failed fill-history lookup is retried before `origSz − sz` is reported
// (spec 020 §4.3): attempts after the first, and the base backoff between them
// (doubles each attempt — 4s, 8s, 16s ≈ 30s by default).
const HL_FILL_HISTORY_RETRIES = Number(process.env.HL_FILL_HISTORY_RETRIES) || 3
const HL_FILL_HISTORY_RETRY_DELAY_MS =
  Number(process.env.HL_FILL_HISTORY_RETRY_DELAY_MS) || 4000

/**
 * Hyperliquid's order status names why the venue ended the order
 * (`reduceOnlyCanceled`, `marginCanceled`, `selfTradeCanceled`, …). Every one
 * of them reaches main-app as CANCELED, so the status itself is forwarded as
 * `cancelReason`. Open, filled and a plain user `canceled` carry none.
 */
const hyperliquidCancelReason = (status: string): { cancelReason?: string } =>
  status && !['open', 'filled', 'canceled'].includes(status)
    ? { cancelReason: status }
    : {}

/**
 * Whether `executed` falls short of the order's `origSz` by more than
 * rounding: the same tolerance spec 020 uses to decide a history is short.
 */
const hlFillsShortOfOrder = (
  order: hl.OrderStatus<hl.Order>,
  executed: number,
): boolean => {
  const origSz = +order.order.origSz
  return executed < origSz - Math.max(origSz * 1e-9, 1e-12)
}

/** Fills of `a` plus those of `b` not already in it, by `tid`. */
const mergeHlFills = (a: hl.Fill[], b: hl.Fill[]): hl.Fill[] => {
  const seen = new Set(a.map((f) => f.tid))
  return [...a, ...b.filter((f) => !seen.has(f.tid))]
}

const LAST_STREM_EVENT_TIME_KEY = 'stream:lastEventTime'

// Consecutive Kraken WS failures that never reached an open socket before the
// transport breaker takes over from the SDK's own reconnect loop (bug #534).
// Low enough that a real outage is damped within seconds, high enough that a
// one-off blip reconnects normally and never parks a healthy room.
const KRAKEN_TRANSPORT_FAILURE_THRESHOLD =
  Number(process.env.USER_STREAM_TRANSPORT_FAILURE_THRESHOLD) || 4

// How long a Kraken Futures private socket may sit open without
// authenticating before we stop trusting the SDK and rebuild the client.
// A healthy challenge round-trip takes well under a second.
export const KRAKEN_AUTH_WATCHDOG_MS =
  Number(process.env.KRAKEN_AUTH_WATCHDOG_MS) || 30000

/**
 * Drop an authentication promise left over from a socket that is gone.
 *
 * `@siebly/kraken-api` (1.1.3 through at least 1.1.8) treats
 * `AUTHENTICATION_IN_PROGRESS` as a reserved deferred promise, so
 * `rejectAllDeferredPromises` skips it when a socket closes. If the socket
 * dies between sending the Futures challenge and getting the answer, the
 * promise is never settled. On the next reconnect `assertIsAuthenticated`
 * finds it and awaits it forever: no re-auth, no resubscribe, while the
 * socket itself stays up and answers pings — connected but deaf.
 *
 * That is what happened fleet-wide after Kraken's 2026-10-30 08:00 UTC
 * outage, where every room cycled open/close ~60 times in four minutes:
 * no Futures `fills` / `open_orders` message reached any bot for 16 hours,
 * until the process restarted.
 *
 * Called from the `reconnected` handler, which the SDK emits synchronously
 * inside `onWsOpen` BEFORE `onWsReadyForEvents` asks for auth, so the new
 * socket starts a fresh challenge. Removing rather than rejecting: the old
 * awaiter belongs to a dead connection, and rejecting it would surface as an
 * unhandled rejection in the SDK's un-awaited open handler.
 */
export function clearStaleKrakenAuth(
  store: {
    getAuthenticationInProgressPromise: (wsKey: any) => unknown
    removeAuthenticationInProgressPromise: (wsKey: any) => unknown
  },
  wsKey: string,
): boolean {
  if (!store.getAuthenticationInProgressPromise(wsKey)) {
    return false
  }
  store.removeAuthenticationInProgressPromise(wsKey)
  return true
}

class UserConnector {
  private krakenLastUpdate: { spot: number; usdm: number } = {
    spot: 0,
    usdm: 0,
  }
  private redisSet: RedisWrapper | null = null
  private redis: RedisWrapper | null = null
  private rabbit = new Rabbit()
  private testMode: boolean
  /** Array of users for whom binance stream are opened */
  private users: User[]
  private subscribersMap: Map<string, number> = new Map()
  /** Binance errors */
  private binanceErrors: Map<string, number> = new Map()
  /** Bitget errors */
  private bitgetErrors: Map<string, Map<string, number>> = new Map()
  /** Bybit errors */
  private bybitErrors: Map<string, Map<string, number>> = new Map()
  /** OKX errors */
  private okxErrors: Map<string, Map<string, number>> = new Map()
  /** Coinbase errors */
  private coinbaseErrors: Map<string, Map<string, number>> = new Map()
  /** Kucoin errors */
  private kucoinErrors: Map<string, number> = new Map()
  /** Rolling-window reconnect-BURST start times per `${exchange}:${id}`, for
   *  the user-stream flap detector (noteReconnect). Emit-only telemetry. */
  private streamFlaps: Map<string, number[]> = new Map()
  /** Reconnects that have started but not yet recovered, per
   *  `${exchange}:${id}`: the recovery-deadline timer. Only a reconnect whose
   *  deadline passes counts toward the flap alert (spec 025). */
  private pendingReconnects: Map<string, NodeJS.Timeout> = new Map()
  /** Sliding-window timestamps of Binance auth-rejections (-2015/-2014/-2008 /
   *  HTTP 401) per room id. A rejected key/IP/permission never recovers by
   *  reconnecting, so once enough land inside the window we circuit-break
   *  instead of looping every ~60s. A time window (not a consecutive counter)
   *  because the failing WS-API frames also flow through the normal event path,
   *  which would otherwise reset a consecutive counter every cycle. */
  private binanceAuthErrors: Map<string, number[]> = new Map()
  /** Rooms in an auth-rejection cooldown: id → epoch-ms when a retry is
   *  allowed. While in cooldown we neither reopen the stream nor emit a flap
   *  alert for the room (it's a user credential problem, not dead infra). */
  private authCooldownUntil: Map<string, number> = new Map()
  /** Log latch for the cooldown skip: room id → how many subscribe attempts
   *  have been skipped silently since we logged the skip for this cooldown
   *  period. Presence means "already logged". Callers (main-app's stream
   *  watchdog, fill-failsafe escalation, per-bot subscribe) re-request a
   *  circuit-broken room several times a minute with no backoff, so logging
   *  the skip per attempt drowned every other line in the service log. */
  private authCooldownSkipsSuppressed: Map<string, number> = new Map()
  /** Consecutive auth-rejection cycles per room id, driving the exponential
   *  self-heal backoff (see `authCooldownMs`). A flat 30min retry means a
   *  permanently-revoked key logs a rejection + a circuit-broken line 48x a
   *  day, forever — across ~20 accounts that was the single largest source of
   *  error lines in the service log (bug #289). Reset when the key proves
   *  itself (a genuine account event) or when the room ran clean long enough
   *  that the last rejection is no longer consecutive. */
  private authCooldownStrikes: Map<string, number> = new Map()
  /** Epoch-ms of the last auth rejection per room id. Only used to decide
   *  whether a new rejection continues the current strike run or starts a
   *  fresh one. */
  private authLastRejectAt: Map<string, number> = new Map()
  /** Room id → sha1 fingerprint of the credential that armed the cooldown.
   *  Bot-driven rooms are keyed by the account uuid, which SURVIVES a key
   *  swap — so without this, a user who fixes their rejected key would still
   *  wait out a cooldown earned by the old one (up to 24h). The gate compares
   *  fingerprints and lets a changed credential through immediately. */
  private authCooldownCredFp: Map<string, string> = new Map()
  /** Pending self-heal retry timer per room id. Tracked so a room that is
   *  torn down while circuit-broken (the user deleted the connection) can
   *  have its retry cancelled — otherwise the timer resurrects a stream for a
   *  credential that no longer exists, forever. */
  private authRetryTimers: Map<string, NodeJS.Timeout> = new Map()
  /** Consecutive transport-level (non-auth) WS failures per room id, reset the
   *  moment the socket opens. Counts failures that never reached an open
   *  socket — a venue 503/1006 on the upgrade — so a healthy-but-flappy stream
   *  (which does open, and is the flap detector's business) can never trip the
   *  breaker below. */
  private transportFailures: Map<string, number> = new Map()
  /** Consecutive transport cooldown cycles per room id, driving the escalating
   *  re-open backoff (see `transportCooldownMs`). */
  private transportStrikes: Map<string, number> = new Map()
  private kucoinSymbols: { coinm: KucoinSymbol[]; usdm: KucoinSymbol[] } = {
    coinm: [],
    usdm: [],
  }
  /** Kraken last balance quantities to filter price-only updates */
  private krakenLastBalances: Map<string, number> = new Map()
  private subscribeMsgsMap: Map<string, OpenStreamInput> = new Map()
  /** Process role. Three states:
   *    - `worker`   : HL-only listener bound to `usersStream:worker:<id>`
   *                   plus a Redis heartbeat. Used on dedicated HL boxes.
   *    - `balancer` : listens on the shared `usersStreamAction` queue
   *                   AND forwards HL events to configured workers via
   *                   `HyperliquidBalancer`. The single entry point.
   *    - `null`     : default. Existing logic untouched — listens on
   *                   the shared queue, handles every event locally,
   *                   no forwarding, no heartbeat, no rebalance. This
   *                   is the legacy single-server deployment shape.
   */
  private role: 'worker' | 'balancer' | null =
    process.env.USER_STREAM_ROLE === 'worker'
      ? 'worker'
      : process.env.USER_STREAM_ROLE === 'balancer'
        ? 'balancer'
        : null
  private workerId = process.env.USER_STREAM_WORKER_ID ?? ''
  private heartbeatSec = +(process.env.USER_STREAM_HL_HEARTBEAT_SEC ?? '30')
  private hlBalancer = HyperliquidBalancer.getInstance()
  private workerHeartbeatTimer: NodeJS.Timeout | null = null
  /** Per-room last user-stream-event time + last forced re-subscribe time,
   *  for the opt-in liveness guard (see startLivenessGuard). */
  private lastEventAt: Map<string, number> = new Map()
  private lastResubAt: Map<string, number> = new Map()
  private livenessTimer: NodeJS.Timeout | null = null
  /**
   * HL two-channel fill join: park a FILLED orderUpdate whose `userFills`
   * aren't buffered yet (instead of hard-dropping it and freezing the deal),
   * and resolve it from the buffer → REST → limitPx. See hyperliquidFillPark.ts.
   */
  /** HL info client for the cancel fill-history check (spec 020). */
  private hlInfo = new hl.InfoClient({
    transport: new hl.HttpTransport({
      isTestnet: process.env.HYPERLIQUIDENV === 'demo',
      timeout: HL_FILL_HISTORY_TIMEOUT_MS,
    }),
  })
  /** Retry budget for a failed cancel fill-history lookup (spec 020 §4.3). */
  private hlHistoryRetries = HL_FILL_HISTORY_RETRIES
  private hlHistoryRetryDelayMs = HL_FILL_HISTORY_RETRY_DELAY_MS
  /** Cloids whose cancel or short-`filled` report is waiting on a fill-history check. */
  private hlHistoryDeferred = new Set<string>()
  /** How long a short `filled` update waits for late `userFills` (spec 035 §4.2). */
  private hlShortFillGraceMs = HL_FILL_PARK_GRACE_MS
  private hlFillParkResolver = new HyperliquidFillParkResolver<
    hl.OrderStatus<hl.Order>,
    hl.Fill,
    UserDataStreamEvent & { uniqueMessageId?: string }
  >({
    graceMs: HL_FILL_PARK_GRACE_MS,
    maxSize: HL_FILL_PARK_MAX_SIZE,
    getBufferedFills: (cloid) => hyperliquidExpirableMap.get(cloid),
    clearBufferedFills: (cloid) => {
      hyperliquidExpirableMap.delete(cloid)
    },
    restLookup: (ctx) => this.hlRestLookupOrder(ctx),
    restRetries: HL_FILL_REST_RETRIES,
    restRetryDelayMs: HL_FILL_REST_RETRY_DELAY_MS,
    buildEvent: (order, fills) =>
      this.buildHyperliquidExecutionReport(order, fills),
    // Fills that arrived in the grace window may not add up to the order
    // (spec 035 §4.5): settled the same way as an unparked update.
    emitBuffered: (entry, fills) =>
      this.hlEmitFilled(entry.order, fills, entry.roomId, entry.user),
    buildEventFromCommonOrder: (order, commonOrder) =>
      this.buildHyperliquidExecutionReportFromCommonOrder(order, commonOrder),
    emit: (roomId, event) => this.userStreamEvent(roomId, event),
    log: (msg, isError) => this.logger(msg, isError),
  })
  /**
   * LOCAL-ONLY fault injector for the missed-fill failsafe repro harness
   * (spec §9.1). When `DROP_USERSTREAM_FILLS` is set to a clientOrderId (matched
   * against `msg.externalId`) OR a symbol (matched against `msg.symbol`), the
   * next `DROP_USERSTREAM_FILLS_COUNT` (default 1) FILLED-family paper order
   * events for that target are suppressed — simulating a user-stream drop so a
   * fill sits `NEW` in main-app forever. Everything else (balances, other
   * orders, non-fill statuses) passes through untouched. Default off; zero
   * impact on real exchanges (paper `cbOrder` path only).
   */
  private dropFillsTarget = process.env.DROP_USERSTREAM_FILLS?.trim() || ''
  private dropFillsRemaining =
    this.dropFillsTarget !== ''
      ? Math.max(1, +(process.env.DROP_USERSTREAM_FILLS_COUNT ?? '1') || 1)
      : 0
  /** Constructor method
   * Determine class variables
   * Start server
   * Set callback to open stream event
   * Set call back to close stream event
   * @returns {UserConnector} self
   * @public
   */
  constructor(testMode = false) {
    /** Determine class varibales */
    this.testMode = testMode
    this.users = []
    this.openStreamCallback = this.openStreamCallback.bind(this)
    this.closeStreamCallback = this.closeStreamCallback.bind(this)

    if (!testMode) {
      if (this.role === 'worker' && !this.workerId) {
        throw new Error(
          'USER_STREAM_ROLE=worker requires USER_STREAM_WORKER_ID',
        )
      }
      if (this.role === 'worker') {
        const { ips, cap } = installHyperliquidIpRotation(
          (lateIps, lateCap) => {
            HYPERLIQUID_USER_CAP = lateCap
            this.logger(
              `Worker effective HL cap=${lateCap} across ${lateIps.length} IPv4 [${lateIps.join(',')}] (IPs appeared after start-up)`,
            )
          },
        )
        HYPERLIQUID_USER_CAP = cap
        this.logger(
          `Worker effective HL cap=${cap} across ${ips.length} IPv4 [${
            ips.join(',') || '<none>'
          }]`,
        )
      }
      this.setupRabbit()
      this.intiRedis()
      if (this.role === 'worker') {
        void this.startWorkerHeartbeat()
      } else if (this.role === 'balancer') {
        void this.hlBalancer.init()
      }

      if (isAdminConfigEnabled()) {
        onAdminConfigChange(() => this.dropStreamsForDisabledExchanges())
      }
      this.startLivenessGuard()
      if (this.dropFillsTarget !== '') {
        this.logger(
          `[FAULT-INJECTOR] ARMED — DROP_USERSTREAM_FILLS=${this.dropFillsTarget} ` +
            `count=${this.dropFillsRemaining} (paper FILLED-family events only; LOCAL repro harness)`,
        )
      }
    }
  }

  private async intiRedis() {
    this.redis = await RedisClient.getInstance()
    this.redisSet = await RedisClient.getInstance()
    this.redis?.publish(
      serviceLogRedis,
      JSON.stringify({ restart: 'userStream' }),
    )
  }

  /**
   * Close + remove user-streams whose provider was disabled by the
   * operator. Idempotent — only acts on streams that are still in
   * `this.users`. Errors during close() are swallowed so a stuck WS
   * doesn't block the rest of the cleanup.
   */
  private dropStreamsForDisabledExchanges() {
    const survivors: typeof this.users = []
    for (const user of this.users) {
      const real = mapPaperToReal(user.provider, false)
      if (isExchangeEnabled(real)) {
        survivors.push(user)
        continue
      }
      this.logger(
        `Closing user-stream for disabled exchange ${real} (user ${user.id.slice(0, 8)})`,
      )
      try {
        user.close()
      } catch (err) {
        this.logger(`user.close() threw: ${err}`, true)
      }
    }
    this.users = survivors
  }

  /**
   * Opt-in per-account liveness guard (USER_STREAM_LIVENESS_ENABLED=true).
   *
   * Born from the paper user-stream "connected-but-dead" class (community
   * thread 4863 follow-up): a room can sit in `this.users` looking healthy
   * while its upstream (paper socket / exchange WS) silently delivers nothing,
   * so the bot only learns its fills via the reconcile sweep (2-5 min lag).
   *
   * This periodically force-recreates ONE account's stream at a time once it
   * has gone quiet beyond a threshold — never a global "reload all" (that soft
   * fix was tried and reverted). Conservative by construction: per-account,
   * cooldown-gated, capped per scan, paper-only by default (live exchange WS
   * churn needs a settle delay), and dark unless explicitly enabled.
   */
  private startLivenessGuard() {
    if (process.env.USER_STREAM_LIVENESS_ENABLED !== 'true' || this.testMode) {
      return
    }
    const scanMs = Math.max(
      30_000,
      +(process.env.USER_STREAM_LIVENESS_SCAN_MS ?? 120_000),
    )
    const staleMs = Math.max(
      60_000,
      +(process.env.USER_STREAM_LIVENESS_STALE_MS ?? 1_200_000),
    )
    const cooldownMs = Math.max(
      staleMs,
      +(process.env.USER_STREAM_LIVENESS_COOLDOWN_MS ?? 3_600_000),
    )
    const maxPerScan = Math.max(
      1,
      +(process.env.USER_STREAM_LIVENESS_MAX_PER_SCAN ?? 15),
    )
    const paperOnly = process.env.USER_STREAM_LIVENESS_PAPER_ONLY !== 'false'
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer)
    }
    this.livenessTimer = setInterval(() => {
      try {
        this.scanLiveness({ staleMs, cooldownMs, maxPerScan, paperOnly })
      } catch (e) {
        this.logger(`liveness scan failed: ${(e as Error).message}`, true)
      }
    }, scanMs)
    this.logger(
      `user-stream liveness guard armed (scan ${scanMs}ms, stale ${staleMs}ms, cooldown ${cooldownMs}ms, cap ${maxPerScan}, paperOnly ${paperOnly})`,
    )
  }

  private scanLiveness(opts: {
    staleMs: number
    cooldownMs: number
    maxPerScan: number
    paperOnly: boolean
  }) {
    const now = Date.now()
    let kicked = 0
    for (const user of this.users) {
      if (kicked >= opts.maxPerScan) {
        break
      }
      if (user.pending) {
        continue
      }
      if (opts.paperOnly && !paperExchanges.includes(user.provider)) {
        continue
      }
      const last = this.lastEventAt.get(user.id) ?? 0
      if (now - last < opts.staleMs) {
        continue
      }
      const lastResub = this.lastResubAt.get(user.id) ?? 0
      if (now - lastResub < opts.cooldownMs) {
        continue
      }
      kicked++
      void this.forceResubscribe(user.id, Math.round((now - last) / 1000))
    }
    if (kicked) {
      this.logger(`liveness guard re-subscribed ${kicked} stale account(s)`)
    }
  }

  /**
   * Tear down and re-create a single account's stream while preserving its
   * subscriber refcount. Reuses the tested open path so the recreate matches
   * a normal subscribe; stamps lastResubAt so the cooldown holds.
   */
  private async forceResubscribe(id: string, staleSec: number) {
    const msg = this.subscribeMsgsMap.get(id)
    const user = this.users.find((u) => u.id === id)
    if (!msg || !user) {
      return
    }
    const refcount = this.subscribersMap.get(id) ?? 1
    this.lastResubAt.set(id, Date.now())
    this.logger(
      `liveness guard: re-subscribing ${id} (${user.provider}) — no events for ${staleSec}s`,
    )
    try {
      user.close()
    } catch (e) {
      this.logger(`liveness close threw for ${id}: ${e}`, true)
    }
    this.users = this.users.filter((u) => u.id !== id)
    this.subscribersMap.delete(id)
    try {
      await this.openStreamCallback(msg, id)
    } catch (e) {
      this.logger(
        `liveness re-subscribe failed for ${id}: ${(e as Error).message}`,
        true,
      )
    }
    // openStreamCallback resets the count to 1; restore the real subscriber
    // count so a later 'close stream' doesn't prematurely tear the room down.
    this.subscribersMap.set(id, refcount)
    // Grace period before this room can be a candidate again.
    this.lastEventAt.set(id, Date.now())
  }

  /**
   * Worker mode: announce a fresh boot epoch and refresh a TTL'd
   * heartbeat key every `heartbeatSec`. The balancer reads these
   * to detect death (TTL expiry) and restart (boot-epoch change).
   * Uses `redisSet` because the shared `redis` instance is reserved
   * for pub/sub and will throw on regular commands.
   */
  private async startWorkerHeartbeat() {
    if (!this.workerId) return
    const bootEpoch = `${Date.now()}`
    const ttl = this.heartbeatSec * 3
    try {
      await this.redisSet?.set(
        `userStream:worker:${this.workerId}:boot`,
        bootEpoch,
      )
      await this.redisSet?.set(
        `userStream:worker:${this.workerId}:hb`,
        '1',
        ttl,
      )
      await this.redisSet?.set(
        `userStream:worker:${this.workerId}:cap`,
        `${HYPERLIQUID_USER_CAP}`,
        ttl,
      )
      await this.publishWorkerUserList(ttl)
    } catch (e) {
      this.logger(`Worker heartbeat init failed: ${e}`, true)
    }
    if (this.workerHeartbeatTimer) clearInterval(this.workerHeartbeatTimer)
    let tick = 0
    this.workerHeartbeatTimer = setInterval(() => {
      this.redisSet
        ?.set(`userStream:worker:${this.workerId}:hb`, '1', ttl)
        .catch((e) => this.logger(`Worker heartbeat tick failed: ${e}`, true))
      this.redisSet
        ?.set(
          `userStream:worker:${this.workerId}:cap`,
          `${HYPERLIQUID_USER_CAP}`,
          ttl,
        )
        .catch((e) => this.logger(`Worker cap publish failed: ${e}`, true))
      this.publishWorkerUserList(ttl).catch((e) =>
        this.logger(`Worker user-list publish failed: ${e}`, true),
      )
      // Every 10th tick, log per-IP HL socket load. No-op when single-IP.
      if (++tick % 10 === 0) {
        const status = hyperliquidIpStatus()
        if (status.ips.length > 1) {
          const parts = status.ips.map(
            (ip) => `${ip}=${status.load[ip] ?? 0}/${status.perIpCap}`,
          )
          this.logger(`HL IP load: ${parts.join(' ')}`)
        }
      }
    }, this.heartbeatSec * 1000)
    this.logger(
      `User-stream worker ${this.workerId} bootEpoch=${bootEpoch} hbInterval=${this.heartbeatSec}s queue=${workerQueueName(this.workerId)}`,
    )
  }

  /**
   * Publish the worker's current HL user-id list to Redis so the
   * balancer can reconcile its in-memory `assignments` map against
   * reality. Each tick the balancer reads this list to detect drift:
   * an assignment the worker no longer has (lost close event, partial
   * crash, etc.) gets dropped from the balancer's load count. Without
   * this, balancer-side load drifts upward over time and either
   * over-routes to a worker that's actually full or refuses to route
   * to a worker that's actually empty.
   */
  private async publishWorkerUserList(ttl: number) {
    if (!this.workerId || !this.redisSet) return
    const ids = this.users
      .filter(
        (u) =>
          u.provider === ExchangeEnum.hyperliquid ||
          u.provider === ExchangeEnum.hyperliquidLinear,
      )
      .map((u) => u.id)
    await this.redisSet.set(
      `userStream:worker:${this.workerId}:users`,
      JSON.stringify(ids),
      ttl,
    )
  }

  private setupRabbit() {
    const queue =
      this.role === 'worker'
        ? workerQueueName(this.workerId)
        : rabbitUsersStreamKey
    type RabbitOpenMsg = {
      event: 'open stream'
      data: OpenStreamInput
      uuid: string
    }
    type RabbitCloseMsg = { event: 'close stream'; uuid: string }
    type RabbitForceRestartMsg = { event: 'force restart stream'; uuid: string }
    this.rabbit?.listenWithCallback<
      RabbitOpenMsg | RabbitCloseMsg | RabbitForceRestartMsg,
      WorkerOpenResponse | undefined
    >(
      queue,
      async (msg): Promise<WorkerOpenResponse | undefined> => {
        // Balancer mode: forward HL events to a worker before any
        // local processing. `route` returns true only when it claimed
        // the message (HL open or known HL uuid close); everything
        // else falls through to the existing per-process handlers.
        if (this.role === 'balancer' && this.hlBalancer.enabled()) {
          const handled = await this.hlBalancer.route(msg).catch((e) => {
            this.logger(`HL balancer route error: ${e}`, true)
            return false
          })
          if (handled) return undefined
        }

        if (msg.event === 'open stream') {
          const isHl =
            msg.data?.api?.provider === ExchangeEnum.hyperliquid ||
            msg.data?.api?.provider === ExchangeEnum.hyperliquidLinear

          // Worker RPC pre-check: if this would push us over the 10-cap
          // for a new (not yet tracked) HL user, reject before doing
          // any setup so the balancer can route to another worker.
          if (isHl && this.role === 'worker') {
            const alreadyTracked = this.users.some((u) => u.id === msg.uuid)
            const hlCount = this.users.filter(
              (u) =>
                u.provider === ExchangeEnum.hyperliquid ||
                u.provider === ExchangeEnum.hyperliquidLinear,
            ).length
            if (!alreadyTracked && hlCount >= HYPERLIQUID_USER_CAP) {
              this.logger(
                `HL cap pre-check failed (have ${hlCount}/${HYPERLIQUID_USER_CAP}); rejecting ${msg.uuid}`,
              )
              return {
                accepted: false,
                reason: 'cap',
                workerId: this.workerId,
              }
            }
          }

          this.openStreamCallback(msg.data, msg.uuid)
          if (isHl && this.role === 'worker') {
            this.logger(`HL worker accepted open ${msg.uuid}`)
            return { accepted: true, workerId: this.workerId }
          }
          return undefined
        }

        if (msg.event === 'close stream') {
          this.closeStreamCallback(msg.uuid)
          if (this.role === 'worker') {
            return { accepted: true, workerId: this.workerId }
          }
        }
        if (msg.event === 'force restart stream') {
          this.restartStreams(msg.uuid)
        }
        return undefined
      },
      0,
    )
  }

  /** Logger
   * log any message with adding date
   * @param {Socket} socket socket instance
   * @param {any} msg message to log
   * @param {boolean} [err=false] log as error or default
   * @returns {void}
   * @private
   */
  private logger(msg: any, err = false) {
    if (err) {
      return logger.error(msg)
    }
    return logger.info(msg)
  }

  /**
   * Drop the once-per-cooldown log latch for a room, reporting how many
   * subscribe attempts were skipped silently while it was armed. Safe to call
   * for a room that was never in cooldown — it no-ops.
   */
  private releaseAuthCooldownLogLatch(id: string, userId?: string) {
    const suppressed = this.authCooldownSkipsSuppressed.get(id)
    if (suppressed === undefined) {
      return
    }
    this.authCooldownSkipsSuppressed.delete(id)
    if (suppressed > 0) {
      this.logger(
        `Auth-rejection cooldown ended for ${userId ?? id} (room ${id}) — ${suppressed} further subscribe attempt(s) were skipped without logging`,
      )
    }
  }

  /**
   * Cooldown length for the Nth consecutive auth rejection of a room: the base
   * (30min) doubled per prior strike, capped at 24h — 30min, 1h, 2h, 4h, 8h,
   * 16h, 24h, 24h…
   *
   * The retry exists so a key fixed in place self-heals; nothing about a
   * revoked key gets better by asking every 30min. Escalating collapses a
   * permanently-dead key from 48 rejection cycles a day to 1 without ever
   * giving up on it, and a key that is genuinely fixed still recovers on the
   * next retry (and callers re-requesting the room recover it sooner — the
   * cooldown gate in `openStreamCallback` lets them through the moment it
   * lapses, independent of this timer).
   */
  private authCooldownMs(strikes: number) {
    const base = Math.max(
      60_000,
      Number(process.env.USER_STREAM_AUTH_COOLDOWN_MS) || 30 * 60 * 1000,
    )
    const cap = Math.max(
      base,
      Number(process.env.USER_STREAM_AUTH_COOLDOWN_MAX_MS) ||
        24 * 60 * 60 * 1000,
    )
    // Clamp the exponent before shifting: strikes is unbounded over a process
    // lifetime and 2 ** 1024 is Infinity.
    return Math.min(base * 2 ** Math.min(strikes, 20), cap)
  }

  /**
   * Cooldown length for the Nth consecutive transport (venue-outage) breaker
   * cycle of a room: base 5s doubled per prior strike, capped at 60s — 5s, 10s,
   * 20s, 40s, 60s, 60s…
   *
   * Deliberately three orders of magnitude shorter than `authCooldownMs`: a
   * revoked key never heals on its own, but a venue 503 heals the moment the
   * venue does, and this room is a user's live order/balance feed. The cap is
   * what bounds the damage (one attempt per room per minute while the outage
   * lasts, instead of ~120), and it also bounds the recovery lag to ≤60s once
   * Kraken comes back — callers re-requesting the room recover it sooner, since
   * the gate in `openStreamCallback` lets them through the moment it lapses.
   */
  private transportCooldownMs(strikes: number) {
    const base = Math.max(
      1_000,
      Number(process.env.USER_STREAM_TRANSPORT_COOLDOWN_MS) || 5_000,
    )
    const cap = Math.max(
      base,
      Number(process.env.USER_STREAM_TRANSPORT_COOLDOWN_MAX_MS) || 60_000,
    )
    // Same exponent clamp as authCooldownMs — strikes is unbounded over a
    // process lifetime and 2 ** 1024 is Infinity.
    return Math.min(base * 2 ** Math.min(strikes, 20), cap)
  }

  /**
   * Reconnect delay handed to the Kraken SDK, jittered per client.
   *
   * `@siebly/kraken-api` defaults `reconnectTimeout` to a flat 500ms and reads
   * it fresh at all three of its reconnect call sites, so it never escalates:
   * during the 2026-08-27 derivatives outage that was ~2 upgrade attempts a
   * second per room, indefinitely, at a venue that was already rate-limiting us
   * (bug #534). The price-side connector hit the identical defect in bug #196
   * and fixed it by passing the shared 3500ms knob (`price/kraken.ts`); the
   * user-stream client was never given one. Same knob here.
   *
   * The jitter matters more here than on the price side: every room fails at
   * the same instant during a venue outage, so a fixed delay marches all ~115
   * of them into the venue in lockstep forever. Jitter is per-client (drawn
   * once at construction) which is enough to spread the fleet.
   */
  private krakenReconnectTimeoutMs() {
    const base = Math.max(
      500,
      Number(process.env.USER_STREAM_KRAKEN_RECONNECT_MS) || 3_500,
    )
    return base + Math.floor(Math.random() * Math.round(base / 2))
  }

  /**
   * Classify a Kraken `exception` payload as a transport failure — the venue
   * refused or dropped the socket itself, with no opinion about our
   * credentials. Checked only AFTER `isKrakenAuthReject`, so an auth rejection
   * can never land here.
   *
   * Matched against the exception payload AND the SDK's own error text, because
   * for the upgrade-rejection case the payload alone is just `{wsKey}` — see the
   * `lastSdkErrorText` note at the Kraken client construction. These are the
   * shapes `BaseWSClient.parseWsError()` produces for a venue outage: the HTTP
   * status of a refused upgrade, abnormal closes as 1006, and DNS/TCP faults as
   * node syscall codes.
   */
  private isKrakenTransportFailure(errorMsg: string) {
    return (
      /Unexpected server response:\s*(5\d\d|429)/i.test(errorMsg) ||
      /\b1006\b/.test(errorMsg) ||
      /Connection failed/i.test(errorMsg) ||
      /socket hang up/i.test(errorMsg) ||
      /\b(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EPIPE)\b/.test(
        errorMsg,
      )
    )
  }

  /**
   * Arm (or re-arm) the transport breaker for a room and return the cooldown it
   * earned. Mirrors `armAuthCooldown` — including reusing `authCooldownUntil`
   * as the single "this room is gated" map, so the `openStreamCallback` gate,
   * the skip-log latch, the flap-alert suppression in `noteReconnect` and the
   * recovery clear in `userStreamEvent` all apply unchanged — but escalates on
   * its own, much shorter ladder.
   */
  private armTransportCooldown(id: string, now = Date.now()) {
    const strikes = this.transportStrikes.get(id) ?? 0
    const cooldownMs = this.transportCooldownMs(strikes)
    this.transportStrikes.set(id, strikes + 1)
    this.transportFailures.delete(id)
    this.authCooldownUntil.set(id, now + cooldownMs)
    this.releaseAuthCooldownLogLatch(id)
    return { cooldownMs, strikes: strikes + 1 }
  }

  /**
   * Classify a Kraken `exception` payload as a deterministically-fatal
   * credential rejection. Three shapes, none of which heals by retrying:
   *  - "EGeneral:Permission denied" — the WS-token REST call was rejected
   *    because the key lacks the "WebSocket interface" permission. REST verify
   *    passes, so upstream keeps the connection marked healthy and re-requests
   *    this stream forever.
   *  - "Failed to subscribe to authenticated feed" — Kraken Futures rejecting
   *    the private feed auth (revoked/disabled key); the client library
   *    reconnects forever.
   *  - "EAPI:Invalid key" — Kraken spot rejecting the key itself on the
   *    GetWebSocketsToken REST call (key deleted or revoked at the exchange).
   *    Same class as the two above, but it was not matched, so two accounts
   *    re-subscribed for 4+ days straight with no backoff and no user notice
   *    (bug #340).
   *
   * Deliberately does NOT match the sibling "EAPI:Invalid nonce" — that is a
   * transient clock/ordering fault which does heal on retry, and it occurs in
   * prod alongside the invalid-key lines; breaking the circuit on it would
   * park a healthy account for 30min-24h.
   */
  private isKrakenAuthReject(errorMsg: string) {
    return (
      /EGeneral\s*:?\s*Permission denied/i.test(errorMsg) ||
      /Failed to subscribe to authenticated feed/i.test(errorMsg) ||
      /EAPI\s*:?\s*Invalid key/i.test(errorMsg)
    )
  }

  /**
   * Arm (or re-arm) the auth-rejection circuit-breaker for a room and return
   * the cooldown it earned. Shared by the Binance and Kraken breakers so both
   * escalate identically.
   *
   * A rejection continues the current strike run only if it lands within twice
   * the cooldown the previous strike earned — i.e. the retry came back
   * rejected. A room that streamed fine for longer than that and only now
   * rejects (key revoked later) starts the ladder over at the base cooldown.
   */
  private armAuthCooldown(
    id: string,
    userId?: string,
    now = Date.now(),
    credFp?: string,
  ) {
    const prevStrikes = this.authCooldownStrikes.get(id) ?? 0
    const lastReject = this.authLastRejectAt.get(id) ?? 0
    const consecutive =
      prevStrikes > 0 &&
      now - lastReject <= this.authCooldownMs(prevStrikes - 1) * 2
    const strikes = consecutive ? prevStrikes : 0
    const cooldownMs = this.authCooldownMs(strikes)
    this.authCooldownStrikes.set(id, strikes + 1)
    this.authLastRejectAt.set(id, now)
    this.authCooldownUntil.set(id, now + cooldownMs)
    if (credFp) {
      this.authCooldownCredFp.set(id, credFp)
    }
    // New cooldown period ⇒ new skip log allowed.
    this.releaseAuthCooldownLogLatch(id, userId)
    return { cooldownMs, strikes: strikes + 1 }
  }

  /** Fingerprint of the credential material a subscribe request carries.
   *  Compared against `authCooldownCredFp` by the cooldown gate.
   *
   *  Whitespace is stripped before hashing: the binance branch MUTATES
   *  `api.secret` in place (PRIVATE-KEY space→newline normalization) before
   *  the exception handler arms the breaker, while the gate sees the raw
   *  secret of the NEXT request — with whitespace significant, the armed
   *  fingerprint never matched and the "credentials changed" bypass re-lifted
   *  the cooldown on every re-request, turning a circuit-broken -1193 room
   *  into a ~1/sec reject loop (observed live on the 2026-08-30 deploy). */
  private credFingerprint(api: OpenStreamInput['api']) {
    const strip = (v?: string) => (v ?? '').replace(/\s+/g, '')
    return crypto
      .createHash('sha1')
      .update(
        `${strip(api.key)}|${strip(api.secret)}|${strip(api.passphrase)}|${
          api.keysType ?? ''
        }`,
      )
      .digest('hex')
  }

  /**
   * Schedule the single post-cooldown self-heal retry for a circuit-broken
   * room, replacing any retry already pending for it. Tracked in
   * `authRetryTimers` so `closeStreamCallback` can cancel it.
   */
  private scheduleAuthSelfHeal(
    id: string,
    subs: number | undefined,
    msg: OpenStreamInput,
    uuid: string | undefined,
    cooldownMs: number,
  ) {
    if (!subs) {
      return
    }
    this.clearAuthRetryTimer(id)
    const timer = setTimeout(() => {
      this.authRetryTimers.delete(id)
      if ((this.authCooldownUntil.get(id) ?? 0) <= Date.now()) {
        this.authCooldownUntil.delete(id)
        ;[...Array(subs)].forEach(() => this.openStreamCallback(msg, uuid))
      }
    }, cooldownMs)
    this.authRetryTimers.set(id, timer)
  }

  /**
   * Tell main-app (which already consumes serviceLog for userStreamFlap) that
   * this account's realtime feed was circuit-broken on a credential problem,
   * so it can raise the one-per-day "Realtime feed unavailable" bot-message —
   * otherwise the degradation stays invisible to the user. Emit-only: a
   * publish failure must never affect the breaker.
   */
  private publishAuthRejectNotice(
    exchange: ExchangeEnum,
    userId: string | undefined,
    reason: string,
    exchangeUUID?: string,
    kind: 'authReject' | 'legacyKey' = 'authReject',
  ) {
    try {
      this.redis?.publish(
        serviceLogRedis,
        JSON.stringify({
          // `exchangeUUID` is the room id — for bot-driven rooms that is the
          // account uuid, which is what main-app persists so the admin
          // user-stream-health page and the fill-failsafe escalation know
          // WHICH account is auth-dead (and why: kind 'legacyKey' means the
          // key type can never stream and self-healing is pointless).
          userStreamAuthReject: {
            exchange,
            userId,
            reason,
            exchangeUUID,
            kind,
          },
        }),
      )
    } catch {
      /* emit-only */
    }
  }

  /** Cancel a pending self-heal retry for a room. No-ops if none is armed. */
  private clearAuthRetryTimer(id: string) {
    const timer = this.authRetryTimers.get(id)
    if (timer) {
      clearTimeout(timer)
      this.authRetryTimers.delete(id)
    }
  }

  /**
   * Drop the per-room bookkeeping for a room that no longer has any
   * subscriber, so a removed connection can't be resurrected by a timer and
   * the maps don't grow with dead credential hashes.
   *
   * `authCooldownUntil` is deliberately KEPT: the room may be torn down while
   * still circuit-broken, and callers re-request a stream several times a
   * minute — clearing the gate here would reopen the rejected stream on the
   * next request and undo the breaker. It is dropped in `openStreamCallback`
   * once it actually lapses.
   */
  private forgetSubscription(id: string) {
    this.clearAuthRetryTimer(id)
    this.subscribeMsgsMap.delete(id)
    if ((this.authCooldownUntil.get(id) ?? 0) <= Date.now()) {
      this.authCooldownUntil.delete(id)
      this.authCooldownStrikes.delete(id)
      this.authLastRejectAt.delete(id)
      this.authCooldownCredFp.delete(id)
      this.authCooldownSkipsSuppressed.delete(id)
      this.transportFailures.delete(id)
      this.transportStrikes.delete(id)
    }
  }

  get OKXEnv() {
    return process.env.ENVOKX === 'sandbox' ? 'demo' : 'prod'
  }

  /** Save user to array
   * Filter array to exclude new data
   * Push new data
   * @param {User} user object of user data, that need to be saved
   * @returns {void}
   * @private
   */
  private saveUser(user: User) {
    this.users = this.users.filter((us) => us.id !== user.id)
    this.users.push(user)
  }

  /**
   * Extension seams for downstream builds (default: inert / current
   * behaviour). A subclass can spread outbound connections across
   * multiple source IPs and pace/log them per-IP without forking core.
   */

  /** Called once per *new* connection, before the per-provider open. */
  protected async onBeforeOpenStream(
    _provider: ExchangeEnum,
    _id: string,
  ): Promise<void> {}

  /** Called after a stream is closed/removed. */
  protected onAfterCloseStream(_id: string): void {}

  /** Per-provider connection pacing, in ms. Mirrors the historical
   *  trailing sleeps after a successful open. */
  protected paceMsFor(provider: ExchangeEnum): number {
    const p = `${provider}`.toLowerCase()
    if (p.includes('binance')) return 1000
    if (p.includes('bybit')) return 2000
    if (p.includes('okx')) return 650
    if (p.includes('bitget')) return 2000
    if (p.includes('kraken')) return 2000
    if (p.includes('aster')) return 250
    return 0 // kucoin, coinbase, hyperliquid (its own pacing), paper
  }

  /** Pace after a successful open. Default sleeps the per-provider gap
   *  globally; a multi-IP subclass paces per-IP before the open instead
   *  and makes this a no-op. */
  protected async paceAfterOpen(provider: ExchangeEnum): Promise<void> {
    const ms = this.paceMsFor(provider)
    if (ms > 0) await sleep(ms)
  }

  /** Emit the connection-state log line. Default: provider→count map. */
  protected logUserState(): void {
    const usersMap: Map<string, number> = new Map()
    this.users.forEach((u) => {
      usersMap.set(u.provider, (usersMap.get(u.provider) ?? 0) + 1)
    })
    logger.info(usersMap)
  }

  @IdMute(mutex, () => `closeStreamBybit`)
  private async closeBybitConnection(client: BybitClient) {
    client.closeAll(true)
    client.on('exception', () => null)
    client.on('update', () => null)
  }

  @IdMute(mutex, () => `closeStreamBitget`)
  private async closeBitgetConnection(client: BitgetClient | BitgetUtaClient) {
    client.closeAll(true)
    const events = client as unknown as EventEmitter
    events.on('exception', () => null)
    events.on('update', () => null)
  }
  /**
   * User-stream flap detector. A single reconnect is healthy auto-recovery;
   * *repeated* reconnects (or forced error-threshold restarts) in a short
   * window are the "connected but dead" fingerprint Maksym described (Q7) —
   * the only reliable liveness signal we have, since most exchanges post by
   * event, not interval. When the count crosses the threshold we emit a
   * structured event to the existing `serviceLog` Redis channel; main-app's
   * consumer forwards it to the admin watchdog (same pipeline as the price
   * data-stall alert). Strictly emit-only: it never throws and never alters
   * stream control flow.
   *
   * What counts (spec 025): an SDK auto-reconnect counts only when the stream
   * has NOT recovered within `USER_STREAM_FLAP_RECOVERY_MS` (default 60s) of
   * the drop. `noteReconnectStart` arms that deadline on the SDK's
   * `reconnecting`/`reconnect` event and `noteReconnectRecovered` disarms it
   * when the stream is back. Binance drops and restores user streams in ~2s
   * many times a day; counting those recoveries paged on healthy accounts. A
   * forced error-threshold restart has no recovery signal and is itself the
   * sign of a broken stream, so `noteForcedRestart` counts it directly.
   */
  private flapSuppressed(id: string) {
    // Don't page on reconnect churn for a room we've already flagged as
    // auth-rejected — that's a user credential problem the circuit-breaker is
    // handling, not a "connected but dead" stream. Suppresses from the first
    // observed auth error, before the cooldown even arms.
    return (
      (this.binanceAuthErrors.get(id)?.length ?? 0) > 0 ||
      (this.authCooldownUntil.get(id) ?? 0) > Date.now()
    )
  }

  /** The SDK started reconnecting this room's stream: arm the recovery
   *  deadline. A repeat while one is armed keeps the first drop's deadline. */
  private noteReconnectStart(id: string, exchange: string) {
    try {
      const key = `${exchange}:${id}`
      if (this.pendingReconnects.has(key)) {
        return
      }
      const recoveryMs =
        Number(process.env.USER_STREAM_FLAP_RECOVERY_MS) || 60 * 1000
      const timer = setTimeout(() => {
        this.pendingReconnects.delete(key)
        // A room torn down while reconnecting is not a dead stream.
        if (!(this.users ?? []).some((u) => u.id === id)) {
          return
        }
        this.noteReconnect(id, exchange)
      }, recoveryMs)
      timer.unref?.()
      this.pendingReconnects.set(key, timer)
    } catch {
      // emit-only: a counter failure must never affect the stream
    }
  }

  /** The stream is back: a reconnect that recovers in time never counts. */
  private noteReconnectRecovered(id: string, exchange: string) {
    try {
      const key = `${exchange}:${id}`
      const timer = this.pendingReconnects.get(key)
      if (timer) {
        clearTimeout(timer)
        this.pendingReconnects.delete(key)
      }
    } catch {
      // emit-only
    }
  }

  /** A forced error-threshold restart: counts toward the flap alert as is. */
  private noteForcedRestart(id: string, exchange: string) {
    this.noteReconnect(id, exchange)
  }

  /** Count one unrecovered reconnect / forced restart toward the alert. */
  private noteReconnect(id: string, exchange: string) {
    try {
      if (this.flapSuppressed(id)) {
        return
      }
      const windowMs =
        Number(process.env.USER_STREAM_FLAP_WINDOW_MS) || 10 * 60 * 1000
      const threshold = Number(process.env.USER_STREAM_FLAP_THRESHOLD) || 4
      // Reconnects within this long of the current burst's first one are the
      // same episode: the SDK's routine periodic reconnect sometimes stutters
      // through 3-4 quick retries in a few seconds and then holds, which must
      // count once, not as a flap. Measured from the burst START, so a
      // sustained storm still opens a new burst every `burstMs` and alerts.
      const burstMs = Number(process.env.USER_STREAM_FLAP_BURST_MS) || 30 * 1000
      const key = `${exchange}:${id}`
      const now = Date.now()
      const hits = (this.streamFlaps.get(key) ?? []).filter(
        (t) => now - t < windowMs,
      )
      const last = hits[hits.length - 1]
      if (last !== undefined && now - last < burstMs) {
        this.streamFlaps.set(key, hits)
        return
      }
      hits.push(now)
      if (hits.length >= threshold) {
        // Reset so we alert once per burst, not on every subsequent reconnect.
        this.streamFlaps.delete(key)
        this.redis?.publish(
          'serviceLog',
          JSON.stringify({
            userStreamFlap: {
              exchange,
              userId: id,
              reconnects: hits.length,
              windowSec: Math.round(windowMs / 1000),
            },
          }),
        )
      } else {
        this.streamFlaps.set(key, hits)
      }
    } catch {
      // emit-only: a counter/publish failure must never affect the stream
    }
  }

  /** Open stream callback
   * Check if stream for this user is already opened
   * If not - try open, catch and emit error
   * If exist, check if bot exist in subscriber
   * If not - add to subscribers and to socket room
   * Emit successful message
   * @param {Socket} socket socket instance
   * @param {OpenStreamInput} msg data from bot
   * @returns {void}
   * @private
   */
  @IdMute(
    mutex,
    (msg: OpenStreamInput) =>
      `openStream${
        msg?.api?.provider
          ? msg.api.provider.startsWith('bybit')
            ? 'bybit'
            : msg.api.provider.startsWith('okx')
              ? 'okx'
              : msg.api.provider.startsWith('binance')
                ? 'binance'
                : msg.api.provider.startsWith('bitget')
                  ? 'bitget'
                  : msg.api.provider.startsWith('kucoin')
                    ? 'kucoin'
                    : msg.api.provider.startsWith('hyperliquid')
                      ? 'hyperliquid'
                      : msg.api.provider.startsWith('kraken')
                        ? 'kraken'
                        : msg.api.provider
          : 'undefined'
      }`,
  )
  private async openStreamCallback(msg: OpenStreamInput, uuid?: string) {
    if (!msg || !msg.userId || !msg.api) {
      return this.logger('Not enough data', true)
    }
    if (!msg.api.provider) {
      return this.logger('Provider must be set', true)
    }
    if (
      !Object.values(ExchangeEnum)
        .filter((v) => isNaN(+v))
        .includes(msg.api.provider)
    ) {
      return this.logger(
        'Socket only supports Binance(US), Kucoin, FTX(US), ByBit, OKX, Bitget, Coinbase and MEXC',
        true,
      )
    }
    // Self-hosted only — reject user-key subscribes for exchanges the
    // operator disabled. The real exchange (post-paper-mapping) is what
    // the WS would actually connect to. In cloud builds isExchangeEnabled
    // always returns true so this branch is inert.
    const realProvider = mapPaperToReal(msg.api.provider, false)
    if (!isExchangeEnabled(realProvider)) {
      return this.logger(
        `Skip user-stream subscribe for ${realProvider}: exchange disabled by host config`,
        true,
      )
    }
    const { userId, api } = msg
    api.key = (api.key ?? '').trim()
    api.secret = (api.secret ?? '').trim()
    if (api.passphrase) {
      api.passphrase = (api.passphrase ?? '').trim()
    }
    const id =
      uuid ??
      crypto
        .createHash('sha1')
        .update(
          `${userId}${api.key}${api.secret}${api.provider}${api.passphrase}${api.keysType}${api.okxSource}`,
        )
        .digest('hex')
    // Auth-rejection cooldown: a key Binance rejected (-2015 etc.) is
    // circuit-broken — don't reopen until the cooldown elapses, regardless of
    // who requests it (self-retry, main-app health loop, bot restart). A
    // regenerated key hashes to a different `id`, so this only gates the exact
    // rejected credential and never blocks a fixed key.
    const cooldownUntil = this.authCooldownUntil.get(id) ?? 0
    const armedCredFp = this.authCooldownCredFp.get(id)
    if (
      cooldownUntil > Date.now() &&
      armedCredFp &&
      armedCredFp !== this.credFingerprint(api)
    ) {
      // The request carries a DIFFERENT credential than the one that was
      // rejected — the user replaced the key under the same account uuid.
      // Waiting out a cooldown the old key earned would block the fix for up
      // to 24h; drop the breaker and let the new key prove itself.
      this.authCooldownUntil.delete(id)
      this.authCooldownStrikes.delete(id)
      this.authLastRejectAt.delete(id)
      this.authCooldownCredFp.delete(id)
      this.releaseAuthCooldownLogLatch(id, userId)
      this.logger(
        `Auth-rejection cooldown for ${userId} (room ${id}) lifted: credentials changed since the rejection`,
      )
    } else if (cooldownUntil > Date.now()) {
      // Log once per cooldown period, at info: the skip is the breaker working
      // as designed, not a service error, and the callers re-ask ~5x/min.
      const suppressed = this.authCooldownSkipsSuppressed.get(id)
      if (suppressed === undefined) {
        this.authCooldownSkipsSuppressed.set(id, 0)
        return this.logger(
          `Skip subscribe for ${userId} (${api.provider}): key in auth-rejection cooldown for ${Math.round(
            (cooldownUntil - Date.now()) / 1000,
          )}s — further skips for this room logged once when the cooldown ends`,
        )
      }
      this.authCooldownSkipsSuppressed.set(id, suppressed + 1)
      return
    } else {
      // Cooldown lapsed (or was never armed): drop the latch so the next
      // cooldown logs again, and report what the latch swallowed. Also drop
      // the lapsed gate entry itself — the self-heal timer used to be the only
      // thing that cleared it, and it no longer runs for every cooldown (a
      // torn-down room has its retry cancelled).
      if (cooldownUntil) {
        this.authCooldownUntil.delete(id)
        this.authCooldownCredFp.delete(id)
      }
      this.releaseAuthCooldownLogLatch(id, userId)
    }
    let findUser = this.users.find((user) => user.id === id)
    if (!findUser) {
      findUser = {
        pending: true,
        close: () => null,
        timer: null,
        id,
        provider: msg.api.provider,
      }
      this.saveUser(findUser)
    } else if (findUser && findUser.pending) {
      findUser.timer = setTimeout(async () => {
        const findUser = this.users.find((user) => user.id === id)
        if (findUser) {
          findUser.timer = null
          this.users = this.users.filter((user) => user.id !== id)
          this.users.push(findUser)
        }
        await this.openStreamCallback(msg, uuid)
      }, 500)
      return
    }

    const find = this.subscribersMap.get(id)

    /** Does this user id exist already in opened streams */
    if (!find) {
      await this.onBeforeOpenStream(api.provider, id)
      /** User do not exist in users array */
      if (
        [
          ExchangeEnum.binance,
          ExchangeEnum.binanceUS,
          ExchangeEnum.binanceCoinm,
          ExchangeEnum.binanceUsdm,
        ].includes(api.provider)
      ) {
        const useWebsocketAPI =
          api.provider === ExchangeEnum.binance &&
          api.secret.includes('PRIVATE KEY') &&
          !api.secret.includes('RSA PRIVATE KEY')
        if (!useWebsocketAPI && api.provider === ExchangeEnum.binance) {
          // Binance spot dropped the legacy listenKey user stream: an HMAC or
          // RSA key can NEVER subscribe, so the old throw-per-attempt here was
          // pure churn — 123 accounts retrying every few minutes (~3.5k error
          // lines in 100min on 2026-08-30), every fill on them detected only
          // by the reconcile sweep, and no user-facing signal from this path.
          // Treat it exactly like a -1193/-2015 auth reject: arm the
          // escalating circuit-breaker (30min → 24h), tell the user the
          // precise fix, and let the cooldown gate absorb the re-requests. A
          // key replaced under the same account uuid bypasses the gate via
          // the credential fingerprint, so the fix takes effect immediately.
          const { cooldownMs, strikes } = this.armAuthCooldown(
            id,
            userId,
            Date.now(),
            this.credFingerprint(api),
          )
          this.publishAuthRejectNotice(
            api.provider,
            userId,
            'Binance spot realtime updates require an Ed25519 API key. Create an Ed25519 key on Binance and update this exchange connection in Gainium — until then, order fills are detected with a delay.',
            id,
            'legacyKey',
          )
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${id} ${userId} Binance spot key is legacy (HMAC/RSA) — user stream unsupported; circuit-broken for ${Math.round(
              cooldownMs / 1000,
            )}s (strike ${strikes}), user notified ${api.provider}`,
            true,
          )
        }
        /** New exchange instance */
        let client: WebsocketClient
        let startMethod: () => Promise<void> = async () => {
          let result: WebSocket | undefined
          if (
            [ExchangeEnum.binance, ExchangeEnum.binanceUS].includes(
              api.provider,
            )
          ) {
            //@ts-ignore
            result = await client.subscribeSpotUserDataStream()
          }
          if (api.provider === ExchangeEnum.binanceUsdm) {
            //@ts-ignore
            result = await client.subscribeUsdFuturesUserDataStream()
          }
          if (api.provider === ExchangeEnum.binanceCoinm) {
            //@ts-ignore
            result = await client.subscribeCoinFuturesUserDataStream()
          }
          if (!result) {
            await sleep(1000)
            throw new Error('Connection not created')
          }
        }
        let stopMethod: () => Promise<void> = async () => {
          client.closeAll(false)
          //@ts-ignore
          client.respawnUserDataStream = (...args: unknown[]) =>
            new Promise((resolve) => resolve)
        }
        api.secret = (api.secret ?? '')
          .replace(
            /-----BEGIN PRIVATE KEY----- /g,
            '-----BEGIN PRIVATE KEY-----\n',
          )
          .replace(/ -----END PRIVATE KEY-----/g, '\n-----END PRIVATE KEY-----')
        // `withLosslessOrderIds` on every Binance client below: the vendor SDK
        // parses each frame with a bare `JSON.parse`, which rounds a >2^53 order
        // id to the nearest double before any of our code sees it — 19-digit USDM
        // ids arrived with their low digits replaced by zeros, so different orders
        // shared one id. See specs/004.
        if (api.provider === ExchangeEnum.binanceUS) {
          client = new WebsocketClient(
            withLosslessOrderIds({
              api_key: api.key,
              api_secret: api.secret,
              restOptions: {
                baseUrl: 'https://api.binance.us',
              },
              wsUrl: 'wss://stream.binance.us:9443/ws',
            }),
            wsLoggerOptions,
          )
        } else {
          if (useWebsocketAPI) {
            const wsApiStream = createBinanceWsApiUserStream(
              {
                api_key: api.key,
                api_secret: api.secret,
              },
              wsLoggerOptions,
              () => {
                // The reconcile signal for a reconnect, sent only once the
                // SDK's resubscribe is accepted — see the `reconnected`
                // handler below for why it is not sent there on this path.
                this.logger(
                  `${id} user data stream resubscribed ${api.provider}`,
                )
                this.redis?.publish(
                  `userStreamInfo${id}`,
                  `Subscribed to user ${id}`,
                )
                // On this path the stream is back only once resubscribed.
                this.noteReconnectRecovered(id, api.provider)
              },
            )

            client = wsApiStream.client
            startMethod = wsApiStream.start
            stopMethod = async () => {
              //@ts-ignore
              client.respawnUserDataStream = (...args: unknown[]) =>
                new Promise((resolve) => resolve)
              // Actually close the socket, like every other provider's
              // stopMethod does. `unsubscribeUserDataStream()` only sends a
              // `userDataStream.unsubscribe` WS-API request: it leaves the
              // `mainWSAPI` connection in the SDK's WsStore with auto-reconnect
              // armed, and — because it awaits the connection — it re-opens the
              // socket if it is already down. A torn-down room therefore kept
              // reconnecting to Binance for hours with this room's
              // `reconnected` listener still attached, so `noteReconnect()`
              // counted phantom reconnects for a stream that no longer existed
              // and raised `stream_flap` (bug #433). Closing the connection IS
              // the unsubscribe here: a WS-API user data stream is bound to its
              // connection, and `close()` marks the socket CLOSING so the SDK
              // neither reconnects nor resubscribes. `stop()` also no-ops a
              // resubscribe the SDK queued before the teardown, which would
              // otherwise re-open that socket.
              wsApiStream.stop()
            }
          } else {
            client = new WebsocketClient(
              withLosslessOrderIds({
                api_key: api.key,
                api_secret: api.secret,
              }),
              wsLoggerOptions,
            )
          }
        }
        // (Legacy HMAC/RSA binance-spot keys never get here — they are
        // circuit-broken above, before a client is even constructed.)

        // Never `removeAllListeners` on this client: it is brand new, so the
        // only listeners it can have are the SDK's own, and the WS-API client's
        // `reconnected` listener is the one that resubscribes the user data
        // stream after a reconnect (spec 008).
        client.on('message', (data: any) => {
          if (
            [ExchangeEnum.binance, ExchangeEnum.binanceUS].includes(
              api.provider,
            )
          ) {
            this.userStreamEvent(id, convert(data) as UserDataStreamEvent)
          } else {
            this.userStreamEvent(
              id,
              convertFutures(data) as UserDataStreamEvent,
            )
          }
        }) // notification when a connection is opened
        client.on('open', (data) => {
          this.logger(
            //@ts-ignore
            `${id} connection opened open: ${data.wsKey} ${data.wsUrl} ${api.provider}`,
          )
        })
        // receive notification when a ws connection is reconnecting automatically
        client.on('reconnecting', (data) => {
          this.logger(
            `${id} ws automatically reconnecting ${data.wsKey} ${api.provider}`,
          )
          this.noteReconnectStart(id, api.provider)
        }) // receive notification that a reconnection completed successfully (e.g use REST to check for missing data)
        client.on('reconnected', (data) => {
          this.logger(`${id} ws has reconnected ${data.wsKey}  ${api.provider}`)
          // Same reconcile signal bybit/bitget publish, and for the same
          // reason: a reconnect means we may have missed an executionReport
          // while the socket was down, and only the bots can find out. Scoped
          // to this one account's room. On the WS-API path the stream is not
          // back yet at this point — the SDK resubscribes ~2s later — so that
          // path publishes from its `onResubscribed` callback instead.
          if (!useWebsocketAPI) {
            this.redis?.publish(
              `userStreamInfo${id}`,
              `Subscribed to user ${id}`,
            )
            this.noteReconnectRecovered(id, api.provider)
          }
        })
        client.on('close', (data) => {
          this.logger(`${id} ws has closed ${data.wsKey} ${api.provider}`)
        })

        // Fails the open below while it is still in flight. Set only for the
        // duration of that open; see the auth branch of the handler below.
        let rejectPendingOpen: ((err: Error) => void) | undefined
        // Recommended: receive error events (e.g. first reconnection failed)
        client.on('exception', async (data) => {
          let errorMsg = ''
          try {
            errorMsg = safeStringify(data)
          } catch {
            errorMsg = `error stringifying errorMsg ${data}`
          }
          this.logger(
            `${id} ${userId} ws saw error ${data?.wsKey} ${errorMsg} ${api.provider}`,
            true,
          )
          // Auth-rejection circuit-breaker. A rejected key/IP/permission
          // (-2015 invalid key/IP/perms, -2014 bad key format, -2008 invalid
          // key, or a raw HTTP 401) will NOT recover by reconnecting — retrying
          // every ~60s just burns Binance weight, holds the shared
          // `openStream<provider>` mutex against healthy users, and trips the
          // user-stream flap watchdog. After a small run of consecutive auth
          // errors, stop and back off instead of resubscribing.
          const wsErr: any = data ?? {}
          const authCode = Number(wsErr?.error?.code ?? wsErr?.code)
          const authMsg = String(wsErr?.error?.msg ?? wsErr?.msg ?? '')
          // Deterministic-fatal WS-API flavour: on a `mainWSAPI` connection
          // `subscribeUserDataStream()` sends an UNSIGNED
          // `userDataStream.subscribe` and relies on `session.logon` having
          // authenticated the session. When the key cannot log the session on
          // (revoked, IP de-whitelisted, or not the Ed25519 key the WS-API
          // path assumes) EVERY request comes back with this error and a
          // reconnect changes nothing. It arrives with a non-401 status and an
          // undocumented error code, so it never matched the numeric list
          // below and fell through to the generic `binanceErrors >= 2`
          // restart — stop/sleep(5s)/reopen, forever, with no backoff and no
          // give-up (bug #294: one room produced ~94% of this service's error
          // log). Match on the message and, like the Kraken branch further
          // down, break the circuit on FIRST sight instead of waiting for a
          // hits-in-window threshold.
          const isFatalAuthReject = /WebSocket session not authenticated/i.test(
            authMsg,
          )
          const isAuthReject =
            isFatalAuthReject ||
            [-2015, -2014, -2008].includes(authCode) ||
            Number(wsErr?.status) === 401
          if (isAuthReject) {
            // A subscribe Binance refuses never settles: on the WS-API path
            // the rejection arrives here ~1-2s in, while `start()` stays
            // pending until the 60s connect timeout below. That open holds the
            // `openStreambinance` lane, which every Binance spot, US, USDM and
            // COINM account shares, and the breaker needs `threshold` attempts
            // to arm. After a restart, when the in-memory cooldowns are gone,
            // the rejected keys queued ahead of the healthy ones and live
            // accounts waited ~30 minutes for their user streams. Fail the
            // pending open now, so the lane is released and the next attempt
            // (and the breaker) proceed at once. The threshold is unchanged.
            rejectPendingOpen?.(
              new Error(
                `Binance rejected the key during subscribe (${
                  isFatalAuthReject ? authMsg : `code ${authCode || 401}`
                })`,
              ),
            )
            const windowMs = Math.max(
              60_000,
              Number(process.env.USER_STREAM_AUTH_WINDOW_MS) || 10 * 60 * 1000,
            )
            const threshold =
              Number(process.env.USER_STREAM_AUTH_FAIL_THRESHOLD) || 3
            const now = Date.now()
            // A single failed subscribe can emit this more than once before
            // the teardown below lands; only the first arms the breaker.
            if (
              isFatalAuthReject &&
              (this.authCooldownUntil.get(id) ?? 0) > now
            ) {
              return
            }
            const hits = (this.binanceAuthErrors.get(id) ?? []).filter(
              (t) => now - t < windowMs,
            )
            hits.push(now)
            if (!isFatalAuthReject && hits.length < threshold) {
              this.binanceAuthErrors.set(id, hits)
              return
            }
            const { cooldownMs, strikes } = this.armAuthCooldown(
              id,
              userId,
              now,
              this.credFingerprint(api),
            )
            this.binanceAuthErrors.delete(id)
            this.binanceErrors.delete(id)
            await stopMethod()
            this.users = this.users.filter((u) => u.id !== id)
            const subs = this.subscribersMap.get(id)
            this.subscribersMap.delete(id)
            this.logger(
              `${id} ${userId} Binance key rejected (${
                isFatalAuthReject ? authMsg : `code ${authCode || 401}`
              }); circuit-broken for ${Math.round(
                cooldownMs / 1000,
              )}s (strike ${strikes}) — no reconnect, no flap alert`,
              true,
            )
            // Same user-facing notice the Kraken breaker already emits.
            this.publishAuthRejectNotice(
              api.provider,
              userId,
              isFatalAuthReject ? authMsg : `code ${authCode || 401}`,
              id,
            )
            // One delayed retry after the cooldown so a key fixed in place
            // (e.g. egress IP added to the whitelist without regenerating the
            // key) self-heals without a bot restart. If it's still rejected,
            // this handler simply re-arms the cooldown, one step longer.
            this.scheduleAuthSelfHeal(id, subs, msg, uuid, cooldownMs)
            return
          }
          this.binanceErrors.set(id, (this.binanceErrors.get(id) ?? 0) + 1)
          if ((this.binanceErrors.get(id) ?? 0) >= 2) {
            await stopMethod()
            this.users = this.users.filter((u) => u.id !== id)
            await sleep(5000)

            const get = this.subscribersMap.get(id)
            this.subscribersMap.delete(id)
            if (get) {
              ;[...Array(get)].forEach(() => this.openStreamCallback(msg, uuid))
            }

            this.binanceErrors.delete(id)
            this.logger(`restart connection ${data.wsKey} ${api.provider}`)
          }
        })
        /** Open stream and set callback  */
        let opened = false
        try {
          let connectTimer: NodeJS.Timeout | undefined
          const started = startMethod()
          // The race's loser can still settle later — a subscribe that fails
          // after the connect timeout already won would otherwise surface as
          // an unhandled rejection. The race still sees the real rejection.
          started.catch(() => null)
          const venueRejected = new Promise<void>((_, reject) => {
            rejectPendingOpen = reject
          })
          venueRejected.catch(() => null)
          await Promise.race([
            started,
            venueRejected,
            new Promise<void>((_, reject) => {
              connectTimer = setTimeout(() => {
                this.logger(
                  `Binance connection timeout ${id} ${userId} ${api.provider}`,
                  true,
                )
                reject(new Error(`Binance connection timeout ${api.provider}`))
              }, 60 * 1000)
            }),
          ]).finally(() => {
            if (connectTimer) clearTimeout(connectTimer)
            rejectPendingOpen = undefined
          })
          opened = true

          /** Save user id and close function in users array */
          findUser = { ...findUser, close: stopMethod }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created (${msg.api.provider}) ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          // The client was created and this room's listeners are attached, but
          // the subscribe never completed, so the room is not registered in
          // `users`/`subscribersMap` and the next request builds a *new*
          // client. Close this one, or it stays in the SDK's WsStore
          // auto-reconnecting forever and keeps firing this room's
          // `reconnected` handler → `noteReconnect()` → `stream_flap` alerts
          // for a room with no stream (bug #433: a Binance key rejected with
          // -2015 leaked one such client per failed attempt). Guarded on
          // `opened` so a throw from the post-open bookkeeping can never close
          // a stream that is already registered and serving the room.
          if (!opened) {
            await stopMethod().catch(() => null)
          }
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${id} ${userId} ${(err as Error).message || safeStringify(err)} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [
          ExchangeEnum.kucoin,
          ExchangeEnum.kucoinLinear,
          ExchangeEnum.kucoinInverse,
        ].includes(api.provider)
      ) {
        if (
          (api.provider === ExchangeEnum.kucoinInverse &&
            !this.kucoinSymbols.coinm.length) ||
          (api.provider === ExchangeEnum.kucoinLinear &&
            !this.kucoinSymbols.usdm.length)
        ) {
          this.kucoinSymbols = await getKucoinSymbolsByMarket()
        }
        /** New exchange instance */
        const client = new KucoinApi({
          key: api.key,
          secret: api.secret,
          passphrase: api.passphrase,
        })
        /** Open stream and set callback  */
        try {
          const handleError = async (msgKucoin: string) => {
            this.logger(`Kucoin error: ${msgKucoin} | ${id}`, true)
            if (
              msgKucoin.indexOf('Kucoin WS closed') !== -1 ||
              msgKucoin.indexOf('Ping error') !== -1
            ) {
              this.kucoinErrors.set(id, (this.kucoinErrors.get(id) ?? 0) + 1)
              if ((this.kucoinErrors.get(id) ?? 0) >= 10) {
                this.logger(
                  `${this.kucoinErrors.get(id) ?? 0} kucoin errors  ${id}`,
                  true,
                )

                const user = this.users.find((u) => u.id === id)
                if (user?.close) {
                  user.close()
                  client.onError = false
                }
                this.users = this.users.filter((u) => u.id !== id)
                await sleep(5000)

                const get = this.subscribersMap.get(id)
                this.subscribersMap.delete(id)
                if (get) {
                  ;[...Array(get)].forEach(() =>
                    this.openStreamCallback(msg, uuid),
                  )
                }

                this.kucoinErrors.delete(id)
                this.logger(`Restart due to Kucoin error ${id}`, true)
                this.noteForcedRestart(id, api.provider)
              }
            }
          }
          const futures = [
            ExchangeEnum.kucoinInverse,
            ExchangeEnum.kucoinLinear,
          ].includes(api.provider)
          // The order topics carry no fee; a MARKET order's FILLED report
          // waits (bounded, one lookup per order) for the REST record's fee
          // (utils/kucoinFeeSettle). Unresolved = reported without a fee.
          // `sendRequest` is the client's own signer; the lib exposes no
          // futures `/fills` method.
          const kucoinRest = client as unknown as {
            sendRequest: (
              endpoint: string,
              method: 'GET',
              params: Record<string, string>,
              type: 'private',
              futures?: boolean,
            ) => Promise<{ status: string; data: unknown }>
          }
          const settleKucoinFee = createKucoinFeeSettler({
            futures,
            getSpotOrder: async (orderId) => {
              const res = await client.getOrderById({ id: orderId })
              return res?.status === 'OK' ? res.data : null
            },
            getFuturesFills: async (orderId) => {
              const res = await kucoinRest.sendRequest(
                '/api/v1/fills',
                'GET',
                { orderId },
                'private',
                true,
              )
              return res?.status === 'OK'
                ? (res.data as { totalNum?: number; items?: [] })
                : null
            },
            log: (m) => this.logger(`${id} ${userId} ${m} ${api.provider}`),
          })
          const emitKucoinOrder = (
            report: Parameters<typeof this.userStreamEvent>[1] & {
              orderStatus?: string
              orderType?: string
              orderId?: string
              totalTradeQuantity?: string
            },
          ) => {
            if (
              report.orderStatus === 'FILLED' &&
              report.orderType === 'MARKET' &&
              report.orderId &&
              report.orderId !== '-1'
            ) {
              settleKucoinFee(
                report.orderId,
                Number(report.totalTradeQuantity),
              ).then((fee) => this.userStreamEvent(id, { ...report, ...fee }))
              return
            }
            this.userStreamEvent(id, report)
          }
          const closeOrder = futures
            ? await client.ws().futuresOrder((streamMsg) => {
                const symbols =
                  api.provider === ExchangeEnum.kucoinInverse
                    ? this.kucoinSymbols.coinm.map((s) => s.symbol)
                    : this.kucoinSymbols.usdm.map((s) => s.symbol)
                const symbol = convertSymbol(streamMsg.symbol)
                if (symbols.includes(symbol)) {
                  emitKucoinOrder({
                    ...streamMsg,
                    creationTime: streamMsg.eventTime || +new Date(),
                    newClientOrderId: streamMsg.newClientOrderId || '',
                    orderStatus: streamMsg.orderStatus as OrderStatus_LT,
                    orderType: streamMsg.orderType as FuturesOrderType_LT,
                    originalClientOrderId:
                      streamMsg.originalClientOrderId || null,
                    quantity: streamMsg.quantity || '0',
                    side: streamMsg.side as OrderSide_LT,
                    symbol,
                    uniqueMessageId: `${streamMsg.eventTime}${streamMsg.eventType}${streamMsg.orderStatus}${streamMsg.newClientOrderId}${streamMsg.price}${streamMsg.quantity}`,
                  })
                }
              }, handleError)
            : await client.ws().order((streamMsg) => {
                emitKucoinOrder({
                  ...streamMsg,
                  creationTime: streamMsg.eventTime || +new Date(),
                  newClientOrderId: streamMsg.newClientOrderId || '',
                  orderStatus: streamMsg.orderStatus as OrderStatus_LT,
                  orderType: streamMsg.orderType as FuturesOrderType_LT,
                  originalClientOrderId:
                    streamMsg.originalClientOrderId || null,
                  quantity: streamMsg.quantity || '0',
                  side: streamMsg.side as OrderSide_LT,
                  uniqueMessageId: `${streamMsg.eventTime}${streamMsg.eventType}${streamMsg.orderStatus}${streamMsg.newClientOrderId}${streamMsg.price}${streamMsg.quantity}`,
                })
              }, handleError)
          await sleep(200)
          const closeBalance = futures
            ? await client.ws().futuresBalance((streamMsg) => {
                const assets =
                  api.provider === ExchangeEnum.kucoinInverse
                    ? this.kucoinSymbols.coinm.map((s) => s.asset)
                    : this.kucoinSymbols.usdm.map((s) => s.asset)
                const balances = streamMsg.balances
                  .map((b) => ({ ...b, asset: convertSymbol(b.asset) }))
                  .filter((b) => assets.includes(b.asset))
                if (!balances.length) {
                  return
                }
                this.userStreamEvent(id, {
                  ...streamMsg,
                  balances: balances,
                  uniqueMessageId: `${streamMsg.eventType}${streamMsg.eventTime}${streamMsg.lastAccountUpdate}${streamMsg.balances[0]?.asset}${streamMsg.balances[0]?.free}${streamMsg.balances[0]?.locked}`,
                })
              }, handleError)
            : await client.ws().balance((streamMsg) => {
                this.userStreamEvent(id, {
                  ...streamMsg,
                  uniqueMessageId: `${streamMsg.eventType}${streamMsg.eventTime}${streamMsg.lastAccountUpdate}${streamMsg.balances[0]?.asset}${streamMsg.balances[0]?.free}${streamMsg.balances[0]?.locked}`,
                })
              }, handleError)
          const symbols =
            api.provider === ExchangeEnum.kucoinInverse
              ? this.kucoinSymbols.coinm.map((s) => s.symbol)
              : this.kucoinSymbols.usdm.map((s) => s.symbol)
          await sleep(200)
          const closePositions = futures
            ? await client.ws().futuresPositions(
                symbols.map((s) => convertSymbolToKucoin(s)),
                (streamMsg) => {
                  const symbol = convertSymbol(streamMsg.symbol)
                  if (symbols.includes(symbol)) {
                    const order: ExecutionReport = {
                      creationTime: streamMsg.currentTimestamp,
                      eventTime: streamMsg.currentTimestamp,
                      eventType: 'executionReport',
                      newClientOrderId: `${+new Date()}${symbol}${Math.random()}`,
                      orderId: '-1',
                      orderStatus: 'FILLED',
                      orderTime: streamMsg.currentTimestamp,
                      orderType: 'MARKET',
                      originalClientOrderId: `${+new Date()}${symbol}${Math.random()}`,
                      price: `${streamMsg.markPrice}`,
                      quantity: `${streamMsg.currentCost}`,
                      side: streamMsg.currentCost > 0 ? 'SELL' : 'BUY',
                      symbol,
                      totalQuoteTradeQuantity: `${streamMsg.currentCost}`,
                      totalTradeQuantity: `${streamMsg.currentCost}`,
                      liquidation: true,
                    }
                    logger.info(`${api.provider}|${JSON.stringify(streamMsg)}`)
                    this.userStreamEvent(id, {
                      ...order,
                      uniqueMessageId: `${api.provider}|${JSON.stringify(
                        order,
                      )}`,
                    })
                  }
                },
              )
            : () => void null
          const close = () => {
            closeOrder().then(closeBalance).then(closePositions)
          }
          /** Save user id and close function in users array */
          findUser = { ...findUser, close }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created (${msg.api.provider}) ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${id} ${userId} ${(err as Error).message} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [
          ExchangeEnum.bybit,
          ExchangeEnum.bybitCoinm,
          ExchangeEnum.bybitUsdm,
        ].includes(api.provider)
      ) {
        /** Open stream and set callback  */
        try {
          const wsUrl =
            bybitHostMap[api.bybitHost || BybitHost.com] ||
            bybitHostMap[BybitHost.com]
          const baseUrl =
            bybitHostAPIMap[api.bybitHost || BybitHost.com] ||
            bybitHostAPIMap[BybitHost.com]
          /** New exchange instance */
          const client = new BybitClient(
            {
              market: 'v5',
              key: api.key,
              secret: api.secret,
              testnet: api.environment === 'sandbox',
              sleepTimeout: 650,
              pongTimeout: 20000,
              pingInterval: 20000,
              reconnectTimeout: 2000,
              wsUrl,
            },
            {
              trace: () => null,
              info: (...msg) => {
                if (msg[0] === 'Websocket reconnected') {
                  this.redis?.publish(
                    `userStreamInfo${id}`,
                    `Subscribed to user ${id}`,
                  )
                }
                this.logger(
                  `${id} ${userId} bybit info log ${JSON.stringify({
                    msg: msg?.[0],
                  })} ${api.provider}`,
                )
              },
              error: (...msg) =>
                this.logger(
                  `${id} ${userId} bybit error log ${JSON.stringify({
                    msg: msg?.[0],
                  })} ${api.provider}`,
                ),
            },
          )
          const type = await new RestClientV5({
            key: api.key,
            secret: api.secret,
            baseUrl,
          })
            .getAccountInfo()
            .then((r) => {
              const account = r?.result?.unifiedMarginStatus
              if (typeof account === 'undefined') {
                try {
                  console.error(
                    'Bybit getAccountInfo undefined',
                    JSON.stringify(r),
                    api.provider,
                    baseUrl,
                    wsUrl,
                    userId,
                    id,
                  )
                } catch {
                  try {
                    console.error(
                      'Bybit getAccountInfo undefined, and error stringifying response',
                      r,
                      api.provider,
                      baseUrl,
                      wsUrl,
                      userId,
                      id,
                    )
                  } catch {
                    console.error(
                      'Bybit getAccountInfo undefined, and error stringifying response',
                      api.provider,
                      baseUrl,
                      wsUrl,
                      userId,
                      id,
                    )
                  }
                }
              }
              if (
                r.retMsg === 'API key is invalid.' ||
                r.retMsg === 'Your api key has expired.' ||
                r.retMsg.includes('Error sign')
              ) {
                // The account is identified by `id`/`userId`; the key and
                // secret were interpolated here verbatim and this message is
                // logged, which put a live bybit credential pair in the pm2
                // error log every time a key was rejected. `safeStringify`
                // cannot help — nothing is serialized, the secret is spliced
                // straight into the string. The `Request not authorized`
                // prefix is load-bearing: the `.catch` below and the WS
                // exception handler both match on it.
                throw new Error(
                  `Request not authorized ${id} ${userId} ${api.provider} ${baseUrl} ${wsUrl}`,
                )
              }
              return account
            })
            .catch((e) => {
              if (e?.message?.includes('Request not authorized')) {
                throw e
              }
              return (this.logger(`Error gettings account type ${e}`, true), 0)
            })
          this.logger(
            `${id} ${userId} bybit getting account type ${type} ${api.provider}`,
          )
          const category =
            api.provider === ExchangeEnum.bybit
              ? 'spot'
              : api.provider === ExchangeEnum.bybitCoinm
                ? 'inverse'
                : 'linear'
          client.subscribeV5(['wallet', 'order'], category, true)
          client.on('update', (msg) => {
            if (msg.topic === 'order') {
              const orders = this.prepareBybitOrderMsg(msg, category)
              orders.forEach((o) => this.userStreamEvent(id, o))
            }
            if (msg.topic === 'wallet') {
              const convertedMessage = this.prepareBybitOutboundAccountInfo(
                msg,
                category,
                type >= 5,
              )
              if (convertedMessage) {
                this.userStreamEvent(id, convertedMessage)
              }
            }
          })
          client.on('reconnect', () => {
            this.noteReconnectStart(id, api.provider)
          })
          client.on('reconnected', () => {
            this.redis?.publish(
              `userStreamInfo${id}`,
              `Subscribed to user ${id}`,
            )
            this.noteReconnectRecovered(id, api.provider)
          })
          const close = () => {
            this.closeBybitConnection(client)
          }
          client.on('exception', async (error: Error | string) => {
            const message = typeof error !== 'string' ? error.message : error
            let m = `${message}`
            try {
              m = message ?? safeStringify(error)
              this.logger(
                `${id} ${userId} bybit error ${m} ${api.provider} ${api.bybitHost} ${wsUrl}`,
                true,
              )
            } catch {
              m = message ?? error
              this.logger(
                `${id} ${userId} bybit error ${m} ${api.provider} ${api.bybitHost} ${wsUrl}`,
                true,
              )
            }
            const apiError = m.indexOf('Request not authorized') !== -1
            const getById =
              this.bybitErrors.get(id) ?? new Map<string, number>()
            getById.set(message, (getById.get(message) ?? 0) + 1)
            this.bybitErrors.set(id, getById)
            if ((getById.get(id) ?? 0) >= 10 || apiError) {
              close()
              const user = this.users.find((u) => u.id === id)
              if (user?.close) {
                user.close()
              }
              this.users = this.users.filter((u) => u.id !== id)
              await sleep(30000)

              const get = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              if (get && !apiError) {
                ;[...Array(get)].forEach(() =>
                  this.openStreamCallback(msg, uuid),
                )
              }

              this.bybitErrors.delete(id)
              if (!apiError) {
                this.logger(`restart connection ${id} ${api.provider}`)
              } else {
                this.logger(
                  `catch api keys error, will close connection ${id} ${api.provider}`,
                )
              }
            }
          })
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              this.logger(
                `Bybit connection timeout ${id} ${api.provider}`,
                true,
              )
              reject()
            }, 60 * 1000)
            client.once('open', () => {
              clearTimeout(timer)
              resolve()
            })
            client.once('error', () => {
              clearTimeout(timer)
              reject(`Bybit connection timeout ${id} ${api.provider}`)
            })
          })

          /** Save user id and close function in users array */
          findUser = { ...findUser, close }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          /** Catch error, emit error to socket */

          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${(err as Error)?.message ?? err} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [
          ExchangeEnum.okx,
          ExchangeEnum.okxInverse,
          ExchangeEnum.okxLinear,
        ].includes(api.provider)
      ) {
        /** Open stream and set callback  */
        try {
          /** New exchange instance */
          const client = new OKXClient(
            {
              accounts: [
                {
                  apiKey: api.key,
                  apiSecret: api.secret,
                  apiPass: api.passphrase ?? '',
                },
              ],
              market: this.OKXEnv,
              wsUrl:
                api.okxSource === OKXSource.my
                  ? OKX_EEA_PRIVATE_WS_URL
                  : api.okxSource === OKXSource.app
                    ? OKX_US_PRIVATE_WS_URL
                    : undefined,
            },
            {
              silly: () => null,
              debug: () => null,
              notice: () => null,
              info: () => null,
              warning: () => null,
              error: () => null,
            },
          )
          const instTypes = okxOrderInstTypes(api.provider)
          const subscriptions = [
            {
              channel: 'account',
              extraParams: `
                {
                "updateInterval": "0"
                }
                `,
            },
            ...instTypes.map((instType) => ({ channel: 'orders', instType })),
          ]
          //@ts-ignore
          client.subscribe(subscriptions)
          client.on('update', (msg) => {
            if (msg.arg.channel === 'account') {
              const convertedMessage = this.prepareOkxOutboundAccountInfo(
                msg?.data[0],
              )
              if (convertedMessage) {
                this.userStreamEvent(id, convertedMessage)
              }
            }
            //@ts-ignore
            if (
              msg.arg.channel === 'orders' &&
              //@ts-ignore
              instTypes.includes(msg.arg.instType)
            ) {
              const orders = this.prepareOkxOrderMsg(msg.data, instTypes)
              orders.forEach((o) => this.userStreamEvent(id, o))
            }
          })
          const stopErrors = [
            '50100',
            '50101',
            '50103',
            '50104',
            '50105',
            '50106',
            '50107',
            '50108',
            '50109',
            '50110',
            '50111',
            '50112',
            '50113',
            '50114',
            '50115',
            '50118',
            '50119',
            '50120',
            '50121',
            '60024',
            '60032',
          ]
          const close = () => {
            //@ts-ignore
            client.unsubscribe(subscriptions)
          }
          client.on(
            'error',
            async (
              error:
                | {
                    event: 'error'
                    msg: string
                    code: string
                    connId: string
                    wsKey: string
                  }
                | string,
            ) => {
              const message = typeof error !== 'string' ? error.msg : error
              try {
                this.logger(
                  `${id} ${userId} okx error ${
                    message ?? safeStringify(error)
                  } ${api.provider}`,
                  true,
                )
              } catch {
                this.logger(
                  `${id} ${userId} okx error ${message ?? error} ${
                    api.provider
                  }`,
                  true,
                )
              }
              if (
                stopErrors.includes(
                  typeof error !== 'string' ? (error.code ?? '') : '',
                ) ||
                `${message || error}` === 'Invalid apiKey'
              ) {
                client.closeAll(false)
                this.users = this.users.filter((u) => u.id !== id)
                return
              }
              const getById =
                this.okxErrors.get(id) ?? new Map<string, number>()
              getById.set(message, (getById.get(message) ?? 0) + 1)
              this.okxErrors.set(id, getById)

              if ((getById.get(id) ?? 0) >= 10) {
                client.closeAll(false)
                const user = this.users.find((u) => u.id === id)
                if (user?.close) {
                  user.close()
                }
                await sleep(10000)

                const get = this.subscribersMap.get(id)
                this.subscribersMap.delete(id)
                if (get) {
                  ;[...Array(get)].forEach(() =>
                    this.openStreamCallback(msg, uuid),
                  )
                }

                this.okxErrors.delete(id)
                this.logger(`restart connection ${id} ${api.provider}`)
                this.noteForcedRestart(id, api.provider)
              }
            },
          )

          /** Save user id and close function in users array */
          findUser = { ...findUser, close }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(`${(err as Error).message} ${api.provider}`, true)
        }
      }
      if (api.provider === ExchangeEnum.coinbase) {
        /** New exchange instance */
        const client = new Coinbase(
          api.keysType === CoinbaseKeysType.cloud
            ? { cloudApiKeyName: api.key, cloudApiSecret: api.secret }
            : {
                apiKey: api.key,
                apiSecret: api.secret,
              },
        )
        /** Open stream and set callback  */
        try {
          const stopErrors = ['authentication failure']
          client.ws.on(WebSocketEvent.ON_OPEN, () => {
            client.ws.subscribe({ channel: WebSocketChannelName.USER })
          })
          client.ws.on(WebSocketEvent.ON_USER_UPDATE, (_msg) => {
            this.prepareCoinbaseOrderMsg(_msg).forEach((m) =>
              this.userStreamEvent(id, m),
            )
          })
          const close = () => {
            try {
              client.ws.unsubscribe({
                channel: WebSocketChannelName.USER,
              })
              client.ws.disconnect()
            } catch (error) {
              logger.error('Error during disconnect:', error)
            }
          }
          client.ws.on(WebSocketEvent.ON_ERROR, async (_msg) => {
            const message = `${_msg.message}`
            this.logger(
              `${id} ${userId} coinbase error ${message} ${api.provider}`,
              true,
            )
            if (stopErrors.includes(_msg.message)) {
              close()
              this.users = this.users.filter((u) => u.id !== id)
              return
            }

            const getById =
              this.coinbaseErrors.get(id) ?? new Map<string, number>()
            getById.set(message, (getById.get(message) ?? 0) + 1)
            this.coinbaseErrors.set(id, getById)

            if ((getById.get(id) ?? 0) >= 10) {
              const user = this.users.find((u) => u.id === id)
              if (user?.close) {
                user.close()
              }
              this.users = this.users.filter((u) => u.id !== id)
              await sleep(10000)

              const get = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              if (get) {
                ;[...Array(get)].forEach(() =>
                  this.openStreamCallback(msg, uuid),
                )
              }

              this.coinbaseErrors.delete(id)
              this.logger(`restart connection ${id} ${api.provider}`)
              this.noteForcedRestart(id, api.provider)
            }
          })

          client.ws.on(WebSocketEvent.ON_MESSAGE_ERROR, async (_msg) => {
            const message = `${_msg.message}: ${_msg.reason}`
            this.logger(
              `${id} ${userId} coinbase message error ${message} ${api.provider}`,
              true,
            )
            if (stopErrors.includes(_msg.message)) {
              close()
              this.users = this.users.filter((u) => u.id !== id)
              return
            }

            const getById =
              this.coinbaseErrors.get(id) ?? new Map<string, number>()
            getById.set(message, (getById.get(message) ?? 0) + 1)
            this.coinbaseErrors.set(id, getById)

            if ((getById.get(id) ?? 0) >= 10) {
              const user = this.users.find((u) => u.id === id)
              if (user?.close) {
                user.close()
              }
              this.users = this.users.filter((u) => u.id !== id)
              await sleep(10000)

              const get = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              if (get) {
                ;[...Array(get)].forEach(() =>
                  this.openStreamCallback(msg, uuid),
                )
              }

              this.coinbaseErrors.delete(id)
              this.logger(`restart connection ${id} ${api.provider}`)
              this.noteForcedRestart(id, api.provider)
            }
          })
          client.ws.connect()

          /** Save user id and close function in users array */
          findUser = { ...findUser, close }
          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created (${msg.api.provider}) ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${id} ${userId} ${(err as Error).message} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [
          ExchangeEnum.bitget,
          ExchangeEnum.bitgetCoinm,
          ExchangeEnum.bitgetUsdm,
        ].includes(api.provider)
      ) {
        /** Open stream and set callback  */
        try {
          // A Unified Trading Account publishes its orders and balances only
          // on the v3 private socket; the v2 channels stay silent for it.
          const accountMode = await this.bitgetAccountMode(api)
          const credentials = {
            apiKey: api.key,
            apiPass: api.passphrase,
            apiSecret: api.secret,
          }
          const bitgetLogger = {
            silly: () => null,
            // Unlike the `msg?.[0]` adapters below, these two serialize every
            // argument — including the `{ wsMessage, wsKey, exception }`
            // context the SDK passes on a send failure. Bitget does not call
            // these levels today, but the shape is the one that leaks, so
            // redact rather than rely on that staying true across a bump.
            debug: (...msg: unknown[]) =>
              this.logger(
                `${id} ${userId} bitget debug log ${safeStringify({
                  msg,
                })} ${api.provider}`,
              ),
            notice: (...msg: unknown[]) =>
              this.logger(
                `${id} ${userId} bitget notice log ${safeStringify({
                  msg,
                })} ${api.provider}`,
              ),
            info: (...msg: unknown[]) => {
              if (msg[0] === 'Websocket reconnected') {
                this.redis?.publish(
                  `userStreamInfo${id}`,
                  `Subscribed to user ${id}`,
                )
              }
              this.logger(
                `${id} ${userId} bitget info log ${JSON.stringify({
                  msg: msg?.[0],
                })} ${api.provider}`,
              )
            },
            warning: (...msg: unknown[]) =>
              this.logger(
                `${id} ${userId} bitget warning log ${JSON.stringify({
                  msg: msg?.[0],
                })} ${api.provider}`,
              ),
            error: (...msg: unknown[]) =>
              this.logger(
                `${id} ${userId} bitget error log ${JSON.stringify({
                  msg: msg?.[0],
                })} ${api.provider}`,
              ),
          }
          const client: BitgetClient | BitgetUtaClient =
            accountMode === 'uta'
              ? new BitgetUtaClient(credentials, bitgetLogger)
              : new BitgetClient(credentials, bitgetLogger)
          // Both are the same emitter underneath; the lifecycle handlers
          // below only need `on`/`once`.
          const events = client as unknown as EventEmitter
          const categories: BitgetInstTypeV2[] =
            api.provider === ExchangeEnum.bitget
              ? ['SPOT']
              : api.provider === ExchangeEnum.bitgetUsdm
                ? ['USDT-FUTURES', 'USDC-FUTURES']
                : ['COIN-FUTURES']
          if (client instanceof BitgetUtaClient) {
            this.logger(
              `${id} ${userId} Bitget Unified Trading Account, using the v3 private stream ${api.provider}`,
            )
            // Coins the account is known to hold, to tell a partial push; the
            // first push after a (re)subscribe carries the whole wallet.
            const heldCoins = new Set<string>()
            events.on('reconnect', () => heldCoins.clear())
            client.subscribeTopic('order')
            await sleep(100)
            client.subscribeTopic('account')
            events.on(
              'update',
              (msg: {
                action?: string
                arg?: { topic?: string }
                data: unknown[]
                ts: number
              }) => {
                if (msg.action !== 'snapshot' && msg.action !== 'update') {
                  return
                }
                if (msg.arg?.topic === 'order') {
                  this.prepareBitgetUtaOrderMsg(
                    msg.data as BitgetUtaOrder[],
                    api.provider,
                  ).forEach((o) => this.userStreamEvent(id, o))
                }
                if (msg.arg?.topic === 'account') {
                  const convertedMessage =
                    this.prepareBitgetUtaOutboundAccountInfo(
                      msg.data as BitgetUtaAccount[],
                      msg.ts,
                      uuid || userId,
                      api.provider,
                      heldCoins,
                    )
                  if (convertedMessage) {
                    this.userStreamEvent(id, convertedMessage)
                  }
                }
              },
            )
          } else {
            for (const category of categories) {
              client.subscribeTopic(category, 'orders', 'default')
              await sleep(100)
              client.subscribeTopic(category, 'account', 'default')
              await sleep(100)
            }
            client.on('update', (msg) => {
              if (!categories.includes(msg.arg.instType)) {
                return
              }
              if (
                (msg.action === 'snapshot' || msg.action === 'update') &&
                msg.arg.channel === 'orders'
              ) {
                const orders = this.prepareBitgetOrderMsg(msg.data)
                orders.forEach((o) => this.userStreamEvent(id, o))
              }
              if (
                (msg.action === 'snapshot' || msg.action === 'update') &&
                msg.arg.channel === 'account'
              ) {
                const convertedMessage =
                  msg.arg.instType === 'SPOT'
                    ? this.prepareBitgetSpotOutboundAccountInfo(
                        msg.data,
                        msg.ts,
                        uuid || userId,
                      )
                    : this.prepareBitgetFuturesOutboundAccountInfo(
                        msg.data,
                        msg.ts,
                        uuid || userId,
                        msg.arg.instType,
                      )
                if (convertedMessage) {
                  this.userStreamEvent(id, convertedMessage)
                }
              }
            })
          }
          events.on('reconnect', () => {
            this.noteReconnectStart(id, api.provider)
          })
          events.on('reconnected', () => {
            this.redis?.publish(
              `userStreamInfo${id}`,
              `Subscribed to user ${id}`,
            )
            this.noteReconnectRecovered(id, api.provider)
          })
          const close = () => {
            this.closeBitgetConnection(client)
          }
          events.on('exception', async (error: Error | string) => {
            const message = typeof error !== 'string' ? error.message : error
            try {
              this.logger(
                `${id} ${userId} bitget error ${
                  message ?? safeStringify(error)
                } ${api.provider}`,
                true,
              )
            } catch {
              this.logger(
                `${id} ${userId} bitget error ${message ?? error} ${
                  api.provider
                }`,
                true,
              )
            }
            const getById =
              this.bitgetErrors.get(id) ?? new Map<string, number>()
            getById.set(message, (getById.get(message) ?? 0) + 1)
            this.bitgetErrors.set(id, getById)
            if ((getById.get(id) ?? 0) >= 10) {
              close()

              const user = this.users.find((u) => u.id === id)
              if (user?.close) {
                user.close()
              }
              this.users = this.users.filter((u) => u.id !== id)
              await sleep(30000)

              const get = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              if (get) {
                ;[...Array(get)].forEach(() =>
                  this.openStreamCallback(msg, uuid),
                )
              }

              this.bitgetErrors.delete(id)
              this.logger(`restart connection ${id} ${api.provider}`)
            }
          })
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              this.logger(
                `Bitget connection timeout ${id} ${api.provider}`,
                true,
              )
              reject()
            }, 60 * 1000)
            events.once('open', () => {
              clearTimeout(timer)
              resolve()
            })
            events.once('exception', () => {
              clearTimeout(timer)
              reject()
            })
            events.once('error', () => {
              clearTimeout(timer)
              reject()
            })
          })

          /** Save user id and close function in users array */
          findUser = { ...findUser, close }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${(err as Error)?.message ?? err} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [ExchangeEnum.hyperliquid, ExchangeEnum.hyperliquidLinear].includes(
          api.provider,
        )
      ) {
        // Hyperliquid caps simultaneous WS connections per IP at 10. Each
        // user opens its own socket, so refuse to open an 11th — otherwise
        // every user past the cap enters a reconnect storm that also burns
        // through the "30 new connections / minute" limit. Counting from
        // this.users (which already includes self via the saveUser above)
        // and excluding self. In worker mode the balancer does a stricter
        // pre-check via RPC before this point; this is the safety net for
        // legacy single-host runs and for the rare worker-side race.
        const otherHl = this.users.filter(
          (u) =>
            u.id !== id &&
            (u.provider === ExchangeEnum.hyperliquid ||
              u.provider === ExchangeEnum.hyperliquidLinear),
        )
        if (otherHl.length >= HYPERLIQUID_USER_CAP) {
          this.users = this.users.filter((u) => u.id !== id)
          this.logger(
            `Hyperliquid WS connection cap reached (${HYPERLIQUID_USER_CAP} active users). Refusing ${userId}/${id}.`,
            true,
          )
          return
        }
        /** Open stream and set callback  */
        try {
          // Track cap-rejection closes so we slow the next reconnect down.
          // Hyperliquid limits to 30 new WS connections per minute per IP;
          // when a close reason is "Cannot open more than 10 connections",
          // hammering at the lib's default cadence guarantees we exhaust
          // that 30/min budget and stay rejected indefinitely.
          let lastCapRejectAt = 0
          const hlUrl =
            process.env.HYPERLIQUIDENV === 'demo'
              ? 'wss://api.hyperliquid-testnet.xyz/ws'
              : 'wss://api.hyperliquid.xyz/ws'
          // Custom minimal client replaces @nktkas's SubscriptionClient
          // for the user-stream path. See `hyperliquidUserClient.ts` for
          // the rationale — the library's `ReconnectingWebSocket` +
          // `WebSocketAsyncRequest` layers were swallowing the
          // subscribe-ack on multi-IP workers and never resolving
          // `orderUpdates`. Protocol is small enough to handle directly.
          const hlClient = new HyperliquidUserClient({
            url: hlUrl,
            user: api.key as `0x${string}`,
            tag: id,
            pickLocalAddress: reserveHyperliquidIp,
            releaseLocalAddress: releaseHyperliquidIp,
            onOpen: ({ boundLocalAddress }) => {
              const ipTag = boundLocalAddress ? ` via=${boundLocalAddress}` : ''
              this.logger(`Hyperliquid connected ${id}${ipTag}`)
            },
            onClose: ({ reason, boundLocalAddress }) => {
              if (reason?.includes('Cannot open more than')) {
                lastCapRejectAt = Date.now()
              }
              const ipTag = boundLocalAddress ? ` via=${boundLocalAddress}` : ''
              this.logger(`Hyperliquid closed: ${reason} ${id}${ipTag}`)
            },
            onError: (err) => {
              const ip = hlClient.getBoundLocalAddress()
              const ipTag = ip ? ` via=${ip}` : ''
              const msg = err instanceof Error ? err.message : `${err}`
              this.logger(`Hyperliquid error: ${msg} ${id}${ipTag}`, true)
            },
            onOrderUpdates: async (msgs) => {
              const prepared = await this.prepareHyperliquidOrder(
                msgs as hl.OrderStatus<hl.Order>[],
                {
                  roomId: id,
                  user: api.key,
                  exchange: api.provider,
                  key: api.key,
                },
              )
              prepared.map((o) => this.userStreamEvent(id, o))
            },
            onUserFills: (data) => {
              // Buffer live fills (always) and reconnect-snapshot fills (only
              // for cloids with a PARKED order waiting on them), then wake any
              // parked order so it resolves with the real price immediately.
              ingestUserFills(
                data as { isSnapshot?: boolean; fills: hl.Fill[] },
                {
                  appendFill: (cloid, fill) => {
                    const get = hyperliquidExpirableMap.get(cloid) ?? []
                    get.push(fill)
                    hyperliquidExpirableMap.set(cloid, get)
                  },
                  isParked: (cloid) => this.hlFillParkResolver.has(cloid),
                  notifyFillArrived: (cloid) =>
                    this.hlFillParkResolver.notifyFillArrived(cloid),
                },
              )
            },
            getReconnectDelay: (attempt) => {
              const base = Math.min(2 ** attempt * 1000, 60_000)
              // If the most recent close was cap-related, force the
              // next attempt to wait ≥60s so HL has time to drain its
              // per-IP 30/min budget.
              if (Date.now() - lastCapRejectAt < 60_000) {
                return Math.max(base, 60_000)
              }
              return base
            },
          })

          await hlClient.start(15_000)

          const closeFn = async () => {
            hlClient.close()
          }

          /** Save user id and close function in users array */
          findUser = { ...findUser, close: closeFn }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await sleep(2000)
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${(err as Error)?.message ?? err} ${api.provider}`,
            true,
          )
        }
      }
      if (
        [ExchangeEnum.kraken, ExchangeEnum.krakenUsdm].includes(api.provider)
      ) {
        /** Open stream and set callback  */
        try {
          const isDemo = process.env.KRAKEN_ENV === 'demo'
          const isFutures = api.provider === ExchangeEnum.krakenUsdm
          // `BaseWSClient.parseWsError()` emits the exception as
          // `{ ...error, wsKey }`, and a `ws` ErrorEvent keeps `message` on its
          // prototype — so the payload our `exception` handler receives for a
          // venue 503 is literally `{"wsKey":"derivativesPrivateV1"}`, with the
          // status spread away. (The auth breaker is unaffected: its shapes come
          // from the `requestSubscribeTopics` monkeypatch at the top of this
          // file, which builds an own `message` property explicitly.) The status
          // survives in exactly one place — the text handed to the `error`
          // logger adapter below, which parseWsError calls immediately before
          // emitting. Stash it so the transport breaker can classify.
          let lastSdkErrorText = ''
          /** New exchange instance */
          const client = new KrakenWsClient(
            {
              apiKey: api.key,
              apiSecret: api.secret,
              ...(isFutures && isDemo && { testnet: true }),
              // Without this the SDK reconnects on its flat 500ms default,
              // forever — see `krakenReconnectTimeoutMs` (bug #534). This is
              // the floor between attempts; the breaker in the `exception`
              // handler below is what escalates once the venue is clearly down.
              reconnectTimeout: this.krakenReconnectTimeoutMs(),
            },
            {
              trace: () => null,
              // These two are the only SDK logger adapters in this file that
              // serialize *every* argument the library passes, and the Kraken
              // client is the one that reaches them with credentials: its
              // `tryWsSend()` catch logs `{ wsMessage, wsKey, exception }`
              // where `wsMessage` is the serialized private frame (WS auth
              // token), and its connect/`parseWsError` paths log the
              // `parseException` object, which carries the signed REST headers.
              // `safeStringify` strips both, including inside the serialized
              // frame; see `utils/redact.ts`.
              info: (...args) =>
                this.logger(
                  `${id} Kraken info: ${safeStringify(args)} ${api.provider}`,
                ),
              error: (...args) => {
                lastSdkErrorText = safeStringify(args)
                this.logger(
                  `${id} Kraken error: ${lastSdkErrorText} ${api.provider}`,
                  true,
                )
              },
            },
          )

          // Subscribe to appropriate topics based on market type
          const wsKey = isFutures ? 'derivativesPrivateV1' : 'spotPrivateV2'

          // ONE array, used for both the log line and the actual subscribe.
          // They used to be written out twice and had drifted: the log claimed
          // `["open_orders","balances"]` while the client subscribed to three
          // feeds including `fills`. Reading prod logs during the Claus #586
          // investigation that reads as "we never subscribed to fills", which
          // is wrong — and it is exactly the kind of log a later reader treats
          // as ground truth.
          const krakenTopics: Parameters<typeof client.subscribe>[0] = isFutures
            ? ['open_orders', 'balances', 'fills']
            : ['executions', 'balances']

          this.logger(
            `${id} Kraken subscribing to topics: ${JSON.stringify(krakenTopics)} on ${wsKey}`,
          )

          client.subscribe(krakenTopics, wsKey)

          // REST read of a completed futures order's fills, so its FILLED
          // report carries every fill and not only those the feed has
          // delivered so far (utils/krakenFillSettle). `null` on any failure:
          // the stream's own total is reported, as before.
          const restClient = isFutures
            ? new KrakenDerivativesClient({
                apiKey: api.key,
                apiSecret: api.secret,
                ...(isDemo && { testnet: true }),
              })
            : undefined
          const settleFills: KrakenFillSettler | undefined = restClient
            ? async (orderId) => {
                await sleep(KRAKEN_FILL_SETTLE_DELAY_MS)
                let timer: NodeJS.Timeout | undefined
                try {
                  const res = await Promise.race([
                    restClient.getFills(),
                    new Promise<never>((_, reject) => {
                      timer = setTimeout(
                        () => reject(new Error('timeout')),
                        KRAKEN_FILL_SETTLE_TIMEOUT_MS,
                      )
                    }),
                  ])
                  return (res.fills ?? []).filter((f) => f.order_id === orderId)
                } catch (e) {
                  this.logger(
                    `${id} ${userId} Kraken fill settle for ${orderId} failed, reporting the stream total: ${
                      e instanceof Error ? e.message : safeStringify(e)
                    } ${api.provider}`,
                  )
                  return null
                } finally {
                  clearTimeout(timer)
                }
              }
            : undefined

          client.on('message', async (msg: any) => {
            const ref = isFutures ? msg.feed : msg.channel
            if (ref.endsWith('_snapshot')) {
              return
            }

            if (
              ref === 'executions' ||
              ref === 'open_orders' ||
              ref === 'fills'
            ) {
              // Handle order updates
              const orders = await this.prepareKrakenOrderMsg(
                msg,
                ref,
                api.provider as ExchangeEnum.kraken | ExchangeEnum.krakenUsdm,
                settleFills,
                id,
              )
              orders.forEach((order) => this.userStreamEvent(id, order))
            }

            // Handle balance updates
            if (ref === 'balances') {
              const balance = await this.prepareKrakenBalanceMsg(
                msg,
                Date.now(),
                id,
                api.provider as ExchangeEnum.kraken | ExchangeEnum.krakenUsdm,
              )
              if (balance) {
                // Filter out updates where only values changed (due to price movements)
                // Only emit if actual quantities changed
                const lastBalances = this.krakenLastBalances.get(id) || 0
                let hasChanges = false

                if (Date.now() - lastBalances > 20 * 1000) {
                  hasChanges = true
                }

                if (hasChanges) {
                  // Update stored balances
                  const newBalances = new Map<
                    string,
                    { free: string; locked?: string }
                  >()
                  balance.balances.forEach((b) => {
                    newBalances.set(b.asset, { free: b.free, locked: b.locked })
                  })
                  this.krakenLastBalances.set(id, Date.now())

                  this.userStreamEvent(id, balance)
                }
              }
            }
          })

          // Futures only: the private socket must authenticate (challenge)
          // before it can subscribe, and an open socket that never does is
          // indistinguishable from a quiet account — see
          // `clearStaleKrakenAuth`. If no `authenticated` follows an open
          // within the window, rebuild the client rather than trust the SDK.
          let authWatchdog: NodeJS.Timeout | undefined
          const clearAuthWatchdog = () => {
            if (authWatchdog) {
              clearTimeout(authWatchdog)
              authWatchdog = undefined
            }
          }
          const armAuthWatchdog = () => {
            if (!isFutures) {
              return
            }
            clearAuthWatchdog()
            authWatchdog = setTimeout(() => {
              authWatchdog = undefined
              // A breaker already owns this room and has its own retry.
              if ((this.authCooldownUntil.get(id) ?? 0) > Date.now()) {
                return
              }
              this.logger(
                `${id} ${userId} Kraken ws open ${Math.round(
                  KRAKEN_AUTH_WATCHDOG_MS / 1000,
                )}s without authenticating; rebuilding the client ${api.provider}`,
                true,
              )
              try {
                close()
              } catch {
                /* closing a half-open client must never throw */
              }
              this.users = this.users.filter((u) => u.id !== id)
              const subs = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              this.scheduleAuthSelfHeal(id, subs, msg, uuid, 1000)
            }, KRAKEN_AUTH_WATCHDOG_MS)
          }

          client.on('open', () => {
            // Reaching an open socket ends the transport-failure run: whatever
            // the venue was doing, it is answering upgrades again.
            this.transportFailures.delete(id)
            lastSdkErrorText = ''
            this.logger(`${id} Kraken ws connection opened ${api.provider}`)
            armAuthWatchdog()
          })

          client.on('authenticated', () => {
            // A fully-authenticated stream also ends the strike run, so the
            // next outage starts again at the base cooldown rather than
            // inheriting a minute-long backoff earned during the last one.
            this.transportFailures.delete(id)
            this.transportStrikes.delete(id)
            clearAuthWatchdog()
            this.logger(`${id} Kraken ws authenticated ${api.provider}`)
          })

          // Per-feed subscribe acknowledgements. The SDK sends ONE subscribe
          // frame per topic (`getMaxTopicsPerSubscribeEvent()` returns 1), so
          // Kraken answers each of the three futures feeds separately — but
          // the venue's failure answer is a bare
          // `{event:'alert', message:'Failed to subscribe to authenticated
          // feed'}` with NO feed name, and the `exception` handler below tears
          // the whole room down on the first one. The result (Claus #586) is
          // that prod logs cannot say whether Kraken refused every private
          // feed for that key or only one of them — the distinction between
          // "this key cannot stream at all" and "we threw away a working
          // order feed". Logging the acks costs a handful of lines per
          // connection and settles it from the archived logs next time.
          client.on('response', (evt: any) => {
            const feed = evt?.feed ?? evt?.channel
            const event = evt?.event ?? evt?.method
            if (!feed || !/^(un)?subscribed?$/i.test(`${event}`)) {
              return
            }
            this.logger(`${id} Kraken ws ${event} feed=${feed} ${api.provider}`)
          })

          client.on('reconnecting', () => {
            this.noteReconnectStart(id, api.provider)
          })

          client.on('reconnected', () => {
            this.logger(`${id} Kraken ws has reconnected ${api.provider}`)
            if (clearStaleKrakenAuth(client.getWsStore(), wsKey)) {
              this.logger(
                `${id} Kraken ws dropped a stale auth-in-progress from the previous socket ${api.provider}`,
              )
            }
            armAuthWatchdog()
            // Tell this account's bots to reconcile, exactly as the bybit and
            // bitget reconnect handlers already do. Without it the ONLY thing a
            // reconnect did was bump the flap counter, and any `executions`
            // message the venue emitted while the socket was down was gone for
            // good: bots then discovered the fill on the next PROCESS restart,
            // which in practice meant the nightly one.
            //
            // That is how a Kraken ETH/EUR DCA order filled at 16:15 UTC on
            // 2026-08-28 was not booked until 07:52 the next morning — 15h38m
            // of a deal carrying twice the position the engine thought it held,
            // with its take-profit priced off the stale average. The socket had
            // reconnected at 15:53, 21 minutes before the fill.
            //
            // Scope is one account (`id` is the exchangeUUID), so this wakes a
            // handful of bots, not the fleet.
            this.redis?.publish(
              `userStreamInfo${id}`,
              `Subscribed to user ${id}`,
            )
            this.noteReconnectRecovered(id, api.provider)
          })

          const close = () => {
            clearAuthWatchdog()
            client.closeAll(true)
            client.removeAllListeners('message')
            client.removeAllListeners('open')
            client.removeAllListeners('authenticated')
            client.removeAllListeners('response')
            client.removeAllListeners('reconnected')
            client.removeAllListeners('exception')
            // Clean up stored balances
            this.krakenLastBalances.delete(id)
          }

          client.on('exception', async (error: Error | string | any) => {
            const errorMsg =
              typeof error === 'string'
                ? error
                : error?.message ||
                  error?.body?.error?.join?.(',') ||
                  safeStringify(error)
            this.logger(
              `${id} ${userId} Kraken exception ${errorMsg} ${api.provider}`,
              true,
            )
            // Auth-rejection circuit-breaker (Kraken flavour of the Binance
            // one above). See `isKrakenAuthReject` for the shapes and why the
            // transient nonce error is excluded. Unlike Binance the retries
            // are spread out over 20min-6h per account, so a hits-in-window
            // threshold would never trip — break the circuit on first sight.
            const isAuthReject = this.isKrakenAuthReject(errorMsg)
            if (!isAuthReject) {
              // Transport-failure breaker (bug #534). The SDK retries a venue
              // 503 on a flat delay indefinitely, and every room fails at once
              // during an outage — 19min of Kraken downtime cost 83k error
              // lines and ~2k upgrade attempts a minute at a venue that was
              // already rate-limiting us. Once a room has failed this many
              // times WITHOUT ever reaching an open socket, stop letting the
              // SDK drive and re-open it ourselves on a widening interval.
              if (
                !this.isKrakenTransportFailure(
                  `${errorMsg} ${lastSdkErrorText}`,
                )
              ) {
                return
              }
              const fails = (this.transportFailures.get(id) ?? 0) + 1
              this.transportFailures.set(id, fails)
              // The threshold only buys the FIRST cycle its benefit of the
              // doubt. Once a room is a known-bad transport, its post-cooldown
              // retry failing again is all the evidence needed — otherwise
              // every cooldown step re-burns a full threshold of attempts and
              // the steady state stays 4x noisier than the ladder implies.
              const threshold =
                (this.transportStrikes.get(id) ?? 0) > 0
                  ? 1
                  : KRAKEN_TRANSPORT_FAILURE_THRESHOLD
              if (
                fails < threshold ||
                (this.authCooldownUntil.get(id) ?? 0) > Date.now()
              ) {
                return
              }
              const { cooldownMs, strikes } = this.armTransportCooldown(id)
              try {
                close()
              } catch {
                /* closing a half-open client must never throw */
              }
              this.users = this.users.filter((u) => u.id !== id)
              const transportSubs = this.subscribersMap.get(id)
              this.subscribersMap.delete(id)
              this.logger(
                `${id} ${userId} Kraken transport failure (${errorMsg}) x${fails}; ` +
                  `paused for ${Math.round(cooldownMs / 1000)}s (strike ${strikes}) ` +
                  `— venue unreachable, backing off ${api.provider}`,
                true,
              )
              this.scheduleAuthSelfHeal(
                id,
                transportSubs,
                msg,
                uuid,
                cooldownMs,
              )
              return
            }
            // A futures subscribe rejects each of its 3 topics in one burst;
            // only the first one gets to arm the breaker.
            if ((this.authCooldownUntil.get(id) ?? 0) > Date.now()) {
              return
            }
            const { cooldownMs, strikes } = this.armAuthCooldown(
              id,
              userId,
              Date.now(),
              this.credFingerprint(api),
            )
            try {
              close()
            } catch {
              /* closing a half-open client must never throw */
            }
            this.users = this.users.filter((u) => u.id !== id)
            const subs = this.subscribersMap.get(id)
            this.subscribersMap.delete(id)
            this.logger(
              `${id} ${userId} Kraken auth rejected (${errorMsg}); circuit-broken for ${Math.round(
                cooldownMs / 1000,
              )}s (strike ${strikes}) — no reconnect, no flap alert ${api.provider}`,
              true,
            )
            this.publishAuthRejectNotice(api.provider, userId, errorMsg, id)
            // One delayed retry so a key fixed in place (e.g. the "WebSocket
            // interface" permission enabled on the same key) self-heals
            // without a bot restart. If it's still rejected, this handler
            // simply re-arms the cooldown, one step longer.
            this.scheduleAuthSelfHeal(id, subs, msg, uuid, cooldownMs)
          })

          /** Save user id and close function in users array */
          findUser = { ...findUser, close }

          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(
            `${(err as Error)?.message ?? err} ${api.provider}`,
            true,
          )
        }
      }
      if (
        api.provider === ExchangeEnum.asterUsdm ||
        api.provider === ExchangeEnum.aster
      ) {
        // Aster: Binance-shaped frames over a listenKey stream (USDⓈ-M for
        // perps, spot `executionReport`/`outboundAccountPosition` for spot),
        // but the key is created and kept alive by agent-signed v3 calls, so
        // the vendor Binance client (HMAC) cannot be used. `api.key` = main
        // wallet, `api.secret` = agent private key, `api.passphrase` = agent
        // address (optional, derived from the key when absent).
        const asterSpot = api.provider === ExchangeEnum.aster
        const stream = new AsterUserStream({
          market: asterSpot ? 'spot' : 'futures',
          creds: {
            user: api.key,
            signer: api.passphrase || undefined,
            signerKey: api.secret,
          },
        })
        const stopMethod = async () => stream.stop()
        const onAuthReject = async (reason: string, opened: boolean) => {
          // A keepalive and a reconnect can both be refused for the same
          // dead agent; only the first arms the breaker and notifies (the
          // check and the arm below run in one synchronous step).
          if ((this.authCooldownUntil.get(id) ?? 0) > Date.now()) {
            await stopMethod()
            return
          }
          const { cooldownMs, strikes } = this.armAuthCooldown(
            id,
            userId,
            Date.now(),
            this.credFingerprint(api),
          )
          await stopMethod()
          this.publishAuthRejectNotice(api.provider, userId, reason, id)
          this.logger(
            `${id} ${userId} Aster agent rejected (${reason}); circuit-broken for ${Math.round(
              cooldownMs / 1000,
            )}s (strike ${strikes}) ${api.provider}`,
            true,
          )
          if (opened) {
            this.users = this.users.filter((u) => u.id !== id)
            const subs = this.subscribersMap.get(id)
            this.subscribersMap.delete(id)
            this.scheduleAuthSelfHeal(id, subs, msg, uuid, cooldownMs)
          }
        }
        let opened = false
        stream.on('message', (data: unknown) => {
          this.userStreamEvent(
            id,
            (asterSpot
              ? convertAsterSpot(data)
              : convertFutures(data)) as UserDataStreamEvent,
          )
        })
        stream.on('open', () =>
          this.logger(`${id} connection opened ${api.provider}`),
        )
        stream.on('reconnecting', (data: { delay: number }) => {
          this.logger(
            `${id} ws reconnecting in ${data?.delay}ms ${api.provider}`,
          )
          this.noteReconnectStart(id, api.provider)
        })
        stream.on('reconnected', () => {
          this.logger(`${id} ws has reconnected ${api.provider}`)
          // A reconnect may have missed fills: ask this account's bots to
          // reconcile, as the Binance branch does.
          this.redis?.publish(`userStreamInfo${id}`, `Subscribed to user ${id}`)
          this.noteReconnectRecovered(id, api.provider)
        })
        stream.on('exception', (ex: AsterStreamException) => {
          this.logger(
            `${id} ${userId} ws saw error ${safeStringify(ex)} ${api.provider}`,
            true,
          )
          if (ex.auth && opened) {
            void onAuthReject(ex.message, true)
          }
        })
        try {
          await stream.start()
          opened = true
          findUser = { ...findUser, close: stopMethod }
          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
          await this.paceAfterOpen(api.provider)
        } catch (err) {
          await stopMethod().catch(() => null)
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          if (isAsterAuthReject(err as AsterRestError)) {
            await onAuthReject((err as Error).message, false)
            return
          }
          return this.logger(
            `${id} ${userId} ${(err as Error)?.message ?? err} ${api.provider}`,
            true,
          )
        }
      }
      if (paperExchanges.includes(api.provider)) {
        const exchange = mapPaperToReal(api.provider as PaperExchangeType)
        if (!exchange) {
          return
        }
        try {
          const cbOrder = (msg?: PaperOrderMessage) => {
            if (msg?.exchange !== exchange) {
              return
            }
            if (msg) {
              // LOCAL-ONLY missed-fill fault injector (spec §9.1). Suppress the
              // relay of FILLED-family paper events matching the configured
              // target so the fill is never booked in main-app (stuck NEW),
              // reproducing the prod user-stream drop. Everything else flows.
              if (
                this.dropFillsRemaining > 0 &&
                (msg.externalId === this.dropFillsTarget ||
                  msg.symbol === this.dropFillsTarget) &&
                (msg.status === 'FILLED' || msg.status === 'PARTIALLY_FILLED')
              ) {
                this.dropFillsRemaining -= 1
                this.logger(
                  `[FAULT-INJECTOR] dropping executionReport for ` +
                    `${msg.externalId}/${msg.symbol} (${this.dropFillsRemaining} remaining)`,
                )
                return
              }
              this.userStreamEvent(id, this.preparePaperOrderMsg(msg))
            }
          }
          const cbAccount = (msg?: PaperOutboundAccountInfo) => {
            if (!msg || !msg.balance) {
              return
            }
            if (msg) {
              this.userStreamEvent(
                id,
                this.preparePaperOutboundAccountInfo(msg),
              )
            }
          }
          const close = connectPaper(
            { key: api.key, secret: api.secret },
            cbOrder,
            cbAccount,
          )
          /** Save user id and close function in users array */
          findUser = { ...findUser, close }
          this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)

          /** Log stream created for user */
          this.logger(
            `Stream for ${userId} room ${id} was successfully created ${api.provider}`,
          )
          /** Log bot subscribed to the user */
          this.logger(
            `Was subscribed to the user ${userId} room ${id} ${api.provider}`,
          )
        } catch (err) {
          findUser = { ...findUser, pending: false }
          this.saveUser(findUser)
          return this.logger(`${(err as Error).message} ${api.provider}`, true)
        }
      }
    } else {
      this.logger(`User ${id} already exists`)
      this.subscribersMap.set(id, (this.subscribersMap.get(id) ?? 0) + 1)
    }
    findUser = { ...findUser, pending: false }
    this.saveUser(findUser)
    if (find) {
      return
    }
    this.subscribeMsgsMap.set(id, msg)
    // Seed liveness clock on (re)subscribe so a freshly-created room gets a
    // grace period before the liveness guard can consider it stale.
    this.lastEventAt.set(id, Date.now())
    this.logUserState()

    if (!this.testMode) {
      return this.redis?.publish(
        `userStreamInfo${id}`,
        `Subscribed to user ${id}`,
      )
    } else {
      console.log(`Successfully subscribed to user stream: ${id}`)
    }
  }

  /** Test connection method for CLI usage
   * @param {Object} options - Connection options
   * @param {string} options.provider - Exchange provider
   * @param {string} options.key - API key
   * @param {string} options.secret - API secret
   * @param {string} [options.passphrase] - API passphrase (for exchanges that require it)
   * @param {string} [options.environment] - Environment (live/sandbox)
   * @param {string} [options.bybitHost] - Bybit host
   * @param {string} [options.keysType] - Coinbase keys type
   * @param {string} [options.okxSource] - OKX source
   * @returns {Promise<void>}
   * @public
   */
  public async testConnection(options: {
    provider: string
    key: string
    secret: string
    passphrase?: string
    environment?: 'live' | 'sandbox'
    bybitHost?: string
    keysType?: string
    okxSource?: string
  }): Promise<void> {
    if (!this.testMode) {
      throw new Error('testConnection can only be used in test mode')
    }

    console.log(`Testing connection to ${options.provider}...`)

    const testInput: OpenStreamInput = {
      userId: 'test-user',
      api: {
        key: options.key,
        secret: options.secret,
        provider: options.provider as ExchangeEnum,
        ...(options.passphrase && { passphrase: options.passphrase }),
        ...(options.environment && { environment: options.environment }),
        ...(options.bybitHost && { bybitHost: options.bybitHost as BybitHost }),
        ...(options.keysType && {
          keysType: options.keysType as CoinbaseKeysType,
        }),
        ...(options.okxSource && { okxSource: options.okxSource as OKXSource }),
      },
    }

    try {
      await this.openStreamCallback(testInput, 'test-connection-id')
      console.log(
        '✅ Connection test successful! Stream is active and receiving data.',
      )
      console.log('Press Ctrl+C to stop the test.')

      // Keep the process running to observe stream events
      process.on('SIGINT', () => {
        console.log('\n🛑 Stopping connection test...')
        this.closeStreamCallback('test-connection-id')
        process.exit(0)
      })
    } catch (error) {
      console.error('❌ Connection test failed:', error)
      throw error
    }
  }

  @IdMute(mutex, () => 'restartStreams')
  private async restartStreams(uuid?: string) {
    let c = 0
    for (const user of this.users.filter((u) =>
      uuid ? u.id === uuid : true,
    )) {
      c++
      const count = this.subscribersMap.get(user.id) || 0
      const msg = this.subscribeMsgsMap.get(user.id)
      if (count && msg) {
        for (let i = 0; i < count; i++) {
          this.closeStreamCallback(user.id)
        }
        await sleep(250)
        for (let i = 0; i < count; i++) {
          await this.openStreamCallback(msg, uuid)
        }
        this.logger(
          `Restarted ${c}${uuid ? '' : ` of ${this.users.length} `}${user.id} ${msg.userId}`,
        )
      }
    }
  }

  private async removeAccountFromWatchlist(accountId: string) {
    await this.redis?.zRem(LAST_STREM_EVENT_TIME_KEY, accountId)
  }

  /** Close stream callback
   * Check if bot subscribed to any user
   * If not - emit and log error
   * Remove bot from subcribers
   * Check if there any other subscriber to user
   * If not - close stream
   * @param {Socket} socket socket instance
   * @returns {void}
   * @private
   */
  private closeStreamCallback(uuid?: string) {
    if (uuid) {
      const find = this.subscribersMap.get(uuid)
      if (!find) {
        // A circuit-broken room is exactly this state: the breaker already
        // deleted its subscriber count and user entry, so an unsubscribe for
        // it lands here. It still owns a pending self-heal retry and its
        // subscribe payload — drop both, or a connection the user removed
        // gets a stream reopened for it after the cooldown, forever.
        this.forgetSubscription(uuid)
        this.removeAccountFromWatchlist(uuid)
        return this.logger(`${uuid} has no subscribers`, true)
      }
      const left = find - 1
      this.subscribersMap.set(uuid, left)
      if (!left) {
        // Last subscriber gone: this room is being torn down, so nothing
        // should be able to reopen it on its own afterwards.
        this.forgetSubscription(uuid)
        const user = this.users.find((us) => us.id === uuid)
        /** Is user found */
        if (user) {
          /** Disconnect from user Binance stream */
          try {
            user.close()
          } catch (err) {
            this.removeAccountFromWatchlist(uuid)
            /** Catch error and emit to bot */
            return this.logger(err, true)
          }
          /** Remove user id from users array */
          this.users = this.users.filter((user) => user.id !== uuid)
          /** Log bot unsubscribed from user */
          this.logger(`${uuid} unsubscribed event`)
          /** Log user stream closed */
          this.logger(`User ${uuid} stream was closed`)
          this.onAfterCloseStream(uuid)
        } else {
          this.removeAccountFromWatchlist(uuid)
          return this.logger(`User ${uuid} not found`, true)
        }
      } else {
        this.logger(`${uuid} unsubscribed event`)
      }
      this.removeAccountFromWatchlist(uuid)
      return
    }
  }

  /** Callback on user stream event from Binance
   * Retranslate stream message to user id room
   * @param {string} id id for current stream
   * @param {UserDataStreamEvent} streamMsg Binance stream message
   * @returns {void}
   * @private
   */
  private userStreamEvent(
    id: string,
    streamMsg: UserDataStreamEvent & { uniqueMessageId?: string },
  ) {
    if (!streamMsg) {
      return
    }
    // Liveness signal: this room delivered an event. Used by the liveness
    // guard to tell a silently-dead stream from a healthy one.
    this.lastEventAt.set(id, Date.now())
    // A *genuine account event* proves the key is authorized — clear any
    // auth-rejection state so a recovered account isn't held back. Gate on real
    // order/balance event types: an unauthorized stream never delivers these,
    // and the failing WS-API frames (which also flow through here) must NOT
    // count as "recovered" — that was the bug that let a rejected key reset its
    // own auth-error window every reconnect cycle so it never circuit-broke.
    const authOkEvent = (streamMsg as { eventType?: string })?.eventType
    if (
      authOkEvent === 'executionReport' ||
      authOkEvent === 'outboundAccountPosition' ||
      authOkEvent === 'outboundAccountInfo' ||
      authOkEvent === 'balanceUpdate' ||
      authOkEvent === 'ORDER_TRADE_UPDATE' ||
      authOkEvent === 'ACCOUNT_UPDATE' ||
      authOkEvent === 'ACCOUNT_CONFIG_UPDATE'
    ) {
      // A room that was circuit-broken and now delivers genuine account
      // events has recovered — tell main-app so it can clear the account's
      // dead-stream record (admin health page + fill-failsafe escalation).
      const wasCircuitBroken =
        this.authCooldownUntil.has(id) || this.authCooldownStrikes.has(id)
      if (this.binanceAuthErrors.has(id)) this.binanceAuthErrors.delete(id)
      if (this.authCooldownUntil.has(id)) this.authCooldownUntil.delete(id)
      // The key is provably authorized ⇒ the strike run is over. A later
      // rejection starts again at the base cooldown rather than inheriting a
      // multi-hour backoff earned before the key was fixed.
      this.authCooldownStrikes.delete(id)
      this.authLastRejectAt.delete(id)
      this.authCooldownCredFp.delete(id)
      // A real account event also proves the transport is up end-to-end.
      this.transportFailures.delete(id)
      this.transportStrikes.delete(id)
      this.releaseAuthCooldownLogLatch(id)
      if (wasCircuitBroken) {
        try {
          this.redis?.publish(
            serviceLogRedis,
            JSON.stringify({ userStreamAuthRecovered: { exchangeUUID: id } }),
          )
        } catch {
          /* emit-only */
        }
      }
    }
    logger.info(streamLogLine(id, streamMsg))

    if (!this.testMode) {
      this.redis?.publish(id, JSON.stringify(streamMsg))
      this.redis?.zAdd(
        LAST_STREM_EVENT_TIME_KEY,
        { score: Date.now(), value: id },
        true,
      )
    } else {
      console.log('Stream Event:', JSON.stringify(streamMsg, null, 2))
    }
    if (this.redisSet && !this.testMode) {
      const msg = streamMsg as any
      if (
        msg?.eventType === 'executionReport' ||
        msg?.eventType === 'ORDER_TRADE_UPDATE'
      ) {
        const id =
          msg.eventType === 'executionReport'
            ? msg.newClientOrderId || (msg.liquidation ? `liq_${v4()}` : '')
            : msg.id || (msg.liquidation ? `liq_${v4()}` : '')
        if (
          !msg.liquidation &&
          !id.includes('GRID-TP') &&
          !id.includes('GRIDTP') &&
          !id.includes('GRID-STAB') &&
          !id.includes('GRIDSTAB') &&
          !id.includes('GRID-BO') &&
          !id.includes('GRIDBO') &&
          !id.includes('GRID-RO') &&
          !id.includes('GRIDRO') &&
          !id.includes('GA-F') &&
          !id.includes('GAF') &&
          !id.includes('D-ROA') &&
          !id.includes('DROA') &&
          !id.includes('D-SR') &&
          !id.includes('DSR') &&
          !id.includes('D-BO') &&
          !id.includes('DBO') &&
          !id.includes('D-TP') &&
          !id.includes('DTP') &&
          !id.includes('D-MTP') &&
          !id.includes('DMTP') &&
          !id.includes('D-MSL') &&
          !id.includes('DMSL') &&
          !id.includes('D-RO') &&
          !id.includes('DRO') &&
          !id.includes('CMB-BO') &&
          !id.includes('CMBBO') &&
          !id.includes('CMB-GR') &&
          !id.includes('CMBGR') &&
          !id.includes('CMB-RO') &&
          !id.includes('CMBRO') &&
          !id.includes('CMB-H') &&
          !id.includes('CMBH') &&
          !id.startsWith('0x')
        ) {
          return
        }
        if (id) {
          this.redisSet
            .hSet('orders', id, JSON.stringify(msg))
            .then(
              () =>
                this.redisSet &&
                this.redisSet.hExpire(
                  'orders',
                  id,
                  msg?.orderStatus === 'NEW' ||
                    msg?.orderStatus === 'PARTIALLY_FILLED'
                    ? 24 * 60 * 60
                    : 5 * 60,
                ),
            )
        }
      }
    }
  }

  private clearSymbol(s: string) {
    // `-SWAP` for global perpetuals; the expiry suffix for OKX Europe X-Perps
    // (`BTC-USD_UM_XPERP-310404` -> the pair id `BTC-USD_UM_XPERP`), as the
    // price publisher does. Spot and swap ids never end in six digits.
    return s.replace(/-SWAP$/, '').replace(/-\d{6,}$/, '')
  }

  private prepareOkxOrderMsg(
    msg?: OKXOrderMsg[],
    instType?: WsChannelArgInstType | WsChannelArgInstType[],
  ): ExecutionReport[] {
    if (!msg) {
      return []
    }
    const accepted = Array.isArray(instType) ? instType : [instType]

    return msg
      .filter((d) => accepted.includes(d.instType as WsChannelArgInstType))
      .map((data) => {
        const symbol = this.clearSymbol(data.instId)
        return {
          creationTime: parseInt(data.cTime),
          eventTime: parseInt(data.uTime),
          eventType: 'executionReport',
          newClientOrderId: data.clOrdId,
          orderId: data.ordId,
          orderTime: parseInt(data.uTime),
          orderStatus:
            data.state === 'live'
              ? 'NEW'
              : data.state === 'partially_filled'
                ? 'PARTIALLY_FILLED'
                : data.state === 'filled'
                  ? 'FILLED'
                  : 'CANCELED',
          orderType: data.ordType === 'limit' ? 'LIMIT' : 'MARKET',
          originalClientOrderId: data.clOrdId,
          price: `${+data.avgPx || +data.px}`,
          quantity: data.sz,
          side: data.side === 'buy' ? 'BUY' : 'SELL',
          symbol,
          totalQuoteTradeQuantity: `${
            (+(data.avgPx ?? data.px) || +data.px) * +data.accFillSz
          }`,
          totalTradeQuantity: data.accFillSz,
          uniqueMessageId: `${data.instId}executionReport${data.uTime}${symbol}${data.state}${data.sz}${data.px}${data.accFillSz}${data.ordType}${data.clOrdId}${data.category}`,
          liquidation: data.category === 'full_liquidation',
          // Spot/margin carry a maker rebate in its own `rebate` field (in the
          // base coin on a sell); both are netted per currency (spec 033 §1.2).
          // Only a settled order's 0 means a free fill (§1.3).
          ...netFeeLines(
            [
              { fee: data.fee, asset: data.feeCcy },
              { fee: data.rebate, asset: data.rebateCcy },
            ],
            'charge-negative',
            data.state === 'filled',
          ),
        }
      })
  }

  private prepareCoinbaseOrderMsg(
    msg: WebsocketUserMessage,
  ): ExecutionReport[] {
    if (msg.sequence_num === 0) {
      return []
    }
    return msg.events
      .map((data) =>
        (data.orders ?? [])
          .filter((order) => order.status !== OrderStatus.PENDING)
          .map((order) => {
            const updateTime = +new Date(msg.timestamp)
            return {
              creationTime: +new Date(order.creation_time),
              eventTime: updateTime,
              eventType: 'executionReport' as const,
              newClientOrderId: order.client_order_id,
              orderId: order.order_id,
              orderTime: updateTime,
              // Coinbase has no PARTIALLY_FILLED status: a resting order that
              // has taken some size stays OPEN and reports the progress in
              // `cumulative_quantity`. Mapping OPEN straight to NEW means we
              // never emit PARTIALLY_FILLED for this venue at all, so a
              // consumer that books partial fills (a TP that fills part way
              // before being resized) never hears about the executed part and
              // keeps counting base the account no longer holds. The bybit and
              // bitget mappers below both make this distinction explicitly.
              orderStatus:
                order.status === OrderStatus.PENDING ||
                order.status === OrderStatus.OPEN
                  ? +order.cumulative_quantity > 0
                    ? ('PARTIALLY_FILLED' as const)
                    : ('NEW' as const)
                  : order.status === OrderStatus.FILLED
                    ? ('FILLED' as const)
                    : ('CANCELED' as const),
              orderType:
                `${order.order_type}` === 'Limit'
                  ? ('LIMIT' as const)
                  : ('MARKET' as const),
              originalClientOrderId: order.client_order_id,
              price: order.avg_price,
              quantity: order.cumulative_quantity,
              side:
                order.order_side === OrderSide.BUY
                  ? ('BUY' as const)
                  : ('SELL' as const),
              symbol: order.product_id,
              totalQuoteTradeQuantity: '',
              totalTradeQuantity: order.cumulative_quantity,
              uniqueMessageId: `${Object.entries(order)
                .map(([k, v]) => `${k}:${v}`)
                .join(',')}`,
              feePaid: order.total_fees,
              // Coinbase settles every trading fee in the product's quote
              // currency and has no fee-currency field to say so. Without a
              // side main-app cannot place the fee on the pair and books the
              // estimate instead (spec 018).
              feeSide: 'quote' as const,
            }
          }),
      )
      .flat()
  }

  private prepareBybitOrderMsg(
    msg: BybitOrderMessage,
    category: CategoryV5,
  ): ExecutionReport[] {
    return msg.data
      .filter((d) => d.category === category)
      .map((data) => ({
        creationTime: parseInt(data.createdTime),
        eventTime: parseInt(data.updatedTime),
        eventType: 'executionReport',
        newClientOrderId: data.orderLinkId,
        orderId: data.orderId,
        orderTime: parseInt(data.updatedTime),
        orderStatus: (() => {
          const { orderStatus } = data
          if (['New', 'Created'].includes(orderStatus)) {
            return 'NEW'
          }
          if (orderStatus === 'PartiallyFilled') {
            return 'PARTIALLY_FILLED'
          }
          if (orderStatus === 'Filled') {
            return 'FILLED'
          }
          return 'CANCELED'
        })(),
        orderType: data.orderType === 'Limit' ? 'LIMIT' : 'MARKET',
        originalClientOrderId: data.orderLinkId,
        price:
          data.orderType === 'Market' && data.avgPrice
            ? `${+data.avgPrice || +data.price}`
            : data.price === '0' && data.cumExecQty !== '0'
              ? `${
                  parseFloat(data.cumExecValue || '0') /
                  parseFloat(data.cumExecQty || '1')
                }`
              : data.price,
        quantity: data.qty,
        side: data.side === 'Buy' ? 'BUY' : 'SELL',
        symbol: data.symbol,
        totalQuoteTradeQuantity:
          category === 'inverse' ? data.cumExecQty : data.cumExecValue,
        totalTradeQuantity:
          category === 'inverse' ? data.cumExecValue : data.cumExecQty,
        uniqueMessageId: `${data.category}executionReport${data.updatedTime}${data.symbol}${data.orderStatus}${data.qty}${data.price}${data.cumExecQty}${data.orderType}${data.orderLinkId}${data.createType}`,
        liquidation: data.createType === 'CreateByTakeOver_PassThrough',
        // Both fields are marked DEPRECATED by Bybit for linear/spot in
        // favor of `cumFeeDetail`/per-fill `execFee` (spec 003 §3.2) — still
        // populated today, but this is a follow-up: capture `cumFeeDetail`'s
        // shape and migrate before Bybit stops filling the old fields.
        feePaid: data.cumExecFee,
        // Bybit fills `feeCurrency` for spot only; on linear/inverse it is
        // "". A blank currency cannot be placed on the pair, so consumers
        // fell back to the estimate. Derivatives fees settle in the settle
        // coin — quote for linear, base for inverse — the same rule the
        // REST mapper (exchange-connector `orderFee`) applies.
        ...(data.feeCurrency
          ? { feeAsset: data.feeCurrency }
          : category === 'linear'
            ? { feeSide: 'quote' as const }
            : category === 'inverse'
              ? { feeSide: 'base' as const }
              : {}),
        // Why the venue cancelled it, for the consumer's log. "UNKNOWN" is
        // Bybit's value for "no reason", so it is dropped like a blank.
        ...(data.cancelType && data.cancelType !== 'UNKNOWN'
          ? { cancelReason: data.cancelType }
          : {}),
      }))
  }

  private prepareBitgetOrderMsg(msg: BitgetSpotOrder[]): ExecutionReport[] {
    return msg.map((data) => {
      // Every other venue's normalizer emits feePaid/feeAsset as a single
      // value alongside whatever else it carries — Bitget was the one
      // exception, feeBreakdown only. feeBreakdown stays (a genuine
      // multi-leg fee is real, per §3.2 — a fee-currency-balance-exhausted
      // fill can charge two currencies at once), but a consumer that only
      // reads feePaid/feeAsset (the single-value shape every other venue
      // guarantees) still gets a value. When feeDetail has more than one
      // leg, prefer whichever one is base- or quote-denominated — the
      // instId is BASEQUOTE with no separator, so match on prefix/suffix —
      // over a third-asset leg, falling back to the first leg reported when
      // nothing matches either side.
      const primaryFeeLeg = data.feeDetail?.length
        ? (data.feeDetail.find(
            (d) =>
              data.instId.startsWith(d.feeCoin) ||
              data.instId.endsWith(d.feeCoin),
          ) ?? data.feeDetail[0])
        : undefined
      return {
        creationTime: parseInt(data.cTime),
        eventTime: parseInt(data.uTime),
        eventType: 'executionReport',
        newClientOrderId: data.clientOid,
        orderId: data.orderId,
        orderTime: parseInt(data.uTime),
        orderStatus: (() => {
          const { status } = data
          if (['live'].includes(status)) {
            return 'NEW'
          }
          if (status === 'partially_filled') {
            return 'PARTIALLY_FILLED'
          }
          if (status === 'filled') {
            return 'FILLED'
          }
          return 'CANCELED'
        })(),
        orderType: data.orderType === 'limit' ? 'LIMIT' : 'MARKET',
        originalClientOrderId: data.clientOid,
        price: `${+data.priceAvg || +data.price}`,
        quantity: data.baseVolume,
        side: data.side === 'buy' ? 'BUY' : 'SELL',
        symbol: data.instId,
        totalQuoteTradeQuantity:
          +data.accBaseVolume && +data.priceAvg
            ? `${+data.accBaseVolume * +data.priceAvg}`
            : '0',
        totalTradeQuantity: data.accBaseVolume,
        uniqueMessageId: `BitgetexecutionReport${Object.entries(data)
          .map(([k, v]) => `${k}:${v}`)
          .join(',')}`,
        // Classic writes a charge negative, a rebate positive (spec 033 §1.1).
        feeBreakdown: data.feeDetail?.map((d) => ({
          asset: d.feeCoin,
          amount: signedFeeCost(d.fee, 'charge-negative') as string,
        })),
        feePaid: signedFeeCost(primaryFeeLeg?.fee, 'charge-negative'),
        feeAsset: primaryFeeLeg?.feeCoin,
        // Why the venue cancelled it (v2 futures only), for the consumer's log.
        ...(data.cancelReason ? { cancelReason: data.cancelReason } : {}),
      }
    })
  }

  private preparePaperOrderMsg(msg: PaperOrderMessage): ExecutionReport {
    return {
      creationTime: new Date(msg.updatedAt).getTime(),
      eventTime: new Date(msg.updatedAt).getTime(),
      eventType: 'executionReport',
      newClientOrderId: msg.externalId,
      orderId: msg._id,
      orderTime: new Date(msg.updatedAt).getTime(),
      orderStatus: msg.status,
      orderType: msg.type === 'LIMIT' ? 'LIMIT' : 'MARKET',
      originalClientOrderId: msg.externalId,
      price: `${msg.price}`,
      quantity: `${msg.amount}`,
      side: msg.side === 'BUY' ? 'BUY' : 'SELL',
      symbol: msg.symbol,
      totalQuoteTradeQuantity: `${msg.filledQuoteAmount}`,
      totalTradeQuantity: `${msg.filledAmount}`,
      uniqueMessageId: `executionReport${msg.updatedAt}${msg.symbol}${msg.status}${msg.amount}${msg.price}${msg.externalId}`,
      // Absent means "no fee observed", never a claim of zero (spec 003) —
      // only forward what paper-trading actually reported.
      ...(msg.feePaid !== undefined ? { feePaid: msg.feePaid } : {}),
      ...(msg.feeSide !== undefined ? { feeSide: msg.feeSide } : {}),
      ...(msg.feeAsset !== undefined ? { feeAsset: msg.feeAsset } : {}),
      liquidation: msg.externalId.startsWith('liquidation_'),
    }
  }

  /**
   * Build an execution-report event from an HL orderUpdates entry plus the
   * fills to price it with. When `fills` is empty it prices at `limitPx` —
   * exactly the legacy behaviour when no fills were buffered. Pure: no buffer
   * mutation, so it's safe to call from the immediate path and the park
   * resolver alike.
   *
   * `fromHistory`: `fills` are the order's complete fills read from HL's fill
   * history (spec 020), so an empty list means nothing executed — not
   * `origSz − sz`, which HL can lower on a resting order without a fill.
   */
  private buildHyperliquidExecutionReport(
    order: hl.OrderStatus<hl.Order>,
    fills: hl.Fill[],
    fromHistory = false,
  ): UserDataStreamEvent & { uniqueMessageId?: string } {
    const isFilled = order.status === 'filled'
    let filledSize = +order.order.origSz - +order.order.sz
    let quote = +order.order.limitPx * filledSize
    let price = `${order.order.limitPx}`
    const pricePrecision =
      price.indexOf('.') >= 0 ? price.split('.')[1].length : 0
    if (isNaN(quote) || !isFinite(quote)) {
      quote = 0
    }
    if (fromHistory && !fills.length) {
      filledSize = 0
      quote = 0
    }
    const get = fills.length ? fills : undefined
    if (get) {
      if (filledSize > 0) {
        filledSize = get.reduce((a, c) => a + +c.sz, 0)
        quote = get.reduce((a, c) => a + +c.sz * +c.px, 0)
        price = `${(filledSize ? quote / filledSize : +order.order.limitPx).toFixed(pricePrecision)}`
      }
    }
    // fee/feeToken are per-fill (spec 003 §2.1) — sum across the same buffered
    // fills used for filledSize/quote above, not a separate accumulator.
    const feePaid = get ? `${get.reduce((a, c) => a + +c.fee, 0)}` : undefined
    // HL's raw token name (UAVAX) → the ticker the pair uses (AVAX); main-app
    // matches fees to the pair by name, and an unmatched one is booked as a
    // third-asset fee, which leaves it out of the TP size.
    const feeAsset = get
      ? aliasHyperliquidToken(get[get.length - 1].feeToken)
      : undefined
    // A `filled` update is booked at `origSz`: its fills may still be in
    // flight on the other channel. Only fills read from HL's history (spec
    // 035) may book less, since the venue can cut a resting order's size and
    // then call it `filled`. Never more than `origSz`, and rounding snaps to it.
    if (
      isFilled &&
      filledSize !== +order.order.origSz &&
      !(fromHistory && get && hlFillsShortOfOrder(order, filledSize))
    ) {
      filledSize = +order.order.origSz
      quote = +price * filledSize
    }

    return {
      creationTime: new Date(order.statusTimestamp).getTime(),
      eventTime: new Date(order.statusTimestamp).getTime(),
      eventType: 'executionReport',
      newClientOrderId: order.order.cloid ?? '',
      orderId: order.order.oid,
      orderTime: new Date(order.statusTimestamp).getTime(),
      orderStatus: isFilled
        ? 'FILLED'
        : order.status === 'open'
          ? filledSize > 0
            ? 'PARTIALLY_FILLED'
            : 'NEW'
          : 'CANCELED',
      orderType: 'LIMIT',
      originalClientOrderId: order.order.cloid ?? '',
      price,
      quantity: `${order.order.origSz}`,
      side: order.order.side === 'B' ? 'BUY' : 'SELL',
      symbol: order.order.coin,
      totalQuoteTradeQuantity: `${quote}`,
      totalTradeQuantity: `${filledSize}`,
      uniqueMessageId: `executionReport${JSON.stringify(order)},fills:${JSON.stringify(get || [])}`,
      liquidation: false,
      feePaid,
      feeAsset,
      ...hyperliquidCancelReason(order.status),
    }
  }

  private buildHyperliquidExecutionReportFromCommonOrder(
    order: hl.OrderStatus<hl.Order>,
    commonOrder: CommonOrder,
  ): UserDataStreamEvent & { uniqueMessageId?: string } {
    return {
      creationTime: new Date(order.statusTimestamp).getTime(),
      eventTime: new Date(order.statusTimestamp).getTime(),
      eventType: 'executionReport',
      newClientOrderId: order.order.cloid ?? '',
      orderId: order.order.oid,
      orderTime: new Date(order.statusTimestamp).getTime(),
      orderStatus: commonOrder.status,
      orderType: 'LIMIT',
      originalClientOrderId: order.order.cloid ?? '',
      price: commonOrder.price,
      quantity: `${order.order.origSz}`,
      side: order.order.side === 'B' ? 'BUY' : 'SELL',
      symbol: order.order.coin,
      totalQuoteTradeQuantity: `${commonOrder.cummulativeQuoteQty}`,
      totalTradeQuantity: `${commonOrder.executedQty}`,
      uniqueMessageId: `executionReport${JSON.stringify(order)},fills:${JSON.stringify(commonOrder)}`,
      liquidation: false,
      ...(commonOrder.status === 'CANCELED'
        ? hyperliquidCancelReason(order.status)
        : {}),
    }
  }

  /**
   * REST fallback for a parked HL fill: fetch the settled order (with its real
   * executed price/qty) by cloid through the exchange balancer. Returns `null`
   * when the order can't be looked up or isn't found — the resolver then retries
   * with backoff and only emits at limitPx once every attempt is spent. Reached
   * only on the rare dropped-fill path, never in steady state.
   */
  private async hlRestLookupOrder(
    ctx: ParkContext,
  ): Promise<CommonOrder | null> {
    const url = exchangeUrl()
    if (!url || !ctx.key || !ctx.exchange) {
      logger.error(
        `Cannot get order ${ctx.cloid} when not enough data. url=${url} key=${ctx.key} exchange=${ctx.exchange}`,
      )
      return null
    }
    const data = await axios
      .get<BaseReturn<CommonOrder>>(
        `${url}/order?newClientOrderId=${ctx.cloid}`,
        {
          headers: {
            exchange: ctx.exchange,
            key: ctx.key,
            secret: '',
          },
        },
      )
      .then((r) => r.data)
      .catch((e) => {
        logger.error(`Cannot get order info for ${ctx.cloid} ${e}`)
        return {
          status: StatusEnum.notok,
          reason: 'Cannot get orders info',
          data: null,
        } as ReturnBad
      })
    return data.data
  }

  /**
   * Convert HL orderUpdates into execution-report events.
   *
   * A FILLED update whose `userFills` aren't buffered yet is NO LONGER dropped
   * (dropping froze the deal). Instead it is PARKED (see hlFillParkResolver):
   * the fills get a grace window to arrive, then a REST lookup, then limitPx as
   * a last resort — preserving Maksym's price-accuracy fix while closing the
   * hole. Everything else (NEW / PARTIALLY_FILLED / CANCELED, and FILLED with
   * buffered fills) is emitted immediately, exactly as before.
   */
  private async prepareHyperliquidOrder(
    data: hl.OrderStatus<hl.Order>[],
    ctx: { roomId: string; user: string; exchange: ExchangeEnum; key: string },
  ): Promise<(UserDataStreamEvent & { uniqueMessageId?: string })[]> {
    const out: (UserDataStreamEvent & { uniqueMessageId?: string })[] = []
    // The fee token alias needs spotMeta. Block only until the first load;
    // after that, refreshes run in the background.
    const hlSymbols = HyperliquidSymbolMap.getInstance()
    const spotTokens = hlSymbols.ensureSpotTokens()
    if (!hlSymbols.hasSpotTokens()) {
      await spotTokens
    }
    for (const order of data) {
      if (!order.order.cloid) {
        continue
      }
      const cloid = `${order.order.cloid}`
      const isFilled = order.status === 'filled'
      const buffered = hyperliquidExpirableMap.get(cloid)
      if (isFilled && this.hlHistoryDeferred.has(cloid)) {
        // A replay of a `filled` update whose check is pending (spec 035 §4.6).
        continue
      }
      if (isFilled && !(buffered && buffered.length)) {
        this.hlFillParkResolver.park({
          cloid,
          roomId: ctx.roomId,
          oid: order.order.oid,
          user: ctx.user,
          statusTimestamp: new Date(order.statusTimestamp).getTime(),
          order,
          exchange: ctx.exchange,
          key: ctx.key,
        })
        continue
      }
      if (
        !isFilled &&
        order.status !== 'open' &&
        !(buffered && buffered.length) &&
        +order.order.origSz - +order.order.sz > 0
      ) {
        // A terminal non-fill whose size shrank with no fill seen: HL can
        // lower `sz` without trading, so ask its fill history (spec 020).
        if (this.hlHistoryDeferred.has(cloid)) {
          continue
        }
        // Claimed before the first await: an identical frame arriving while
        // this lookup is in flight must not start a second report (§4.3).
        this.hlHistoryDeferred.add(cloid)
        const history = await this.hlOrderFillHistory(order, ctx.user, 1)
        if (history) {
          this.hlHistoryDeferred.delete(cloid)
          out.push(this.hlHistoryReport(order, history))
          continue
        }
        // Inconclusive: retry off this batch before trusting `origSz − sz`.
        void this.hlRetryOrderFillHistory(order, ctx.roomId, ctx.user)
        continue
      }
      if (
        isFilled &&
        buffered &&
        hlFillsShortOfOrder(
          order,
          buffered.reduce((a, f) => a + +f.sz, 0),
        )
      ) {
        // The fills seen do not add up to the order: settled off-batch from
        // late fills or HL's fill history (spec 035).
        void this.hlEmitFilled(order, buffered, ctx.roomId, ctx.user)
        continue
      }
      out.push(this.buildHyperliquidExecutionReport(order, buffered ?? []))
      if (isFilled && buffered && buffered.length) {
        hyperliquidExpirableMap.delete(cloid)
      }
    }
    return out
  }

  /**
   * Report a `filled` update from the fills seen for it. When they add up to
   * `origSz` that is the report. When they fall short, HL either cut the
   * order's size without trading it or the rest of the fills are still in
   * flight; a grace window for late fills and then HL's fill history decide
   * which. Only a history that covers the order's life may book less than
   * `origSz`; anything inconclusive keeps the pre-035 report (spec 035).
   */
  private async hlEmitFilled(
    order: hl.OrderStatus<hl.Order>,
    fills: hl.Fill[],
    roomId: string,
    user: string,
  ): Promise<void> {
    const sum = (f: hl.Fill[]) => f.reduce((a, c) => a + +c.sz, 0)
    if (!hlFillsShortOfOrder(order, sum(fills))) {
      this.userStreamEvent(
        roomId,
        this.buildHyperliquidExecutionReport(order, fills),
      )
      return
    }
    const cloid = `${order.order.cloid}`
    if (this.hlHistoryDeferred.has(cloid)) {
      return
    }
    this.hlHistoryDeferred.add(cloid)
    try {
      if (this.hlShortFillGraceMs > 0) {
        await sleep(this.hlShortFillGraceMs)
      }
      let known = mergeHlFills(fills, hyperliquidExpirableMap.get(cloid) ?? [])
      hyperliquidExpirableMap.delete(cloid)
      if (!hlFillsShortOfOrder(order, sum(known))) {
        this.userStreamEvent(
          roomId,
          this.buildHyperliquidExecutionReport(order, known),
        )
        return
      }
      const attempts = 1 + this.hlHistoryRetries
      for (let attempt = 1; attempt <= attempts; attempt++) {
        if (attempt > 1) {
          await sleep(this.hlHistoryRetryDelayMs * 2 ** (attempt - 2))
        }
        const history = await this.hlOrderFillHistory(order, user, attempt)
        if (!history) {
          continue
        }
        known = mergeHlFills(known, history.fills)
        if (history.covered) {
          if (hlFillsShortOfOrder(order, sum(known))) {
            this.logger(
              `[hl-history] cloid ${cloid} (oid ${order.order.oid}) closed as filled with ${sum(known)} of ${order.order.origSz} traded; reporting the traded size`,
            )
          }
          this.userStreamEvent(
            roomId,
            this.buildHyperliquidExecutionReport(order, known, true),
          )
          return
        }
        logger.warn(
          `[hl-history] fill history for cloid ${cloid} (oid ${order.order.oid}, ${order.status}) does not reach back to its placement at ${order.order.timestamp}; reporting origSz as executed`,
        )
        this.userStreamEvent(
          roomId,
          this.buildHyperliquidExecutionReport(order, known),
        )
        return
      }
      this.logger(
        `[hl-history] fill history unavailable for cloid ${cloid} (oid ${order.order.oid}, ${order.status}) after ${attempts} attempts; reporting origSz as executed`,
        true,
      )
      this.userStreamEvent(
        roomId,
        this.buildHyperliquidExecutionReport(order, known),
      )
    } finally {
      this.hlHistoryDeferred.delete(cloid)
    }
  }

  /** One `userFillsByTime` page for an HL account (stubbed in tests). */
  private hlFetchFillsPage(
    user: string,
    startTime: number,
    endTime: number,
  ): Promise<hl.Fill[]> {
    return this.hlInfo.userFillsByTime({
      user: user as `0x${string}`,
      startTime,
      endTime,
    })
  }

  /**
   * Retry a shrunk cancel's failed fill-history lookup with backoff and emit
   * its report once one succeeds. Only when every attempt fails is the legacy
   * `origSz − sz` report emitted, logged as an error (spec 020 §4.3).
   */
  private async hlRetryOrderFillHistory(
    order: hl.OrderStatus<hl.Order>,
    roomId: string,
    user: string,
  ): Promise<void> {
    const cloid = `${order.order.cloid}`
    this.hlHistoryDeferred.add(cloid)
    const attempts = 1 + this.hlHistoryRetries
    try {
      for (let attempt = 2; attempt <= attempts; attempt++) {
        await sleep(this.hlHistoryRetryDelayMs * 2 ** (attempt - 2))
        const history = await this.hlOrderFillHistory(order, user, attempt)
        if (history) {
          this.userStreamEvent(roomId, this.hlHistoryReport(order, history))
          return
        }
      }
      this.logger(
        `[hl-history] fill history unavailable for cloid ${cloid} (oid ${order.order.oid}, ${order.status}) after ${attempts} attempts; reporting origSz - sz as executed`,
        true,
      )
      this.userStreamEvent(
        roomId,
        this.buildHyperliquidExecutionReport(order, []),
      )
    } finally {
      this.hlHistoryDeferred.delete(cloid)
    }
  }

  /**
   * The report for a shrunk cancel whose history was read. Only a history that
   * reaches back to the order's placement may lower the executed size below
   * `origSz − sz`; one that does not is no evidence either way, so the pre-020
   * report is kept, warned (spec 020 §4.6).
   */
  private hlHistoryReport(
    order: hl.OrderStatus<hl.Order>,
    history: { fills: hl.Fill[]; covered: boolean },
  ): UserDataStreamEvent & { uniqueMessageId?: string } {
    if (history.covered) {
      return this.buildHyperliquidExecutionReport(order, history.fills, true)
    }
    logger.warn(
      `[hl-history] fill history for cloid ${order.order.cloid} (oid ${order.order.oid}, ${order.status}) does not reach back to its placement at ${order.order.timestamp}; reporting origSz - sz as executed`,
    )
    return this.buildHyperliquidExecutionReport(order, [])
  }

  /**
   * The order's fills from HL's fill history over its lifetime, and whether
   * that history covers its whole life (§4.6), or `null` when the lookup
   * failed — the caller then retries it (spec 020 §4.3).
   */
  private async hlOrderFillHistory(
    order: hl.OrderStatus<hl.Order>,
    user: string,
    attempt: number,
  ): Promise<{ fills: hl.Fill[]; covered: boolean } | null> {
    try {
      const fills = await fetchHyperliquidOrderFills(
        (start, end) => this.hlFetchFillsPage(user, start, end),
        {
          oid: order.order.oid,
          startTime: order.order.timestamp,
          endTime: order.statusTimestamp + HL_FILL_HISTORY_SLACK_MS,
        },
      )
      const shrunk = +order.order.origSz - +order.order.sz
      const filled = fills.reduce((a, f) => a + +f.sz, 0)
      // Fills that already account for the shrink lower nothing: no probe.
      const covered =
        filled >= shrunk - Math.max(shrunk * 1e-9, 1e-12) ||
        hyperliquidFillHistoryCovers(
          await this.hlFetchFillsPage(user, 0, Date.now()),
          order.order.timestamp,
        )
      return { fills, covered }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `${err}`
      logger.warn(
        `[hl-history] fill history lookup failed for cloid ${order.order.cloid} (oid ${order.order.oid}, ${order.status}), attempt ${attempt}/${1 + this.hlHistoryRetries}: ${msg}`,
      )
      return null
    }
  }

  private prepareOkxOutboundAccountInfo(
    msg?: OKXAccountMsg,
  ): OutboundAccountPosition | undefined {
    if (!msg) {
      return
    }
    const balances = (msg?.details ?? []).map((b) => ({
      asset: b.ccy,
      free: `${+b.availBal}`,
      locked: `${+b.fixedBal + +b.frozenBal}`,
    }))
    if (!balances?.length) {
      return
    }
    return {
      balances,
      eventTime: parseInt(msg.uTime),
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${msg.uTime}${balances[0]?.asset}${balances[0]?.free}${balances[0]?.locked}`,
    }
  }

  private prepareBybitOutboundAccountInfo(
    msg: BybitOutboundAccountInfo,
    category: CategoryV5,
    all = false,
  ): OutboundAccountPosition | undefined {
    const isUnified =
      typeof msg.data[0]?.coin[0]?.collateralSwitch !== 'undefined'
    const balances = msg.data
      .filter((d) =>
        isUnified && all
          ? d.accountType === 'UNIFIED'
          : isUnified && (category === 'linear' || category === 'spot')
            ? d.accountType === 'UNIFIED'
            : isUnified && category === 'inverse'
              ? d.accountType === 'CONTRACT'
              : !isUnified && (category === 'inverse' || category === 'linear')
                ? d.accountType === 'CONTRACT'
                : !isUnified && category === 'spot'
                  ? d.accountType === 'SPOT'
                  : d.accountType === 'UNIFIED',
      )
      .flatMap((d) => d.coin.map((b) => ({ d, b })))
      .map(({ d, b }) => {
        const committed =
          parseFloat(b.locked || '0') +
          parseFloat(b.totalOrderIM || '0') +
          parseFloat(b.totalPositionIM || '0')
        const raw =
          parseFloat(b.free || '0') +
          parseFloat(b.walletBalance || '0') -
          committed
        // Unified accounts: the venue checks a new order against the
        // account's `totalAvailableBalance` (USD), which nets out open
        // positions' unrealized loss; `raw` does not. Cap USDT/USDC (never
        // raise) and let `locked` take the rest, as the REST balance does
        // (exchange-connector-sh spec 052; spec 024 here).
        let cap = NaN
        if (
          d.accountType === 'UNIFIED' &&
          (b.coin === 'USDT' || b.coin === 'USDC')
        ) {
          const pool = parseFloat(`${d.totalAvailableBalance ?? ''}`)
          const equity = parseFloat(`${b.equity ?? ''}`)
          const usd = parseFloat(`${b.usdValue ?? ''}`)
          const price = equity > 0 && usd > 0 ? usd / equity : 1
          cap = Number.isFinite(pool) ? Math.max(pool, 0) / price : NaN
        }
        const free = Number.isFinite(cap)
          ? Math.max(Math.min(raw, cap), 0)
          : raw
        return {
          asset: b.coin,
          free: `${free}`,
          locked: `${committed + (raw - free)}`,
        }
      })
    if (!balances.length) {
      return
    }
    return {
      balances,
      eventTime: parseInt(msg.creationTime),
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${msg.creationTime}${balances[0]?.asset}${balances[0]?.free}${balances[0]?.locked}`,
    }
  }

  private prepareBitgetSpotOutboundAccountInfo(
    msg: BitgetSpotBalance[],
    time: number,
    userId: string,
  ): OutboundAccountPosition | undefined {
    const balances = msg.map((m) => ({
      asset: m.coin,
      free: m.available,
      locked: `${+m.frozen + +m.locked}`,
    }))
    return {
      balances,
      eventTime: time,
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${userId}${JSON.stringify(balances)}bitget`,
    }
  }

  /**
   * Bitget Classic vs Unified Trading Account for this key, asked a few times
   * before giving up: an undetermined key falls back to the classic stream,
   * which for a unified account would publish nothing at all.
   */
  private async bitgetAccountMode(api: {
    key: string
    secret: string
    passphrase?: string
  }): Promise<BitgetAccountMode> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const mode = await detectBitgetAccountMode(api)
      if (mode) {
        return mode
      }
      await sleep(2000)
    }
    this.logger(
      'Bitget account mode undetermined after 3 attempts, using the classic stream',
      true,
    )
    return 'classic'
  }

  private prepareBitgetUtaOrderMsg(
    msg: BitgetUtaOrder[],
    provider: ExchangeEnum,
  ): ExecutionReport[] {
    // One unified socket carries every category; a connection only reports
    // the ones its exchange trades.
    const categories =
      provider === ExchangeEnum.bitget
        ? ['spot']
        : provider === ExchangeEnum.bitgetCoinm
          ? ['coin-futures']
          : ['usdt-futures', 'usdc-futures']
    const inverse = provider === ExchangeEnum.bitgetCoinm
    return (msg ?? [])
      .filter((data) =>
        categories.includes(`${data.category ?? ''}`.toLowerCase()),
      )
      .map((data) => {
        const primaryFeeLeg = data.feeDetail?.length
          ? (data.feeDetail.find(
              (d) =>
                data.symbol.startsWith(d.feeCoin) ||
                data.symbol.endsWith(d.feeCoin),
            ) ?? data.feeDetail[0])
          : undefined
        // An inverse perpetual is named `BTCUSD_CM` on the unified line and
        // sized there in 1-USD contracts, while the platform knows it as
        // `BTCUSD` and holds it in the base coin (exchange-connector spec
        // 014 §3.2/§3.4).
        const price = +data.avgPrice || +data.price
        const contracts =
          inverse && price > 0 && bitgetInverseQtyUnit(data) === 'quote'
        const filled = contracts
          ? `${+data.cumExecQty / price}`
          : data.cumExecQty
        return {
          creationTime: parseInt(data.createdTime),
          eventTime: parseInt(data.updatedTime),
          eventType: 'executionReport',
          newClientOrderId: data.clientOid,
          orderId: data.orderId,
          orderTime: parseInt(data.updatedTime),
          orderStatus:
            data.orderStatus === 'live' || data.orderStatus === 'new'
              ? 'NEW'
              : data.orderStatus === 'partially_filled'
                ? 'PARTIALLY_FILLED'
                : data.orderStatus === 'filled'
                  ? 'FILLED'
                  : 'CANCELED',
          orderType: data.orderType === 'limit' ? 'LIMIT' : 'MARKET',
          originalClientOrderId: data.clientOid,
          price: `${+data.avgPrice || +data.price}`,
          // Filled base quantity, as the classic mapper reports it — `qty` is
          // the quote amount on a spot market buy.
          quantity: filled,
          side: data.side === 'buy' ? 'BUY' : 'SELL',
          symbol: inverse
            ? bitgetInversePlatformSymbol(data.symbol)
            : data.symbol,
          totalQuoteTradeQuantity: contracts
            ? data.cumExecQty
            : data.cumExecValue || '0',
          totalTradeQuantity: filled,
          uniqueMessageId: `BitgetUtaexecutionReport${JSON.stringify(data)}`,
          // The unified account writes a charge positive and a rebate
          // negative — the opposite of classic (spec 033 §1.1).
          feeBreakdown: data.feeDetail?.map((d) => ({
            asset: d.feeCoin,
            amount: signedFeeCost(d.fee, 'charge-positive') as string,
          })),
          feePaid: signedFeeCost(primaryFeeLeg?.fee, 'charge-positive'),
          feeAsset: primaryFeeLeg?.feeCoin,
        } as ExecutionReport
      })
  }

  private prepareBitgetUtaOutboundAccountInfo(
    msg: BitgetUtaAccount[],
    time: number,
    userId: string,
    provider: ExchangeEnum,
    heldCoins = new Set<string>(),
  ): OutboundAccountPosition | undefined {
    const coins = (msg ?? []).flatMap((m) => m.coin ?? [])
    const spot = provider === ExchangeEnum.bitget
    // A push may carry only the coins that moved, but its `totalEquity` always
    // covers the wallet: measured against a partial push, every other coin
    // would read as funds held in this one (spec 037).
    const partial = [...heldCoins].some((h) => !coins.some((c) => c.coin === h))
    coins.forEach((c) => {
      if (+c.balance > 0 || +(c.locked ?? 0) > 0) {
        heldCoins.add(c.coin)
      } else {
        heldCoins.delete(c.coin)
      }
    })
    // `free + locked` is the coin's total; whatever is not available is
    // held by open orders or position margin. The per-coin figures leave out
    // what resting orders and positions hold (`balance` and `equity` both
    // shrink as a ladder is placed), so the account's USD `totalEquity`, less
    // open P&L, over the coins' `usdValue` is held funds. They go to the one
    // coin that can hold them, at its own price; with several candidates the
    // coin figures stand (exchange-connector-sh spec 030, same as REST).
    // Spot reports order-held funds per coin in `locked`, so it uses that, and
    // gets no credit when another coin reports a hold (its spec 074).
    const kept = coins.filter(
      (c) =>
        spot ||
        // Inverse contracts are margined in the coin they are written on,
        // a different coin per pair.
        provider === ExchangeEnum.bitgetCoinm ||
        c.coin === 'USDT' ||
        c.coin === 'USDC',
    )
    const priced = kept.filter((c) => +c.balance > 0 && +(c.usdValue ?? 0) > 0)
    const heldUsd = (msg ?? []).reduce(
      (sum, m) =>
        sum + (+(m.totalEquity ?? 0) || 0) - (+(m.unrealisedPnL ?? 0) || 0),
      -coins.reduce((sum, c) => sum + (+(c.usdValue ?? 0) || 0), 0),
    )
    // `totalEquity` is rounded to cents; below that it is rounding, not funds.
    const holder =
      heldUsd > 0.01 &&
      priced.length === 1 &&
      !partial &&
      !(spot && coins.some((c) => c !== priced[0] && +(c.locked ?? 0) > 0))
        ? priced[0]
        : null
    const balances = kept.map((c) => {
      const held =
        c === holder ? (heldUsd * +c.balance) / +(c.usdValue ?? 0) : 0
      const balance = (+c.balance || 0) + held
      const free = Math.min(Math.max(+c.available || 0, 0), balance)
      const locked = Math.max(balance - free, spot ? +(c.locked ?? 0) || 0 : 0)
      return {
        asset: c.coin,
        free: `${free}`,
        locked: `${locked}`,
      }
    })
    if (!balances.length) {
      return undefined
    }
    return {
      balances,
      eventTime: time,
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${userId}${JSON.stringify(balances)}bitgetUta`,
    }
  }

  private prepareBitgetFuturesOutboundAccountInfo(
    msg: BitgetFuturesBalance[],
    time: number,
    userId: string,
    instType?: string,
  ): OutboundAccountPosition | undefined {
    const balances = msg.map((m) => {
      // In cross mode the venue accepts a new order only up to
      // `maxOpenPosAvailable`, which nets the open cross positions'
      // unrealized loss out; `available` does not. Cap `free` at it (never
      // raise it) on the linear product types, as the REST balance does
      // (exchange-connector-sh spec 051); `locked` keeps the partition.
      const spendable =
        instType === 'COIN-FUTURES'
          ? NaN
          : parseFloat(`${m.maxOpenPosAvailable ?? ''}`)
      const available = Number.isFinite(spendable)
        ? Math.max(Math.min(+m.available, spendable), 0)
        : +m.available
      const margin = +m.equity - +((m as any).unrealizedPL ?? '0') - available

      return {
        asset: m.marginCoin,
        free: `${available}`,
        locked: `${margin}`,
      }
    })
    return {
      balances,
      eventTime: time,
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${userId}${JSON.stringify(balances)}bitgetFutures`,
    }
  }

  private preparePaperOutboundAccountInfo(
    msg: PaperBalance,
  ): OutboundAccountPosition {
    return {
      balances: msg.balance.map((b) => ({
        asset: `${b.asset}`,
        free: `${b.free}`,
        locked: `${b.locked}`,
      })),
      eventTime: new Date().getTime(),
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${msg.balance[0]?.asset}${msg.balance[0]?.free}${msg.balance[0]?.locked}`,
    }
  }

  private async getKrakenMaps(
    exchange: ExchangeEnum.kraken | ExchangeEnum.krakenUsdm,
  ) {
    const ref =
      exchange === ExchangeEnum.kraken
        ? this.krakenLastUpdate.spot
        : this.krakenLastUpdate.usdm

    if (Date.now() - ref > 15 * 60 * 1000) {
      resetKrakenMaps()
      if (exchange === ExchangeEnum.kraken) {
        this.krakenLastUpdate.spot = Date.now()
      } else if (exchange === ExchangeEnum.krakenUsdm) {
        this.krakenLastUpdate.usdm = Date.now()
      }
    }
    return await getKrakenSymbolMaps(exchange)
  }

  private async prepareKrakenOrderMsg(
    msg: any,
    channel: string,
    exchange: ExchangeEnum.kraken | ExchangeEnum.krakenUsdm,
    settleFills?: KrakenFillSettler,
    connectionId = '',
  ): Promise<ExecutionReport[]> {
    if (!msg) {
      return []
    }
    const maps = await this.getKrakenMaps(exchange)

    // Kraken spot executions format - has data array
    if (channel === 'executions' && msg.data && Array.isArray(msg.data)) {
      // Learn every symbol this frame states BEFORE mapping any of it, so a
      // frame that batches an order's detail and its terminal summary resolves
      // whichever order they arrive in (spec 007 §5.3). Across frames the map
      // does the same job over time: the detail frames come first for 90 of
      // the 96 orders that produce both.
      for (const entry of msg.data) {
        const key = `${entry.order_id || entry.cl_ord_id || ''}`
        if (key && entry.symbol) {
          krakenSpotOrderSymbols.set(
            key,
            maps.wsnameToNormalized.get(entry.symbol) || entry.symbol,
          )
        }
      }
      return msg.data.map((order: any) => {
        const orderKey = `${order.order_id || order.cl_ord_id || ''}`
        // A frame that names no pair inherits the one we last saw for this
        // order; `''` only when the order is genuinely unknown to us.
        const symbol = order.symbol
          ? maps.wsnameToNormalized.get(order.symbol) || order.symbol
          : (orderKey && krakenSpotOrderSymbols.get(orderKey)) || ''

        const execId = `${order.exec_id ?? ''}`
        const feeTotals = krakenSpotFeeTotals.get(orderKey) ?? {
          amounts: {} as Record<string, number>,
          execIds: new Set<string>(),
        }
        if (
          execId &&
          !feeTotals.execIds.has(execId) &&
          Array.isArray(order.fees)
        ) {
          feeTotals.execIds.add(execId)
          for (const leg of order.fees) {
            feeTotals.amounts[leg.asset] =
              (feeTotals.amounts[leg.asset] ?? 0) + (+leg.qty || 0)
          }
        }
        krakenSpotFeeTotals.set(orderKey, feeTotals)
        const feeAssets = Object.keys(feeTotals.amounts)
        const feePaid =
          feeAssets.length === 1
            ? `${feeTotals.amounts[feeAssets[0]]}`
            : undefined
        const feeAsset = feeAssets.length === 1 ? feeAssets[0] : undefined
        const feeBreakdown =
          feeAssets.length > 1
            ? feeAssets.map((asset) => ({
                asset,
                amount: `${feeTotals.amounts[asset]}`,
              }))
            : undefined
        // `fee_usd_equiv` is Kraken's own running total (§2.1) — passed
        // through directly, never summed.
        const feePaidUsd =
          order.fee_usd_equiv !== undefined
            ? `${order.fee_usd_equiv}`
            : undefined

        return {
          creationTime: Date.parse(order.timestamp) || Date.now(),
          eventTime: Date.parse(order.timestamp) || Date.now(),
          eventType: 'executionReport',
          newClientOrderId: order.cl_ord_id || order.order_id || '',
          orderId: order.order_id || '',
          orderTime: Date.parse(order.timestamp) || Date.now(),
          // v2 `executions` names this `order_status`; `status` is the REST
          // shape and is never present here, so reading it mapped 100% of
          // spot executions to 'NEW' — a no-op for fills in app-sh, which is
          // why they only landed later via the fill-failsafe REST sweep
          // (spec 007 §1.2a). `?? order.status` keeps a v1-shaped payload
          // working.
          orderStatus: this.mapKrakenOrderStatus(
            order.order_status ?? order.status,
          ),
          orderType: order.order_type === 'limit' ? 'LIMIT' : 'MARKET',
          originalClientOrderId: order.cl_ord_id || order.order_id || '',
          price: order.avg_price || order.limit_price || order.price || '0',
          quantity: order.order_qty || order.vol || '0',
          side: order.side === 'buy' ? 'BUY' : 'SELL',
          symbol,
          totalQuoteTradeQuantity: order.cum_cost || order.cost || '0',
          totalTradeQuantity: order.cum_qty || order.vol_exec || '0',
          uniqueMessageId: `kraken${channel}${JSON.stringify(order)}`,
          liquidation: false,
          feePaid,
          feeAsset,
          feeBreakdown,
          feePaidUsd,
        }
      })
    }

    // Kraken futures fills format
    if (channel === 'fills' && msg.fills && Array.isArray(msg.fills)) {
      const reports: ExecutionReport[] = []
      for (const fill of chronologicalKrakenFills(msg.fills) as any[]) {
        const symbol =
          maps.wsnameToNormalized.get(fill.instrument) || fill.instrument || ''
        // Kraken's `fills` feed reports THIS fill only (`qty`/`price`), but
        // ExecutionReport.totalTradeQuantity is the contract's CUMULATIVE
        // executed quantity — main-app assigns it straight to
        // `order.executedQty`. An order that filled in two chunks therefore
        // arrived as PARTIALLY_FILLED 0.037 then FILLED 0.033: the deal booked
        // 0.033 of a 0.07 close, kept a phantom 0.037 residual, and chased it
        // forever with reduce-only orders Kraken rejects as
        // `wouldNotReducePosition`. Accumulate per order id (deduped by
        // fill_id, so a redelivered fill cannot double-count) and emit the
        // running totals.
        const orderKey = `${fill.order_id || fill.cli_ord_id || ''}`
        const fillQty = +fill.qty || 0
        const fillPrice = +fill.price || 0
        const remaining = +fill.remaining_order_qty || 0
        const totalsKey = krakenFillKey(connectionId, orderKey)
        const totals = krakenFillTotals.get(totalsKey) ?? {
          qty: 0,
          cost: 0,
          fillIds: new Set<string>(),
        }
        const fillId = `${fill.fill_id ?? fill.seq ?? ''}`
        const isNewFill = !totals.fillIds.has(fillId)
        if (isNewFill) {
          totals.fillIds.add(fillId)
          totals.qty += fillQty
          totals.cost += fillQty * fillPrice
          addKrakenFillFee(totals, fill)
        }
        krakenFillTotals.set(totalsKey, totals)
        // The order has already been reported FILLED. Whatever arrives now is
        // an EARLIER execution delivered late (the remaining-0 fill is the last
        // one executed); its `remaining_order_qty` is stale, and a second
        // report would either reopen the order or, as FILLED, make main-app
        // chase the difference with another reduce-only order. The REST settle
        // below should already have counted it — say so if it had not.
        if (totals.settled) {
          if (isNewFill && totals.settled === 'reported') {
            logger.warn(
              `KRAKEN-LATE-FILL ${orderKey} ${fill.cli_ord_id ?? ''} fill ${fillId} qty ${fillQty} arrived after FILLED was reported; the reported total missed it (now ${krakenQty(totals.qty)})`,
            )
          }
          continue
        }
        // Status and original size from the CUMULATIVE executed quantity paired
        // with what is still open — the same arithmetic the `open_orders` feed
        // below uses, so one order cannot be read two ways (spec 009 §4.2).
        // Reading `fill.remaining_order_qty === 0` directly asked a single fill
        // where it sat in a sequence this branch did not know, and a fill that
        // omits the field failed the identity check and left the order
        // PARTIALLY_FILLED at its full quantity forever.
        let { status, total } = krakenOpenOrderFill({
          qty: remaining,
          filled: totals.qty,
        })
        // Remaining 0 says this was the last fill EXECUTED, not that every
        // earlier one has been delivered — the feed reorders them, sometimes by
        // seconds, and main-app books the close on the first FILLED only. Read
        // the order's fills from REST before reporting it (see
        // utils/krakenFillSettle). Marked first so fills of this order that
        // arrive while the lookup is out are absorbed into the total, not
        // emitted with their stale remaining.
        if (status === 'FILLED' && settleFills && orderKey) {
          totals.settled = 'settling'
          const restFills = await settleFills(orderKey)
          if (restFills) {
            const added = mergeKrakenRestFills(totals, orderKey, restFills)
            if (added) {
              logger.info(
                `Kraken ${orderKey} ${fill.cli_ord_id ?? ''}: ${added} fill(s) the stream had not delivered were found on REST; executed ${krakenQty(totals.qty)}`,
              )
            }
          }
          ;({ status, total } = krakenOpenOrderFill({
            qty: remaining,
            filled: totals.qty,
          }))
        }
        if (status === 'FILLED') {
          totals.settled = 'reported'
        }
        reports.push({
          creationTime: fill.time || Date.now(),
          eventTime: fill.time || Date.now(),
          eventType: 'executionReport',
          newClientOrderId: fill.cli_ord_id || fill.order_id || '',
          orderId: fill.order_id || '',
          orderTime: fill.time || Date.now(),
          orderStatus: status,
          orderType: fill.order_type === 'limit' ? 'LIMIT' : 'MARKET',
          originalClientOrderId: fill.cli_ord_id || fill.order_id || '',
          price: `${fillPrice}`,
          quantity: `${krakenQty(total)}`,
          side: fill.buy ? 'BUY' : 'SELL',
          symbol,
          totalQuoteTradeQuantity: `${totals.cost}`,
          totalTradeQuantity: `${krakenQty(totals.qty)}`,
          uniqueMessageId: `kraken${channel}${JSON.stringify(fill)}`,
          // A venue liquidation chunk (fill_type), so main-app closes the deal
          // it ended instead of dropping it as an unknown order.
          liquidation: isKrakenLiquidationFill(fill),
          ...krakenFillFeeFields(totals),
        })
      }
      return reports
    }

    // Kraken futures open_orders format
    if (channel === 'open_orders') {
      // Removal: { feed: 'open_orders', order_id, cli_ord_id, is_cancel: true, reason: 'cancelled_by_user' }
      // `is_cancel` also marks a FULLY FILLED order leaving the book
      // (`reason: 'full_fill'`). The fill itself arrives on the `fills` feed
      // with quantity and price; relaying this as CANCELED would mark a filled
      // order dead — the exact shape that has cost untracked positions before.
      if (msg.is_cancel === true && krakenOpenOrdersRemovalIsFill(msg.reason)) {
        return []
      }
      if (msg.is_cancel === true) {
        const symbol = '' // Symbol not provided in cancellation message
        return [
          {
            creationTime: Date.now(),
            eventTime: Date.now(),
            eventType: 'executionReport',
            newClientOrderId: msg.cli_ord_id || msg.order_id || '',
            orderId: msg.order_id || '',
            orderTime: Date.now(),
            orderStatus: 'CANCELED',
            orderType: 'LIMIT',
            originalClientOrderId: msg.cli_ord_id || msg.order_id || '',
            price: '0',
            quantity: '0',
            side: 'BUY',
            symbol,
            totalQuoteTradeQuantity: '0',
            totalTradeQuantity: '0',
            uniqueMessageId: `kraken${channel}${JSON.stringify(msg)}`,
            liquidation: false,
          },
        ]
      }

      // New/Updated order: { feed: 'open_orders', order: {...}, is_cancel: false, reason: 'new_placed_order_by_user' }
      if (msg.order) {
        const order = msg.order
        const symbol =
          maps.wsnameToNormalized.get(order.instrument) ||
          order.instrument ||
          ''
        // `order.qty` here is the quantity STILL OPEN, not the size placed.
        // Read as the total it turned a partial execution into FILLED at the
        // partial amount (`filled >= qty`), and the engine answered with a
        // market remainder that the original order then doubled up on. See
        // utils/krakenOpenOrders.ts.
        const fill = krakenOpenOrderFill(order)
        return [
          {
            creationTime: order.time || Date.now(),
            eventTime: order.last_update_time || Date.now(),
            eventType: 'executionReport',
            newClientOrderId: order.cli_ord_id || order.order_id || '',
            orderId: order.order_id || '',
            orderTime: order.last_update_time || Date.now(),
            orderStatus: fill.status,
            orderType: order.type === 'limit' ? 'LIMIT' : 'MARKET',
            originalClientOrderId: order.cli_ord_id || order.order_id || '',
            price: `${order.limit_price || order.stop_price || 0}`,
            quantity: `${fill.total}`,
            side: order.direction === 1 ? 'BUY' : 'SELL',
            symbol,
            totalQuoteTradeQuantity: '0',
            totalTradeQuantity: `${fill.filled}`,
            uniqueMessageId: `kraken${channel}${JSON.stringify(order)}`,
            liquidation: false,
          },
        ]
      }
    }

    // Default fallback - return empty array if message format not recognized
    return []
  }

  private mapKrakenOrderStatus(status: string): OrderStatus_LT {
    if (!status) return 'NEW'

    const statusLower = status.toLowerCase()

    // Spot (v2 `executions`.`order_status`): pending_new, new,
    //   partially_filled, filled, canceled — `pending_new` is intentionally
    //   left to the trailing `return 'NEW'`. The older `pending, open,
    //   closed, expired` set below is Kraken's REST vocabulary, kept because
    //   the same mapper is reachable from REST-shaped payloads; it is NOT
    //   what the user stream sends, and mistaking one for the other is how
    //   the call site came to read `order.status` (spec 007 §3).
    // Futures statuses: placed, untriggered, cancelled, filled, partially_filled
    if (
      statusLower === 'open' ||
      statusLower === 'pending' ||
      statusLower === 'placed' ||
      statusLower === 'untriggered'
    ) {
      return 'NEW'
    }

    if (statusLower === 'partially_filled') {
      return 'PARTIALLY_FILLED'
    }

    if (statusLower === 'filled' || statusLower === 'closed') {
      return 'FILLED'
    }

    if (
      statusLower === 'canceled' ||
      statusLower === 'cancelled' ||
      statusLower === 'expired'
    ) {
      return 'CANCELED'
    }

    return 'NEW'
  }

  private async prepareKrakenBalanceMsg(
    data: any,
    time: number,
    userId: string,
    exchange: ExchangeEnum.kraken | ExchangeEnum.krakenUsdm,
  ): Promise<OutboundAccountPosition | undefined> {
    if (!data) {
      return undefined
    }

    // Kraken balances can come as an object with currency keys
    // or as an array of balance objects
    let balances: {
      asset: string
      free: string
      /**
       * Absent for Kraken spot v2: the `balances` channel reports the TOTAL
       * balance and no hold figure, so writing `locked: '0'` would overstate
       * "available" on every event. main-app leaves `locked` untouched when
       * the field is absent and the REST refresh keeps it correct.
       */
      locked?: string
    }[] = []
    const maps = await this.getKrakenMaps(exchange)
    if (
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      Array.isArray((data as { data?: unknown }).data)
    ) {
      // Kraken SPOT WebSocket v2 `balances` channel — the message is
      // `{channel:'balances', type:'snapshot'|'update', data:[…]}`; snapshot
      // items carry `{asset, balance, wallets}`, update items carry
      // `{asset, amount, balance, …}` where `balance` is the new total. Until
      // this branch existed the whole message fell through every shape below,
      // returned undefined, and Kraken spot accounts got NO balance updates at
      // all: their dashboard rows only moved on the daily REST refresh
      // (2026-09-03, 24 accounts, 0 rows updated in 30 min while every other
      // venue was fresh).
      balances = ((data as { data: any[] }).data as any[])
        .filter((b) => b && (b.asset || b.currency))
        .map((b) => ({
          asset:
            maps.assetNameMap.get(b.asset || b.currency || '') ||
            b.asset ||
            b.currency ||
            '',
          free: `${b.balance ?? b.available ?? 0}`,
        }))
    } else if (Array.isArray(data)) {
      balances = data.map((b: any) => ({
        asset:
          maps.assetNameMap.get(b.currency || b.asset || '') ||
          b.currency ||
          b.asset ||
          '',
        free: b.balance || b.available || '0',
        locked: b.hold_balance || b.locked || '0',
      }))
    } else if (typeof data === 'object' && 'holding' in data) {
      // Handle object format: { BTC: { balance: '1.0', hold_balance: '0.1' }, ... }
      balances = Object.entries(data.holding).map(([currency, free]) => ({
        asset: maps.assetNameMap.get(currency) || currency,
        free: `${free || 0}`,
        locked: '0',
      }))
    } else if (typeof data === 'object' && 'flex_futures' in data) {
      // Kraken Futures' flex account pools EVERY collateral currency into one
      // cross-margin pool, so there is no per-currency reservation to report:
      // margin is committed against the portfolio, never against a currency.
      //
      // `locked` used to be derived here as `quantity - available`. That is not
      // the reservation it looks like. `available` is absent from Kraken's own
      // REST schema for a flex currency summary (`{quantity, value,
      // collateral}`) and was read through `as any`, so the mapping was never
      // type-checked; on prod it produced a `locked` between 1.8x and 93x the
      // account's actual open exposure, including on accounts with no open
      // positions at all, and it fought the REST writer of the same `balances`
      // doc — which reports the wallet quantity as fully free — so the stored
      // balance meant whichever write landed last.
      //
      // Report the wallet quantity and leave `locked` at 0, matching that REST
      // writer. The figure the venue actually enforces is `flex.availableMargin`,
      // which main-app reads through `getMarginAvailableUsd`.
      //
      // Kraken's per-currency `available` is still carried, as `venueAvailable`,
      // because it is the venue's own view of what is spendable and nothing else
      // reports it continuously. `free - venueAvailable` is the margin Kraken has
      // actually committed, so a position the engine is not tracking shows up as
      // committed margin with no deal behind it — otherwise invisible until an
      // order is rejected. Deliberately NOT folded back into `locked`: that field
      // has one meaning shared with the REST writer, which cannot produce this.
      balances = Object.entries(data.flex_futures.currencies).map(
        ([currency, info]) => {
          const available = (info as any).available
          return {
            asset: maps.assetNameMap.get(currency) || currency,
            free: `${(info as any).quantity}`,
            locked: '0',
            ...(typeof available === 'number' && isFinite(available)
              ? { venueAvailable: `${available}` }
              : {}),
          }
        },
      )
    }

    if (!balances.length) {
      return undefined
    }

    return {
      balances,
      eventTime: time,
      eventType: 'outboundAccountPosition',
      lastAccountUpdate: 0,
      uniqueMessageId: `outboundAccountPosition${userId}${JSON.stringify(balances)}kraken`,
    }
  }
}

export default UserConnector
export { UserConnector }
