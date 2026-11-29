---
bump: patch
section: Fixed
---
- User-stream flap alert counts only reconnects that have not recovered within `USER_STREAM_FLAP_RECOVERY_MS` (default 60s), instead of every successful reconnect; forced error-threshold restarts and auth-cooldown suppression are unchanged
