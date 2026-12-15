---
"@swissspidy/graft-a2ui": minor
"@swissspidy/graft-core": minor
---

graft-a2ui moves to A2UI v1.0 on `@a2ui/web_core` 0.18, the version `@swissspidy/a2ui-wp` 0.3 renders with. A build's `ui` is now an `a2ui/v1.0` surface: bindings and calls are written `{"@path"}` and `{"@call"}`, checks and accessibility are `@checks` and `@accessibility`, component ids must be identifiers, Text headings are Markdown (`# Title`), TextField's `validationRegexp` is replaced by a `regex` check, and regex patterns must stay in A2UI's portable subset. A v0.9 surface is refused with `a2ui-protocol`; `upgradeA2UI` rewrites one as v1.0. Core's `UiFormat` gains an optional `upgrade`, which `graft build --upgrade` uses.
