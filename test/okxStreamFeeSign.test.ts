/**
 * Spec: specs/017.okx-stream-fee-sign.md, amended by
 * specs/033.stream-maker-rebates-signed.md (a rebate stays a rebate).
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * OKX states a charge as a NEGATIVE order-level `fee`. main-app reads
 * `feePaid` as a cost and treats anything `<= 0` as "not observed", so a
 * signed charge forwarded unchanged is dropped there and the order falls
 * back to an estimated fee.
 *
 * The main-app test loads main-app's own fee processing from a sibling
 * checkout — `MAIN_APP_CORE`, else `../../main-app/core` — and is skipped
 * when neither exists, as in bitgetStreamFeeSign.test.ts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import UserConnector from '../src/userStream'

const connector = () => new UserConnector(true) as any

const okxOrder = (
  fee: string,
  feeCcy = 'USDT',
  over: Record<string, string> = {},
) => [
  {
    instId: 'BTC-USDT',
    instType: 'SPOT',
    cTime: '1000',
    uTime: '2000',
    clOrdId: 'c1',
    ordId: 'o1',
    state: 'filled',
    ordType: 'limit',
    avgPx: '50000',
    px: '50000',
    sz: '0.01',
    accFillSz: '0.01',
    side: 'buy',
    category: 'normal',
    fee,
    feeCcy,
    fillFee: '-0.02',
    fillFeeCcy: feeCcy,
    rebate: '',
    rebateCcy: '',
    ...over,
  },
]

test('§1.1 a negative OKX charge is forwarded as its cost', () => {
  const [r] = connector().prepareOkxOrderMsg(
    okxOrder('-0.04328943912', 'USDC'),
    'SPOT',
  )
  assert.equal(r.feePaid, '0.04328943912')
  assert.equal(r.feeAsset, 'USDC')
})

test('033 §1.1 a positive OKX fee is a rebate, booked negative', () => {
  const [r] = connector().prepareOkxOrderMsg(okxOrder('0.0123'), 'SPOT')
  assert.equal(r.feePaid, '-0.0123')
  assert.equal(r.feeAsset, 'USDT')
})

test('033 §1.2 the separate spot rebate field is booked as a rebate', () => {
  const [r] = connector().prepareOkxOrderMsg(
    okxOrder('0', 'USDT', { rebate: '0.004', rebateCcy: 'USDT' }),
    'SPOT',
  )
  assert.equal(r.feePaid, '-0.004')
  assert.equal(r.feeAsset, 'USDT')
})

test('033 §1.2 charge and rebate in one currency are netted', () => {
  const [r] = connector().prepareOkxOrderMsg(
    okxOrder('-0.01', 'USDT', { rebate: '0.004', rebateCcy: 'USDT' }),
    'SPOT',
  )
  assert.equal(Number(r.feePaid), 0.006)
  assert.equal(r.feeAsset, 'USDT')
})

test('033 §1.2 maker sell: charge in quote, rebate in base, kept per asset', () => {
  const [r] = connector().prepareOkxOrderMsg(
    okxOrder('-0.01', 'USDT', { side: 'sell', rebate: '0.00001', rebateCcy: 'BTC' }),
    'SPOT',
  )
  assert.equal(r.feePaid, undefined)
  assert.deepEqual(r.feeBreakdown, [
    { asset: 'USDT', amount: '0.01' },
    { asset: 'BTC', amount: '-0.00001' },
  ])
})

test('033 §1.3 a settled zero is a free fill; an unsettled zero is nothing', () => {
  const uc = connector()
  const [filled] = uc.prepareOkxOrderMsg(okxOrder('0'), 'SPOT')
  assert.equal(filled.feePaid, '0')
  assert.equal(filled.feeAsset, 'USDT')
  const [live] = uc.prepareOkxOrderMsg(okxOrder('0', 'USDT', { state: 'live' }), 'SPOT')
  assert.equal(live.feePaid, undefined)
  const [blank] = uc.prepareOkxOrderMsg(okxOrder(''), 'SPOT')
  assert.equal(blank.feePaid, undefined)
})

test('040 §1.1 a zero fee and a zero rebate in two coins is a free fill, in the fee coin', () => {
  const uc = connector()
  // Buy: fee in the coin bought, rebate in the coin paid. Sell: the reverse.
  for (const [side, feeCcy, rebateCcy] of [
    ['buy', 'BTC', 'USDT'],
    ['sell', 'USDT', 'BTC'],
  ]) {
    const [r] = uc.prepareOkxOrderMsg(
      okxOrder('0', feeCcy, { side, rebate: '0', rebateCcy }),
      'SPOT',
    )
    assert.equal(r.feePaid, '0', side)
    assert.equal(r.feeAsset, feeCcy, side)
    assert.equal(r.feeBreakdown, undefined, side)
  }
})

test('040 §1.2 a zero fee next to a real rebate in another coin books the rebate', () => {
  const [r] = connector().prepareOkxOrderMsg(
    okxOrder('0', 'BTC', { rebate: '0.004', rebateCcy: 'USDT' }),
    'SPOT',
  )
  assert.equal(r.feePaid, '-0.004')
  assert.equal(r.feeAsset, 'USDT')
})

test('040 §1.3 an unfilled order, a blank or a coinless zero still reports nothing', () => {
  const uc = connector()
  const cases: Record<string, string>[] = [
    { state: 'live', rebate: '0', rebateCcy: 'USDT' },
    { state: 'partially_filled', rebate: '0', rebateCcy: 'USDT' },
    { fee: '', rebate: '', rebateCcy: 'USDT' },
    { feeCcy: '', rebate: '0', rebateCcy: '' },
  ]
  for (const over of cases) {
    const [r] = uc.prepareOkxOrderMsg(okxOrder('0', 'BTC', over), 'SPOT')
    assert.equal(r.feePaid, undefined, JSON.stringify(over))
    assert.equal(r.feeAsset, undefined, JSON.stringify(over))
  }
})

const mainAppCore = [
  process.env.MAIN_APP_CORE,
  path.resolve(__dirname, '../../../main-app/core'),
].find((p) => p && fs.existsSync(path.join(p, 'src/bot/orderFee.ts')))
const skip = mainAppCore ? false : 'main-app core checkout not found'

test(
  '§3 main-app books an OKX USDT stream fee as a quote cost',
  { skip },
  async () => {
    const { streamFeeFields, observedFeeSplit } = await import(
      path.join(mainAppCore as string, 'src/bot/orderFee.ts')
    )
    const { observedFeeLegs } = await import(
      path.join(mainAppCore as string, 'src/bot/feeLedger.ts')
    )
    const [r] = connector().prepareOkxOrderMsg(okxOrder('-0.05'), 'SPOT')
    const order = { baseAsset: 'BTC', quoteAsset: 'USDT', ...streamFeeFields(r) }
    assert.deepEqual(observedFeeSplit(order), { base: 0, quote: 0.05 })
    assert.deepEqual(observedFeeLegs(order), [{ asset: 'USDT', amount: 0.05 }])
  },
)

test(
  '033 §3 main-app books an OKX stream rebate as a negative quote cost',
  { skip },
  async () => {
    const { streamFeeFields, observedFeeSplit } = await import(
      path.join(mainAppCore as string, 'src/bot/orderFee.ts')
    )
    const [r] = connector().prepareOkxOrderMsg(
      okxOrder('0', 'USDT', { rebate: '0.004', rebateCcy: 'USDT' }),
      'SPOT',
    )
    const order = {
      exchange: 'okx',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      ...streamFeeFields(r),
    }
    assert.deepEqual(observedFeeSplit(order), { base: 0, quote: -0.004 })
  },
)

test(
  '040 §1.1 main-app books the two-coin zero as a free fill, not an estimate',
  { skip },
  async () => {
    const { streamFeeFields, observedFeeSplit } = await import(
      path.join(mainAppCore as string, 'src/bot/orderFee.ts')
    )
    for (const [side, feeCcy, rebateCcy] of [
      ['buy', 'BTC', 'USDT'],
      ['sell', 'USDT', 'BTC'],
    ]) {
      const [r] = connector().prepareOkxOrderMsg(
        okxOrder('0', feeCcy, { side, rebate: '0', rebateCcy }),
        'SPOT',
      )
      const order = {
        exchange: 'okx',
        baseAsset: 'BTC',
        quoteAsset: 'USDT',
        ...streamFeeFields(r),
      }
      assert.deepEqual(observedFeeSplit(order), { base: 0, quote: 0 }, side)
    }
  },
)
