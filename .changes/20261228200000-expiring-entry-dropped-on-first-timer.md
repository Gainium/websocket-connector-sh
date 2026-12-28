---
bump: patch
section: Fixed
---
- Kraken spot: the pair of an order that rested for more than a day was forgotten 24 hours after its first report, even when later reports named it again, so its closing report went out without a pair. The time now restarts with each report.
