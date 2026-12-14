---
bump: minor
section: Added
---
- Aster perpetuals (`asterUsdm`, paper twin `paperAsterUsdm`): price stream (`!ticker@arr` → `trade@{symbol}@asterUsdm`) and closed 1m–1M candles (`{symbol}@asterUsdm@{interval}Candle`, 200 streams per socket, self re-dialling sockets) on the shared channels; symbols with non-ASCII names are skipped. New `aster` family for `PRICE_CONNECTOR_EXCHANGES`; `ASTERENV=demo` selects the testnet.
- Aster user stream: the listenKey is created and kept alive (every 30 min) with agent-signed v3 calls (EIP-712 `Message` over the exact query string, microsecond nonce, one re-sign on `Nonce used`), and re-created after `listenKeyExpired`, a failed keepalive or any dropped socket. Frames go through the Binance USDⓈ-M normaliser, so order states and the venue fee with its asset (including fees charged in ASTER) arrive unchanged. An agent the venue refuses (no agent, bad signature, no deposit) is circuit-broken like a rejected API key. Credentials: key = main wallet, secret = agent private key, passphrase = agent address (optional).
- Aster user stream liveness: a client ping every 30 s, and a socket that answers neither pings nor frames for 75 s is terminated and re-dialled (a half-open connection no longer goes silent). Each REST call has a 10 s timeout, a listenKey that arrives after its open attempt timed out is never used for a second socket, and a closed socket can no longer deliver frames.
- `smokeTestAster.ts`: a testnet-only live check of both streams.
