---
"@swissspidy/graft-core": minor
"@swissspidy/graft-a2ui": minor
---

- Walk hidden containers (`Column`, `Row`, `Card`, `List`, `Tabs`, `Modal`) and hidden `Table` components in `@swissspidy/graft-a2ui` so nested buttons and `rowActions` are emitted as unavailable (with row records preserved) for `direct: true` refusal checks, without leaking hidden text, inputs, or tables into snapshots.
- Strengthen `expectationProblem` in `@swissspidy/graft-core` to validate all built-in expectation kinds (`rows`, `columns`, `text`, `cell`, `action`, `input`, `refused`, `run`), export it, and validate expectations and matching `direct: true` steps during phase 1 of `compileSpec`.
- Add `draftSpec` (and `describeSurfaceForDraft`) to `@swissspidy/graft-core` and extend `ModelPurpose` with `'draft'` to draft and validate Graft specs from plain-language requests.
