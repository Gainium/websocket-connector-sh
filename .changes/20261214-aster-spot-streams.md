---
bump: minor
section: Added
---
- Aster spot (`aster`, paper twin `paperAster`): the Aster price worker now runs a spot leg beside perps, on `sstream` (`!ticker@arr` → `trade@{symbol}@aster`, closed 1m–1M candles → `{symbol}@aster@{interval}Candle`, 200 streams per socket, self re-dialling sockets, same stall handling per leg). The `aster` family in `PRICE_CONNECTOR_EXCHANGES` covers both markets; `ASTERENV=demo` switches both to the testnet.
- Spot symbols containing `_` (short-lived event and prediction markets such as `…_UP_DOWN_…` and `EVENT4_…`) are never streamed; perps keep the ASCII-only rule.
- Aster spot user stream: listenKey on the spot `/api/v3/listenKey` (same agent signature, keepalive and liveness as perps), socket on `sstream`. `executionReport` / `outboundAccountPosition` go through the Binance spot normaliser; a CANCELED report carries the order's client id as `originalClientOrderId` (Aster sends no `C`), and fees charged in ASTER keep their asset.
- Agent-signed GET requests no longer declare a form body (Aster spot refuses a GET that does).
- `smokeTestAsterSpot.ts`: a testnet-only live check of the spot streams.
