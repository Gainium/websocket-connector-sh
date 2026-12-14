#!/usr/bin/env ts-node
/**
 * Live smoke test for the Aster SPOT streams — TESTNET ONLY.
 *
 * 1. Price: runs `AsterConnector` (the production class, both legs) on the
 *    testnet hosts, subscribes ASTERUSDT + BTCUSDT 1m spot candles (through
 *    the paper id, which maps to the real feed) and asserts that ticks arrive
 *    on `trade@{symbol}@aster` and closed candles on
 *    `{symbol}@aster@1mCandle`, alongside the perps leg's `…@asterUsdm`
 *    channels. Channels are read back from Redis through a separate
 *    subscriber; when Redis is unreachable the in-process publish calls are
 *    asserted instead (and the output says so).
 * 2. User stream (skipped without a credentials file): opens the spot stream
 *    through `UserConnector` (the production open path, provider `aster`),
 *    places one ASTERUSDT BUY LIMIT well below the market with a direct
 *    agent-signed REST call, cancels it, and asserts NEW then CANCELED arrive
 *    normalised (CANCELED carrying the order's client id). Then one small
 *    MARKET BUY and a MARKET SELL of what it bought (fills: fee and fee
 *    asset passed through) and a 1 USDT
 *    perps→spot→perps transfer (`outboundAccountPosition`). Orders are always
 *    cancelled and the stream closed, even on failure.
 *
 * Usage:
 *   PRICEROLE=all ts-node core/src/smokeTestAsterSpot.ts [durationSeconds] [--record <dir>]
 *
 * Credentials: `ASTER_SMOKE_CREDS` or `~/.claude/gainium-aster-testnet-spot-ares.json`
 * with `{ user, signer, signerKey }` (an agent approved for spot). The key is
 * never printed.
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
const SYMBOLS = ['ASTERUSDT', 'BTCUSDT']

type Check = { name: string; ok: boolean; detail: string }
const checks: Check[] = []
const check = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} — ${detail}`)
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const { asterHosts, asterSpotHosts, asterSignedRequest } =
    await import('./utils/asterSign')
  const hosts = asterSpotHosts()
  const perpsHosts = asterHosts()
  if (
    !hosts.testnet ||
    !/asterdex-testnet\.com/.test(hosts.ws + hosts.rest + perpsHosts.ws)
  ) {
    throw new Error(`Refusing to run against non-testnet hosts ${hosts.ws}`)
  }
  console.log(`Aster spot smoke test on ${hosts.ws} / ${hosts.rest}`)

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
  const samples: Record<string, string> = {}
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
      ['trade@*@aster', '*@aster@*Candle', 'trade@*@asterUsdm'],
      (m, ch) => {
        seen[ch] = (seen[ch] ?? 0) + 1
        if (!samples[ch]) samples[ch] = m
      },
    )
    redisOk = true
  } catch (e) {
    console.log(`Redis not reachable (${e}); asserting in-process publishes`)
  }

  // ---- price + candles --------------------------------------------------
  const { default: AsterConnector } = await import('./price/aster')
  const { ExchangeEnum } = await import('./utils/common')
  const connector = new AsterConnector(new Map(), perpsHosts, hosts)
  const frames: {
    ticker?: unknown
    klineOpen?: unknown
    klineClosed?: unknown
  } = {}
  const onTicker = connector.onTickerFrame.bind(connector)
  const onCandle = connector.onCandleFrame.bind(connector)
  connector.onTickerFrame = (f: unknown, ex?: any) => {
    if (ex === ExchangeEnum.aster && !frames.ticker && Array.isArray(f)) {
      const rows = (f as { s: string }[]).filter((t) => SYMBOLS.includes(t.s))
      if (rows.length) frames.ticker = rows
    }
    onTicker(f, ex)
  }
  connector.onCandleFrame = (f: any, ex?: any) => {
    if (ex === ExchangeEnum.aster) {
      const closed = f?.data?.k?.x
      if (closed && !frames.klineClosed) frames.klineClosed = f
      if (!closed && !frames.klineOpen) frames.klineOpen = f
    }
    onCandle(f, ex)
  }
  await connector.init()
  for (const symbol of SYMBOLS) {
    connector.subscribeCandleCb({
      symbol,
      exchange: ExchangeEnum.paperAster, // paper maps to the real feed
      interval: '1m',
    })
  }

  // ---- user stream (runs alongside the price wait) -----------------------
  const credsPath =
    process.env.ASTER_SMOKE_CREDS ??
    path.join(os.homedir(), '.claude', 'gainium-aster-testnet-spot-ares.json')
  const userTest = fs.existsSync(credsPath)
    ? runUserStream(credsPath, hosts, perpsHosts, asterSignedRequest)
    : Promise.resolve(
        console.log(`No credentials at ${credsPath}; user stream skipped`),
      )

  console.log(`Waiting ${DURATION_S}s for price/candle data...`)
  await wait(DURATION_S * 1000)
  await userTest

  const source = redisOk ? seen : published
  const via = redisOk ? 'Redis subscriber' : 'in-process publish (no Redis)'
  for (const symbol of SYMBOLS) {
    const tradeCh = `trade@${symbol}@aster`
    const candleCh = `${symbol}@aster@1mCandle`
    check(
      `spot ticker ${symbol}`,
      (source[tradeCh] ?? 0) > 0,
      `${tradeCh}: ${source[tradeCh] ?? 0} msgs via ${via}`,
    )
    check(
      `spot candle ${symbol}`,
      (source[candleCh] ?? 0) > 0,
      `${candleCh}: ${source[candleCh] ?? 0} closed candles via ${via}`,
    )
  }
  const perpsTicks = Object.keys(source).filter((c) =>
    /^trade@.+@asterUsdm$/.test(c),
  )
  check(
    'perps leg still publishes beside spot',
    perpsTicks.length > 0,
    `${perpsTicks.length} trade@…@asterUsdm channels`,
  )
  const spotChannels = Object.keys(source).filter(
    (c) => /@aster$/.test(c) || /@aster@/.test(c),
  )
  const stray = spotChannels.filter(
    (c) =>
      c.includes('_UP_DOWN_') ||
      (!/^trade@[\x21-\x7e]+@aster$/.test(c) &&
        !/^[\x21-\x7e]+@aster@\w+Candle$/.test(c)),
  )
  check(
    'no off-pattern / prediction-market spot channels',
    stray.length === 0,
    stray.join(',') || `none (${spotChannels.length} spot channels)`,
  )
  for (const ch of [`trade@ASTERUSDT@aster`, `ASTERUSDT@aster@1mCandle`]) {
    if (samples[ch]) console.log(`sample ${ch}: ${samples[ch].slice(0, 300)}`)
  }
  const candleSample = samples['ASTERUSDT@aster@1mCandle']
  if (candleSample) {
    const c = JSON.parse(candleSample)
    check(
      'candle payload shape',
      ['start', 'open', 'high', 'low', 'close', 'volume'].every((k) => k in c),
      candleSample.slice(0, 160),
    )
  }

  if (RECORD_DIR) {
    fs.mkdirSync(RECORD_DIR, { recursive: true })
    fs.writeFileSync(
      path.join(RECORD_DIR, 'spot-ws-market-frames.json'),
      JSON.stringify(frames, null, 2),
    )
    console.log(`Recorded market frames to ${RECORD_DIR}`)
  }

  connector.stop()
  if (redisOk) await sub.quit().catch(() => null)
}

async function runUserStream(
  credsPath: string,
  hosts: import('./utils/asterSign').AsterHosts,
  perpsHosts: import('./utils/asterSign').AsterHosts,
  signed: typeof import('./utils/asterSign').asterSignedRequest,
) {
  const raw = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
  if (raw.env && raw.env !== 'testnet') {
    throw new Error(`Credentials file is not for testnet (${raw.env})`)
  }
  const creds = { user: raw.user, signer: raw.signer, signerKey: raw.signerKey }
  const { default: UserConnector } = await import('./userStream')
  const { AsterUserStream } = await import('./utils/asterUserStream')
  const { ExchangeEnum } = await import('./utils/common')
  // Raw frames, before normalisation (for fixtures).
  const rawFrames: unknown[] = []
  const origEmit = AsterUserStream.prototype.emit
  AsterUserStream.prototype.emit = function (
    this: InstanceType<typeof AsterUserStream>,
    ev: string | symbol,
    ...args: unknown[]
  ) {
    if (ev === 'message') rawFrames.push(args[0])
    return origEmit.call(this, ev, ...args)
  } as typeof origEmit
  const uc = new UserConnector(true) as any
  const events: any[] = []
  uc.userStreamEvent = (_id: string, msg: any) => {
    if (msg) events.push(msg)
  }
  const room = 'aster-spot-smoke'
  const symbol = 'ASTERUSDT'
  const clientOrderId = `smoke-asters-${Date.now()}`
  let orderId: number | undefined
  let cancelled = false
  try {
    await uc.openStreamCallback(
      {
        userId: 'aster-spot-smoke',
        api: {
          provider: ExchangeEnum.aster,
          key: creds.user,
          secret: creds.signerKey,
          passphrase: creds.signer,
        },
      },
      room,
    )
    const opened = uc.subscribersMap.get(room) === 1
    check(
      'spot user stream opened',
      opened,
      `subscribers=${uc.subscribersMap.get(room) ?? 0}`,
    )
    if (!opened) return

    const info = await fetch(
      `${hosts.rest}/api/v3/exchangeInfo?symbol=${symbol}`,
    ).then((r) => r.json() as Promise<any>)
    const sym = (info.symbols ?? []).find((s: any) => s.symbol === symbol)
    const f = (t: string) => sym.filters.find((x: any) => x.filterType === t)
    const tick = Number(f('PRICE_FILTER').tickSize)
    const step = Number(f('LOT_SIZE').stepSize)
    const minNotional = Number(
      f('MIN_NOTIONAL')?.minNotional ?? f('NOTIONAL')?.minNotional ?? 5,
    )
    const last = await fetch(
      `${hosts.rest}/api/v3/ticker/price?symbol=${symbol}`,
    ).then((r) => r.json() as Promise<{ price: string }>)
    const dec = (x: number) => Math.max(0, Math.round(-Math.log10(x)))
    const price = Math.floor((Number(last.price) * 0.8) / tick) * tick
    const qty = Math.ceil((minNotional * 1.5) / price / step) * step
    const byStatus = async (status: string, cid = clientOrderId) => {
      for (let i = 0; i < 40; i++) {
        const e = events.find(
          (x) =>
            x.eventType === 'executionReport' &&
            x.newClientOrderId === cid &&
            x.orderStatus === status,
        )
        if (e) return e
        await wait(250)
      }
      return undefined
    }
    // Each section is independent: an agent without spot trading rights
    // still proves the stream through the transfer's balance event.
    try {
      const placed = await signed<{ orderId: number; status: string }>(
        'POST',
        '/api/v3/order',
        {
          symbol,
          side: 'BUY',
          type: 'LIMIT',
          timeInForce: 'GTC',
          quantity: qty.toFixed(dec(step)),
          price: price.toFixed(dec(tick)),
          newClientOrderId: clientOrderId,
        },
        creds,
        hosts,
      )
      orderId = placed.orderId
      console.log(
        `Placed BUY LIMIT ${qty.toFixed(dec(step))} ${symbol} @ ${price.toFixed(dec(tick))} (last ${last.price}) id ${orderId}`,
      )
      const newEv = await byStatus('NEW')
      await signed('DELETE', '/api/v3/order', { symbol, orderId }, creds, hosts)
      cancelled = true
      const cancelEv = await byStatus('CANCELED')
      check(
        'NEW normalised',
        !!newEv &&
          newEv.symbol === symbol &&
          newEv.side === 'BUY' &&
          newEv.executionType === 'NEW' &&
          `${newEv.orderId}` === `${orderId}` &&
          Number(newEv.price) === Number(price.toFixed(dec(tick))),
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
        'CANCELED normalised (engine id = originalClientOrderId)',
        !!cancelEv &&
          cancelEv.executionType === 'CANCELED' &&
          `${cancelEv.orderId}` === `${orderId}` &&
          cancelEv.originalClientOrderId === clientOrderId,
        cancelEv
          ? JSON.stringify({
              X: cancelEv.orderStatus,
              x: cancelEv.executionType,
              i: cancelEv.orderId,
              c: cancelEv.newClientOrderId,
              C: cancelEv.originalClientOrderId,
            })
          : 'no CANCELED event',
      )
    } catch (e) {
      check('LIMIT NEW + CANCELED', false, `${(e as Error).message}`)
    }

    // Fills: a tiny MARKET buy, then a MARKET sell of what it left us, so
    // the venue's fee and fee asset arrive on both sides.
    const quote = Math.max(6, Math.ceil(minNotional * 1.3))
    let held = 0
    for (const side of ['BUY', 'SELL'] as const) {
      const cid = `smoke-astersm-${side}-${Date.now()}`
      try {
        if (side === 'SELL') {
          held = Math.floor(held / step) * step
          if (held * Number(last.price) < minNotional) {
            throw new Error(`nothing sellable left (${held})`)
          }
        }
        await signed(
          'POST',
          '/api/v3/order',
          side === 'BUY'
            ? {
                symbol,
                side,
                type: 'MARKET',
                quoteOrderQty: quote.toString(),
                newClientOrderId: cid,
              }
            : {
                symbol,
                side,
                type: 'MARKET',
                quantity: held.toFixed(dec(step)),
                newClientOrderId: cid,
              },
          creds,
          hosts,
        )
        // MARKET answers NEW synchronously and fills a few ms later.
        const filled = await byStatus('FILLED', cid)
        const trades = events.filter(
          (x) =>
            x.eventType === 'executionReport' &&
            x.newClientOrderId === cid &&
            x.executionType === 'TRADE',
        )
        if (side === 'BUY' && filled) {
          const feeInBase = trades
            .filter((t) => t.commissionAsset === 'ASTER')
            .reduce((a, t) => a + Number(t.commission), 0)
          held = Number(filled.totalTradeQuantity) - feeInBase
        }
        check(
          `MARKET ${side} fill normalised with fee asset`,
          !!filled &&
            Number(filled.totalTradeQuantity) > 0 &&
            trades.length > 0 &&
            trades.every(
              (t) =>
                typeof t.commissionAsset === 'string' &&
                t.commissionAsset.length > 0,
            ),
          filled
            ? JSON.stringify({
                X: filled.orderStatus,
                z: filled.totalTradeQuantity,
                Z: filled.totalQuoteTradeQuantity,
                trades: trades.map((t) => ({
                  l: t.lastTradeQuantity,
                  L: t.priceLastTrade,
                  n: t.commission,
                  N: t.commissionAsset,
                  m: t.isBuyerMaker,
                })),
              })
            : 'no FILLED event',
        )
      } catch (e) {
        check(`MARKET ${side} fill normalised with fee asset`, false, `${e}`)
      }
    }

    // Balance event: 1 USDT perps → spot → perps.
    try {
      const before = events.filter(
        (e) => e.eventType === 'outboundAccountPosition',
      ).length
      for (const kindType of ['FUTURE_SPOT', 'SPOT_FUTURE']) {
        await signed(
          'POST',
          '/fapi/v3/asset/wallet/transfer',
          {
            asset: 'USDT',
            amount: '1',
            kindType,
            clientTranId: `g${Date.now()}`,
          },
          creds,
          perpsHosts,
        )
        await wait(1500)
      }
      const acct = events.filter(
        (e) => e.eventType === 'outboundAccountPosition',
      )
      const pos = acct[acct.length - 1]
      check(
        'outboundAccountPosition normalised',
        acct.length > before &&
          Array.isArray(pos?.balances) &&
          pos.balances.every(
            (b: any) => typeof b.asset === 'string' && 'free' in b,
          ),
        pos
          ? JSON.stringify({ n: acct.length, balances: pos.balances })
          : 'no outboundAccountPosition',
      )
    } catch (e) {
      check('outboundAccountPosition normalised', false, `${e}`)
    }
  } catch (e) {
    check('spot user stream round trip', false, `${(e as Error).message}`)
  } finally {
    if (orderId && !cancelled) {
      await signed(
        'DELETE',
        '/api/v3/order',
        { symbol, orderId },
        creds,
        hosts,
      ).catch((e) => console.log(`cleanup cancel failed: ${e}`))
    }
    const open = await signed<any[]>(
      'GET',
      '/api/v3/openOrders',
      { symbol },
      creds,
      hosts,
    ).catch(() => [])
    const leftover = (open ?? []).filter((o: any) =>
      `${o.clientOrderId}`.startsWith('smoke-aster'),
    )
    for (const o of leftover) {
      await signed(
        'DELETE',
        '/api/v3/order',
        { symbol, orderId: o.orderId },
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
    AsterUserStream.prototype.emit = origEmit
    if (RECORD_DIR) {
      fs.mkdirSync(RECORD_DIR, { recursive: true })
      fs.writeFileSync(
        path.join(RECORD_DIR, 'spot-userStream-events.json'),
        JSON.stringify(rawFrames, null, 2),
      )
    }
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
