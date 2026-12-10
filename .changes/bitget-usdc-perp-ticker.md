---
bump: patch
section: Fixed
---
- Bitget USDC-margined perpetuals (`…PERP`) are subscribed to the price ticker as USDC futures, so they receive live prices, and their ticker socket is no longer judged silent and rebuilt every few minutes
