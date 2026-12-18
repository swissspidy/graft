---
'@swissspidy/graft-core': patch
---

Keep `false` schema and `contains` errors in `cfworkerEngine()` (`@swissspidy/graft-core/cfworker`) instead of filtering them out as summaries, recover `schemaPath` for `false` schema errors from the enclosing keyword (working around `@cfworker/json-schema` reporting the instance location), and fall back to the raw validator errors (or a generic error) so a failed validation never leaves `validate.errors` empty.
