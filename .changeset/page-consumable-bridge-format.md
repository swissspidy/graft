---
"@swissspidy/graft-core": minor
---

Add `BuildFormat` (keeping the `UiFormat` alias) with optional `invoke()`, the declarative non-UI `graft-bridge/1.0` format (`bridgeFormat` / `createBridgeFormat`), 12 pure projection/redaction/quantization expression operators (`$input`, `$call`, `$item`, `$pick`, `$omit`, `$filter`, `$map`, `$count`, `$bucket`, `$clamp`, `$truncate`, `$coalesce`) with 500-item array bounds and prototype-key blocking, and verifier `invoke` steps with `returned`, `returnedMatches`, `returnedExcludesKeys`, and `invokeRefused` expectations.
