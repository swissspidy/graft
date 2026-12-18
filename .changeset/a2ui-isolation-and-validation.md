---
'@swissspidy/graft-a2ui': patch
---

Harden A2UI data-model isolation and static validation:

- Reject `ui.initial` and `ui.computed` keys that are empty, contain `/` or `~`, or collide with loaded data (`a2ui-model-key`), and escape JSON Pointer segments while skipping empty, loaded, and unchanged keys in `seed()`.
- Reject non-string `formatString.args.value` (`a2ui-function-args`), extra keys on `@call` and `@path` objects (`a2ui-props`), and nested `can`, `regex`, `replace`, and `set` calls anywhere inside `${...}` template expressions (`a2ui-template-call`).
- Reject dynamic `set.target` (`a2ui-function-args`) and dynamic values on literal-only schema properties, and guard `set` at run time against overwriting host-loaded keys (passed via `CatalogContext.loaded`, defaulting to `slot`) or the root pointer.
- Return `false` from `isA2UIBuild` when `build` or `build.ui` is `null` or an array.
- Detect nested `/slot/...` references (including repeated leading slashes) inside `formatString` expressions and bindings in `slotPropsUsedA2UI`.
- Guard `pureFunctions.replace` and `safePattern` against non-string patterns.
