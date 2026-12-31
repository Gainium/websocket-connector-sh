/**
 * Limits the ticker publishes that wait for a Redis reply.
 *
 * The Redis client queues every command without a limit and writes one socket
 * buffer per turn of the event loop. A worker short of CPU receives more
 * tickers in a turn than one buffer holds, so the queue grows, prices get older
 * and the heap runs out, even with a Redis that replies at once. Below the
 * limit every ticker is published at once. At the limit only the newest ticker
 * of each channel is kept, and it is sent as replies arrive.
 */

import { getHeapStatistics } from 'v8'
import type { RedisWrapper } from '../utils/redis'
import logger from '../utils/logger'

/**
 * These go out before any held ticker, so the limit also bounds how old a price
 * gets. A waiting publish holds about 2.5 KB, so this is about 12 MB.
 */
export const MAX_UNANSWERED_TICKERS = 5000
const LOG_EVERY_MS = 60_000

type Publisher = Pick<RedisWrapper, 'publish' | 'instance'>

export class TickerBacklog {
  /** Publishes without a reply, on the current Redis client only. */
  private unanswered = { count: 0 }
  private client: Publisher['instance']
  /**
   * Newest held message per channel, in the order the channels were held. Built
   * only when sent: a replaced one must cost a busy worker next to nothing.
   */
  private held: Map<string, () => string> = new Map()
  private skipped = 0
  private lastLog = 0

  constructor(private limit = MAX_UNANSWERED_TICKERS) {}

  publish(
    redis: Publisher,
    channel: string,
    msg: () => string,
    exchange: string,
  ) {
    const client = redis.instance
    if (client && client !== this.client) {
      // Commands left in a replaced client may never settle: stop counting them.
      this.client = client
      this.unanswered = { count: 0 }
      this.sendHeld(redis)
    }
    if (this.unanswered.count < this.limit) {
      return this.send(redis, channel, msg())
    }
    if (this.held.has(channel)) {
      this.skipped++
    }
    this.held.set(channel, msg)
    this.log(exchange)
  }

  private send(redis: Publisher, channel: string, msg: string) {
    const unanswered = this.unanswered
    unanswered.count++
    const done = () => {
      unanswered.count--
      if (unanswered === this.unanswered) {
        this.sendHeld(redis)
      }
    }
    Promise.resolve(redis.publish(channel, msg)).then(done, done)
  }

  /** Leaves either nothing held or no free place, so no ticker is overtaken. */
  private sendHeld(redis: Publisher) {
    for (const [channel, msg] of this.held) {
      if (this.unanswered.count >= this.limit) {
        return
      }
      this.held.delete(channel)
      this.send(redis, channel, msg())
    }
  }

  private log(exchange: string) {
    const now = Date.now()
    if (now - this.lastLog < LOG_EVERY_MS) {
      return
    }
    this.lastLog = now
    const heap = getHeapStatistics()
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)
    logger.warn(
      `${exchange} ticker backlog: ${this.unanswered.count} publishes wait for Redis, ${this.held.size} symbols held, ${this.skipped} older tickers skipped, heap ${mb(heap.used_heap_size)} of ${mb(heap.heap_size_limit)} MB`,
    )
    this.skipped = 0
  }
}

/** One per worker thread, like the Redis client whose queue it limits. */
export const tickerBacklog = new TickerBacklog()
