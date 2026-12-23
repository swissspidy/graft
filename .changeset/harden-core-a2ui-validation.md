---
"@swissspidy/graft-core": patch
"@swissspidy/graft-a2ui": patch
---

Harden spec, build, and A2UI validation and execution against untrusted inputs:

- Remove `openUrl` from the Graft A2UI catalog and forbid it in `formatString` templates so all external navigation stays behind the capability gateway.
- Tighten `safePattern` against polynomial/bounded-quantifier ReDoS, enforce code-point and output length caps in `replace` and `join`, bound `formatCurrency` formatter caches and `formatDate` pattern lengths, guard `readPointer` with `Object.hasOwn`, and restrict `set` calls to button and row-action `action.functionCall`.
- Guard `validateA2UI`, `a2uiRefs`, and `walkA2UI` against non-object components/`initial`/`computed`, prototype keys, deep recursion/spread stack overflows, and runaway template rendering.
- Disable YAML alias resolution (`maxAliasCount: 0`) and catch `toJS()` errors in `parseSpec`, fix O(N²) derived criterion suffix loops, and validate `build.mount` options against `slot.options` in `validateBuild`.
