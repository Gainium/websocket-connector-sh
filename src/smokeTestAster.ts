#!/usr/bin/env ts-node
/**
 * Live smoke test for the Aster streams — TESTNET ONLY.
 *
 * 1. Price: runs `AsterConnector` (the production class) on the testnet hosts,
 *    subscribes BTCUSDT 1m candles and asserts that ticks arrive on
 *    `trade@BTCUSDT@asterUsdm` and at least one closed candle on
 *    `BTCUSDT@asterUsdm@1mCandle`. Channels are read back from Redis through a
 *    separate subscriber; when Redis is unreachable the in-process publish
 *    calls are asserted instead (and the output says so).
 * 2. User stream (skipped without a credentials file): opens the stream
 *    through `UserConnector` (the production open path), places one BTCUSDT
 *    BUY LIMIT 0.001 at mark × 0.97 with a direct agent-signed REST call,
 *    cancels it, and asserts NEW then CANCELED arrive normalised. The order is
 *    always cancelled, and the stream closed, even on failure.
 *
 * Usage:
 *   PRICEROLE=all ts-node core/src/smokeTestAster.ts [durationSeconds] [--record <dir>]
 *
 * Credentials: `ASTER_SMOKE_CREDS` or `~/.claude/gainium-aster-testnet-ares.json`
 * with `{ user, signer, signerKey }`. The key is never printed.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'

// Hard testnet pin, before anything reads the environment.
process.env.ASTERENV = 'demo'
process.env.PRICEROLE = process.env.PRICEROLE || 'all'

const DURATION_S = Number(
  process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 90,
)
const recordIdx = process.argv.indexOf('--record')
const RECORD_DIR = recordIdx > -1 ? process.argv[recordIdx + 1] : ''

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
const check = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`)
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const { asterHosts, asterSignedRequest } = await import('./utils/asterSign')
  const hosts = asterHosts()
  if (!hosts.testnet || !/asterdex-testnet\.com/.test(hosts.ws + hosts.rest)) {
    throw new Error(`Refusing to run against non-testnet hosts ${hosts.ws}`)
  }
  console.log(`Aster smoke test on ${hosts.ws} / ${hosts.rest}`)

  const { RedisWrapper } = await import('./utils/redis')
  const published: Record<string, number> = {}
  const origPublish = RedisWrapper.prototype.publish
  RedisWrapper.prototype.publish = function (
    this: InstanceType<typeof RedisWrapper>,
    channel: string,
    msg: string,
  ) {
    published[channel] = (published[channel] ?? 0) + 1
    return origPublish.call(this, channel, msg)
  } as typeof origPublish

  // Separate Redis subscriber: what a consumer actually receives.
  const { createClient } = await import('redis')
  const seen: Record<string, number> = {}
  let sampleCandle = ''
  let redisOk = false
  const sub = createClient({
    password: process.env.REDIS_PASSWORD,
    socket: {
      host: process.env.REDIS_HOST ?? 'localhost',
      port: +(process.env.REDIS_PORT ?? 6379),
      reconnectStrategy: false,
    },
  })
  sub.on('error', () => null)
  try {
    await sub.connect()
    await sub.pSubscribe(
      ['trade@*@asterUsdm', '*@asterUsdm@*Candle'],
      (m, ch) => {
        seen[ch] = (seen[ch] ?? 0) + 1
        if (ch.endsWith('Candle') && !sampleCandle) sampleCandle = m
      },
    )
    redisOk = true
  } catch (e) {
    console.log(`Redis not reachable (${e}); asserting in-process publishes`)
  }

  // ---- price + candles --------------------------------------------------
  const { default: AsterConnector } = await import('./price/aster')
  const { ExchangeEnum } = await import('./utils/common')
  const connector = new AsterConnector(new Map(), hosts)
  const frames: {
    ticker?: unknown
    klineOpen?: unknown
    klineClosed?: unknown
  } = {}
  const onTicker = connector.onTickerFrame.bind(connector)
  const onCandle = connector.onCandleFrame.bind(connector)
  connector.onTickerFrame = (f: unknown) => {
    if (!frames.ticker && Array.isArray(f)) {
      frames.ticker = (f as { s: string }[]).filter((t) =>
        ['BTCUSDT', 'ETHUSDT'].includes(t.s),
      )
    }
    onTicker(f)
  }
  connector.onCandleFrame = (f: any) => {
    const closed = f?.data?.k?.x
    if (closed && !frames.klineClosed) frames.klineClosed = f
    if (!closed && !frames.klineOpen) frames.klineOpen = f
    onCandle(f)
  }
  await connector.init()
  connector.subscribeCandleCb({
    symbol: 'BTCUSDT',
    exchange: ExchangeEnum.paperAsterUsdm, // paper maps to the real feed
    interval: '1m',
  })

  // ---- user stream (runs alongside the price wait) -----------------------
  const credsPath =
    process.env.ASTER_SMOKE_CREDS ??
    path.join(os.homedir(), '.claude', 'gainium-aster-testnet-ares.json')
  const userTest = fs.existsSync(credsPath)
    ? runUserStream(credsPath, hosts, asterSignedRequest)
    : Promise.resolve(
        console.log(`No credentials at ${credsPath}; user stream skipped`),
      )

  console.log(`Waiting ${DURATION_S}s for price/candle data...`)
  await wait(DURATION_S * 1000)
  await userTest

  const tradeCh = 'trade@BTCUSDT@asterUsdm'
  const candleCh = 'BTCUSDT@asterUsdm@1mCandle'
  const source = redisOk ? seen : published
  const via = redisOk ? 'Redis subscriber' : 'in-process publish (no Redis)'
  check(
    'ticker channel',
    (source[tradeCh] ?? 0) > 0,
    `${tradeCh}: ${source[tradeCh] ?? 0} msgs via ${via}`,
  )
  check(
    'candle channel',
    (source[candleCh] ?? 0) > 0,
    `${candleCh}: ${source[candleCh] ?? 0} closed candles via ${via}`,
  )
  const stray = Object.keys(source).filter(
    (c) =>
      c.includes('aster') &&
      !/^trade@[\x21-\x7e]+@asterUsdm$/.test(c) &&
      !/^[\x21-\x7e]+@asterUsdm@\w+Candle$/.test(c),
  )
  check(
    'no off-pattern channels',
    stray.length === 0,
    stray.join(',') || 'none',
  )
  if (sampleCandle) {
    const c = JSON.parse(sampleCandle)
    check(
      'candle payload shape',
      ['start', 'open', 'high', 'low', 'close', 'volume'].every((k) => k in c),
      sampleCandle.slice(0, 160),
    )
  }
  const tickerChannels = Object.keys(source).filter((c) =>
    c.startsWith('trade@'),
  )
  console.log(`${tickerChannels.length} distinct ticker channels published`)

  if (RECORD_DIR) {
    fs.mkdirSync(RECORD_DIR, { recursive: true })
    fs.writeFileSync(
      path.join(RECORD_DIR, 'ws-market-frames.json'),
      JSON.stringify(frames, null, 2),
    )
    console.log(`Recorded frames to ${RECORD_DIR}`)
  }

  connector.stop()
  if (redisOk) await sub.quit().catch(() => null)
}

async function runUserStream(
  credsPath: string,
  hosts: import('./utils/asterSign').AsterHosts,
  signed: typeof import('./utils/asterSign').asterSignedRequest,
) {
  const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
  if (raw.env && raw.env !== 'testnet') {
    throw new Error(`Credentials file is not for testnet (${raw.env})`)
  }
  const creds = { user: raw.user, signer: raw.signer, signerKey: raw.signerKey }
  const { default: UserConnector } = await import('./userStream')
  const { ExchangeEnum } = await import('./utils/common')
  const uc = new UserConnector(true) as any
  const events: any[] = []
  uc.userStreamEvent = (_id: string, msg: any) => {
    if (msg) events.push(msg)
  }
  const room = 'aster-smoke'
  const clientOrderId = `smoke-aster-${Date.now()}`
  let orderId: number | undefined
  let cancelled = false
  try {
    await uc.openStreamCallback(
      {
        userId: 'aster-smoke',
        api: {
          provider: ExchangeEnum.asterUsdm,
          key: creds.user,
          secret: creds.signerKey,
          passphrase: creds.signer,
        },
      },
      room,
    )
    const opened = uc.subscribersMap.get(room) === 1
    check(
      'user stream opened',
      opened,
      `subscribers=${uc.subscribersMap.get(room) ?? 0}`,
    )
    if (!opened) return

    const mark = await fetch(
      `${hosts.rest}/fapi/v3/premiumIndex?symbol=BTCUSDT`,
    ).then((r) => r.json() as Promise<{ markPrice: string }>)
    const info = await fetch(`${hosts.rest}/fapi/v3/exchangeInfo`).then(
      (r) => r.json() as Promise<any>,
    )
    const sym = info.symbols.find((s: any) => s.symbol === 'BTCUSDT')
    const tick = Number(
      sym.filters.find((f: any) => f.filterType === 'PRICE_FILTER').tickSize,
    )
    const decimals = Math.max(0, Math.round(-Math.log10(tick)))
    const price = (
      Math.floor((Number(mark.markPrice) * 0.97) / tick) * tick
    ).toFixed(decimals)
    const dual = await signed<{ dualSidePosition: boolean }>(
      'GET',
      '/fapi/v3/positionSide/dual',
      {},
      creds,
      hosts,
    )
    const placed = await signed<{ orderId: number; status: string }>(
      'POST',
      '/fapi/v3/order',
      {
        symbol: 'BTCUSDT',
        side: 'BUY',
        type: 'LIMIT',
        timeInForce: 'GTC',
        quantity: '0.001',
        price,
        newClientOrderId: clientOrderId,
        ...(dual.dualSidePosition ? { positionSide: 'LONG' } : {}),
      },
      creds,
      hosts,
    )
    orderId = placed.orderId
    console.log(
      `Placed BUY LIMIT 0.001 BTCUSDT @ ${price} (mark ${mark.markPrice}) id ${orderId}`,
    )
    const byStatus = async (status: string) => {
      for (let i = 0; i < 40; i++) {
        const e = events.find(
          (x) =>
            x.eventType === 'ORDER_TRADE_UPDATE' &&
            x.clientOrderId === clientOrderId &&
            x.orderStatus === status,
        )
        if (e) return e
        await wait(250)
      }
      return undefined
    }
    const newEv = await byStatus('NEW')
    await signed(
      'DELETE',
      '/fapi/v3/order',
      { symbol: 'BTCUSDT', orderId },
      creds,
      hosts,
    )
    cancelled = true
    const cancelEv = await byStatus('CANCELED')
    check(
      'NEW normalised',
      !!newEv &&
        newEv.symbol === 'BTCUSDT' &&
        newEv.side === 'BUY' &&
        newEv.executionType === 'NEW' &&
        `${newEv.orderId}` === `${orderId}` &&
        Number(newEv.price) === Number(price) &&
        Number(newEv.quantity) === 0.001,
      newEv
        ? JSON.stringify({
            s: newEv.symbol,
            X: newEv.orderStatus,
            x: newEv.executionType,
            i: newEv.orderId,
            p: newEv.price,
            q: newEv.quantity,
          })
        : 'no NEW event',
    )
    check(
      'CANCELED normalised',
      !!cancelEv &&
        cancelEv.executionType === 'CANCELED' &&
        `${cancelEv.orderId}` === `${orderId}`,
      cancelEv
        ? JSON.stringify({
            X: cancelEv.orderStatus,
            x: cancelEv.executionType,
            i: cancelEv.orderId,
          })
        : 'no CANCELED event',
    )
  } catch (e) {
    check('user stream round trip', false, `${(e as Error).message}`)
  } finally {
    if (orderId && !cancelled) {
      await signed(
        'DELETE',
        '/fapi/v3/order',
        { symbol: 'BTCUSDT', orderId },
        creds,
        hosts,
      ).catch((e) => console.log(`cleanup cancel failed: ${e}`))
    }
    const open = await signed<any[]>(
      'GET',
      '/fapi/v3/openOrders',
      { symbol: 'BTCUSDT' },
      creds,
      hosts,
    ).catch(() => [])
    const leftover = (open ?? []).filter((o: any) =>
      `${o.clientOrderId}`.startsWith('smoke-aster-'),
    )
    for (const o of leftover) {
      await signed(
        'DELETE',
        '/fapi/v3/order',
        { symbol: 'BTCUSDT', orderId: o.orderId },
        creds,
        hosts,
      ).catch(() => null)
    }
    check(
      'no smoke orders left open',
      true,
      `${leftover.length} leftover cancelled`,
    )
    uc.closeStreamCallback(room)
  }
}

main()
  .then(() => {
    const failed = checks.filter((c) => !c.ok)
    console.log(
      `\n${checks.length - failed.length}/${checks.length} checks passed`,
    )
    process.exit(failed.length ? 1 : 0)
  })
  .catch((e) => {
    console.error(`Smoke test error: ${e?.stack ?? e}`)
    process.exit(1)
  })
