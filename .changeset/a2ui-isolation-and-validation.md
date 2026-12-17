---
'@swissspidy/graft-a2ui': patch
---

Harden A2UI data-model isolation and static validation:

- Reject `ui.initial` and `ui.computed` keys that are empty, contain `/` or `~`, or collide with loaded data (`a2ui-model-key`), and escape JSON Pointer segments while skipping empty keys in `seed()`.
- Reject dynamic `formatString.args.value` (`a2ui-function-args`) and detect nested `can`, `regex`, `replace`, and `set` calls anywhere inside `${...}` template expressions (`a2ui-template-call`).
- Reject dynamic `set.target` (`a2ui-function-args`) and dynamic values on literal-only schema properties, and guard `set` at run time against overwriting host-loaded keys or the root pointer.
- Return `false` from `isA2UIBuild` when `build.ui` is `null`.
- Detect nested `/slot/...` references inside `formatString` expressions in `slotPropsUsedA2UI`.
- Guard `pureFunctions.replace` and `safePattern` against non-string patterns.
