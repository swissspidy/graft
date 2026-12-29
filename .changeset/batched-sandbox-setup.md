---
"@swissspidy/graft-core": minor
---

Add an optional `Sandbox.arrange(fixtures, scopes)`, which `verifyBuild` prefers over separate `reset`, `seed` and `scopes` calls. Hosts where each sandbox call is a slow round trip can prepare a check in one; sandboxes without it work as before.
