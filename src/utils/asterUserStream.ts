/**
 * Aster user data stream (listenKey): futures (Binance-USDⓈ-M shaped) or spot
 * (Binance spot shaped, `market: 'spot'`).
 *
 * Spot differs only in where the key lives: `POST|PUT /api/v3/listenKey` on
 * `sapi…` (same agent signature) and the socket on `sstream…/ws/<key>`, which
 * delivers `executionReport` and `outboundAccountPosition`.
 *
 * Lifecycle (futures paths shown):
 * - `POST /fapi/v3/listenKey` (agent-signed, see `asterSign.ts`) → a key valid
 *   for 60 minutes; an account with an active key gets the same key back.
 * - `wss://fstream…/ws/<listenKey>` delivers `ORDER_TRADE_UPDATE`,
 *   `ACCOUNT_UPDATE`, `ACCOUNT_CONFIG_UPDATE`, `listenKeyExpired`.
 * - `PUT /fapi/v3/listenKey` every `keepaliveMs` (30 min) extends it.
 * - A connection lives at most 24 h. Any close that we did not ask for, a
 *   `listenKeyExpired` event or a failed keepalive re-creates the key and
 *   re-dials, with a growing delay.
 *
 * The key is never DELETEd on stop: every room of the same account shares one
 * key (POST returns the active one), so deleting it would cut the others off.
 * An unused key simply expires.
 *
 * Events: `message` (parsed frame), `open`, `reconnecting`, `reconnected`,
 * `close`, `exception` (`{ message, code?, status?, auth }`). An `auth`
 * exception (no agent, bad signature, no deposit) stops the reconnect loop:
 * retrying cannot fix it, and the owner applies its auth cooldown.
 */
import EventEmitter from 'events'
import WebSocket from 'ws'
import { parseBinanceWsFrame } from '../binance-custom/losslessOrderId'
import { convert } from './binance'
import {
  AsterCredentials,
  AsterHosts,
  AsterRestError,
  asterHosts,
  asterSignedRequest,
  asterSpotHosts,
  isAsterAuthReject,
} from './asterSign'

export type AsterUserStreamOptions = {
  creds: AsterCredentials
  /** `futures` (default) or `spot`: picks the listenKey path and hosts. */
  market?: 'futures' | 'spot'
  hosts?: AsterHosts
  keepaliveMs?: number
  reconnectMs?: number
  maxReconnectMs?: number
  openTimeoutMs?: number
  /** Client ping interval. */
  pingMs?: number
  /** No pong and no frame for this long → the socket is terminated. */
  pongTimeoutMs?: number
  /** Per REST call (listenKey POST/PUT). */
  requestTimeoutMs?: number
  fetchImpl?: typeof fetch
  /** Injectable for tests. */
  createSocket?: (url: string) => WebSocket
}

export type AsterStreamException = {
  message: string
  code?: number
  status?: number
  auth: boolean
}

const LISTEN_KEY_PATH = '/fapi/v3/listenKey'
const SPOT_LISTEN_KEY_PATH = '/api/v3/listenKey'

export class AsterUserStream extends EventEmitter {
  private hosts: AsterHosts
  private listenKeyPath: string
  private keepaliveMs: number
  private reconnectMs: number
  private maxReconnectMs: number
  private openTimeoutMs: number
  private ws: WebSocket | null = null
  private listenKey = ''
  private keepaliveTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private stopped = false
  private failures = 0
  private attemptGen = 0
  private lastSeen = 0
  private pingMs: number
  private pongTimeoutMs: number

  constructor(private opts: AsterUserStreamOptions) {
    super()
    const spot = opts.market === 'spot'
    this.hosts = opts.hosts ?? (spot ? asterSpotHosts() : asterHosts())
    this.listenKeyPath = spot ? SPOT_LISTEN_KEY_PATH : LISTEN_KEY_PATH
    this.keepaliveMs = opts.keepaliveMs ?? 30 * 60 * 1000
    this.reconnectMs = opts.reconnectMs ?? 3500
    this.maxReconnectMs = opts.maxReconnectMs ?? 60 * 1000
    this.openTimeoutMs = opts.openTimeoutMs ?? 30 * 1000
    this.pingMs = opts.pingMs ?? 30 * 1000
    this.pongTimeoutMs = opts.pongTimeoutMs ?? 75 * 1000
  }

  get wsUrl() {
    return this.listenKey ? `${this.hosts.ws}/ws/${this.listenKey}` : ''
  }

  private request<T>(method: 'POST' | 'PUT', params = {}) {
    return asterSignedRequest<T>(
      method,
      this.listenKeyPath,
      params,
      this.opts.creds,
      this.hosts,
      this.opts.fetchImpl,
      this.opts.requestTimeoutMs ?? Math.min(10_000, this.openTimeoutMs),
    )
  }

  private toException(err: unknown): AsterStreamException {
    const e = err as AsterRestError
    return {
      message: e?.message ?? String(err),
      code: e?.code,
      status: e?.status,
      auth: isAsterAuthReject(e ?? {}),
    }
  }

  /** Create (or fetch the active) listenKey. */
  async createListenKey() {
    const res = await this.request<{ listenKey?: string }>('POST')
    if (!res?.listenKey) {
      throw new Error(`Aster listenKey missing in response`)
    }
    this.listenKey = res.listenKey
    return this.listenKey
  }

  async keepalive() {
    await this.request('PUT')
  }

  /** Resolves once the socket is open; rejects on a refusal or timeout. */
  async start() {
    this.stopped = false
    await this.connect()
    this.armKeepalive()
  }

  /**
   * One attempt: listenKey, then a socket. Settles exactly once. Whatever this
   * attempt produced after it already settled (timed out, superseded by a
   * newer attempt, or `stop()`ped) is closed, never adopted: a slow POST that
   * answers after its timeout must not open a second socket on the same key.
   * A failure BEFORE the socket opened only rejects; the caller decides
   * whether to retry, so a failed first handshake is not reported as a
   * reconnect.
   */
  private connect() {
    const attempt = ++this.attemptGen
    return new Promise<void>((resolve, reject) => {
      let settled = false
      let ws: WebSocket | null = null
      const stale = () => settled || this.stopped || attempt !== this.attemptGen
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) {
          // Never leave a not-yet-open socket of a failed attempt behind.
          if (ws) this.discard(ws)
          reject(err)
        } else resolve()
      }
      const timer = setTimeout(
        () => done(new Error('Aster user stream open timeout')),
        this.openTimeoutMs,
      )
      this.createListenKey()
        .then(() => {
          if (stale()) {
            return done(new Error('Aster user stream attempt superseded'))
          }
          const sock = this.opts.createSocket
            ? this.opts.createSocket(this.wsUrl)
            : new WebSocket(this.wsUrl)
          ws = sock
          this.ws = sock
          let opened = false
          sock.on('open', () => {
            if (stale()) {
              this.discard(sock)
              return
            }
            opened = true
            this.failures = 0
            this.armHeartbeat(sock)
            this.emit('open', { wsUrl: `${this.hosts.ws}/ws/<listenKey>` })
            done()
          })
          sock.on('message', (data: WebSocket.RawData) => {
            this.lastSeen = Date.now()
            this.onFrame(data)
          })
          sock.on('pong', () => {
            this.lastSeen = Date.now()
          })
          sock.on('error', (err: Error) => {
            this.emit('exception', {
              message: err?.message ?? String(err),
              auth: false,
            } as AsterStreamException)
            done(err)
          })
          sock.on('close', (code: number) => {
            this.clearHeartbeat()
            // A closed socket is finished: nothing from it may reach the
            // owner again, whatever the transport does next.
            sock.removeAllListeners('message')
            sock.removeAllListeners('pong')
            sock.removeAllListeners('close')
            sock.on('error', () => null)
            try {
              sock.terminate?.()
            } catch {
              /* already closed */
            }
            const current = this.ws === sock
            if (current) {
              this.ws = null
            }
            this.emit('close', { code })
            if (!opened) {
              done(new Error(`Aster user stream closed before open (${code})`))
              return
            }
            if (current && !this.stopped) {
              this.scheduleReconnect()
            }
          })
        })
        .catch((err) => {
          const ex = this.toException(err)
          this.emit('exception', ex)
          done(err instanceof Error ? err : new Error(ex.message))
        })
    })
  }

  /** Close a socket for good: no events from it reach the owner again. */
  private discard(ws: WebSocket) {
    if (this.ws === ws) this.ws = null
    ws.removeAllListeners('message')
    ws.removeAllListeners('close')
    ws.removeAllListeners('open')
    ws.on('error', () => null)
    try {
      ws.terminate?.()
    } catch {
      try {
        ws.close()
      } catch {
        /* already gone */
      }
    }
  }

  /**
   * Client-side heartbeat. A half-open socket (the peer vanished without a
   * FIN) never fires `close`, and the REST keepalive keeps succeeding, so
   * without this the stream goes deaf with no signal. Ping every `pingMs`;
   * no pong and no frame for `pongTimeoutMs` → terminate, and the close path
   * re-dials.
   */
  private armHeartbeat(ws: WebSocket) {
    this.clearHeartbeat()
    this.lastSeen = Date.now()
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws) {
        this.clearHeartbeat()
        return
      }
      if (Date.now() - this.lastSeen > this.pongTimeoutMs) {
        this.emit('exception', {
          message: `Aster user stream silent for ${this.pongTimeoutMs}ms, terminating`,
          auth: false,
        } as AsterStreamException)
        this.clearHeartbeat()
        try {
          ws.terminate()
        } catch {
          ws.close()
        }
        return
      }
      try {
        ws.ping()
      } catch {
        /* a dead socket is caught by the silence check */
      }
    }, this.pingMs)
  }

  private clearHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private onFrame(data: WebSocket.RawData) {
    let msg: any
    try {
      msg = parseBinanceWsFrame(data.toString())
    } catch {
      return
    }
    // Combined-stream envelope, in case the venue ever wraps it.
    if (msg && msg.stream && msg.data) {
      msg = msg.data
    }
    if (msg?.e === 'listenKeyExpired') {
      this.emit('message', msg)
      this.recycle('listenKey expired')
      return
    }
    this.emit('message', msg)
  }

  private armKeepalive() {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
    this.keepaliveTimer = setInterval(() => {
      this.keepalive().catch((err) => {
        const ex = this.toException(err)
        this.emit('exception', ex)
        if (!ex.auth) {
          this.recycle(`keepalive failed: ${ex.message}`)
        }
      })
    }, this.keepaliveMs)
  }

  /** Drop the socket; the close handler re-creates the key and re-dials. */
  private recycle(_why: string) {
    const ws = this.ws
    if (!ws) {
      this.scheduleReconnect()
      return
    }
    try {
      ws.close()
    } catch {
      ws.terminate?.()
    }
  }

  private scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(
      this.reconnectMs * 2 ** Math.min(this.failures, 5),
      this.maxReconnectMs,
    )
    this.failures++
    this.emit('reconnecting', { delay })
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null
      if (this.stopped) return
      try {
        await this.connect()
        this.emit('reconnected', {})
      } catch (err) {
        const ex = this.toException(err)
        if (ex.auth) {
          // Owner decides (auth cooldown); retrying cannot fix it.
          return
        }
        if (!this.ws) this.scheduleReconnect()
      }
    }, delay)
  }

  stop() {
    this.stopped = true
    this.attemptGen++
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.keepaliveTimer = null
    this.reconnectTimer = null
    this.clearHeartbeat()
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.removeAllListeners('message')
      ws.on('error', () => null)
      try {
        ws.close()
      } catch {
        ws.terminate?.()
      }
    }
  }
}

/**
 * One Aster spot user-stream frame → the Binance spot report the bot engine
 * reads (`executionReport`, `outboundAccountPosition`), or null.
 *
 * Aster's spot `executionReport` has no `C` (original client order id); its
 * `c` is the order's own client id on every state, cancels included. The
 * engine identifies a CANCELED report by `originalClientOrderId`, so it is
 * filled from `c` when `C` is absent. `outboundAccountPosition` carries `T`
 * instead of Binance's `u`. The fee (`n`/`N`) is passed through as given: a
 * fee charged in ASTER keeps its asset.
 */
export const convertAsterSpot = (data: any) => {
  if (!data || typeof data !== 'object') return null
  const out = convert(data) as Record<string, unknown> | null
  if (!out) return null
  if (data.e === 'executionReport') {
    out.originalClientOrderId = data.C ? data.C : (data.c ?? '')
  }
  if (data.e === 'outboundAccountPosition' && out.lastAccountUpdate == null) {
    out.lastAccountUpdate = data.T
  }
  return out
}

export default AsterUserStream
