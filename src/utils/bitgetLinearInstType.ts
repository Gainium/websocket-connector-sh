/**
 * Bitget's `instType` for a USDT/USDC-margined futures symbol.
 *
 * USDC-margined perpetuals are listed as `BTCPERP`, `ETHPERP`, … (and older
 * ones as `…USDC`). The venue acknowledges a subscription sent with the wrong
 * `instType` and then delivers nothing for it, so a symbol filed under the
 * wrong product type is silently priceless.
 */
export const bitgetLinearInstType = (symbol: string, demo: boolean) =>
  symbol.endsWith('USDC') || symbol.endsWith('PERP')
    ? demo
      ? 'SUSDC-FUTURES'
      : 'USDC-FUTURES'
    : demo
      ? 'SUSDT-FUTURES'
      : 'USDT-FUTURES'
