---
bump: patch
section: Fixed
---
- Kraken Futures: when two connections hold keys to the same Kraken Futures account, each connection now reports an order's fills, including the final FILLED, to its own bots. Fill totals were shared across connections, so whichever connection finished the order first claimed it and the other dropped its FILLED report.
