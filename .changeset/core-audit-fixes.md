---
'@swissspidy/graft-core': patch
---

Fixes from the November 2026 audit:

- `upgradeBuild` now verifies that a regenerated candidate keeps the build's frozen checks unchanged (and passes cloned build and checks to `regenerate`), rejecting any candidate that alters them instead of verifying weakened checks.
- `matchesRecord` matches only direct own properties instead of recursing into nested objects (so `{ id: 3 }` no longer matches a row whose `author` has `id: 3`). Single-subject slot instances (`{ post: { ... } }`) are unwrapped when binding actions and inputs outside tables.
- `verifyBuild` computes `verification.surface.hash` from the surface it actually verified against instead of copying `build.surface.hash`, and records `spec.manifest.id`.
