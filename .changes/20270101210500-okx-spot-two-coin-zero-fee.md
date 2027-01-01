---
bump: patch
section: Fixed
---
- OKX spot: a fill that cost nothing is now reported as free. OKX states its zero fee and zero rebate in two different coins, and such a fill was reported without a fee, so an estimate was used instead.
