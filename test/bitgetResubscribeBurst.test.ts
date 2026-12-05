/**
 * A reconnected Bitget socket re-arms all its topics in seconds.
 *
 * Run: `npm test` (node:test via ts-node/register, transpile-only).
 *
 * The client resubscribes every stored topic on open, in batches of 100. Each
 * request used to wait the steady 15 s spacing, so a full socket (10 batches)
 * needed over two minutes; a socket reconnecting faster than that dropped the
 * batches still queued and never armed the topics at the end of its list.
 * Drives the real `sendSubscribe` against a fake socket store; no network.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BaseWebsocketClient,
  subscribeSpacingMs,
} from '../bitget-custom/BaseWSClient'
import { IdMutex } from '../src/utils/mutex'

test('the venue limit of 240 subscribe requests per hour per connection still holds', () => {
  let elapsed = 0
  let sent = 0
  while (elapsed < 3_600_000) {
    sent += 1
    elapsed += subscribeSpacingMs(sent)
  }
  assert.ok(sent <= 240, `sent ${sent} requests in the first hour`)
})

test('a full socket (10 batches) is resubscribed within a few seconds of opening', async () => {
  const client: any = Object.create((BaseWebsocketClient as any).prototype)
  const sends: number[] = []
  client.subscribeQueue = new IdMutex()
  client.wsGeneration = new Map([['v2Public', 1]])
  client.subscribesSent = new Map([['v2Public', 0]])
  client.wsStore = { isWsOpen: () => true }
  client.tryWsSend = () => sends.push(Date.now())
  const start = Date.now()
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      client.sendSubscribe('v2Public', 1, `batch-${i}`),
    ),
  )
  assert.equal(sends.length, 10)
  assert.ok(
    Date.now() - start < 5_000,
    `took ${Date.now() - start} ms to send all 10 batches`,
  )
})
