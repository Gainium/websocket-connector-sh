/**
 * Aster futures user data stream (listenKey), Binance-USDⓈ-M shaped.
 *
 * Lifecycle:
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
import {
  AsterCredentials,
  AsterHosts,
  AsterRestError,
  asterHosts,
  asterSignedRequest,
  isAsterAuthReject,
} from './asterSign'

export type AsterUserStreamOptions = {
  creds: AsterCredentials
  hosts?: AsterHosts
  keepaliveMs?: number
  reconnectMs?: number
  maxReconnectMs?: number
  openTimeoutMs?: number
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

export class AsterUserStream extends EventEmitter {
  private hosts: AsterHosts
  private keepaliveMs: number
  private reconnectMs: number
  private maxReconnectMs: number
  private openTimeoutMs: number
  private ws: WebSocket | null = null
  private listenKey = ''
  private keepaliveTimer: NodeJS.Timeout | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private stopped = false
  private failures = 0

  constructor(private opts: AsterUserStreamOptions) {
    super()
    this.hosts = opts.hosts ?? asterHosts()
    this.keepaliveMs = opts.keepaliveMs ?? 30 * 60 * 1000
    this.reconnectMs = opts.reconnectMs ?? 3500
    this.maxReconnectMs = opts.maxReconnectMs ?? 60 * 1000
    this.openTimeoutMs = opts.openTimeoutMs ?? 30 * 1000
  }

  get wsUrl() {
    return this.listenKey ? `${this.hosts.ws}/ws/${this.listenKey}` : ''
  }

  private request<T>(method: 'POST' | 'PUT', params = {}) {
    return asterSignedRequest<T>(
      method,
      LISTEN_KEY_PATH,
      params,
      this.opts.creds,
      this.hosts,
      this.opts.fetchImpl,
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

  private connect() {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve()
      }
      const timer = setTimeout(
        () => done(new Error('Aster user stream open timeout')),
        this.openTimeoutMs,
      )
      this.createListenKey()
        .then(() => {
          if (this.stopped) {
            return done(new Error('Aster user stream stopped'))
          }
          const ws = this.opts.createSocket
            ? this.opts.createSocket(this.wsUrl)
            : new WebSocket(this.wsUrl)
          this.ws = ws
          ws.on('open', () => {
            this.failures = 0
            this.emit('open', { wsUrl: `${this.hosts.ws}/ws/<listenKey>` })
            done()
          })
          ws.on('message', (data: WebSocket.RawData) => this.onFrame(data))
          ws.on('error', (err: Error) => {
            this.emit('exception', {
              message: err?.message ?? String(err),
              auth: false,
            } as AsterStreamException)
            done(err)
          })
          ws.on('close', (code: number) => {
            if (this.ws === ws) {
              this.ws = null
            }
            this.emit('close', { code })
            done(new Error(`Aster user stream closed before open (${code})`))
            if (!this.stopped && this.ws === null) {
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
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer)
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.keepaliveTimer = null
    this.reconnectTimer = null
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

export default AsterUserStream
