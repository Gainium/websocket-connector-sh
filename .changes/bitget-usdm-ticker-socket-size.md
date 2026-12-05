---
bump: patch
section: Fixed
---
- Bitget USDT/USDC-futures ticker sockets now carry at most 50 symbols each, as the venue recommends. A single socket carrying hundreds of fast-updating futures tickers was being reset by the venue every half-minute, leaving those prices stale during each reconnect
