---
bump: patch
section: Fixed
---
- Price worker: when the worker is short of CPU or Redis is slow, waiting tickers no longer pile up until prices are minutes old and the worker runs out of memory. Above a fixed limit only the newest price of each symbol is kept, and it is sent as soon as there is room.
