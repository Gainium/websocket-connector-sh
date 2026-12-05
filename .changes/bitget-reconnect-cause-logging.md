---
bump: patch
section: Fixed
---
- Bitget public sockets now log why they closed (close code and reason, or a missed pong) and how often, rate-limited per socket
- Bitget sockets wait 10 s for a pong instead of 1 s, so a brief stall no longer drops a healthy connection
- Bitget sockets are packed to at most 800 topics each
- A venue error on one Bitget socket now rebuilds only that socket instead of every Bitget stream
