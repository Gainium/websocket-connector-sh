/**
 * Bitget USDC-margined perpetuals (`ETHPERP`) are subscribed as USDC-FUTURES.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * Spec 031. The ticker path filed every symbol not ending in `USDC` under
 * USDT-FUTURES. The venue acks such a subscription and sends no data, so the
 * `…PERP` contracts had no live price, and the socket holding only them was
 * judged silent and rebuilt every ~7.5 minutes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { bitgetLinearInstType } from '../src/utils/bitgetLinearInstType'

test('§2.1 a …PERP contract is a USDC-FUTURES instrument', () => {
  assert.equal(bitgetLinearInstType('ETHPERP', false), 'USDC-FUTURES')
  assert.equal(bitgetLinearInstType('ETHPERP', true), 'SUSDC-FUTURES')
})

test('§2.2 …USDC and …USDT keep their product types', () => {
  assert.equal(bitgetLinearInstType('BTCUSDC', false), 'USDC-FUTURES')
  assert.equal(bitgetLinearInstType('BTCUSDT', false), 'USDT-FUTURES')
  assert.equal(bitgetLinearInstType('BTCUSDT', true), 'SUSDT-FUTURES')
})

test('§2.3 ticker and candle subscriptions both use the shared mapping', () => {
  const src = readFileSync(join(__dirname, '../src/price/bitget.ts'), 'utf8')
  const init = src.slice(
    src.indexOf('private async initBitgetWS'),
    src.indexOf('/** coinm */', src.indexOf('private async initBitgetWS')),
  )
  assert.match(init, /instType: bitgetLinearInstType\(curr, demo\)/)
  const candle = src.slice(
    src.indexOf('private async connectBitgetCandleStreams'),
    src.indexOf('private async connectBitgetCandleStreams') + 800,
  )
  assert.match(candle, /bitgetLinearInstType\(symbol, demo\)/)
})
