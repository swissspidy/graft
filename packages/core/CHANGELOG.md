# @swissspidy/graft-core

## 0.3.0

### Minor Changes

- [#121](https://github.com/swissspidy/graft/pull/121) [`585e731`](https://github.com/swissspidy/graft/commit/585e731cc339efa2abeff4ef734c0b1f6e354bf1) Thanks [@swissspidy](https://github.com/swissspidy)! - Add host-agnostic `DiscoveryDocument` types and `formatDiscoveryGuide()` for plain-English and structured JSON agent discovery (ADR 0022).

- [#135](https://github.com/swissspidy/graft/pull/135) [`e172180`](https://github.com/swissspidy/graft/commit/e1721808a453ba6af09eb436b27b828923e749ad) Thanks [@swissspidy](https://github.com/swissspidy)! - Add an optional `Sandbox.arrange(fixtures, scopes)`, which `verifyBuild` prefers over separate `reset`, `seed` and `scopes` calls. Hosts where each sandbox call is a slow round trip can prepare a check in one; sandboxes without it work as before.

- [#140](https://github.com/swissspidy/graft/pull/140) [`59db3fd`](https://github.com/swissspidy/graft/commit/59db3fd1e5b11f80aabff9e5e96df9fbd14778ae) Thanks [@swissspidy](https://github.com/swissspidy)! - Capture bridge method invocation records (`InvokeRecord`) in `CheckResult.invocations` when `verifyBuild` runs with `captureSnapshots: true`, and add `diffInvocations()` so `diffVerifications()` detects bridge return-payload and refusal drift across upgrades.

- [#126](https://github.com/swissspidy/graft/pull/126) [`63d9947`](https://github.com/swissspidy/graft/commit/63d9947170bd2bb36a01870c6bc3697a3b8b70da) Thanks [@swissspidy](https://github.com/swissspidy)! - Add optional `Capability.guards` (`CapabilityGuards`, `CapabilityRateLimit`) to the surface schema and validators, forbid `userActivation: true` capabilities on triggers, export zero-I/O `createGuardTracker()` and `enforceCeilings()` from `@swissspidy/graft-core` and `@swissspidy/graft-core/runtime`, and support declarative `store` pointers and bounded multi-step `steps` on A2UI event bindings.

- [#119](https://github.com/swissspidy/graft/pull/119) [`965bf36`](https://github.com/swissspidy/graft/commit/965bf36c5eac6eeaf9c5156ac37cb0a3d06a9865) Thanks [@swissspidy](https://github.com/swissspidy)! - Add optional `DraftSpecOptions.context` (`DraftContext`) so hosts can pass the screen, target slot, and implied mount options into `draftSpec()` when authoring starts in-place (ADR 0022).

- [#118](https://github.com/swissspidy/graft/pull/118) [`07d7082`](https://github.com/swissspidy/graft/commit/07d70829db8e61e43f16938e4d16100146ca2f6d) Thanks [@swissspidy](https://github.com/swissspidy)! - Simplify UI format wiring, JSON Schema validation, and shared runtime helpers:
  
  - Remove the global `registerUiFormat` / `uiFormatOf` / `uiFormatNamed` / `requireUiFormat` registry and `HostGuide.ui`. Pass `format: UiFormat` explicitly to `validateBuild`, `extractRefs`, `verifyBuild`, `compileSpec`, `modelAnswers`, `applyMigrations`, `slotPropsUsed`, `reanchor`, `reanchorCandidates`, `upgradeBuild`, and `runCanary`.
  - Standardize JSON Schema validation on `@cfworker/json-schema` with compile-time malformed-schema checks (`assertValidSchema`). Drop `ajv`, `ajv-formats`, `ajvEngine`, `createAjv`, `setSchemaEngine`, `SchemaEngine`, and the `@swissspidy/graft-core/cfworker` subpath export.
  - Export shared `createCan` and `rowKey` helpers from `@swissspidy/graft-core` and `@swissspidy/graft-core/runtime`.

- [#143](https://github.com/swissspidy/graft/pull/143) [`dc6b463`](https://github.com/swissspidy/graft/commit/dc6b463badb5663586ef1ec9b107fd3e7febc908) Thanks [@swissspidy](https://github.com/swissspidy)! - Add host-agnostic health reporting, bundle provenance, optimistic concurrency, conflict-aware undo preconditions, and declarative reactive read subscriptions (ADR 0028):
  
  - **`HealthReport` & `formatHealthReport()`** (`@swissspidy/graft-core` and `./runtime`): typed per-customization health summaries (`notServedReason`, gateway `refusalsByCode`, PII-scrubbed `driftEvents`, `triggerFailures`, `checkAudit`) with `scrubHealthLocation()`.
  - **Bundle provenance** (`CustomizationBundle.provenance`, `forkBundle()`, `validateBundleProvenance()`, `hasUpstreamChanged()`): optional `forkedFrom` lineage on bundles without altering existing bundle shapes when omitted.
  - **Optimistic concurrency** (`checkOptimisticConcurrency()`): host-agnostic `baseVersion` / `baseHash` conflict detection (`spec-version-conflict`, `spec-base-required`).
  - **Conflict-aware undo preconditions** (`UndoPrecondition`, `resolveUndoCall()`, `evaluateUndoPrecondition()`): optional precondition checks before running reverse writes (`undo-conflict`, `undo-precondition-failed`).
  - **Declarative reactive read subscriptions**: optional `Capability.subscription` on read capabilities, `DataSource.live` on builds, static validation (`data-source-not-subscribable`, `data-source-subscription-mode-disallowed`), `refs.subscriptions`, gateway `createSubscriptionGateway()` / `subscribe()` and `processSubscriptionEvent()` with live revocation and output projection, and verifier `{ push }` steps.

- [#128](https://github.com/swissspidy/graft/pull/128) [`477decc`](https://github.com/swissspidy/graft/commit/477decc6922ba3b0fea7046526f9c1deb7d42cb3) Thanks [@swissspidy](https://github.com/swissspidy)! - Add check-strength auditing (`auditChecks`, `isVacuousCheck`), opt-in differential snapshot comparison on upgrades (`captureSnapshots`, `diffSnapshots`, `diffVerifications`, `formatUpgradeDrift`), and legacy code spec extraction (`extractSpec`) per ADR 0025.

- [#129](https://github.com/swissspidy/graft/pull/129) [`bec7408`](https://github.com/swissspidy/graft/commit/bec7408f570b4b9834ce8ca3979cf50c5462163a) Thanks [@swissspidy](https://github.com/swissspidy)! - Add `BuildFormat` (keeping the `UiFormat` alias) with optional `invoke()`, the declarative non-UI `graft-bridge/1.0` format (`bridgeFormat` / `createBridgeFormat`), 12 pure projection/redaction/quantization expression operators (`$input`, `$call`, `$item`, `$pick`, `$omit`, `$filter`, `$map`, `$count`, `$bucket`, `$clamp`, `$truncate`, `$coalesce`) with 500-item array bounds and prototype-key blocking, and verifier `invoke` steps with `returned`, `returnedMatches`, `returnedExcludesKeys`, and `invokeRefused` expectations.

- [#130](https://github.com/swissspidy/graft/pull/130) [`12ca17b`](https://github.com/swissspidy/graft/commit/12ca17bce08632c863686dd441d47a6ec15cff97) Thanks [@swissspidy](https://github.com/swissspidy)! - Add optional `Surface.environment` contract metadata (placement kind, optional Ed25519 public key, isolation profile, and mandatory positive runtime ceilings, hashed automatically by `hashSurface()`), pure Web Crypto Ed25519 identity helpers (`fingerprintPublicKey`, `buildChallengePayload`, `signChallenge`, `verifyChallengeSignature`), `sandbox-probe/1` boundary report validation and admission checks (`validateBoundaryReport`, `checkBoundaryAdmission`), `voicebox-transport/1` transfer bundle validation (`validateVoiceboxBundle`), and `GuardTracker.acquireConcurrency()` across both the main and `./runtime` entry points.

### Patch Changes

- [#133](https://github.com/swissspidy/graft/pull/133) [`9c9cb5b`](https://github.com/swissspidy/graft/commit/9c9cb5b2843c098d62707e6f669d963533e59afd) Thanks [@dependabot](https://github.com/apps/dependabot)! - Dependency update: @cfworker/json-schema 4.1.9.

- [#144](https://github.com/swissspidy/graft/pull/144) [`d173131`](https://github.com/swissspidy/graft/commit/d1731317a23bbfbf478ac0d46d937b815dd7f27a) Thanks [@swissspidy](https://github.com/swissspidy)! - Support object-map `fixtures.users` in compiler check validation (`checkProblems`) alongside the array format so web-host check fixtures validate cleanly.

- [#150](https://github.com/swissspidy/graft/pull/150) [`e5eec82`](https://github.com/swissspidy/graft/commit/e5eec822658a433556684af69acca15744ef0baf) Thanks [@swissspidy](https://github.com/swissspidy)! - Support map-form `fixtures.users` (e.g. `{ alice: 'member' }`) in `auditChecks()` audience role detection so write-capable web-host checks are not falsely flagged with `check-audience-gap`.

- [#114](https://github.com/swissspidy/graft/pull/114) [`b866d41`](https://github.com/swissspidy/graft/commit/b866d41a57811f96d743074b43b2e307b48254b9) Thanks [@swissspidy](https://github.com/swissspidy)! - Harden spec, build, and A2UI validation and execution against untrusted inputs:
  
  - Remove `openUrl` from the Graft A2UI catalog and forbid it in `formatString` templates so all external navigation stays behind the capability gateway.
  - Tighten `safePattern` against polynomial/bounded-quantifier ReDoS, enforce code-point and output length caps in `replace` and `join`, bound `formatCurrency` formatter caches and `formatDate` pattern lengths, guard `readPointer` with `Object.hasOwn`, and restrict `set` calls to button and row-action `action.functionCall`.
  - Guard `validateA2UI`, `a2uiRefs`, and `walkA2UI` against non-object components/`initial`/`computed`, prototype keys, deep recursion/spread stack overflows, and runaway template rendering.
  - Disable YAML alias resolution (`maxAliasCount: 0`) and catch `toJS()` errors in `parseSpec`, fix O(N²) derived criterion suffix loops, and validate `build.mount` options against `slot.options` in `validateBuild`.

- [#113](https://github.com/swissspidy/graft/pull/113) [`78734c2`](https://github.com/swissspidy/graft/commit/78734c2171565039bdcdc943749f6965999f42a5) Thanks [@swissspidy](https://github.com/swissspidy)! - Add optional `HostGuide.implicitUsers` so `compileSpec` accepts checks whose `view_as` names a viewer the host sandbox always provides without listing it in `fixtures.users` (such as `"you"` on single-person hosts like `chrome`).

- [#136](https://github.com/swissspidy/graft/pull/136) [`9b5f0c2`](https://github.com/swissspidy/graft/commit/9b5f0c22d9304559ad5682d73b8e9ec32d9a061d) Thanks [@swissspidy](https://github.com/swissspidy)! - Harden build/expression validation depth bounds, bridge `contains` + `unevaluatedItems: false` projection, shared-string amplification caps, cyclic `allOf` and malformed-schema handling, `enforceCeilings`/`checkGuards` fail-closed bounds, bridge method `maxConcurrency` stripping, `validateSurface` Ed25519 `publicKey` and safe-integer checks, and direct-API `bridgeRefs`/`slotPropsUsedBridge`/`migrateBridge` guards.

## 0.2.0

### Minor Changes

- [#65](https://github.com/swissspidy/graft/pull/65) [`ae1ed17`](https://github.com/swissspidy/graft/commit/ae1ed1790ec1a2639e2ef7fee31e93e42113bccd) Thanks [@swissspidy](https://github.com/swissspidy)! - Fixes from a full read of the code.
  
  `@swissspidy/graft-a2ui`:
  
  - What a viewer entered or set can no longer replace what the host loaded. `walkA2UI` refuses entered values under a data source or `/slot`, and validation refuses an input or a `set` that writes there (`a2ui-input-binding`, `a2ui-model-key`). Hosts that keep local state in the page (EmDash, the browser extension) trusted it to overwrite loaded rows before resolving an action.
  - `replace` is held to the same pattern rules as `regex`: an unsafe pattern is `a2ui-unsafe-pattern`, one that does not compile or is read from data is `a2ui-function-args`, and at run time such a pattern leaves the text unchanged instead of stalling or throwing.
  - `can`'s scope must be written out (`a2ui-function-args`), and `can`, `regex`, `replace` and `set` cannot be called inside a `formatString` template (`a2ui-template-call`), where validation could not see them. `/slot/...` pointers inside templates now count as slot props the build reads.
  - The same holds however the pointer is spelled (`//slot`, the root `/`) and for a data source whose call failed. `refresh:` and `remove-row:` entries with extra `:` parts are refused, as `reload:` ones were.
  - Event, capability and scope names that every object has (`toString`, `constructor`) are no longer taken as bound or known.
  - New diagnostics: `a2ui-duplicate-label` (two table columns with one label) and `a2ui-duplicate-reference` (a child listed twice). `then` entries with extra `:` parts are refused.
  - `localState(build, state)` cuts state a host kept outside itself (in the page, in a button's value) down to the pointers the build's own `set` actions target.
  - `validateA2UI` no longer takes a `spec` argument (it never read it), and the unused `dynamicNumber` export is gone.
  
  `@swissspidy/graft-core`:
  
  - The build schema no longer validates nested expressions twice per level: a deeply nested `$not`/`$and` took exponential time on Ajv and overflowed the stack on the cfworker engine.
  - A check whose expectation is malformed (`{"rows": 1}`) or names two things (`{"text": ..., "rows": ...}`) fails with a reason. Before, the first threw and ended the whole verification, and the second passed on its first key alone. `expectationProblem` is exported.
  - A `drop` step presses the button found for that drop target, not the first button with the same action id.
  - `compileSpec` hashes a surface that has no stored hash instead of comparing builds with an empty one.
  - Slot, event and scope names every object has (`constructor`) are unknown, as they should be.
  - A build's refs are compared regardless of key order.
  - Spec parsing: a heading with a long run of spaces no longer backtracks, and a criterion's `{#id}` is read when the criterion continues on the next line.
  - The canary report says which trigger scopes a customization needs (`extraTriggerScopes`), and a check's description mentions `matched`.

- [#49](https://github.com/swissspidy/graft/pull/49) [`68ff72d`](https://github.com/swissspidy/graft/commit/68ff72d229176cab85e3b9ac6a47b208546b90ab) Thanks [@swissspidy](https://github.com/swissspidy)! - The cfworker schema engine (`@swissspidy/graft-core/cfworker`) now words `required` and `pattern` errors as Ajv does, with the missing property's name and the pattern in `message` (`must have required property 'due'`, `must match pattern "^[a-z]+$"`). Hosts that show `error.message` directly read the same on either engine.

- [#97](https://github.com/swissspidy/graft/pull/97) [`64d540b`](https://github.com/swissspidy/graft/commit/64d540b57067e7ae3390ba8865f41d231371eac3) Thanks [@swissspidy](https://github.com/swissspidy)! - Extend `draftSpec` with structured `ClarifyingQuestion` items (suggested options, multi-select, and freeform support) and follow-up `answers` / `previousSpec` inputs while preserving `questions: string[]` compatibility.

- [#94](https://github.com/swissspidy/graft/pull/94) [`29c86a3`](https://github.com/swissspidy/graft/commit/29c86a39c813de217bbc486f8b2411da58dc6fe8) Thanks [@swissspidy](https://github.com/swissspidy)! - - Walk hidden containers (`Column`, `Row`, `Card`, `List`, `Tabs`, `Modal`) and hidden `Table` components in `@swissspidy/graft-a2ui` so nested buttons and `rowActions` are emitted as unavailable (with row records preserved) for `direct: true` refusal checks, without leaking hidden text, inputs, or tables into snapshots.
  - Strengthen `expectationProblem` in `@swissspidy/graft-core` to validate all built-in expectation kinds (`rows`, `columns`, `text`, `cell`, `action`, `input`, `refused`, `run`), export it, and validate expectations and matching `direct: true` steps during phase 1 of `compileSpec`.
  - Add `draftSpec` (and `describeSurfaceForDraft`) to `@swissspidy/graft-core` and extend `ModelPurpose` with `'draft'` to draft and validate Graft specs from plain-language requests.

- [#52](https://github.com/swissspidy/graft/pull/52) [`e5d8fb3`](https://github.com/swissspidy/graft/commit/e5d8fb3e3b0e9e082ff293dfdb503f582bd4c73f) Thanks [@swissspidy](https://github.com/swissspidy)! - Triggers (ADR 0010): builds can act without a viewer, on a schedule or a host event. Specs declare `triggers` with their own permissions and per-run limit; surfaces declare what triggers may use (`triggers`: events, capabilities, bounds); builds carry `triggers` (targets, `where`, one call per target, `once`) and `refs.triggers`. New: the `$target` expression, `runTrigger()`, `triggerCallRefusal()`, `triggerScopes()`, `describeWhen()`, validation of triggers in specs and builds, the check step `{ "trigger": id }` and the `run` expectation (run by `Sandbox.fire`), `triggerGrant` in `verifyBuild()` and `upgradeBuild()`, the `event` migration kind, and triggers in the compiler's UI phase (`triggers_json`).

- [#48](https://github.com/swissspidy/graft/pull/48) [`967f872`](https://github.com/swissspidy/graft/commit/967f8725bdc702f54699a7805988c1b9bd5c5c0b) Thanks [@swissspidy](https://github.com/swissspidy)! - Dragging in the Graft catalog: a Card with `draggable` can be dropped on a Column, Row or Card with a `dropTarget`, which presses the Card's Button with that `dropTarget`. The verifier reads a template of Cards as a list of rows and records which drop target each list is in. Checks can drag (`{"drop": {...}, "on": "<target>"}`), read the rows in one place (`{"rows": [...], "in": "<target>"}`), call an action the viewer is not offered (`"direct": true`), and expect the host to refuse it (`{"refused": "<action id>"}`).

- [#57](https://github.com/swissspidy/graft/pull/57) [`ec6063b`](https://github.com/swissspidy/graft/commit/ec6063b74455d03aeca8195fbb2d4b5431e96457) Thanks [@swissspidy](https://github.com/swissspidy)! - Diagnostics point at the spec. A build's diagnostics about where it disagrees with its spec's frontmatter (mount slot, a scope the spec does not request, a trigger the spec declares or does not, a trigger's schedule, event or permissions) carry `spec: { path, line }`, the frontmatter key and the spec line to fix; diagnostics for a criterion without a check carry `spec: { line }` only. `Spec.lines` maps each frontmatter key to its line, and `specKey()` and `specCriterion()` look up locations. Frontmatter diagnostics now name the line of the key rather than of its value (a field missing from `mount` is on the `mount:` line), and `title-missing` and `description-missing` carry lines. `build-spec-mismatch` for the spec id and the spec hash is reported separately, at `/spec/id` and `/spec/hash`.

- [#93](https://github.com/swissspidy/graft/pull/93) [`3d3aed9`](https://github.com/swissspidy/graft/commit/3d3aed9909834d672516e5c4df3aba104f72db24) Thanks [@swissspidy](https://github.com/swissspidy)! - The upgrade ladder now upgrades builds whose UI is in an earlier version of their format. A `UiFormat` can report such a build (`outdated`) and offer a mechanical rewrite into the current version (`upgrade`). The ladder never re-verifies an outdated build as it is: the rewrite runs in the `migrate` rung, together with the surface's migrations, and without one the build is regenerated. `upgradeBuild` accepts the same surface as `from` and `to` for this. graft-a2ui reports builds in A2UI versions other than v1.0 as outdated (`outdatedA2UI`), and tells the compiler when the previous build it regenerates from is in an earlier version. Canary entries carry the reason a build's UI is outdated (`outdated`), and the report shows it.

- [#59](https://github.com/swissspidy/graft/pull/59) [`dc27456`](https://github.com/swissspidy/graft/commit/dc27456ecbdbfdd2d1a249e46e11903f784240d4) Thanks [@swissspidy](https://github.com/swissspidy)! - Verification records name the build they verified. `verifyBuild()` now sets `build` on the `Verification` to the build's content hash (`buildHash()`, now also exported from its own module), and the new `verificationProblem(verification, build)` says why a record does not show that this exact build passed: it names another build (the build changed after it was verified, even in a way that keeps it valid), none at all (a record from before this change), another spec version or surface, or does not have one passing result for each check. `graft check`, the browser extension's bundle install and serving, and the EmDash store use it, so a build edited after verification no longer counts as verified there. Records without `build` count as unverified: bundle and verify again.

- [#54](https://github.com/swissspidy/graft/pull/54) [`d8cef9e`](https://github.com/swissspidy/graft/commit/d8cef9eb2c0305fa0d62c659020f86b12b047ad8) Thanks [@swissspidy](https://github.com/swissspidy)! - graft-a2ui moves to `@a2ui/web_core` 0.18, the version `@swissspidy/a2ui-wp` 0.3 renders with; apps that pass graft-a2ui catalogs to a renderer need the same web_core. web_core 0.18 refuses to run regex patterns outside A2UI's portable subset or that can backtrack catastrophically (ReDoS), so validation now reports them as `a2ui-unsafe-pattern` instead of a build that silently stops working, and the compiler guide tells models to anchor patterns.

### Patch Changes

- [#110](https://github.com/swissspidy/graft/pull/110) [`adaf6f3`](https://github.com/swissspidy/graft/commit/adaf6f329bb8f8e6cafcaa288f4a861af897707e) Thanks [@swissspidy](https://github.com/swissspidy)! - Keep `false` schema and `contains` errors in `cfworkerEngine()` (`@swissspidy/graft-core/cfworker`) instead of filtering them out as summaries, recover `schemaPath` for `false` schema errors from the enclosing keyword (working around `@cfworker/json-schema` reporting the instance location), and fall back to the raw validator errors (or a generic error) so a failed validation never leaves `validate.errors` empty.

- [#90](https://github.com/swissspidy/graft/pull/90) [`c097738`](https://github.com/swissspidy/graft/commit/c097738b5b739eebab932a904254269126f1b4f7) Thanks [@swissspidy](https://github.com/swissspidy)! - Dependency update: @cfworker/json-schema 4.1.8.

- [#84](https://github.com/swissspidy/graft/pull/84) [`31087af`](https://github.com/swissspidy/graft/commit/31087af5f3d10fcc8667ffc2230abf9217e96d84) Thanks [@swissspidy](https://github.com/swissspidy)! - Fixes from the November 2026 audit:
  
  - `upgradeBuild` now verifies that a regenerated candidate keeps the build's frozen checks unchanged (and passes cloned build and checks to `regenerate`), rejecting any candidate that alters them instead of verifying weakened checks.
  - `matchesRecord` matches only direct own properties instead of recursing into nested objects (so `{ id: 3 }` no longer matches a row whose `author` has `id: 3`). Single-subject slot instances (`{ post: { ... } }`) are unwrapped when binding actions and inputs outside tables.
  - `verifyBuild` computes `verification.surface.hash` from the surface it actually verified against instead of copying `build.surface.hash`, and records `spec.manifest.id`.

- [#104](https://github.com/swissspidy/graft/pull/104) [`a16e157`](https://github.com/swissspidy/graft/commit/a16e1572131fba0b85f26a9cedea7dc4e971cb61) Thanks [@swissspidy](https://github.com/swissspidy)! - Use prototype-safe own-property lookups across build validation, surface validation, spec validation, verification, upgrades, and the cfworker schema engine. Enforce allowed keys per expectation kind and reject empty `run.trigger` selectors in `expectationProblem`, guard malformed trigger entries and unknown criterion IDs in the compiler, fix trigger capability removal and object `additionalProperties` checks in `staticCheck`, handle unregistered UI formats cleanly in `upgradeBuild`, report duplicate acceptance criteria sections even when the first is empty, and preserve `previousId` when refining a partially-invalid draft spec.

- [#53](https://github.com/swissspidy/graft/pull/53) [`4a0e20f`](https://github.com/swissspidy/graft/commit/4a0e20f4b40b73bc0611009bcde83d0373e0eac6) Thanks [@swissspidy](https://github.com/swissspidy)! - Dependency updates: ajv 8.20 and yaml 2.9.

- [#102](https://github.com/swissspidy/graft/pull/102) [`f943e57`](https://github.com/swissspidy/graft/commit/f943e575f97c0300b1e5c858ff55cffd922f6d1e) Thanks [@swissspidy](https://github.com/swissspidy)! - Use scalar JSON Schema `type` values in `draftSpec`'s response schema so providers using OpenAPI/proto `responseSchema` (such as Gemini via the WordPress AI client) accept it without 400 errors.

- [#111](https://github.com/swissspidy/graft/pull/111) [`164c525`](https://github.com/swissspidy/graft/commit/164c5255f4348278324508587765dbd6407de0f8) Thanks [@swissspidy](https://github.com/swissspidy)! - Split `events.*.then` operations at the first colon in A2UI validation and the verifier so declared data source names containing colons work consistently, while unknown trailing segments, missing colons, and `reload` targets other than `page` are still rejected or ignored. Also run queued `refresh:<source>` operations after `remove-row:<source>` in the verifier (and skip them when `reload:page` re-renders) to match `GraftRoot`.

## 0.1.1

### Patch Changes

- [#40](https://github.com/swissspidy/graft/pull/40) [`e2cb8ce`](https://github.com/swissspidy/graft/commit/e2cb8ce7c5b9607d938a3fc41abf36dd19c791c9) Thanks [@swissspidy](https://github.com/swissspidy)! - First release through changesets and npm staged publishing, with provenance from trusted publishing. No code changes since 0.1.0.
