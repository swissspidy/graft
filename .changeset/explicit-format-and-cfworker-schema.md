---
"@swissspidy/graft-core": minor
"@swissspidy/graft-a2ui": minor
---

Simplify UI format wiring, JSON Schema validation, and shared runtime helpers:

- Remove the global `registerUiFormat` / `uiFormatOf` / `uiFormatNamed` / `requireUiFormat` registry and `HostGuide.ui`. Pass `format: UiFormat` explicitly to `validateBuild`, `extractRefs`, `verifyBuild`, `compileSpec`, `modelAnswers`, `applyMigrations`, `slotPropsUsed`, `reanchor`, `reanchorCandidates`, `upgradeBuild`, and `runCanary`.
- Standardize JSON Schema validation on `@cfworker/json-schema` with compile-time malformed-schema checks (`assertValidSchema`). Drop `ajv`, `ajv-formats`, `ajvEngine`, `createAjv`, `setSchemaEngine`, `SchemaEngine`, and the `@swissspidy/graft-core/cfworker` subpath export.
- Export shared `createCan` and `rowKey` helpers from `@swissspidy/graft-core` and `@swissspidy/graft-core/runtime`.
