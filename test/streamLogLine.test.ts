import test from 'node:test'
import assert from 'node:assert/strict'
import { streamLogLine } from '../src/utils/streamLogLine'

test('a balance snapshot is logged by account and size, never its amounts', () => {
  const line = streamLogLine('acc', {
    eventType: 'outboundAccountPosition',
    balances: [{ asset: 'BTC', free: '123.45' }],
    uniqueMessageId: 'outboundAccountPositionu[{"asset":"BTC","free":"123.45"}]',
  })
  assert.equal(line, 'msg outboundAccountPosition acc assets=1')
})

test('order events keep the full id', () => {
  const msg = { eventType: 'executionReport', uniqueMessageId: 'executionReport1X' }
  assert.equal(streamLogLine('acc', msg), 'acc msg executionReport1X')
})
