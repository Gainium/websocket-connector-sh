---
bump: patch
section: Fixed
---
- Hyperliquid: an order the venue closes as filled after reducing its size is now booked at the size that actually traded, confirmed against the account's fill history, instead of at its original size. Orders whose fills arrive across several messages are still booked at full size
