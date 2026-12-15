/**
 * Spec 035 — a Hyperliquid order closed as `filled` after its size was cut is
 * booked at what actually traded, not at `origSz`. A fully filled order whose
 * fills come in several messages is still booked in full.
 *
 * The `filled` frame and its single fill are the production ones from the
 * spec's §2 evidence (reduce-only BTC perp SELL, origSz 0.00032, one fill
 * 0.00001).
 *
 * Run: `npm test`.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import UserConnector, { hyperliquidExpirableMap } from '../src/userStream'
import HyperliquidSymbolMap from '../src/utils/hyperliquidSymbols'
import { ExchangeEnum } from '../src/utils/common'
import logger from '../src/utils/logger'

const symbols = HyperliquidSymbolMap.getInstance() as any
symbols.hasSpotTokens = () => true
symbols.ensureSpotTokens = async () => undefined

const OID = 618191688765
const CLOID = '0xe96627fa46a2cf3c028a91f458fc4dd0'
const PLACED = 1795794144954
const FILLED = 1795794253376

const filledFrame = (over: Record<string, unknown> = {}) => ({
  order: {
    coin: 'BTC',
    side: 'A',
    limitPx: '60192.0',
    sz: '0.0',
    oid: OID,
    timestamp: PLACED,
    origSz: '0.00032',
    reduceOnly: true,
    cloid: CLOID,
    ...over,
  },
  status: 'filled',
  statusTimestamp: FILLED,
})

const fill = (over: Record<string, unknown> = {}) => ({
  coin: 'BTC',
  px: '60192.0',
  sz: '0.00001',
  side: 'A',
  time: FILLED,
  startPosition: '0.01089',
  dir: 'Close Long',
  closedPnl: '-0.009597',
  oid: OID,
  crossed: false,
  fee: '0.000086',
  tid: 37895044404745,
  cloid: CLOID,
  feeToken: 'USDC',
  ...over,
})

const ctx = {
  roomId: 'room',
  user: '0xabc',
  exchange: ExchangeEnum.hyperliquidLinear,
  key: '0xabc',
}

type Page = { startTime: number; endTime: number }

const connector = (pages: (p: Page) => Promise<unknown[]>) => {
  const uc = new UserConnector(true) as any
  const calls: Page[] = []
  const emitted: any[] = []
  const logs: string[] = []
  const errors: string[] = []
  uc.hlShortFillGraceMs = 0
  uc.hlHistoryRetryDelayMs = 0
  uc.hlFetchFillsPage = (_u: string, startTime: number, endTime: number) => {
    calls.push({ startTime, endTime })
    return pages({ startTime, endTime })
  }
  uc.userStreamEvent = (_roomId: string, event: any) => emitted.push(event)
  ;(logger as any).warn = (msg: string) => logs.push(msg)
  ;(logger as any).error = (msg: string) => errors.push(msg)
  uc.logger = (msg: string, isError?: boolean) =>
    (isError ? errors : logs).push(msg)
  return { uc, calls, emitted, logs, errors }
}

const settle = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) {
    await new Promise((r) => setTimeout(r, 1))
  }
}

const buffer = (fills: unknown[]) =>
  hyperliquidExpirableMap.set(CLOID, fills as any)

test.afterEach(() => hyperliquidExpirableMap.delete(CLOID))

test('§4.3 prod frame: one 0.00001 fill, history covers the order → FILLED 0.00001', async () => {
  // HL history for the order's window holds only that fill; a short page for
  // startTime 0 means nothing was ever evicted (spec 020 §4.6).
  const { uc, calls, emitted } = connector(async () => [fill()])
  buffer([fill()])
  const out = await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  assert.equal(out.length, 0, 'not reported inline at origSz')
  await settle(() => emitted.length > 0)
  assert.equal(emitted.length, 1)
  const r = emitted[0]
  assert.equal(r.orderStatus, 'FILLED')
  assert.equal(+r.totalTradeQuantity, 0.00001)
  assert.ok(Math.abs(+r.totalQuoteTradeQuantity - 0.60192) < 1e-9)
  assert.equal(+r.feePaid, 0.000086)
  assert.equal(r.quantity, '0.00032')
  assert.ok(calls.length >= 1)
})

test('§4.1 fills add up to origSz → reported at once, no history request', async () => {
  const { uc, calls } = connector(async () => [])
  buffer([
    fill({ tid: 1, sz: '0.0001' }),
    fill({ tid: 2, sz: '0.0002' }),
    fill({ tid: 3, sz: '0.00002' }),
  ])
  const [r] = await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  assert.equal(r.orderStatus, 'FILLED')
  assert.equal(+r.totalTradeQuantity, 0.00032)
  assert.equal(calls.length, 0)
})

test('§4.2 rest of the fills arrive in the grace window → full size, no history request', async () => {
  const { uc, calls, emitted } = connector(async () => [])
  uc.hlShortFillGraceMs = 20
  buffer([fill({ tid: 1, sz: '0.0001' })])
  const out = await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  assert.equal(out.length, 0)
  // The late userFills message lands while the order waits.
  hyperliquidExpirableMap.set(CLOID, [
    ...(hyperliquidExpirableMap.get(CLOID) ?? []),
    fill({ tid: 2, sz: '0.00022' }) as any,
  ])
  await settle(() => emitted.length > 0)
  assert.equal(+emitted[0].totalTradeQuantity, 0.00032)
  assert.equal(calls.length, 0)
})

test('§4.3 multi-message full fill, fills seen are short but history has them all → full size', async () => {
  const { uc, emitted } = connector(async () => [
    fill({ tid: 1, sz: '0.0001' }),
    fill({ tid: 2, sz: '0.00022', px: '60200.0' }),
  ])
  buffer([fill({ tid: 1, sz: '0.0001' })])
  await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  await settle(() => emitted.length > 0)
  assert.equal(emitted.length, 1)
  assert.ok(Math.abs(+emitted[0].totalTradeQuantity - 0.00032) < 1e-12)
  assert.equal(emitted[0].totalTradeQuantity, '0.00032')
})

test('§4.4 history does not reach back to the placement → origSz, warned', async () => {
  const retained = Array.from({ length: 2000 }, (_, i) =>
    fill({ oid: 1, tid: 100000 + i, time: PLACED + 60_000 + i }),
  )
  const { uc, emitted, logs } = connector(async (p) =>
    p.startTime === 0 ? retained : [fill()],
  )
  buffer([fill()])
  await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  await settle(() => emitted.length > 0)
  assert.equal(+emitted[0].totalTradeQuantity, 0.00032)
  assert.ok(logs.some((l) => l.includes(CLOID) && l.includes(`${OID}`)))
})

test('§4.4 every lookup fails → origSz once, error names cloid, oid and attempts', async () => {
  const { uc, calls, emitted, errors } = connector(async () => {
    throw new Error('timeout')
  })
  buffer([fill()])
  await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  await settle(() => emitted.length > 0)
  const attempts = 1 + uc.hlHistoryRetries
  assert.equal(calls.length, attempts)
  assert.equal(emitted.length, 1)
  assert.equal(+emitted[0].totalTradeQuantity, 0.00032)
  assert.ok(
    errors.some(
      (l) =>
        l.includes(CLOID) &&
        l.includes(`${OID}`) &&
        l.includes(`${attempts} attempt`),
    ),
  )
})

test('§4.5 parked order resolved from a short buffer → checked the same way', async () => {
  const { uc, emitted } = connector(async () => [fill()])
  const out = await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  assert.equal(out.length, 0, 'parked: no fills buffered yet')
  buffer([fill()])
  uc.hlFillParkResolver.notifyFillArrived(CLOID)
  await settle(() => emitted.length > 0)
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0].orderStatus, 'FILLED')
  assert.equal(+emitted[0].totalTradeQuantity, 0.00001)
})

test('§4.6 replay while pending is reported once; the batch is not held back', async () => {
  let release: () => void = () => undefined
  const gate = new Promise<void>((r) => (release = r))
  const { uc, emitted } = connector(async () => {
    await gate
    return [fill()]
  })
  buffer([fill()])
  const other = filledFrame({ cloid: '0x01', oid: 1, origSz: '0.0', sz: '0.0' })
  const first = await uc.prepareHyperliquidOrder([filledFrame()], ctx)
  assert.equal(first.length, 0)
  hyperliquidExpirableMap.set('0x01', [
    fill({ cloid: '0x01', oid: 1, sz: '0' }),
  ] as any)
  const second = await uc.prepareHyperliquidOrder([filledFrame(), other], ctx)
  assert.equal(second.length, 1, 'the other order is emitted at once')
  assert.equal(second[0].orderId, 1)
  release()
  await settle(() => emitted.length > 0)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(emitted.length, 1)
  assert.equal(+emitted[0].totalTradeQuantity, 0.00001)
  hyperliquidExpirableMap.delete('0x01')
})
