---
bump: patch
section: Fixed
---
- A Binance API key rejected during the user-stream subscribe no longer holds the shared Binance connection queue for the 60-second connect timeout, so other Binance spot, US, USD-M and COIN-M accounts reconnect promptly after a connector restart.
