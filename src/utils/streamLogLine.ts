/**
 * The log line for one outgoing user-stream event. Balance snapshots are named
 * by account and size only: their dedupe id carries every balance of the
 * account, several KB per event. Order events keep theirs, prefixed with the
 * connection they went out on: one user can hold two connections to the same
 * venue account, and both relay the same order. The prefix leaves the
 * `msg <id>` tail intact for the readers that parse it (e.g. `msg krakenfills{…}`).
 */
export const streamLogLine = (
  id: string,
  msg: {
    eventType?: string
    uniqueMessageId?: string
    balances?: unknown[]
  },
): string =>
  msg.eventType === 'outboundAccountPosition'
    ? `msg outboundAccountPosition ${id} assets=${msg.balances?.length ?? 0}`
    : `${id} msg ${msg.uniqueMessageId}`
