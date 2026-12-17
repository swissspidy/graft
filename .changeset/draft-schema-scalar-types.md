---
"@swissspidy/graft-core": patch
---

Use scalar JSON Schema `type` values in `draftSpec`'s response schema so providers using OpenAPI/proto `responseSchema` (such as Gemini via the WordPress AI client) accept it without 400 errors.
