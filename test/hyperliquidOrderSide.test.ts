/**
 * Spec: specs/036.hl-order-report-side-inverted.md.
 *
 * Hyperliquid names the order side `B` (bid/buy) or `A` (ask/sell). Both order
 * report builders must say BUY for `B` and SELL for `A`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import UserConnector from '../src/userStream'

const connector = () => new UserConnector(true) as any

const hlOrder = (side: 'A' | 'B') => ({
  order: {
    coin: 'BTC',
    side,
    limitPx: '61000',
    sz: '0',
    oid: 1,
    timestamp: 1000,
    origSz: '0.001',
    cloid: '0xc1',
  },
  status: 'filled',
  statusTimestamp: 2000,
})

const common = {
  status: 'FILLED',
  price: '61000',
  executedQty: '0.001',
  cummulativeQuoteQty: '61',
}

test('§1.1 buildHyperliquidExecutionReport: A → SELL, B → BUY', () => {
  assert.equal(connector().buildHyperliquidExecutionReport(hlOrder('A'), []).side, 'SELL')
  assert.equal(connector().buildHyperliquidExecutionReport(hlOrder('B'), []).side, 'BUY')
})

test('§1.1 buildHyperliquidExecutionReportFromCommonOrder: A → SELL, B → BUY', () => {
  const c = connector()
  assert.equal(c.buildHyperliquidExecutionReportFromCommonOrder(hlOrder('A'), common).side, 'SELL')
  assert.equal(c.buildHyperliquidExecutionReportFromCommonOrder(hlOrder('B'), common).side, 'BUY')
})
