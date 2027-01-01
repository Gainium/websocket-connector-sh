# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.17.8] - 2027-01-01

### Fixed

- OKX spot: a fill that cost nothing is now reported as free. OKX states its zero fee and zero rebate in two different coins, and such a fill was reported without a fee, so an estimate was used instead.

## [1.17.7] - 2026-12-31

### Fixed

- Price worker: when the worker is short of CPU or Redis is slow, waiting tickers no longer pile up until prices are minutes old and the worker runs out of memory. Above a fixed limit only the newest price of each symbol is kept, and it is sent as soon as there is room.

## [1.17.6] - 2026-12-29

### Security

- Updated the axios web-request library to 1.22.0 and semver to 7.8.6.

## [1.17.5] - 2026-12-28

### Fixed

- Kraken spot: the pair of an order that rested for more than a day was forgotten 24 hours after its first report, even when later reports named it again, so its closing report went out without a pair. The time now restarts with each report.

## [1.17.4] - 2026-12-26

### Fixed

- Bitget unified accounts: a live balance update that carries only some of the wallet's coins no longer reports the rest of the wallet as locked in one coin, and funds held by resting spot orders are reported as locked.

## [1.17.3] - 2026-12-15

### Fixed

- Hyperliquid order updates now report the order side as the venue defines it (`B` = buy, `A` = sell); it was inverted

## [1.17.2] - 2026-12-15

### Fixed

- Hyperliquid: an order the venue closes as filled after reducing its size is now booked at the size that actually traded, confirmed against the account's fill history, instead of at its original size. Orders whose fills arrive across several messages are still booked at full size

## [1.17.1] - 2026-12-15

### Fixed

- Hyperliquid order reports now forward the venue's cancel reason (for example `reduceOnlyCanceled`), so the bot log says why a resting order was cancelled

## [1.17.0] - 2026-12-14

### Added

- Aster spot (`aster`, paper twin `paperAster`): the Aster price worker now runs a spot leg beside perps, on `sstream` (`!ticker@arr` → `trade@{symbol}@aster`, closed 1m–1M candles → `{symbol}@aster@{interval}Candle`, 200 streams per socket, self re-dialling sockets, same stall handling per leg). The `aster` family in `PRICE_CONNECTOR_EXCHANGES` covers both markets; `ASTERENV=demo` switches both to the testnet.
- Spot symbols containing `_` (short-lived event and prediction markets such as `…_UP_DOWN_…` and `EVENT4_…`) are never streamed; perps keep the ASCII-only rule.
- Aster spot user stream: listenKey on the spot `/api/v3/listenKey` (same agent signature, keepalive and liveness as perps), socket on `sstream`. `executionReport` / `outboundAccountPosition` go through the Binance spot normaliser; a CANCELED report carries the order's client id as `originalClientOrderId` (Aster sends no `C`), and fees charged in ASTER keep their asset.
- Agent-signed GET requests no longer declare a form body (Aster spot refuses a GET that does).
- `smokeTestAsterSpot.ts`: a testnet-only live check of the spot streams.
- Aster perpetuals (`asterUsdm`, paper twin `paperAsterUsdm`): price stream (`!ticker@arr` → `trade@{symbol}@asterUsdm`) and closed 1m–1M candles (`{symbol}@asterUsdm@{interval}Candle`, 200 streams per socket, self re-dialling sockets) on the shared channels; symbols with non-ASCII names are skipped. New `aster` family for `PRICE_CONNECTOR_EXCHANGES`; `ASTERENV=demo` selects the testnet.
- Aster user stream: the listenKey is created and kept alive (every 30 min) with agent-signed v3 calls (EIP-712 `Message` over the exact query string, microsecond nonce, one re-sign on `Nonce used`), and re-created after `listenKeyExpired`, a failed keepalive or any dropped socket. Frames go through the Binance USDⓈ-M normaliser, so order states and the venue fee with its asset (including fees charged in ASTER) arrive unchanged. An agent the venue refuses (no agent, bad signature, no deposit) is circuit-broken like a rejected API key. Credentials: key = main wallet, secret = agent private key, passphrase = agent address (optional).
- Aster user stream liveness: a client ping every 30 s, and a socket that answers neither pings nor frames for 75 s is terminated and re-dialled (a half-open connection no longer goes silent). Each REST call has a 10 s timeout, a listenKey that arrives after its open attempt timed out is never used for a second socket, and a closed socket can no longer deliver frames.
- `smokeTestAster.ts`: a testnet-only live check of both streams.

## [1.16.40] - 2026-12-14

### Fixed

- Order-stream fees keep their sign: a maker rebate is now forwarded as a negative fee instead of being turned into a charge, the OKX spot rebate field is included, and the Bitget unified account's fee direction is read correctly

## [1.16.39] - 2026-12-13

### Fixed

- Kraken Futures: when two connections hold keys to the same Kraken Futures account, each connection now reports an order's fills, including the final FILLED, to its own bots. Fill totals were shared across connections, so whichever connection finished the order first claimed it and the other dropped its FILLED report.

## [1.16.38] - 2026-12-10

### Fixed

- Bitget USDC-margined perpetuals (`…PERP`) are subscribed to the price ticker as USDC futures, so they receive live prices, and their ticker socket is no longer judged silent and rebuilt every few minutes

## [1.16.37] - 2026-12-07

### Security

- Updated the WebSocket library to 8.23 for a published security advisory

## [1.16.36] - 2026-12-07

### Fixed

- Hyperliquid candle smoke test subscribes by display pair again, so its candle, reconnect and spot-name checks report real results

## [1.16.35] - 2026-12-05

### Fixed

- Bitget USDT/USDC-futures ticker sockets now carry at most 50 symbols each, as the venue recommends. A single socket carrying hundreds of fast-updating futures tickers was being reset by the venue every half-minute, leaving those prices stale during each reconnect

## [1.16.34] - 2026-12-05

### Fixed

- Bitget public sockets now log why they closed (close code and reason, or a missed pong) and how often, rate-limited per socket
- Bitget sockets wait 10 s for a pong instead of 1 s, so a brief stall no longer drops a healthy connection
- Bitget sockets are packed to at most 800 topics each
- A venue error on one Bitget socket now rebuilds only that socket instead of every Bitget stream

## [1.16.33] - 2026-12-05

### Fixed

- Bitget streams resubscribe all symbols within seconds after a reconnect, instead of losing later batches when the socket reconnects again

## [1.16.32] - 2026-12-03

### Changed

- Bybit and Bitget futures order updates now carry the exchange's own cancel reason, when it gives one

## [1.16.31] - 2026-12-01

### Fixed

- A Binance API key rejected during the user-stream subscribe no longer holds the shared Binance connection queue for the 60-second connect timeout, so other Binance spot, US, USD-M and COIN-M accounts reconnect promptly after a connector restart.

## [1.16.30] - 2026-12-01

### Changed

- Balance updates are logged by account and asset count

## [1.16.29] - 2026-11-29

### Fixed

- User-stream flap alert counts only reconnects that have not recovered within `USER_STREAM_FLAP_RECOVERY_MS` (default 60s), instead of every successful reconnect; forced error-threshold restarts and auth-cooldown suppression are unchanged

## [1.16.28] - 2026-11-26

### Fixed

- Bybit unified account wallet push: the streamed free USDT/USDC balance is capped at the account's available balance, matching the REST balance

## [1.16.27] - 2026-11-25

### Fixed

- Kraken futures: liquidation fills on the user stream are now reported as liquidations, so the bot closes the deal the liquidation ended instead of ignoring them

## [1.16.26] - 2026-11-25

### Fixed

- Bitget USDT-M / USDC-M futures: the streamed free balance is capped at the amount the exchange accepts for a new position, so open cross losses are no longer counted as spendable.

## [1.16.25] - 2026-11-14

### Fixed

- Kraken spot candles: after a reconnect, candle subscriptions are re-sent in paced batches instead of one message per earlier request all at once, which Kraken refused for rate; a rate refusal that cannot be matched to a sent batch is now retried after a backoff instead of leaving those symbols without candles

## [1.16.24] - 2026-11-11

### Fixed

- KuCoin spot and futures market orders now report the venue-charged fee on their filled update: the order streams carry no fee, so it is read from the order's REST record (spot) or its fills (futures) with a short bounded wait, and left out when it cannot be read

## [1.16.23] - 2026-11-11

### Fixed

- Bybit derivatives order updates now state the fee's side (settle coin) when the venue leaves the fee currency blank, and Kraken futures fills now carry the venue-reported fee, summed per order

## [1.16.22] - 2026-11-11

### Fixed

- Price stream: tickers of a multi-symbol frame were published one per timer tick, so the last symbols of a large frame went out noticeably later than the first and consecutive frames interleaved. A frame is now published in one pass, yielding to the event loop every 200 tickers, and frames of the same exchange are published in arrival order.

## [1.16.21] - 2026-11-09

### Security

- Updated the qs dependency to 6.16.2 to pick up an upstream fix for a crash when serializing comma-format arrays

## [1.16.20] - 2026-11-04

### Fixed

- Kraken Futures: an order that executed in several fills could be reported filled at only part of its size. Kraken's fill feed does not deliver an order's fills in the order they executed, sometimes seconds apart, and the order was reported filled as soon as the fill that completed it arrived, so fills delivered after that were never counted. The order's fills are now read from Kraken's fill history before it is reported filled (`KRAKEN_FILL_SETTLE_DELAY_MS`, `KRAKEN_FILL_SETTLE_TIMEOUT_MS`), and fills that arrive afterwards no longer send a second, contradictory update. A close that the exchange itself limited to a smaller size is still reported at the size actually executed. Summed fill sizes are also reported without floating-point noise.

## [1.16.19] - 2026-10-31

### Fixed

- Hyperliquid: two identical cancel updates processed at the same moment could each start their own fill-history check and both be reported. The order is now claimed before its first check, so it is reported once.
- Hyperliquid: Hyperliquid's fill history only keeps an account's most recent fills, so an order placed long enough ago can look fill-less even when it traded. A cancelled order's executed size is now lowered below the original-minus-remaining size only when the retained history reaches back to the order's placement; otherwise the previous size is kept and a warning is logged.

## [1.16.18] - 2026-10-31

### Fixed

- Kraken Futures: after a reconnect, the private stream could come back connected but never sign in again, so order and fill updates stopped arriving until the service restarted. This happened when the previous connection dropped in the middle of signing in: the Kraken client library kept waiting on that old sign-in forever. The leftover sign-in is now cleared on every reconnect, and a Futures connection that has not signed in within 30 seconds of opening is rebuilt (`KRAKEN_AUTH_WATCHDOG_MS`).

## [1.16.17] - 2026-10-31

### Fixed

- Hyperliquid: when the fill-history check for a cancelled order with a shrunk size could not be read (timeout, rate limit, too many pages), the difference between the original and remaining size was still reported as executed straight away. The lookup is now retried with backoff (about 30 seconds in total) before anything is reported for that order, and the report uses the first successful answer. Only if every attempt fails is the previous size-difference report sent, logged as an error. Other orders in the same update are not delayed.

## [1.16.16] - 2026-10-30

### Fixed

- Hyperliquid: a cancelled order whose remaining size had shrunk without a trade was reported as partly filled by the difference, so the bot booked a quantity that never traded. A cancel like that is now checked against the account's fill history on Hyperliquid, and the report carries only the fills found there (none means nothing executed). If the lookup fails, the previous report is sent and a warning is logged. Spot and perps.

## [1.16.15] - 2026-10-29

### Changed

- Hyperliquid user-stream balancer: accounts on a worker that stops are now re-opened by the bots that use them (a targeted `serviceLog` reopen request), so the new worker's subscriber count matches the bots on each stream. A restarted worker is re-opened by its own boot broadcast. At boot, routing is seeded from the workers' published user lists.
- Adds `src/scripts/purgeLegacyHlAssignments.ts`, a one-off removal of the older balancer routing keys.

## [1.16.14] - 2026-10-29

### Fixed

- Kraken spot: a candle symbol requested twice at one interval was subscribed twice. At startup this is routine (candle requests arrive before the symbol maps load and are replayed once they do), and Kraken answers the repeat with "Already subscribed to one ohlc interval on this symbol", naming no symbol, which 1.16.13 read as a rejection of the whole batch and forgot its symbols. A symbol already queued or subscribed at that interval is no longer subscribed again, and that answer is no longer treated as a rejection.

## [1.16.13] - 2026-10-29

### Fixed

- **Kraken spot candle subscribes were rejected with "Exceeded msg rate" after reconnects.** Each symbol was subscribed with its own message, and the Kraken client replays every subscribe back-to-back on reconnect, so a busy candle socket sent a burst Kraken partly refused; the refused symbols received no candles until they were requested again. Symbols requested together are now subscribed in one message (up to 100 per message, at most one message per half second).
- Kraken futures `candles_trade_*_snapshot` frames are no longer published as candles under a `<interval>_snapshot` interval.

## [1.16.12] - 2026-10-29

### Fixed

- **Kraken spot candles were stamped one interval late.** The v2 `ohlc` feed carries the bar's opening time in `interval_begin` and its closing time in `timestamp`; the price connector stamped candles with `timestamp`, so each live Kraken spot bar was published, and archived, under the next bar's opening time. Where such a bar met one loaded from Kraken's REST API (stamped correctly), the two collided on one time and a real bar was lost, which showed on charts as a price jump. Candles are now stamped with `interval_begin`.

## [1.16.11] - 2026-10-29

### Fixed

- **OKX WebSocket connections used port 8443, which OKX stops accepting after 31 October 2026.** The EEA and US private streams were hardcoded to port 8443, and every other OKX socket (global and demo private streams, price and candle feeds) fell back to the `okx-api` 2.x default URLs, which also carry port 8443. All OKX WebSocket URLs now use the default port 443; host and path are unchanged.

## [1.16.10] - 2026-10-12

### Fixed

- **A user stream's routine reconnect could raise a false "connected but dead" alert.** The flap detector counted every reconnect attempt, so when a periodic reconnect stuttered through a few quick retries within a few seconds and then held, those retries alone reached the alert threshold. Reconnects within 30 seconds of the first one in a burst now count as a single episode (`USER_STREAM_FLAP_BURST_MS`). A stream that keeps reconnecting still opens a new episode every 30 seconds and is reported as before.

## [1.16.9] - 2026-10-09

### Fixed

- **A dead market could be hidden by a live sibling on the same exchange.** Every price connector gave all its markets (spot, linear and inverse futures) one shared liveness record, so a ticker on any of them counted as a ticker on all of them, and a market whose feed died went unnoticed for as long as another market of the exchange kept delivering. Each market now has its own record. A market that delivered and then went silent is restarted after three minutes while its siblings keep delivering (KuCoin's inverse futures, a handful of contracts whose tickers legitimately pause for minutes, after thirty), and after the usual fifty seconds when every market is silent. A market that never delivered (for example one that is disabled) is not judged on its own, the connect check still asks whether any market delivered, and candle liveness is still judged across the exchange's markets, as some markets carry no candle subscription. The targeted-restart budget is now kept per market, so a sibling's data no longer resets it.

## [1.16.8] - 2026-10-09

### Fixed

- **A Bitget price socket could stay open for many minutes without delivering a price.** Bitget markets are spread over several sockets, and the stall watchdog judged each exchange as a whole, so while the other sockets delivered, one socket that had reconnected but was never resubscribed went unnoticed until its next reconnect. Each Bitget socket is now judged on its own: one that delivers no market data for two minutes while another Bitget socket does is replaced by a fresh socket with the same subscriptions, the stall is reported at a bounded rate, and a socket that stays silent after two replacements escalates to the regular stall restart. A quiet market is not mistaken for a dead socket: nothing is flagged unless another socket is delivering, and sockets carrying fewer than 25 subscriptions are not judged.
- **Bitget resubscriptions waited behind every other socket's.** Subscribe requests are spaced to Bitget's per-connection limit, but the spacing was enforced by one queue shared by every Bitget socket in the process, and requests queued for a socket that had since reconnected kept their place in it. After a burst of reconnects a socket could wait several minutes before its first subscription was sent. The spacing is now per connection, and requests meant for a socket that has since reopened are dropped (the reopened socket resubscribes everything itself).
- A Bitget instrument the venue reports as no longer listed is removed from its socket's subscriptions instead of being requested again on every reconnect.

## [1.16.7] - 2026-10-08

### Fixed

- **OKX Europe X-Perp fills were not delivered over the user stream.** X-Perps are listed by OKX under the `FUTURES` instrument type, but the user stream subscribed to and accepted only `SWAP` order updates for linear connections. No X-Perp order update reached the bot; each fill was booked only when the periodic REST reconcile found it, minutes late. Linear connections now also subscribe to `FUTURES` order updates, and an X-Perp update is forwarded under its pair id (the expiry suffix is removed, as the price feed already does). Global swap and spot streams are unchanged.

## [1.16.6] - 2026-10-05

### Fixed

- Coinbase fees reported on the live order stream are now recorded against the quote currency they were charged in. Coinbase states the fee on an order without naming its currency, and the order-stream mapper forwarded the amount alone, so the platform could not place it on either side of the pair and fell back to an estimated fee. An order that rests and fills later learns its fee only from the stream, so its real fee was never booked, and on an account set to ignore exchange fees the estimate is zero, so the deal's profit carried no fee at all. The stream now states that the fee was charged in quote, as Coinbase's fee schedule and the order poll already do. The amount forwarded and every other venue are unchanged.

## [1.16.5] - 2026-10-04

### Fixed

- OKX fees reported on the live order stream are now recorded at the amount the venue charged. OKX states a charge as a negative number, and the OKX order mapper forwarded it with that sign, while the platform reads the forwarded fee as a cost and ignores anything that is not positive. So a fee arriving on the stream was discarded: the order fell back to an estimated fee, the per-asset fee totals never saw it, and a stream update arriving after the order poll replaced the fee the poll had already read. A negative OKX fee is now forwarded as its cost, the same way Bitget fees have been since 1.16.4. A zero or positive OKX fee is forwarded exactly as before.

## [1.16.4] - 2026-10-04

### Fixed

- Bitget fees reported on the live order stream are now recorded at the amount the venue charged. Bitget states a charge as a negative number, and both Bitget order mappers forwarded it with that sign, while the platform reads the forwarded fee as a cost and ignores anything that is not positive. So a fee arriving on the stream was discarded: the order fell back to an estimated fee, a fee paid in BGB never reached the per-asset fee totals, and a stream update arriving after the order poll replaced the fee the poll had already read. A negative Bitget fee is now forwarded as its cost, which matches how the order poll already reads the same fee. Any other value, and every other venue's fee, is forwarded exactly as before.

## [1.16.3] - 2026-09-26

### Fixed

- A price feed that stays dead now gets a fresh worker within a few minutes. When a feed stalls, the worker rebuilds its connector in place, which covers short interruptions. But the rebuild runs in the same thread and keeps whatever that thread holds, so a feed it could not revive stayed dead until the next scheduled process restart. The escalation that was meant to catch this could never fire, because its counter was reset to the value it compared against and then incremented past it. The worker now counts consecutive stalls per feed, resets the count on the first real tick, and exits after three stalls with no data between them. Its supervisor then starts a fresh thread. The in-place reconnect for short interruptions and the scheduled restart are unchanged.

## [1.16.2] - 2026-09-24

### Fixed

- An inverse perpetual's filled quantity is read correctly on contracts priced under a dollar. The venue reports the traded quantity and the traded value as the same figure — both in contracts — and the connector inferred the unit by seeing which currency the two agreed in. Above a dollar that inference landed on the right answer; below one it read the contracts as if they were the coin, so a fill was reported at a fraction of its real size. The venue's own behaviour on live fills is now the rule, with the inference left only for the case it was written for.

## [1.16.1] - 2026-09-21

### Fixed

- The inverse perpetuals' tickers are actually opened. They were matched against the venue's classic contract listing, which no longer carries them at all, so the match was always empty and no ticker was subscribed. They are taken from the venue's unified listing instead.

## [1.16.0] - 2026-09-20

### Added

- Bitget's inverse perpetuals stream again. The venue moved them to its unified line, where they carry a different name and are quoted only on the v3 topics — the classic ticker and candle channels answer them with nothing, so a bot on one of those pairs saw no prices and no candles at all. Their tickers and candles now come from v3 and are published under the pair's own name, on the same channels as before. Their fills arrive on the unified private socket, where an inverse order is sized in 1-USD contracts; the quantity is converted back to the base coin the platform holds these positions in, taking the unit from whichever reading the venue's own figures agree with. Weekly, daily and 8h candles are not streamed for them — the venue's unified line has no weekly interval and opens its daily bucket at 16:00 UTC — so those keep coming from the REST back-fill, which serves them UTC-aligned.

### Fixed

- A coin-margined Unified Trading Account reports the coins it is margined in. Its balances were filtered to USDT and USDC, which are the margin coins of the linear product types only; inverse contracts are margined in the coin they are written on, so the account reported no balance at all. The same account's stream was previously refused outright, which is what left it without orders or balances after the venue's migration.

## [1.15.5] - 2026-09-19

### Fixed

- **Hyperliquid spot fills now report their fee under the same asset name the trading pair uses.** Hyperliquid names some spot tokens differently from the ticker their pairs are listed under — bridged assets carry a `U` prefix (`UAVAX`, `UETH`, `UBTC`), while the pair is listed as `AVAX-USDC`. The user stream already mapped pair names this way, but passed each fill's fee token through raw, so a buy whose fee Hyperliquid took in the base asset was reported as a fee in some unrelated asset. Consumers that match a fee to the pair by name then left it out of the quantity held, and the take-profit sell was sized for the full bought amount — slightly more than the wallet actually held, which Hyperliquid rejects for insufficient balance. The fee token is now mapped with the same token table as the pair names. The user stream loads that table from Hyperliquid's spot metadata (one request, refreshed every twenty minutes) instead of relying on the two built-in entries it previously had.

## [1.15.4] - 2026-09-18

### Fixed

- **Binance candle connections are now actually closed when they are replaced, instead of being left open and still publishing.** Binance candle streams are opened in batches of two hundred, and each batch is dialled through a low-level entry point of the exchange library rather than its ordinary connect call. Only the ordinary call records the resulting connection in the library's own registry, and the close-everything call works off that registry — so it had nothing to close, and neither did the teardown that runs when a connection is rebuilt. Nothing else held a reference to those connections either, so every re-dial *added* a live candle connection rather than replacing one, and each survivor kept delivering closed candles into the market-data channel and the candle archive for as long as the process ran. Restarting the price connector, or a transport fault that rebuilds the Binance connections, therefore made the problem worse rather than resetting it, and the duplicate deliveries grew with it. The connector now keeps its own reference to every candle connection it opens, and closes exactly those — detaching the library's handlers first, so a connection being torn down cannot publish a last frame, cannot report its own shutdown as a transport fault, and cannot trigger the library's lost-connection recovery. The library's close-everything call is still made, for connections it opened itself. The ordinary connect call was not adopted instead: it refuses a second connection on a name that is already in use, and every batch of a given market shares one name, so all batches beyond the first would have been dropped silently. Opening a candle batch is also now reported in the log, one line per batch, which it never was before — the library only announces connections it opened through its ordinary call, so until now nothing in the log said whether a candle batch had reached the venue, and its absence was easy to misread as a failure to connect. Addresses, batching and subscriptions are unchanged. Tests: `test/binanceCandleSocketClose.test.ts`. Spec 014.

## [1.15.3] - 2026-09-18

### Fixed

- **A single Binance websocket fault no longer restarts every Binance connection, over and over.** The venue's market data arrives over eight separate connections — spot, USD-M, COIN-M and the US venue, each with a ticker and a candle socket — and all eight report a transport fault to one shared handler. That handler answered every fault by rebuilding all eight connections and re-subscribing every stream, with nothing to stop the next fault from starting the same cycle again. A rebuilt socket needs several seconds to finish its handshake and re-subscribe, so a connection that kept failing could restart the cycle faster than any socket could complete it, and none of them ever opened — including the US, USD-M and COIN-M connections, which are dialled on their own addresses and were not failing. Other venues in the same process were unaffected: each has its own handler, and two of them already carried this guard. The handler now starts at most one rebuild at a time and **drops** — rather than queues — any fault raised while one is in progress; queueing would still have run every restart, just one after another. That guard is held until the re-subscription a rebuild schedules has had time to settle, because the rebuild only arms that work rather than carrying it out, and releasing sooner let the re-subscription's own faults tear down the sockets it had just created. Replies the exchange sends to report a harmless, self-clearing condition — such as re-subscribing to a stream that is still active — are now recorded as information and trigger no rebuild at all, matching the other venues. A genuine fault still rebuilds the whole Binance family exactly as before: only the rate changes, not the scope. Tests: `test/binanceRestartStorm.test.ts`. Spec 013.

## [1.15.2] - 2026-09-18

### Fixed

- **A Binance websocket fault is now logged with the reason it faulted.** The exchange library announces a transport fault by copying the underlying error's own fields onto a small event and handing that to our handler. The error it copies from is a websocket event object whose message, type, target address and — on a disconnect — close code and reason are all exposed through accessors defined on its class rather than as fields on the object itself, so the copy carried none of them, and serialising the result to a log line produced only the name of the connection that faulted. Every Binance websocket error line was therefore empty of any cause, for all eight of the venue's price and candle connections. The handler now reads both the copied fields and the accessor-backed values the copy left behind, reports an error object by its class and message instead of as an empty object, and passes the result through the shared credential-redacting serialiser rather than a plain one, so a fault now names its message, its close code and reason, and the address that was dialled. The log line keeps its existing prefix and single-line shape, and the connection recovery behaviour is unchanged. Tests: `test/binanceWsExceptionPayload.test.ts`. Spec 012.

## [1.15.1] - 2026-09-18

### Fixed

- **Bots on Binance US now receive closed candles from the live candle stream instead of only from periodic polling.** The candle stream multiplexes many pairs onto one socket, and the exchange serves that multiplexed subscription only on its combined-stream address. The Binance spot, COIN-M and USD-M candle branches each name that address directly; the Binance US branch instead asked the exchange library for the connection's own address and appended the stream list to it. That library call returns the address configured for the venue's *single-stream* socket — which is what the ticker connection needs — with the library's own suffix already appended, so the result was a hybrid path the venue does not serve: it answered with a not-found response, the socket never opened, and the reconnect behind it repeated the same request for as long as the process ran. Candle subscriptions for the venue were therefore accepted and then never fulfilled, leaving candle-close and indicator driven checks to run on the slower periodic price poll. The branch now names the combined-stream address the same way its three siblings do. Binance international is unaffected, as is the Binance US ticker stream — that is the connection the single-stream address is correct for. Tests: `test/binanceUsCandleUrl.test.ts`. Spec 011.

## [1.15.0] - 2026-09-18

### Added

- **Bitget Unified Trading Accounts receive order and balance updates.** Bitget runs two account systems and publishes a unified account's orders and balances only on its unified private stream — the classic channels the connector subscribed to never carry them, so a unified account's fills and balance changes were only found by slower reconciliation. The connector now checks which system each API key's account is in before opening its stream and subscribes to the matching one. Classic accounts are unaffected. A unified account's COIN-M futures stream is not opened: that product is not supported for unified accounts yet. Tests: `test/bitgetUtaStream.test.ts`.
- **Bitget Reality stock tokens stream live candles.** Bitget accepts a candle subscription for these pairs on the channels the connector uses and then never sends anything on it; their candles are only published on Bitget's newer market-data stream. Reality token candles at 1m, 5m, 15m, 1h and 4h are now streamed from there and published on the same channels as every other pair. Other intervals are not streamed for these pairs (Bitget has no matching candle), and their closed candles keep arriving through the regular history fill.

### Fixed

- **Bitget candle subscriptions are restored after the price connector restarts its Bitget streams.** The restore step read another exchange's subscription list, so Bitget candle streams stayed closed until the subscribing service asked again.

## [1.14.20] - 2026-09-17

### Fixed

- **Bots on Binance US now receive live prices and candles again, instead of falling back to periodic price polling indefinitely.** The price connector runs one worker per exchange *family*, and Binance US is served by the Binance worker rather than one of its own — so allow-listing Binance is what is meant to bring it up. Every other venue's switch honoured that, but the Binance US switch alone still demanded its own separate entry, and did not consult the self-hosted Enabled Exchanges setting at all. Where the allow-list named Binance without also naming Binance US, the Binance worker started and its international streams connected normally while the Binance US market stream was never opened: no live ticks, and candle subscriptions accepted and then silently discarded. Bots on that venue fell back to their periodic REST price poll, so take-profit, stop-loss, trailing and averaging levels were evaluated on that slower cadence instead of on every tick, for as long as the process ran. The switch now answers from the same family rule as every sibling venue — the two Binance allow-list spellings are aliases on both the environment and the Enabled Exchanges paths — and remains individually controllable, so turning Binance US off leaves Binance international running. The boot line that summarises which venues a process streams now lists Binance US as its own entry: it previously appeared under neither "streaming" nor "NOT streaming", which is why a dark venue could read as a perfectly healthy configuration. Tests: `test/binanceUsPriceGate.test.ts`. Spec 010.

## [1.14.19] - 2026-09-15

### Fixed

- **A Kraken Futures order that fills in several chunks at once is no longer reported as complete at a fraction of its size.** Kraken can deliver every chunk of one execution in a single `fills` message, newest chunk first. The connector mapped that batch in the order it arrived, so the chunk that closed the order became the *first* report — announcing the order as fully filled while carrying the smallest running total, with the true totals following behind it as partial fills the bot engine had already stopped listening for. A bot therefore saw a large shortfall on an order the exchange had filled in full, bought that shortfall a second time, and then sized its take-profit from the understated amount: the extra quantity stayed on the exchange with no take-profit and no stop-loss, and the deal closed without it. Fills in a batch are now ordered by execution time — and by sequence number, since the chunks of one taker fill routinely share a millisecond — before the running totals are summed, and an order's status and original size are derived from the cumulative executed quantity paired with the quantity still open, the same arithmetic the `open_orders` feed already uses, instead of from one chunk's `remaining_order_qty`. As a side effect, a fill that omits `remaining_order_qty` now completes its order instead of leaving it partially filled indefinitely. Kraken spot and all other exchanges are unaffected. Tests: `test/krakenFillCumulative.test.ts`. Spec 009.

## [1.14.18] - 2026-09-15

### Fixed

- **Closing a Binance spot Ed25519 user stream now also drops a resubscription the client library had already queued.** 1.14.17 added this, but the stream's close path was left calling the underlying socket close directly, so a resubscription queued just before a stream was closed could still reopen its connection. The close path now goes through the stream wrapper. Spec 008 §1.1.3.

## [1.14.17] - 2026-09-15

### Fixed

- **Binance spot accounts using Ed25519 keys keep receiving order and balance updates after the connection to Binance reconnects.** A Binance WebSocket API user data stream belongs to its connection, so after a reconnect it has to be subscribed again; the Binance client library does that automatically, but the connector removed the library's reconnect listener while silencing its console logging. The connection came back and was logged as reconnected, yet no order or balance update arrived again until the account's stream was rebuilt — fills and cancels were only picked up by slower reconciliation, and grids could stop replacing filled orders. The library's resubscription is now left in place (its logging is turned off through its own option instead), bots are told to reconcile once the stream is actually subscribed again rather than two seconds before, and a resubscription queued for a stream that has since been closed is dropped. binanceUS and Binance futures streams are unaffected. Tests: `test/binanceWsApiResubscribe.test.ts`. Spec 008.

## [1.14.16] - 2026-09-08

### Added

- **The paper-trading order bridge now also forwards `feeAsset`.** `PaperOrderMessage` gained the field and `preparePaperOrderMsg` copies it onto the outgoing `ExecutionReport`, present-if-present — paper-trading can now report a configured symbol's fee as paid in a third asset (`paper-trading-sh` spec 004), for testing the platform's BNB/BGB/KCS-style discount-asset path without a real account that has one. Spec 006.

## [1.14.15] - 2026-09-08

### Fixed

- **The paper-trading order bridge now forwards `feePaid`/`feeSide`.** `PaperOrderMessage` gained the fields (paper-trading now reports them on its socket.io `order` push, spec 003) and `preparePaperOrderMsg` copies them onto the outgoing `ExecutionReport`, present-if-present — the same rule the five real-venue fee normalizers already follow. `ExecutionReport` itself also gained `feeSide` alongside its existing `feeAsset`. Spec 005.

## [1.14.14] - 2026-09-08

### Fixed

- **Binance order numbers arriving on the user stream are now recorded exactly as the exchange issued them.** Binance USDM order numbers have grown past the largest whole number JavaScript can hold precisely, and the exchange sends them as plain numbers, so the last few digits were rounded off every order update the connector received — before any of its own code read the message. Because rounding is not reversible, several genuinely different orders ended up filed under the same number: fills, fees and profit could be attributed to the wrong order, and a later cancel or lookup addressed by that number could reach an order the platform never meant to touch. Order updates are now read without losing any digits. Order numbers small enough to be held precisely are handled exactly as before, and no other message on the stream is affected. This is the user-stream counterpart to the same fix already made on the REST side. Tests: `test/binanceUserStreamOrderId.test.ts`.

## [1.14.13] - 2026-09-07

### Changed

- **The price connector now says which exchange families it streams and which it does not, and stops discarding candle subscriptions in silence.** A family excluded from the enabled set (`PRICE_CONNECTOR_EXCHANGES`, or the configuration source that overrides it) produced no worker and therefore no log line at all: no `trade@<symbol>@<family>` ticks for consumers, and every `candlesRequests` message for it dropped by an unlogged early return — repeatedly on every boot, since the backend re-requests every subscription after a connector restart. Consumers then fall back to REST polling and evaluate price-triggered logic on that cadence instead of per tick, which looks from their side like a quiet market. Boot now logs the enabled/disabled families and where the decision came from, an unknown family name in the env allow-list is warned about, and a dropped candle request warns once per exchange (repeating at most every 30 minutes, carrying the running count). Diagnostic only: no change to which families are streamed.

## [1.14.12] - 2026-09-07

### Changed

- **Kraken subscribe logging now matches what is actually subscribed, and records the venue's per-feed answer.** The `Kraken subscribing to topics:` line was written out separately from the `client.subscribe(...)` call and had drifted: it claimed `["open_orders","balances"]` while the futures client subscribes to three feeds including `fills`. Both now come from one array. In addition, the SDK sends one subscribe frame per topic, and Kraken's failure answer is a bare `{event:'alert', message:'Failed to subscribe to authenticated feed'}` carrying no feed name — so when the auth breaker tears the room down on the first alert, the logs could not say whether the venue refused every private feed for that key or only one of them. Kraken's `subscribed`/`unsubscribed` acknowledgements are now logged per feed. Diagnostic only: no change to the breaker, the backoff or the user-facing notice.

## [1.14.11] - 2026-09-03

### Fixed

- **Kraken spot accounts never received a live balance update.** The private `balances` channel on Kraken WebSocket v2 delivers `{channel, type, data:[…]}`; `prepareKrakenBalanceMsg` only understood a bare array, the futures `holding` object and `flex_futures`, so every spot message fell through, returned undefined and nothing was published — dashboards showed the daily REST snapshot all day, which can sit well below the real holding. Spot v2 snapshots and updates are now converted with `free = balance` and **no `locked` field**: Kraken reports the total with no hold figure, so emitting `locked:'0'` would overstate "available" on every event; main-app ≥ 2.88.4 leaves `locked` untouched when the field is absent. Futures messages are unchanged. Tests: `test/krakenSpotBalances.test.ts`.

## [1.14.10] - 2026-08-30

### Fixed

- The credential fingerprint (1.14.9) is now whitespace-insensitive. The binance branch mutates `api.secret` in place (PRIVATE-KEY space→newline normalization) before the exception handler arms the breaker, so the armed fingerprint never matched the raw secret of the next re-request and the "credentials changed" bypass re-lifted the cooldown every time — a circuit-broken `-1193` room became a ~1/sec reject loop (pinned by test).

## [1.14.9] - 2026-08-30

### Fixed

- **A legacy (HMAC/RSA) Binance spot key is now circuit-broken like any other auth reject instead of retrying forever.** Binance spot dropped the legacy listenKey user stream, so those keys can never subscribe — but the old path just threw per attempt, and the bots re-request rooms every few minutes with no backoff: affected accounts produced a continuous stream of error lines, had no user stream at all (every fill on them was detected only by the reconcile sweep, minutes late), and the user was never told. The path now arms the same escalating cooldown (30min → 24h) as a `-1193`/`-2015` reject and emits the `userStreamAuthReject` notice with the precise fix (create an Ed25519 key), so main-app raises the daily "Realtime feed unavailable" bot-message.
- **A replaced key no longer waits out the cooldown its predecessor earned.** Bot-driven rooms are keyed by the account uuid, which survives a key swap, so the auth-rejection gate blocked the *fixed* credential for up to 24h (the "regenerated key hashes to a different id" assumption only holds for hash-keyed rooms). The breaker now records a fingerprint of the rejected credential and the gate lifts the cooldown the moment a request carries different key material.

### Added

- `userStreamAuthReject` now carries `exchangeUUID` (the room id) and `kind` (`authReject` | `legacyKey`), and a circuit-broken room that delivers a genuine account event again emits `userStreamAuthRecovered {exchangeUUID}` — so main-app can keep a per-account dead-stream record for the fill-failsafe escalation (self-healing an auth-dead stream is pointless; those accounts should be informed, not restarted).

## [1.14.8] - 2026-08-29

### Fixed

- Kraken and Binance user streams now tell an account's bots to reconcile after a websocket reconnect, the way the bybit and bitget handlers already did. Both `reconnected` handlers only bumped the flap counter, so an in-place SDK reconnect published nothing on `userStreamInfo{exchangeUUID}` and the bots never re-checked their orders — any `executions` / `executionReport` message the venue emitted while the socket was down was lost until the next *process* restart. A DCA order that filled while the socket was down could go unbooked for many hours for exactly this reason, and Kraken reconnects often enough that this was a wide hole. The signal is scoped to the one account's room, so it wakes a handful of bots rather than the fleet.

## [1.14.7] - 2026-08-26

### Fixed

- Coinbase now reports partial fills. Coinbase Advanced Trade has no PARTIALLY_FILLED order status: a resting order that has taken some size stays `OPEN` and reports the progress in `cumulative_quantity`, and only the terminal states change `status`. The mapper collapsed `OPEN` to `NEW` unconditionally, so this venue never emitted a single PARTIALLY_FILLED report — the bybit and bitget mappers alongside it both make the distinction — and a consumer that books partial fills never heard about the executed part. Terminal states are untouched, and a non-numeric cumulative quantity still maps to `NEW`.

## [1.14.6] - 2026-08-22

### Fixed

- **The Kraken Futures `open_orders` feed reported a partial execution as FILLED.** On that feed `order.qty` is the quantity still open, not the size placed; the mapping read it as the total and compared `filled >= qty`, so a 16-lot order with 11 executed arrived as `{qty: 5, filled: 11}` → FILLED at 11. The bot engine, told an order had "fully" filled 5 short of what it placed, sent a market remainder for the 5 — and the original order then filled to 16 on its own. The venue held 21, the deal booked 11, and the extra 5 sat on the exchange with no take-profit and no stop-loss. Duplicate remainders of this shape had been occurring in the field. Status now comes from what remains open (`FILLED` only at `qty == 0`) and the reported quantity is the original size (`filled + qty`), so `executedQty < origQty` means what the consumer thinks it means. The `fills` feed had the same defect and was fixed on 2026-08-07 (`krakenFillTotals`); this is the other half. Pinned by `src/utils/krakenOpenOrders.spec.ts`.
- `open_orders` removals with `reason: 'full_fill'` are no longer relayed as CANCELED. Kraken removes a fully filled order from the book with `is_cancel: true`; the fill itself arrives on the `fills` feed with quantity and price, and a CANCELED on top of it is the exact shape that has marked filled orders dead before.

## [Unreleased]

### Added

- The Kraken Futures balance event now carries `venueAvailable` — Kraken's own per-currency "available" figure — alongside `free`/`locked`. Optional and additive: producers with no such figure omit it and consumers that ignore it are unaffected. It exists because `free`/`locked` cannot describe a pooled cross-collateral account: on a flex account every currency margins every contract, so `free` is the wallet quantity and `locked` is 0, and nothing else reports continuously how much margin the venue has actually committed. `free - venueAvailable` is that number, which makes a position the engine is not tracking visible as committed margin with no deal behind it — otherwise it stays invisible until an order is rejected. Deliberately not folded back into `locked`, which has one meaning shared with the REST writer that cannot produce this.

### Fixed

- **The Kraken Futures balance event derived a `locked` amount that is not a reservation.** The flex-account branch of `prepareKrakenBalanceMsg` emitted `free: available, locked: quantity - available` from the per-currency summary. `available` is absent from Kraken's own REST schema for a flex currency summary (`{quantity, value, collateral}`) — it is a top-level account field — and was read here through `as any`, so the mapping was never type-checked; in practice the resulting `locked` bore no relation to the account's open exposure, and was non-zero even on accounts with no open positions. Worse, it contradicted the other writer of the same `balances` doc: the REST path reports the wallet quantity as fully free (`locked: 0`), so a Kraken account's stored balance meant whichever write landed last. main-app's not-enough-balance latch reads that doc, and could jam a bot into `error` permanently, because the cached `free` never rose back above the required amount. A flex account pools every collateral currency into one cross-margin pool, so there is no per-currency reservation to report at all; the event now carries the wallet quantity with `locked: 0`, matching the REST writer. The figure the venue actually enforces is `flex.availableMargin`, which main-app reads through `getMarginAvailableUsd`. Existing docs self-heal on the next balance event — no migration needed.

- **The user-stream auth-rejection breaker retried a permanently-dead key every 30min forever, making it the largest single source of error lines in the user-stream log.** The breaker itself was correct — it arms on first sight, closes the client, publishes `userStreamAuthReject` so main-app warns the user, and schedules one self-heal retry so a key fixed *in place* (Kraken's "WebSocket interface" permission enabled, an egress IP whitelisted) recovers without a bot restart. But the retry delay was a flat 30min, so a key that is genuinely revoked reproduced its `Kraken exception … Failed to subscribe to authenticated feed` + `circuit-broken for 1800s` pair 48x a day, per account, indefinitely; a number of accounts were doing exactly that with no service fault behind it. The cooldown now escalates per consecutive rejection — 30min → 1h → 2h → 4h → 8h → 16h → 24h, capped, overridable via `USER_STREAM_AUTH_COOLDOWN_MAX_MS` — collapsing a dead key from 48 cycles a day to 1 (~95% fewer lines) while never giving up on it. Recovery is unaffected: the ladder resets the moment the account delivers a genuine order/balance event, a rejection arriving long after the previous one starts over at 30min rather than inheriting a multi-hour step, and callers re-requesting a room still recover it the moment the gate lapses, independently of the timer. The Binance (-2015/-2014/-2008/401) and Kraken breakers now share one `armAuthCooldown`/`scheduleAuthSelfHeal` path, and both log lines carry the strike number so the escalation is visible.
- **A stream could be reopened forever for a credential the user had deleted.** The self-heal retry was an untracked `setTimeout`. Since arming the breaker deletes the room's subscriber count and user entry, a later unsubscribe for that room hit `closeStreamCallback`'s "has no subscribers" branch and did nothing — the orphan timer then reopened the stream after the cooldown, and re-armed on the next rejection, with no live connection behind it. Retries are now tracked per room and cancelled when the room is torn down (both the circuit-broken and the ordinary last-unsubscribe path), which also drops the retained subscribe payload and the breaker's per-room bookkeeping. The cooldown *gate* is deliberately kept on teardown so a close can't be used to bypass the breaker; it is dropped in `openStreamCallback` once it genuinely lapses. Covered by `test/userStreamAuthBackoff.test.ts`.
- **A failed Hyperliquid ticker subscription spun a zero-delay restart loop that starved the entire price worker's event loop.** `initHyperliquidWS()`'s `catch` called `hyperliquidRestartCb()` directly, which calls `initHyperliquidWS()` again — no delay, no backoff, no in-flight guard. While Hyperliquid rate-limits the connector the `allMids` subscribe fails persistently, so the two functions called each other in a tight loop; and because each iteration tears down and rebuilds every `WebSocketTransport`, the loop kept re-tripping the per-IP connection limit that caused it. In the field this dominated the price connector's error output, with a flood of abnormal socket closes and runaway CPU and memory use. Critically the loop re-enters through *already-settled* promises, so every iteration is a microtask and the macrotask queue never gets a turn: a driven A/B measured **578 149 subscribe attempts and 1 156 296 transports in 100s, with a 1s `setInterval` firing 0 times** — i.e. `CommonConnector.watchdogFn` and every other exchange's timers were stopped too, which is the real source of the collateral `bitgetUsdm` stall crashes seen in the same runs. All full restarts now go through a single-flight `scheduleHyperliquidRestart()`: concurrent requests coalesce into the pending restart, and the delay is `backoff − elapsed` (30s, doubling to a 5min cap, reset to base after 10min quiet) so a restart following a healthy period still fires **immediately** and only consecutive failures are paced. Same A/B after the fix: **4 attempts / 6 transports in 100s, 99 of 100 timer ticks**.
- **A Hyperliquid stall crashed the whole price worker, taking every other exchange's feeds with it.** 1.14.0 added the `handleStall` isolation hook so a stalled exchange restarts only its own streams; Kraken and Bybit adopted it but `HyperliquidConnector` did not, so a stall still reached the `throw` in `CommonConnector.watchdogFn` — and a throw inside a `setInterval` callback is an uncaught exception that terminates the process. `HyperliquidConnector` now overrides `handleStall` for all three stall kinds (a full Hyperliquid restart rebuilds ticker and candle clients alike), routed through the same paced scheduler. `CommonConnector` still escalates to the full-worker restart after `maxTargetedRestarts`, so a genuinely dead worker is still replaced — verified: the first two stalls are handled in place, the third still throws.
- The per-IP connection ceiling is now the named `maxHyperliquidConnections` constant, overridable via `HYPERLIQUID_MAX_WS_CONNECTIONS`, and the stale "≤10 connections" comment in `getCandleClient` is corrected. The default is unchanged — Hyperliquid documents 10 simultaneous WS connections per IP, so the derived candle-client cap stays at 8. `stop()` now also clears the restart timer.

## [1.14.0] - 2026-07-30

### Added

- OKX Europe X-Perp ticker feed: a dedicated, isolated WS client subscribed only to xperp instruments publishes them on the canonical `trade@{pair}@okxLinear` channels (expiry suffix stripped to the `BTC-USD_UM_XPERP` pair id). Optional `OKX_EU_ONLY` mode for EU-only deployments. Contributed by a community member.
- X-Perp candle streams: candle subscriptions resolve the instFamily to the live expiry-suffixed instId (the WS channel rejects the bare family id).

## [1.13.7] - 2026-07-30

### Fixed

- **Price connector's restart announcement never left the process — every restart silently orphaned every candle subscription platform-wide.** `init()` published `{restart:'priceConnector'}` on `serviceLog` with a bare `this.redis?.publish(...)`, but `initRedis()` is fire-and-forget from the constructor and `index.price` calls `init()` synchronously after `new Connector()`, so `this.redis` was *always* still null and `RedisWrapper.publish` returned early without sending. Since candle subscriptions live only in this process's memory, consumers were never told to re-request them: after a restart the connector held no candle subscriptions while the Redis candle channels still had subscribers. After a restart, candle publishes continued for only some families while the rest went silent, even though `trade@` tickers stayed healthy. Hyperliquid candle-blindness was one symptom of this. `announceBoot()` now awaits the Redis client before publishing.
- **Restart recovery no longer depends on a single un-acknowledged pub/sub message.** The connector also publishes a repeating `{priceConnectorAlive:{bootId,role}}` beacon on `serviceLog` every 60s, carrying a per-instance boot id (also added to the one-shot broadcast so consumers can dedupe the two). Consumers on main-app-sh ≥1.37.11 re-request their candle subscriptions when the id changes, so a broadcast lost to a flapping subscription self-heals within a beacon interval instead of persisting until the consumer's own next restart. Deliberately omits `.restart` so pre-beacon consumers ignore it rather than re-requesting every 60s. `stop()` clears the timer so an in-process rebuild doesn't stack beacons.

## [1.13.6] - 2026-07-29

### Added

- **Kraken auth-rejection circuit-breaker now tells the user, not just the log.** When the breaker (v1.13.5) trips it additionally publishes a `userStreamAuthReject` event `{exchange, userId, reason}` on the existing `serviceLog` Redis channel — the same channel main-app already consumes for `userStreamFlap` — where main-app ≥2.71.20 turns it into a per-user bot-message warning naming the missing "WebSocket interface" permission (or the revoked-key case). Emit-only: a publish failure never affects the breaker. Older main-app versions ignore the unknown event.

## [1.13.5] - 2026-07-29

### Fixed

- **Kraken auth-feed subscribe failures retried forever, silently degrading fill delivery.** Two shapes, both deterministic key problems the retry loop can never fix: `EGeneral:Permission denied` — the WS-token REST call rejected because the API key lacks Kraken's "WebSocket interface" permission (REST verify passes, so the connection looks healthy and nothing upstream ever stops re-requesting the stream) — and `Failed to subscribe to authenticated feed` on Kraken Futures (revoked/disabled keys on status=false connections, where the client library reconnects forever). Affected users got no realtime order updates and fell back to reconcile-sweep-only fills, with no error surfaced anywhere. The `exception` handler — which previously only logged — now feeds the existing auth-rejection circuit-breaker: on first sight of either error it closes the client (stopping the library's internal retry loop), arms the shared `authCooldownUntil` cooldown (`USER_STREAM_AUTH_COOLDOWN_MS`, default 30min) that already gates `openStreamCallback` re-requests, and schedules the same single delayed retry the Binance breaker uses, so a key fixed in place (permission enabled on the same key) self-heals without a bot restart. First-sight rather than hits-in-window because Kraken's retry cadence (20min–6h per account) never trips a windowed threshold, and a futures subscribe rejects its 3 topics in one burst — the cooldown check collapses the burst to one arming. Flap-alert suppression and the auto-clear on a genuine `executionReport` come free from reusing the shared maps.

### Fixed

- **Hyperliquid socket errors always logged as `Hyperliquid error: {}`.** `JSON.stringify` on a WebSocket `ErrorEvent` only serializes enumerable fields — an `ErrorEvent` has none — so every socket failure was logged with its cause erased. The handler now reads `message`/`error.message`/`type` explicitly.
- **Skipped Hyperliquid candle subscriptions now say *why* translation failed.** The dominant case in the field is a producer sending an already-translated wire code (`BTC`, `xyz:GOLD`) where a display pair (`BTC-USDC`) is expected: the subscription is dropped and, since candles publish on display-pair channels, that consumer receives no data. The error now names the resolved display pair so the mismatch is visible in one log line instead of needing a cross-service trace. Root cause fixed on the producer side in main-app core 1.37.8; the diagnostic stays for older/self-hosted producers.

## [1.13.3] - 2026-07-25

### Fixed

- **Hyperliquid park-and-retry silently resolved to NOTHING — the v1.12.0 missed-fill fix has been inert since v1.12.1.** Two defects introduced together in `96c5d89` (v1.12.1) disabled both fallback rungs of the fill resolver, so any parked FILLED whose `userFills` never reached the buffer was dropped exactly as before v1.12.0: order stays `NEW`, deal silently freezes. Only the buffer rung has been working for two releases.
  - **REST rung never ran.** `hlRestLookupOrder`'s precondition guard read `if (!url || !ctx.key || ctx.exchange)` — `ctx.exchange` is `'hyperliquid'`, always truthy, so the guard fired on *every* call and returned `null` before issuing the request. The balancer `/order` lookup was dead code. Missing `!`.
  - **limitPx rung never ran.** v1.12.1 removed the final `emit(buildEvent(order, []))` from `resolve()` (per its "Do not sent raw limitPx" change) but left both log lines still announcing `emitting at limitPx (LAST RESORT)`, the module header documenting step 3, and the tests asserting it. The resolver logged an emit that never happened.
  - **Now: REST is retried before limitPx is ever reached.** `restLookup` runs up to `HL_FILL_REST_RETRIES` (default 3) times with exponential backoff (`HL_FILL_REST_RETRY_DELAY_MS`, default 1000ms, doubling), so a transient balancer/exchange blip no longer costs us the real fill price. limitPx is emitted only once every attempt is spent (worst case ~8s after the FILLED: 5s grace + 1s + 2s). This deliberately re-introduces a bounded limitPx last resort that v1.12.1 removed — the tradeoff is one slightly-off average price versus a permanently frozen deal, now reached only after the retry ladder rather than on the first REST error. **Revisits the v1.12.1 price-accuracy call — flag for semantic review.**
  - **Parked entries stay in the map for the whole ladder** (previously deleted up front, before the `await`). `has()` therefore keeps reporting `true` across the REST backoff, so reconnect-snapshot `userFills` for that cloid are still accepted instead of being dropped by the snapshot gate — and the buffer is re-checked before every REST attempt and once more immediately before the limitPx emit, so late-arriving fills always win on price. Single-emit is preserved by the `resolving` flag.
  - **Overflow eviction no longer silently no-ops.** Entries already mid-resolution can't be force-resolved again, so `park()` now evicts the oldest *non-resolving* entry and logs when every entry is draining (bounded overshoot = arrival rate × retry window) instead of leaving the map to grow past `HL_FILL_PARK_MAX_SIZE` unchecked.
  - New env knobs: `HL_FILL_REST_RETRIES`, `HL_FILL_REST_RETRY_DELAY_MS`. Test coverage grew 7 → 10 in `test/hyperliquidFillPark.test.ts`: the harness's event builders now identify which rung resolved each emit (fills = buffer, commonOrder = REST, neither = limitPx) so a rung can no longer pass by accident — the stale `grace → REST fallback` assertion had been unpassable since v1.12.1 for exactly that reason. Added transient-failure-then-success, fills-landing-mid-retry, and one-emit-under-racing-triggers.

## [1.13.2] - 2026-07-25

### Fixed

- **Bybit price-connector crash-loop on harmless "already subscribed" WS replies — unbounded memory/CPU.** Bybit answers a re-subscribe of a still-active topic with `{success:false, ret_msg:"error:already subscribed,topic:tickers.<SYM>"}`, and the vendored v5 client routes *any* `success:false` reply to the `exception` channel. `bybitRestartCb` treated every exception as fatal, so this informational message triggered a full `stopBybit()` + `initBybitWS()` + candle-stream reconnect. Compounding it, the restart path had **no re-entrancy guard** (unlike the `@IdMute`-wrapped candle helpers): the spot/linear/inverse clients each raise `exception` independently, so a burst started overlapping restart cycles — and since `initBybitWS` re-subscribes every ticker topic with 5s sleeps between markets, the overlap double-subscribed topics, producing more `already subscribed` and closing the feedback loop. WS clients/listeners were recreated faster than they were released (with runaway memory and CPU use), until the watchdog saw no ticker data within 50s and — since `handleStall` only isolates `'candle'` stalls — escalated a `connect` stall to a full-worker crash every 40–90s. Fixes: `already subscribed` joins the existing benign-message skip list (`handler not found`, `format error`) and is logged at info rather than error; the restart cycle now runs under a `bybitRestarting` re-entrancy flag that **coalesces** concurrent exceptions into one cycle (deliberately a drop, not the serialising `IdMutex` — queueing would still run N full restarts for N exceptions) and clears in `finally` so later genuine failures still recover. `initBybitWS`'s failure path no longer recurses synchronously (which the guard would swallow) but retries via `setTimeout(wsReconnect)`. Genuinely fatal WS errors still trigger exactly one restart. Regression coverage in `test/bybitRestartStorm.test.ts`.

## [1.13.1] - 2026-07-15

### Fixed

- **Kraken spot OHLC subscribe rejected — "Subscription ohlc interval must be an integer".** `connectKrakenCandleStream` passed the interval to the WS v2 `ohlc` subscribe as a *string* (`"240"`, `"1440"`, `"60"` — as it arrives from the candle room name), but Kraken only accepts a JSON number, so **every** Kraken spot candle WS subscription was rejected — on initial subscribe and again on every reconnect (the client replays the cached payload verbatim). Spot candles therefore never flowed over WS and consumers fell back to REST `getCandles` polling, contributing Kraken `EGeneral:Too many requests` pressure. The interval is now coerced to a Kraken-supported integer (`1|5|15|30|60|240|1440|10080|21600`, with a named-interval fallback like `1h`→60), and unsupported values are skipped with a single warn instead of letting Kraken reject them on every replay. Futures (`candles_trade_*`) path unchanged.

## [1.13.0] - 2026-07-06

### Added

- **Kraken tokenized-stock ("xStocks") price feed.** `getKrakenSymbolMaps()` (spot path) now also fetches `getAssetPairs({ aclass: 'tokenized_asset' })` and merges those pairs into the spot symbol maps, so xStock `wsname`s (e.g. `AAPLx/USD`) enter the subscription list consumed by `price/kraken.ts`. Their prices flow to Redis like any Kraken spot pair. Additive + flag-gated behind `KRAKEN_XSTOCKS_ENABLED` (default ON). Default AssetPairs returns zero tokenized pairs, so crypto pairs cannot regress.


## [1.12.0] - 2026-07-06

### Fixed

- **Hyperliquid two-channel fill drop (root cause of the ongoing HL missed fills).** HL splits order data across two WS channels — `orderUpdates` (status only) and `userFills` (the real px/sz, buffered by cloid in `hyperliquidExpirableMap`). `prepareHyperliquidOrder` emitted execution reports from `orderUpdates` and **hard-dropped a FILLED update whose fills weren't buffered** (`if (isFilled && !get) return false`, added in v1.6.3). The drop was deliberate — emitting a FILLED without the buffered fills books it at `limitPx` instead of the real average price (an earlier bug that was fixed by dropping) — but any lost/late/expired/reconnect-snapshot `userFills` message then meant the FILLED event was never relayed to main-app, so the order stayed `NEW` and the deal silently froze. Replaced the drop with **park-and-retry** (`src/utils/hyperliquidFillPark.ts`), preserving price accuracy while closing the hole:
  - A FILLED-without-fills update is PARKED in a bounded, TTL'd map (keyed by cloid; `HL_FILL_PARK_MAX_SIZE`, default 5000) instead of dropped.
  - Resolution order (first that yields fills wins): **(1) buffer** — fills arriving on `userFills` during a grace window (`HL_FILL_PARK_GRACE_MS`, default 5s) resolve it immediately with the real average price, exactly as before; **(2) REST** — grace expires with no buffered fill ⇒ one `info.userFillsByTime` lookup (public, address-scoped) fetches the real fills; **(3) limitPx** — REST also fails/empty ⇒ emit at `limitPx` as a loudly-logged last resort (a slightly-off average beats a permanently frozen deal).
  - `userFills` snapshots (replayed on reconnect) are no longer skipped wholesale: snapshot fills are now applied for cloids that have a parked order waiting on them (still gated so unrelated snapshot fills don't re-pollute the buffer — the original reason snapshots were skipped).
  - Interim safety net unchanged: the fill-failsafe detector already reconciles these within ~35–60s; this patches the hole the net was covering. **Changes a deliberate price-accuracy tradeoff — requires semantic review before deploy.**
  - New env knobs: `HL_FILL_PARK_GRACE_MS`, `HL_FILL_PARK_MAX_SIZE`, `HL_FILL_REST_LOOKBACK_MS`. Unit coverage under `test/` (`npm test`): fill-after-park (real price), grace→REST fallback, REST-fail/empty→limitPx, snapshot-fill matches parked update, and size-cap eviction.

## [1.11.4] - 2026-07-05

### Added
- LOCAL-ONLY fault injector for the missed-fill failsafe repro harness: env-gated `DROP_USERSTREAM_FILLS=<clientOrderId|symbol>` (+`DROP_USERSTREAM_FILLS_COUNT`, default 1) suppresses matching FILLED-family paper `executionReport` relays in the paper `cbOrder` path; loud `[FAULT-INJECTOR]` logs; zero real-exchange impact (spec §9.1)

## [1.11.3] - 2026-07-05

### Fixed

- Auth-rejection circuit-breaker (1.11.2) never actually tripped: the failing WS-API frames also flow through the normal `userStreamEvent` path, whose "recovered" clear reset the consecutive auth-error counter every reconnect cycle, so it never reached the threshold. Now (a) the auth-error tracker is a **time window** (default 3 within `USER_STREAM_AUTH_WINDOW_MS`=10min) that interleaved frames can't silently reset, and (b) the recovery-clear is gated to **genuine account events** (`executionReport`/`outboundAccountPosition`/`balanceUpdate`/`ORDER_TRADE_UPDATE`/`ACCOUNT_UPDATE`/…) so a rejected key can no longer count its own error frames as recovery. Cooldown/self-retry behaviour unchanged.

### Fixed

- Binance user-stream auth-rejection loop: a rejected API key (`-2015` invalid key/IP/permissions, `-2014`/`-2008`, or HTTP 401) made the WS-API session reconnect every ~60s indefinitely — burning Binance request weight, holding the shared per-provider `openStream<provider>` mutex against healthy users, and tripping the user-stream flap watchdog with misleading "connected but dead" warnings. Added a circuit-breaker: after `USER_STREAM_AUTH_FAIL_THRESHOLD` (3) consecutive auth errors the room stops and backs off for `USER_STREAM_AUTH_COOLDOWN_MS` (30min) instead of resubscribing, with a single self-retry after the cooldown so a key fixed in place (e.g. egress IP whitelisted without regenerating) self-heals. Flap alerts are suppressed from the first auth error for that room. Auth state clears on the next delivered user-data event; a regenerated key hashes to a new room id and is never gated.

## [1.11.1] - 2026-07-05

### Fixed

- Candle watchdog crash-loop (bybit, binance, okx): the candle liveness signal (`lastDataTrade`) only advanced on *confirmed* (closed) candles, so any candle subscription on an interval ≥~2min looked stalled between closes and the watchdog crash-looped the worker every ~5min (chronic since v1.5.4's confirmed-only change; bybit was actively tripping, binance/okx were latent — kept fresh only by short-interval subs). Liveness now advances on every kline frame (confirmed or not) in all three; publishing stays confirmed-only, so downstream data is unchanged. bitget/kraken/kucoin/hyperliquid were never gated and are unaffected.

### Changed

- Stall isolation: on a candle stall, `BybitConnector` now restarts only its candle streams (targeted `handleStall` recovery) instead of throwing and crashing the whole worker (which also dropped ticker feeds and every other bybit market). Bounded to `maxTargetedRestarts` (2) between real data events before escalating to the previous full-worker restart, so a genuinely dead worker is still recovered. Other connectors keep the throw-based behavior unchanged.

## [1.11.0] - 2026-07-04

### Changed

- Hyperliquid: Unit-bridged spot bases now normalize to their canonical ticker (`UETH→ETH`, `USOL→SOL`, …), derived authoritatively from `spotMeta` `fullName` (never a blanket `U` strip). The raw Unit pair is dual-registered so streams requested under the pre-normalization pair still resolve.

### Fixed

- Hyperliquid: spot candle subscriptions on a display name shared by a perp (e.g. `BTC-USDC`, and the newly-normalized `ETH-USDC`/`SOL-USDC`) now resolve to the spot `@N` stream instead of the perp — futures candles are no longer served to spot bots.

## [1.10.0] - 2026-07-04

### Added
- Price/candle data-stall observability: the price connector's per-channel watchdog now publishes a `{ watchdogStall }` event to the `serviceLog` Redis channel before it self-restarts, so the otherwise-silent recovery is visible to consumers of that channel.
- User-stream flap detector: a rolling-window reconnect counter per exchange+user (`noteReconnect`) emits a `{ userStreamFlap }` event to `serviceLog` once reconnects cross `USER_STREAM_FLAP_THRESHOLD` (default 4) within `USER_STREAM_FLAP_WINDOW_MS` (default 10 min) — the "connected but dead" signal. Hooked at the reconnect/forced-reconnect sites of Binance, Bybit, Bitget, Kraken, KuCoin, OKX, Coinbase. Strictly emit-only.
- Opt-in per-account user-stream liveness guard (`USER_STREAM_LIVENESS_ENABLED=true`, dark by default): periodically force-recreates a single account's stream when it has delivered no events for `USER_STREAM_LIVENESS_STALE_MS` (default 20 min), healing the "connected but dead" paper/exchange bridge that otherwise leaves bots relying on the reconcile sweep. Per-account (never a global reload — that was reverted), cooldown-gated (`USER_STREAM_LIVENESS_COOLDOWN_MS`, default 60 min), capped per scan (`USER_STREAM_LIVENESS_MAX_PER_SCAN`, default 15), scan interval `USER_STREAM_LIVENESS_SCAN_MS` (default 2 min), paper-only unless `USER_STREAM_LIVENESS_PAPER_ONLY=false`.

### Changed

### Deprecated

### Removed

### Security

## [1.10.0] - 2026-07-03

### Added
- User Stream Watchdog. 

## [1.9.4] - 2026-06-24

### Fixed
- HL balancer: load per-worker caps from Redis at `init()`, not only on the 30s watchdog tick. A multi-IP worker (e.g. 6 IPs → cap 60) was undersized to `defaultWorkerCap` (10) right after boot, so the balancer dropped/self-routed every HL open past 10 until the first tick.
- HL balancer: never open HL locally. `route()` now always claims an HL `open stream` once enabled (even when routing fails — no worker yet / all at cap); a failed route is logged and left for main-app to retry. Previously a failed route fell through and the balancer self-opened the HL stream, double-binding IPs it shares with the worker and hitting its own default 10-cap.

## [1.9.3] - 2026-06-10

### Added
- Binance connection race

## [1.9.2] - 2026-06-08

### Added
- User-stream extension seams

## [1.9.1] - 2026-06-08

### Fixed
- Bitget futures balance

## [1.9.0] - 2026-05-29

### Added
- Hyperliquid IP rotation

## [1.8.0] - 2026-05-28

### Added
- Self-hosted admin-config sync (gated by `ADMIN_CONFIG_ENABLED`). Reads
  `gainium:admin:enabled_exchanges` from Redis, subscribes to
  `gainium:admin:config` pubsub, and runs a 10s periodic refresh as a
  safety net. When the flag is off (cloud / unflagged) every code path
  is a hard no-op — no Redis subscriber, no timers, no log lines.

## [1.7.1] - 2026-05-27

### Fixed
- Improve balancer's load assignment

## [1.7.0] - 2026-05-07

### Added
- Hyperliquid balancer

## [1.6.4] - 2026-05-06

### Fixed
- Kraken free asset

## [1.6.3] - 2026-05-05

### Fixed
- Hyperliquid do not send filled order updates if no fills

## [1.6.2] - 2026-05-05

### Fixed
- Hyperliquid handle infinite loop

## [1.6.1] - 2026-05-05

### Changed
- Hyperliquid max connections 10
- Hyperliquid reconnection params

## [1.6.0] - 2026-05-04

### Added
- Hyperliquid HIP-3 support

## [1.5.4] - 2026-04-29

### Changed
- Send only closed candles in Binance, OKX and Bybit

## [1.5.3] - 2026-04-27

### Fixed
- Binance new urls

## [1.5.2] - 2026-04-27

### Changed
- Rabbit and Mutex logic

## [1.5.1] - 2026-04-24

### Changed
- Binance spot stream

## [1.5.0] - 2026-04-08

### Added
- Kucoin futures stream

## [1.4.9] - 2026-04-07

### Fixed
- Handle Kraken execeptions
- Kraken spot candles request

## [1.4.8] - 2026-03-24

### Changed
- Hyperliquid pairs mapping

## [1.4.7] - 2026-03-23

### Changed
- Increase Hyperliquid timeouts

## [1.4.6] - 2026-03-20

### Fixed
- Hyperliquid reconnection

## [1.4.5] - 2026-03-19

### Fixed
- Hyperliquid max connections

## [1.4.4] - 2026-03-18

### Changed
- Hyperliquid reconnection

## [1.4.3] - 2026-03-16

### Fixed
- Hyperliquid reconnection logic

## [1.4.2] - 2026-03-13

### Changed
- Hyperliquid candles logic

## [1.4.1] - 2026-03-09

### Changed
- Drop Kraken Coinnm support

## [1.4.0] - 2026-03-04

### Added
- Kraken

## [1.3.4] - 2026-02-27

### Changed
- Drop support for legacy Binance keys

## [1.3.3] - 2026-02-20

### Changed
- Debug hyperliquid fills

## [1.3.2] - 2026-02-06

### Changed
- Added OKX host app.okx.com

## [1.3.1] - 2026-01-29

### Fixed
- Truncate keys

## [1.3.0] - 2026-01-29

### Added
- Test connection

## [1.2.1] - 2026-01-28

### Fixed
- Error stringify

## [1.2.0] - 2026-01-28

### Added
- Support Binance ED25519 keys. 
- Websocket API for Spot user data streams. 

## [1.1.7] - 2025-12-12

### Fixed
- Hyperliquid max order size.  

## [1.1.6] - 2025-11-17

### Changed
- Hyperliquid orders processing.  

## [1.1.5] - 2025-11-06

### Changed
- Hyperliquid candle connect.  

## [1.1.4] - 2025-10-22

### Changed
- Bitget unique message id. 

## [1.1.3] - 2025-10-21

### Fixed
- Paper WS url. 

## [1.1.2] - 2025-09-29

### Changed
- Increased hyperliquid expirable map timeout. 
- Price connector transport settings. 

### Fixed
- Order update timestamp. 

## [1.1.1] - 2025-09-26

### Changed
- Hyperliquid user stream logic. 

## [1.1.0] - 2025-09-24

### Added
- Hyperliquid support. Price stream, candle stream, order updates stream. Order fills saved in temp storage to use in market order price calculation. 

## [1.0.12] - 2025-09-17

### Added
- Connect to selected exchanges using PRICE_CONNECTOR_EXCHANGES env value

## [1.0.11] - 2025-09-15

### Added
- Restart all streams method

## [1.0.10] - 2025-08-05

### Fixed
- Binance fix reconnect init

## [1.0.9] - 2025-07-25

### Fixed
- Bybit fix reconnect after connection closed

### Changed
- Bumped dependecies versions

## [1.0.8] - 2025-07-18

### Changed
- Bybit reconnect timeout set 2s

## [1.0.7] - 2025-07-16

### Added
- Added support for changing Bybit host (com, eu, nl, tr, kz, ge)
- Added BybitHost enum with supported host options
- Added bybitHostMap for mapping host types to WebSocket URLs
- Added bybitHost optional parameter to OpenStreamInput interface

### Changed
- Updated Bybit WebSocket connector to use configurable host URL
- Enhanced UserConnector to support dynamic Bybit host selection

## [1.0.6] - 2025-07-03

### Fixed
- Fixed Bybit ticker issue where only 500 tickers were being used to receive ticker updates

## [1.0.5] - 2025-07-02

### Changed
- Updated multiple dev dependencies to latest versions:
  - @eslint/js: ^9.29.0 → ^9.30.1
  - @types/node: ^24.0.4 → ^24.0.10
  - @typescript-eslint/eslint-plugin: ^8.35.0 → ^8.35.1
  - @typescript-eslint/parser: ^8.35.0 → ^8.35.1
  - eslint: ^9.29.0 → ^9.30.1
  - globals: ^16.2.0 → ^16.3.0
- Updated runtime dependencies:
  - binance: ^2.15.22 → ^3.0.0 (major version update)
  - dotenv: ^16.6.0 → ^17.0.1 (major version update)
  - ws: ^8.18.2 → ^8.18.3
- Updated code to work with new binance package v3.0.0:
  - Added WS_KEY_MAP import
  - Updated websocket event handling (data.ws.target.url → data.wsUrl)
  - Changed error event listener ('error' → 'exception')
- Updated other exchange connectors to maintain compatibility

## [1.0.4] - 2025-06-30

### Changed
- Switched to npm package manager
- Removed yarn.lock file (no longer needed with npm)

## [2025-06-27]

### Changed
- Bumped dependencies to fix known vulnerabilities.
- Updated code to fit new version of exchange packages.

## [2025-06-26]

### Added
- Add health server for Docker health checks
- Integrate Husky pre-commit hooks
- New health server utility for monitoring application status

### Changed
- Improve Docker integration and environment variables
- Refactor price connector worker system
- Update package dependencies and linting configuration
- Enhanced environment variable handling
- Update kucoin-api dependency to 1.0.4 with broker partner header condition fix (check secrets existence)

### Fixed
- Fix environment name configuration
- Remove outdated code and improve code quality
- Various lint fixes and dependency updates
