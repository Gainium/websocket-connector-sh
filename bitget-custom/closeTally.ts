/**
 * Counts the drops of one Bitget socket and decides when to log them.
 *
 * A socket that drops every half-minute would flood the log with one line per
 * drop, so a line is written at most once per `CLOSE_LOG_INTERVAL_MS`. Each
 * line carries the drops since the previous line grouped by cause (close
 * code, reason, or our own pong timeout) and the running total, so nothing is
 * lost by the rate limit except the last few drops before a quiet period.
 */
export const CLOSE_LOG_INTERVAL_MS = 60_000

export type CloseTally = {
  /** Drops since the client was created. */
  total: number
  /** Drops since the last logged line, by cause. */
  pending: Record<string, number>
  lastLogAt: number
}

export function newCloseTally(): CloseTally {
  return { total: 0, pending: {}, lastLogAt: 0 }
}

/** `code 1006` / `code 1000 "Bye"` / `pong timeout` — one bucket per cause. */
export function closeCause(
  event: { code?: number; reason?: unknown } | undefined,
  pongTimedOut: boolean,
): string {
  if (pongTimedOut) {
    return 'pong timeout'
  }
  const code = event?.code ?? 'none'
  const reason = `${event?.reason ?? ''}`.trim().slice(0, 80)
  return reason ? `code ${code} "${reason}"` : `code ${code}`
}

/**
 * Record one drop. Returns the text of a log line when one is due, `null`
 * while the drop is held back by the rate limit.
 */
export function recordClose(
  tally: CloseTally,
  cause: string,
  now: number,
): string | null {
  tally.total += 1
  tally.pending[cause] = (tally.pending[cause] ?? 0) + 1
  if (tally.lastLogAt && now - tally.lastLogAt < CLOSE_LOG_INTERVAL_MS) {
    return null
  }
  const since = Object.entries(tally.pending)
    .sort((a, b) => b[1] - a[1])
    .map(([c, n]) => `${c} x${n}`)
    .join(', ')
  tally.pending = {}
  tally.lastLogAt = now
  return `closed (${cause}), reconnect #${tally.total}; since last line: ${since}`
}
