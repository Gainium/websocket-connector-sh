/**
 * A venue's signed fee as the signed cost the platform books
 * (specs/033.stream-maker-rebates-signed.md).
 *
 * `feePaid` / `feeBreakdown[].amount` on an `ExecutionReport` are a SIGNED
 * cost: positive for a charge, NEGATIVE for a maker rebate the venue credited,
 * `0` for a fill the venue settled free — the same contract exchange-connector's
 * REST normalizer emits for the same order.
 *
 * Venues disagree on which way round they write a charge, so every mapper
 * states it (`FeeSign`): OKX (`fee`) and Bitget classic (`feeDetail[].fee`)
 * write a charge NEGATIVE and a rebate positive; the Bitget unified account
 * writes a charge positive and a rebate negative.
 *
 * This used to strip the sign off every negative number ("magnitude, not
 * sign"), which turned a rebate on a charge-positive venue into a charge and
 * forwarded a rebate on a charge-negative venue as a charge too.
 */
export type FeeSign = 'charge-positive' | 'charge-negative'

/**
 * One fee number in the platform's convention, keeping the venue's own digits.
 * `undefined` for a missing, blank or non-numeric field — never a zero. A zero
 * is forwarded as `"0"` (never `"-0"`).
 */
export function signedFeeCost(
  fee: string | undefined | null,
  sign: FeeSign,
): string | undefined {
  const raw = `${fee ?? ''}`.trim()
  if (raw === '' || !Number.isFinite(Number(raw))) {
    return undefined
  }
  if (Number(raw) === 0) {
    return '0'
  }
  if (sign === 'charge-positive') {
    return raw
  }
  return raw.startsWith('-')
    ? raw.slice(1)
    : `-${raw.replace(/^\+/, '')}`
}

export type StreamFeeFields = {
  feePaid?: string
  feeAsset?: string
  feeBreakdown?: { asset: string; amount: string }[]
}

/**
 * Several fee lines for one order collapsed into the report's fee fields — the
 * stream twin of exchange-connector's `normalizeOrderFees`. Lines in the same
 * currency are netted (OKX's charge `fee` and its separate spot `rebate`).
 * A currency that nets to zero carries nothing; if every line does, the order
 * reports `feePaid: "0"` only when `zeroIsReported` (the venue settled the fill
 * and says it was free), in the first line's currency: OKX spot states a zero
 * fee and a zero rebate in two coins, and main-app cannot book a zero without
 * one (spec 040). Lines in different currencies are kept apart in
 * `feeBreakdown` with no `feePaid`, so a reader of `feePaid` alone cannot
 * mistake one leg for the whole cost.
 */
export function netFeeLines(
  lines: { fee: string | undefined | null; asset: string | undefined | null }[],
  sign: FeeSign,
  zeroIsReported: boolean,
): StreamFeeFields {
  const byAsset = new Map<string, number>()
  for (const line of lines) {
    const cost = signedFeeCost(line.fee, sign)
    const asset = `${line.asset ?? ''}`.trim()
    if (cost === undefined || !asset) {
      continue
    }
    byAsset.set(asset, (byAsset.get(asset) ?? 0) + Number(cost))
  }
  const legs = [...byAsset.entries()].filter(([, amount]) => amount !== 0)
  if (legs.length === 0) {
    return zeroIsReported && byAsset.size > 0
      ? { feePaid: '0', feeAsset: [...byAsset.keys()][0] }
      : {}
  }
  if (legs.length === 1) {
    return { feePaid: `${legs[0][1]}`, feeAsset: legs[0][0] }
  }
  return {
    feeBreakdown: legs.map(([asset, amount]) => ({
      asset,
      amount: `${amount}`,
    })),
  }
}
