# @swissspidy/graft-core

The host-agnostic core of [Graft](https://github.com/swissspidy/graft):
durable, spec-driven customizations, declarative capability bridges, and typed
execution environments. A customization's source of truth is a short **spec**
(what it should do, how we know it does it, what it may touch). Graft compiles
it into a declarative **build** for one version of a host, verifies the build
against frozen acceptance checks, and migrates, re-anchors, or regenerates it
when the host changes.

```sh
npm install @swissspidy/graft-core
```

No I/O: hosts and tools bring their own storage, sandboxes, and models.

- **Specs** (`parseSpec`, `validateSpec`, `hashSpec`, `draftSpec`, `extractSpec`):
  Markdown with YAML frontmatter validated against the
  [spec schema](https://github.com/swissspidy/graft/blob/main/schemas/spec.schema.json)
  and a host surface, plus plain-English drafting and legacy-code extraction
  ([ADR 0025](https://github.com/swissspidy/graft/blob/main/docs/adr/0025-check-strength-diff-oracle-and-extraction.md)).
- **Surfaces** (`validateSurface`, `hashSurface`): content-hashed contracts of
  what a host version offers builds—slots, capabilities (with optional
  `guards`), scopes, triggers, and optional `environment` metadata.
- **Builds & formats** (`validateBuild`, `extractRefs`, `evaluate`,
  `BuildFormat`): core supports multiple declarative build formats under the
  same `graft: 1` envelope—[`@swissspidy/graft-a2ui`](https://www.npmjs.com/package/@swissspidy/graft-a2ui)
  for A2UI v1.0 UI surfaces (`createA2UIFormat`), and built-in
  **`graft-bridge/1.0`** (`bridgeFormat`, `createBridgeFormat`, `invokeBridge`)
  for page-consumable capability methods with pure projection/redaction
  expressions ([ADR 0026](https://github.com/swissspidy/graft/blob/main/docs/adr/0026-page-consumable-declarative-bridge-builds.md)).
- **Capability guards** (`createGuardTracker`, `enforceCeilings`, `GuardError`):
  atomic cooldowns, sliding-window rate limits, `userActivation`, `previewable`,
  and runtime timeout, output-byte, and concurrency ceilings
  ([ADR 0023](https://github.com/swissspidy/graft/blob/main/docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md)).
- **Typed environments** (`fingerprintPublicKey`, `buildChallengePayload`,
  `signChallenge`, `verifyChallengeSignature`, `validateBoundaryReport`,
  `checkBoundaryAdmission`, `validateVoiceboxBundle`): Ed25519 key-pinned
  identity, empirical `sandbox-probe/1` boundary admission, and
  `voicebox-transport/1` bilateral file-transfer validation
  ([ADR 0027](https://github.com/swissspidy/graft/blob/main/docs/adr/0027-typed-environments-and-navigator-environments.md)).
- **Triggers** (`runTrigger`, `triggerCallRefusal`, `describeWhen`): what a
  build does without a viewer, on a schedule or a host event, as the host's
  service identity with its own grant
  ([ADR 0010](https://github.com/swissspidy/graft/blob/main/docs/adr/0010-scheduled-actions.md)).
- **Verification & auditing** (`verifyBuild`, `auditChecks`, `isVacuousCheck`,
  `diffSnapshots`, `diffVerifications`): runs UI, trigger, and bridge `invoke`
  checks against a host sandbox, audits checks for vacuity/blind spots, and
  diffs baseline vs. upgraded semantic snapshots.
- **Compiling & upgrades** (`compileSpec`, `staticCheck`, `upgradeBuild`,
  `runCanary`): two-phase check-first compilation, and the upgrade ladder
  (re-verify, migrate, re-anchor, regenerate) across host and format versions.

Entry points:

| Import | What |
| --- | --- |
| `@swissspidy/graft-core` | Everything above (uses `@cfworker/json-schema`, no runtime code generation) |
| `@swissspidy/graft-core/runtime` | Browser-safe runtime helpers: expression evaluation, `createCan`, `rowKey`, `createGuardTracker`, `enforceCeilings`, no schemas |
| `@swissspidy/graft-core/parse` | Spec parsing only |

Pre-1.0: the API follows the repository and may change between minor
versions. See the [architecture decision records](https://github.com/swissspidy/graft/tree/main/docs/adr)
for the design. Apache-2.0.
