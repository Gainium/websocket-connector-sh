/**
 * Kraken futures `fills` feed, one user holding TWO connections to the same
 * Kraken futures account: both sockets deliver every fill, and each connection
 * must report the order FILLED to its own subscribers.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * The running fill totals were keyed by order id alone, so whichever
 * connection settled the order first claimed it and the other skipped its
 * FILLED as already reported. Its bots learned of the fill only from the
 * fill-failsafe REST sweep, minutes later and without the fee. Totals are now
 * keyed by connection + order; a fill redelivered on the SAME connection is
 * still reported once.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import UserConnector from '../src/userStream'
import { ExchangeEnum } from '../src/utils/common'
import { streamLogLine } from '../src/utils/streamLogLine'

const fillsFor = (orderId: string) => {
  const f = (qty: number, rem: number, id: string, seq: number) => ({
    instrument: 'PF_ETHUSD',
    time: 1,
    price: 2000,
    buy: false,
    qty,
    remaining_order_qty: rem,
    order_id: orderId,
    cli_ord_id: `D-TP-${orderId}`,
    fill_id: `${orderId}-${id}`,
    order_type: 'limit',
    seq,
  })
  return [f(0.01, 0.01, 'a', 1), f(0.01, 0, 'b', 2)]
}

const restFor = (fills: ReturnType<typeof fillsFor>) => async () =>
  fills.map((x) => ({
    order_id: x.order_id,
    fill_id: x.fill_id,
    size: x.qty,
    price: x.price,
  }))

function connector() {
  const uc = new UserConnector(true) as any
  uc.getKrakenMaps = async () => ({ wsnameToNormalized: new Map() })
  return uc
}

const feed = (uc: any, conn: string, fill: any, settle: any) =>
  uc.prepareKrakenOrderMsg(
    { feed: 'fills', fills: [{ ...fill }] },
    'fills',
    ExchangeEnum.krakenUsdm,
    settle,
    conn,
  )

const summary = (reports: any[]) =>
  reports.map((r) => `${r.orderStatus} ${r.totalTradeQuantity}`)

test('connection B still reports FILLED after connection A settled the same order', async () => {
  const uc = connector()
  const fills = fillsFor('two-conn-seq')
  const settle = restFor(fills)
  const A: any[] = []
  const B: any[] = []
  for (const x of fills) A.push(...(await feed(uc, 'conn-a', x, settle)))
  for (const x of fills) B.push(...(await feed(uc, 'conn-b', x, settle)))
  assert.deepEqual(summary(A), ['PARTIALLY_FILLED 0.01', 'FILLED 0.02'])
  assert.deepEqual(summary(B), ['PARTIALLY_FILLED 0.01', 'FILLED 0.02'])
})

test('both connections report FILLED when each fill arrives on both at once', async () => {
  const uc = connector()
  const fills = fillsFor('two-conn-interleaved')
  const settle = restFor(fills)
  const A: any[] = []
  const B: any[] = []
  for (const x of fills) {
    const [ra, rb] = await Promise.all([
      feed(uc, 'conn-a', x, settle),
      feed(uc, 'conn-b', x, settle),
    ])
    A.push(...ra)
    B.push(...rb)
  }
  assert.deepEqual(summary(A), ['PARTIALLY_FILLED 0.01', 'FILLED 0.02'])
  assert.deepEqual(summary(B), ['PARTIALLY_FILLED 0.01', 'FILLED 0.02'])
})

test('a fill redelivered on the same connection is still reported FILLED once', async () => {
  const uc = connector()
  const fills = fillsFor('one-conn-redeliver')
  const settle = restFor(fills)
  const A: any[] = []
  for (const x of [...fills, ...fills]) {
    A.push(...(await feed(uc, 'conn-a', x, settle)))
  }
  assert.deepEqual(summary(A), ['PARTIALLY_FILLED 0.01', 'FILLED 0.02'])
})

test('the order event log line names the connection it went out on', () => {
  const line = streamLogLine('conn-b', {
    eventType: 'executionReport',
    uniqueMessageId: 'krakenfills{"order_id":"x"}',
  })
  assert.equal(line, 'conn-b msg krakenfills{"order_id":"x"}')
  // The `msg krakenfills{…}` tail stays parseable by the log readers.
  const at = line.indexOf('msg krakenfills')
  assert.deepEqual(JSON.parse(line.slice(at + 'msg krakenfills'.length)), {
    order_id: 'x',
  })
})
