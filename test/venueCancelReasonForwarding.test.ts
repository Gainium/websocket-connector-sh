/**
 * Spec: specs/027.venue-cancel-reason-forwarding.md.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * When a venue cancels a resting order it says why — Bybit v5 `cancelType`,
 * Bitget v2 futures `cancelReason`. The order report sent to main-app now
 * carries that as an optional `cancelReason`, so the bot log can name it. It
 * is absent when the venue gives nothing useful, and nothing else in the
 * report changes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import UserConnector from '../src/userStream'

const connector = () => new UserConnector(true) as any

const bybitOrder = (over: Record<string, unknown>) => ({
  createType: 'CreateByUser',
  symbol: 'BTCUSDT',
  orderId: 'o1',
  side: 'Sell',
  orderType: 'Limit',
  price: '61000',
  qty: '0.001',
  orderStatus: 'Cancelled',
  orderLinkId: 'c1',
  cumExecQty: '0',
  cumExecValue: '0',
  avgPrice: '',
  cumExecFee: '0',
  createdTime: '1000',
  updatedTime: '2000',
  category: 'linear',
  feeCurrency: '',
  cancelType: 'UNKNOWN',
  ...over,
})

const bybit = (over: Record<string, unknown>) =>
  connector().prepareBybitOrderMsg(
    { creationTime: '1', data: [bybitOrder(over)] },
    'linear',
  )[0]

const bitgetOrder = (over: Record<string, unknown>) => ({
  instId: 'BTCUSDT',
  orderId: 'o1',
  clientOid: 'c1',
  size: '0.001',
  newSize: '0.001',
  notional: '61',
  orderType: 'limit',
  force: 'gtc',
  side: 'sell',
  fillPrice: '0',
  tradeId: '',
  baseVolume: '0',
  fillTime: '',
  fillFee: '0',
  fillFeeCoin: '',
  tradeScope: '',
  accBaseVolume: '0',
  priceAvg: '0',
  price: '61000',
  status: 'canceled',
  cTime: '1000',
  uTime: '2000',
  stpMode: '',
  feeDetail: [],
  enterPointSource: '',
  ...over,
})

const bitget = (over: Record<string, unknown>) =>
  connector().prepareBitgetOrderMsg([bitgetOrder(over)])[0]

test('§2.1 Bybit cancelType is forwarded as cancelReason', () => {
  const r = bybit({ cancelType: 'CancelByReduceOnly' })
  assert.equal(r.orderStatus, 'CANCELED')
  assert.equal(r.cancelReason, 'CancelByReduceOnly')
})

test('§2.1 Bitget futures cancelReason is forwarded', () => {
  const r = bitget({ cancelReason: 'stp_cancel' })
  assert.equal(r.orderStatus, 'CANCELED')
  assert.equal(r.cancelReason, 'stp_cancel')
})

test('§2.2 no useful reason: the field is absent', () => {
  assert.equal('cancelReason' in bybit({ cancelType: 'UNKNOWN' }), false)
  assert.equal('cancelReason' in bybit({ cancelType: '' }), false)
  assert.equal('cancelReason' in bybit({ cancelType: undefined }), false)
  assert.equal('cancelReason' in bitget({}), false)
  assert.equal('cancelReason' in bitget({ cancelReason: '' }), false)
})

test('§2.3 nothing else in the report changes', () => {
  const strip = (r: Record<string, unknown>) => {
    const { cancelReason: _c, uniqueMessageId: _u, ...rest } = r
    return rest
  }
  assert.deepEqual(
    strip(bybit({ cancelType: 'CancelByReduceOnly' })),
    strip(bybit({ cancelType: 'UNKNOWN' })),
  )
  assert.deepEqual(
    strip(bitget({ cancelReason: 'stp_cancel' })),
    strip(bitget({})),
  )
  // Bybit's dedup key is unchanged by the new field.
  assert.equal(
    bybit({ cancelType: 'CancelByReduceOnly' }).uniqueMessageId,
    bybit({ cancelType: 'UNKNOWN' }).uniqueMessageId,
  )
})

// Hyperliquid (spec 027 §2.4, spec 034): the order status itself is the reason. Anything
// other than open / filled / a plain `canceled` (reduceOnlyCanceled,
// marginCanceled, selfTradeCanceled, …) is forwarded verbatim.
const hlOrder = (status: string) => ({
  order: {
    coin: 'BTC',
    side: 'A',
    limitPx: '61000',
    sz: '0.001',
    oid: 1,
    timestamp: 1000,
    origSz: '0.001',
    cloid: '0xc1',
    reduceOnly: true,
  },
  status,
  statusTimestamp: 2000,
})

const hl = (status: string) =>
  connector().buildHyperliquidExecutionReport(hlOrder(status), [])

const hlCommon = (status: string, commonStatus: string) =>
  connector().buildHyperliquidExecutionReportFromCommonOrder(hlOrder(status), {
    status: commonStatus,
    price: '61000',
    executedQty: '0',
    cummulativeQuoteQty: '0',
  })

test('§2.4 Hyperliquid named cancel status is forwarded as cancelReason', () => {
  for (const s of [
    'reduceOnlyCanceled',
    'marginCanceled',
    'selfTradeCanceled',
    'openInterestCapCanceled',
    'rejected',
  ]) {
    const r = hl(s)
    assert.equal(r.orderStatus, 'CANCELED')
    assert.equal(r.cancelReason, s)
    assert.equal(hlCommon(s, 'CANCELED').cancelReason, s)
  }
})

test('§2.4 Hyperliquid open / filled / plain canceled carry no cancelReason', () => {
  for (const s of ['open', 'filled', 'canceled']) {
    assert.equal('cancelReason' in hl(s), false, s)
  }
  assert.equal('cancelReason' in hlCommon('filled', 'FILLED'), false)
  assert.equal('cancelReason' in hlCommon('canceled', 'CANCELED'), false)
})

test('§2.4 Hyperliquid: nothing else in the report changes', () => {
  const strip = (r: Record<string, unknown>) => {
    const { cancelReason: _c, uniqueMessageId: _u, ...rest } = r
    return rest
  }
  assert.deepEqual(strip(hl('reduceOnlyCanceled')), strip(hl('canceled')))
})
