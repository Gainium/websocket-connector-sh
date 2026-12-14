/**
 * Aster futures v3 request signing (the agent-signed "business" calls).
 *
 * Aster has no HMAC keys. A signed call carries `user` (the main wallet),
 * `signer` (the agent wallet the user approved) and a microsecond `nonce`; the
 * agent then signs the EXACT query string as an EIP-712 message
 *
 *   domain  { name: 'AsterSignTransaction', version: '1', chainId, verifyingContract: 0x0 }
 *   types   { Message: [{ name: 'msg', type: 'string' }] }
 *   value   { msg: <query string> }
 *
 * with chainId 1666 on mainnet and 714 on testnet, and appends
 * `&signature=0x…`. This file implements just that one typed-data shape with
 * the noble primitives the workspace already ships, rather than pulling in a
 * full Ethereum library for a single message type.
 *
 * Only the user stream lives here (listenKey create / keepalive); order
 * placement is the exchange connector's job.
 */
import { keccak_256 } from '@noble/hashes/sha3'
import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha2'
import * as secp from '@noble/secp256k1'

// noble-secp256k1 v2 needs an HMAC for deterministic (RFC 6979) signing.
if (!secp.etc.hmacSha256Sync) {
  secp.etc.hmacSha256Sync = (k: Uint8Array, ...m: Uint8Array[]) =>
    hmac(sha256, k, secp.etc.concatBytes(...m))
}

export const ASTER_MAINNET_CHAIN_ID = 1666
export const ASTER_TESTNET_CHAIN_ID = 714

export type AsterHosts = {
  rest: string
  ws: string
  chainId: number
  testnet: boolean
}

/** `ASTERENV=demo` selects the testnet, as in the exchange connector. */
export const isAsterTestnet = (env = process.env.ASTERENV) =>
  `${env ?? ''}`.toLowerCase() === 'demo' ||
  `${env ?? ''}`.toLowerCase() === 'testnet'

export const asterHosts = (testnet = isAsterTestnet()): AsterHosts =>
  testnet
    ? {
        rest: 'https://fapi.asterdex-testnet.com',
        ws: 'wss://fstream.asterdex-testnet.com',
        chainId: ASTER_TESTNET_CHAIN_ID,
        testnet: true,
      }
    : {
        rest: 'https://fapi.asterdex.com',
        ws: 'wss://fstream.asterdex.com',
        chainId: ASTER_MAINNET_CHAIN_ID,
        testnet: false,
      }

/**
 * Aster spot: `sapi` REST (`/api/v3/*`) and `sstream` WebSocket. Signed spot
 * calls use the same agent `Message{msg}` signature and chain id as futures.
 */
export const asterSpotHosts = (testnet = isAsterTestnet()): AsterHosts =>
  testnet
    ? {
        rest: 'https://sapi.asterdex-testnet.com',
        ws: 'wss://sstream.asterdex-testnet.com',
        chainId: ASTER_TESTNET_CHAIN_ID,
        testnet: true,
      }
    : {
        rest: 'https://sapi.asterdex.com',
        ws: 'wss://sstream.asterdex.com',
        chainId: ASTER_MAINNET_CHAIN_ID,
        testnet: false,
      }

const utf8 = (s: string) => new TextEncoder().encode(s)
const hexToBytes = (hex: string) => secp.etc.hexToBytes(hex.replace(/^0x/, ''))
const bytesToHex = (b: Uint8Array) => secp.etc.bytesToHex(b)

/** 32-byte big-endian word, as `abi.encode` lays out a uint256. */
const uint256 = (n: number | bigint) => {
  const out = new Uint8Array(32)
  let v = BigInt(n)
  for (let i = 31; i >= 0 && v > 0n; i--) {
    out[i] = Number(v & 0xffn)
    v >>= 8n
  }
  return out
}

const DOMAIN_TYPEHASH = keccak_256(
  utf8(
    'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)',
  ),
)
const MESSAGE_TYPEHASH = keccak_256(utf8('Message(string msg)'))

const domainSeparator = (chainId: number) =>
  keccak_256(
    secp.etc.concatBytes(
      DOMAIN_TYPEHASH,
      keccak_256(utf8('AsterSignTransaction')),
      keccak_256(utf8('1')),
      uint256(chainId),
      new Uint8Array(32), // verifyingContract = address(0)
    ),
  )

/** The EIP-712 digest of `Message{msg}` under Aster's domain. */
export const asterMessageDigest = (msg: string, chainId: number) =>
  keccak_256(
    secp.etc.concatBytes(
      new Uint8Array([0x19, 0x01]),
      domainSeparator(chainId),
      keccak_256(secp.etc.concatBytes(MESSAGE_TYPEHASH, keccak_256(utf8(msg)))),
    ),
  )

/** `0x` + r(32) + s(32) + v(1, 27/28) — what `signTypedData` returns. */
export const signAsterMessage = (
  privateKey: string,
  msg: string,
  chainId: number,
) => {
  const sig = secp.sign(
    asterMessageDigest(msg, chainId),
    hexToBytes(privateKey),
  )
  return `0x${bytesToHex(sig.toCompactRawBytes())}${(27 + sig.recovery)
    .toString(16)
    .padStart(2, '0')}`
}

/** The checksum-free (lowercase) EVM address of a private key. */
export const asterAddressOf = (privateKey: string) => {
  const pub = secp.getPublicKey(hexToBytes(privateKey), false)
  return `0x${bytesToHex(keccak_256(pub.slice(1)).slice(-20))}`
}

/**
 * Microsecond nonce, strictly increasing per signer within this process.
 *
 * Aster keeps the last 100 nonces per agent, within ±60 s of server time. Two
 * processes signing for one agent (this stream and the exchange connector)
 * collide only on the exact same microsecond value; the sub-millisecond part
 * is randomised so that is negligible, and a `Nonce used` reply is retried
 * once with a fresh nonce by the caller.
 */
const lastNonceBySigner = new Map<string, number>()
export const asterNonce = (signer: string) => {
  const key = signer.toLowerCase()
  const now = Date.now() * 1000 + Math.floor(Math.random() * 1000)
  const prev = lastNonceBySigner.get(key) ?? 0
  const next = now > prev ? now : prev + 1
  lastNonceBySigner.set(key, next)
  return next
}

/** Query string in insertion order, the form Aster verifies byte for byte. */
export const asterQueryString = (params: Record<string, unknown>) =>
  Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .map((k) => `${k}=${encodeURIComponent(String(params[k]))}`)
    .join('&')

export type AsterCredentials = {
  /** Main wallet address. */
  user: string
  /** Agent wallet address; derived from `signerKey` when omitted. */
  signer?: string
  /** Agent wallet private key. */
  signerKey: string
}

/**
 * The full signed query string for one agent-signed call:
 * `<params>&user=…&signer=…&nonce=…&signature=0x…`.
 */
export const signAsterQuery = (
  creds: AsterCredentials,
  params: Record<string, unknown>,
  chainId: number,
  nonce?: number,
) => {
  const signer = creds.signer || asterAddressOf(creds.signerKey)
  const q = asterQueryString({
    ...params,
    user: creds.user,
    signer,
    nonce: nonce ?? asterNonce(signer),
  })
  return `${q}&signature=${signAsterMessage(creds.signerKey, q, chainId)}`
}

export type AsterRestError = Error & {
  status?: number
  code?: number
  msg?: string
}

/**
 * Refusals that reconnecting cannot fix: the agent is gone or was never
 * approved, the signature is not the agent's, or the wallet has not deposited.
 * `-1000` is overloaded (`No agent found` vs `Nonce used`), so it is judged by
 * the message, never by the code alone.
 */
export const isAsterAuthReject = (err: {
  code?: number
  msg?: string
  message?: string
  status?: number
}) => {
  const text = `${err?.msg ?? ''} ${err?.message ?? ''}`
  if (/nonce used/i.test(text)) return false
  if (/no agent found|signature check failed|agent .*expired/i.test(text)) {
    return true
  }
  if (Number(err?.code) === -5050) return true
  return Number(err?.status) === 401
}

export const isAsterNonceReject = (err: { msg?: string; message?: string }) =>
  /nonce used/i.test(`${err?.msg ?? ''} ${err?.message ?? ''}`)

/**
 * One agent-signed REST call. A `Nonce used` refusal (another process signed
 * the same microsecond) is retried once with a fresh nonce.
 */
export const asterSignedRequest = async <T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  params: Record<string, unknown>,
  creds: AsterCredentials,
  hosts: AsterHosts = asterHosts(),
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<T> => {
  let lastErr: AsterRestError | undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    const q = signAsterQuery(creds, params, hosts.chainId)
    const res = await fetchImpl(`${hosts.rest}${path}?${q}`, {
      method,
      // Spot (sapi) refuses a GET that declares a form body; the parameters
      // are always in the query string anyway.
      ...(method === 'GET'
        ? {}
        : { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }),
      // A hung request must fail, not hold the caller's open/keepalive.
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    let body: any
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { msg: text }
    }
    const failed =
      !res.ok ||
      (body &&
        typeof body.code === 'number' &&
        body.code !== 200 &&
        body.code < 0)
    if (!failed) {
      return body as T
    }
    const err = new Error(
      `Aster ${method} ${path} ${res.status} ${body?.code ?? ''} ${body?.msg ?? text}`.trim(),
    ) as AsterRestError
    err.status = res.status
    err.code = body?.code
    err.msg = body?.msg
    lastErr = err
    if (!isAsterNonceReject(err)) {
      throw err
    }
  }
  throw lastErr as AsterRestError
}
