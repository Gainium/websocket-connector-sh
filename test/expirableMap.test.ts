process.env.NODE_ENV = 'testing'

/** Spec 038. Run: `npm test`. No network. */
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import ExpirableMap from '../src/utils/expirableMap'
import UserConnector from '../src/userStream'
import { ExchangeEnum } from '../src/utils/common'

const HOUR = 60 * 60 * 1000

const withClock = (fn: () => void | Promise<void>) => async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    await fn()
  } finally {
    mock.timers.reset()
  }
}

test(
  'spec 038 §4.1: setting a key again restarts its own time only',
  withClock(() => {
    const m = new ExpirableMap<string, number>(100)
    m.set('a', 1).set('b', 1)
    mock.timers.tick(60)
    m.set('a', 2)
    mock.timers.tick(60)
    assert.equal(m.get('a'), 2)
    assert.equal(m.has('b'), false)
    mock.timers.tick(40)
    assert.equal(m.has('a'), false)
  }),
)

test(
  'spec 038 §4.2: an entry set once expires on time',
  withClock(() => {
    const m = new ExpirableMap<string, number>(100)
    m.set('a', 1)
    mock.timers.tick(99)
    assert.equal(m.get('a'), 1)
    mock.timers.tick(1)
    assert.equal(m.has('a'), false)
  }),
)

test(
  'spec 038 §4.3: a deleted or cleared key gets its full time when set again',
  withClock(() => {
    const m = new ExpirableMap<string, number>(100)
    m.set('a', 1).set('b', 1)
    mock.timers.tick(60)
    assert.equal(m.delete('a'), true)
    m.set('a', 2)
    m.clear()
    m.set('b', 2)
    mock.timers.tick(60)
    assert.equal(m.has('a'), false)
    assert.equal(m.get('b'), 2)
  }),
)

test(
  'spec 038 §4.4: the shared timer still empties the map after the last set',
  withClock(() => {
    const m = new ExpirableMap<string, number>(100, true, true)
    m.set('a', 1)
    mock.timers.tick(60)
    m.set('b', 1)
    mock.timers.tick(100)
    assert.equal(m.size, 0)
  }),
)

test('spec 038 §4.5: a pending timer does not hold the process open', () => {
  const before = process.getActiveResourcesInfo().filter((r) => r === 'Timeout')
  const m = new ExpirableMap<string, number>(HOUR, true)
  m.set('a', 1).set('a', 2)
  const after = process.getActiveResourcesInfo().filter((r) => r === 'Timeout')
  assert.equal(after.length, before.length)
})

test(
  'spec 038 §4.6: a fill after a day on the book still names its pair',
  withClock(async () => {
    const uc = new UserConnector(true) as any
    uc.getKrakenMaps = async () => ({
      wsnameToNormalized: new Map([['ABC/USDC', 'ABCUSDC']]),
    })
    const emit = async (entry: Record<string, unknown>) => {
      const [out] = await uc.prepareKrakenOrderMsg(
        {
          channel: 'executions',
          type: 'update',
          data: [
            {
              order_id: 'O038AA-AAAAA-AAAAAA',
              cl_ord_id: 'GRID-RO-0000000038',
              side: 'buy',
              order_type: 'limit',
              order_qty: 100,
              timestamp: '2026-01-01T00:00:00.000Z',
              ...entry,
            },
          ],
        },
        'executions',
        ExchangeEnum.kraken,
      )
      return out
    }
    const named = {
      exec_type: 'new',
      order_status: 'new',
      symbol: 'ABC/USDC',
      limit_price: 0.07361,
      cum_qty: 0,
      cum_cost: 0,
    }
    await emit(named)
    mock.timers.tick(22 * HOUR)
    await emit(named)
    mock.timers.tick(3 * HOUR)
    const filled = await emit({
      exec_type: 'filled',
      order_status: 'filled',
      avg_price: 0.07361,
      cum_qty: 100,
      cum_cost: 7.361,
    })
    assert.equal(filled.orderStatus, 'FILLED')
    assert.equal(filled.symbol, 'ABCUSDC')
  }),
)
