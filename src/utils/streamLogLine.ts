/**
 * The log line for one outgoing user-stream event. Balance snapshots are named
 * by account and size only: their dedupe id carries every balance of the
 * account, several KB per event. Order events keep theirs.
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
    : `msg ${msg.uniqueMessageId}`
