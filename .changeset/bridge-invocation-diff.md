---
"@swissspidy/graft-core": minor
---

Capture bridge method invocation records (`InvokeRecord`) in `CheckResult.invocations` when `verifyBuild` runs with `captureSnapshots: true`, and add `diffInvocations()` so `diffVerifications()` detects bridge return-payload and refusal drift across upgrades.
