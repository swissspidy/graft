# ADR 0026: Page-consumable declarative bridge builds

**Status:** Accepted

## Context

Prior to this decision, every Graft build produced a visual UI (A2UI) drawn
inside a host slot—such as the WordPress admin, an EmDash block, a shadow root
in an app page, or the browser extension's side panel. The web page itself
never received structured results back from a customization.

Enabling a cooperating website to consume privacy-quantized browser
capabilities or user-configured bounded AI (such as presence buckets or
user-activated note classification) introduces four strict constraints:

1. **Zero generated JavaScript and zero CSP rewriting.** A site-offered bridge
   must never emit JavaScript shims, call `eval`/`new Function`, inject inline
   `<script>` tags, or alter a page's Content Security Policy (`script-src 'self'`).
2. **Pure, bounded, prototype-safe declarative transformation.** Capabilities
   often return richer records (such as tabs with raw URLs and IDs) than a
   page should receive. Builds must project, redact, filter, and quantize data
   declaratively with hard array bounds and strict prototype-key blocking
   (`__proto__`, `constructor`, `prototype`) across schema, static validation,
   evaluator, and runtime invocation.
3. **Tamper-resistant `userActivation`, framing, and lifecycle boundaries.**
   Page scripts in the `MAIN` world can tamper with JavaScript prototypes or
   claim fake user gestures. Transient user activation must be read fail-closed
   in the extension's `ISOLATED` world, subframes (`frameId !== 0` or
   `event.source !== window`) must be refused, and live revocation or Safe Mode
   must immediately reject already-connected handles.
4. **Shared Graft envelope and verification pipeline.** Non-UI bridge builds
   must keep the same `graft: 1` envelope, SRI-pinned `<link rel="graft-bundle">`
   / `<link rel="graft-spec">` discovery, local sandbox verification against
   frozen checks, and CLI tooling (`check`, `build`, `verify`, `bundle`,
   `compile`) without breaking existing A2UI formats.

## Decision

### 1. `BuildFormat` generalization and `graft-bridge/1.0` (`@swissspidy/graft-core`)

`packages/core/src/build/format.ts` generalizes `UiFormat` to `BuildFormat`
with an optional `invoke?(build, method, input, runtime): Promise<unknown>`
hook while keeping `export type UiFormat = BuildFormat` and
`export type BuildCompiler = UiCompiler` so `@swissspidy/graft-a2ui` and
existing consumers remain 100% source- and type-compatible.

`packages/core/src/bridge/` introduces the declarative `graft-bridge/1.0`
format (`catalogId: "graft:bridge"`), exported as both `bridgeFormat` and
`createBridgeFormat(hostOrOptions?)`:

- `ui.methods` declares named methods (`^[a-z][a-zA-Z0-9_]{0,63}$`, rejecting
  prototype keys), each with `input` and `output` JSON Schemas, optional
  `guards` (`cooldownMs`, `rateLimit`, `userActivation` — may tighten surface
  capability guards, never weaken `userActivation: true`), a bounded `calls`
  array (`0..5` capability call steps with `as`, `call`, optional `input`, and
  optional boolean `when`), and a declarative `return` expression.
- Top-level `events`, `data`, and `triggers` must be empty on bridge builds.
- `invokeBridge()` enforces strict pre-capability ordering:
  1. Validates bridge build shape and rejects unsafe/unknown method names
     (`graft_invalid_input` / `graft_unknown_method`).
  2. Recursively scans runtime `input` via `Object.getOwnPropertyNames()` for
     `__proto__`, `constructor`, and `prototype` at any depth—even when
     `method.input` allows `additionalProperties: true`—refusing with
     `graft_invalid_input` before any capability call or guard token burn.
  3. Validates normalized `input` against `method.input`.
  4. Enforces `method.guards` (`userActivation` fail-closed, `cooldownMs`,
     `rateLimit`).
  5. Runs declared `calls` through `runtime.call` and evaluates `method.return`.
  6. Projects the output strictly through `projectToSchema(method.output, ...)`
     (stripping undeclared properties and prototype keys) and validates it
     against `method.output` (`graft_invalid_output`).

### 2. Pure projection, redaction, and quantization expressions

`schemas/build.schema.json`, `packages/core/src/build/expressions.ts`, and
`packages/core/src/build/evaluate.ts` add 12 pure declarative operators:

| Operator | Semantics |
| --- | --- |
| `$input`, `$call`, `$item` | Dotted path lookups into validated method input, earlier step outputs, and `$filter`/`$map` items (blocking `__proto__`, `constructor`, `prototype`) |
| `$pick`, `$omit` | Keep or drop listed own keys on plain objects or arrays of objects (always stripping prototype keys) |
| `$filter`, `$map`, `$count` | Pure list filtering, mapping, and counting capped at `MAX_EVAL_ARRAY_LENGTH = 500` (501+ throws `RangeError`) |
| `$bucket` | Maps finite numbers into strictly ascending half-open intervals (`labels.length === thresholds.length + 1`) |
| `$clamp` | Clamps a finite number into `[min, max]` |
| `$truncate` | Truncates a string by Unicode code points (`Array.from`) without splitting surrogate pairs |
| `$coalesce` | Returns the first non-null, non-undefined candidate, or `null` |

All expression predicates enforce exact keys, `evaluate()` rejects any unknown
or malformed `$`-prefixed operator (`$eval`, `$fn`, `$js`), and `$input`,
`$call`, and `$item` are statically rejected outside bridge methods.

### 3. Verifier `invoke` checks and multi-format CLI dispatch

- `schemas/build.schema.json` adds `{ invoke, input?, userActivation? }` as a
  check step variant (`userActivation` fails closed when omitted).
- `packages/core/src/verifier/run.ts` runs a per-check `GuardTracker` with
  `enforceCeilings`, dispatches `invoke` steps through `format.invoke`, and
  evaluates four new expectations: `returned`, `returnedMatches`,
  `returnedExcludesKeys` (recursive across nested objects and arrays), and
  `invokeRefused` (with optional `code`).
- `packages/cli/src/hosts.ts` adds `hostFormats()`, `formatForBuild()`, and
  `formatForSpec()` so `check`, `build`, `verify`, `bundle`, and `compile`
  dispatch between `chromeA2UIFormat` and `bridgeFormat` on `host: chrome`.

### 4. Browser-owned `MessagePort` bridge and `ISOLATED`-world enforcement (`host: chrome`)

- `hosts/chrome-extension/adapter/src/browser/surface.ts` adds the owned
  `page-bridge` slot (`options: { title, namespace }` matching
  `^[a-z][a-zA-Z0-9]{1,31}$`) while leaving `model.pages` limited to
  `side-panel`, keeping bridge builds out of the side panel.
- Page bridges are origin-bound (`site:<origin>#<specId>`), non-previewable,
  and collision-checked per `(origin, incognito, namespace)`.
- On approval, `options.ts` requests missing optional browser permissions and
  optional host origin permission in one synchronous user-gesture
  `browser.permissions.request` call. `background.ts` registers two dynamic
  `document_start` scripts (`allFrames: false`) for approved bridge origins:
  1. Static, primordial-hardened `bridge-main.js` (`world: 'MAIN'`) exposing
     frozen, non-configurable `navigator.graft = { list, connect }` with a
     `ready`/`ping`/`pong` gate before `MessageChannel` transfer so direct
     `navigator.graft.connect(ns)` works immediately on fresh load without
     prior `list()` and without neutering `port2`.
  2. `content.js` (`world: 'ISOLATED'`) relaying `MessagePort` calls to the
     service worker, reading Blink's fail-closed
     `navigator.userActivation?.isActive === true`, blocking `event.source !== window`
     subframe handshakes, rejecting prototype keys before IPC, and tearing down
     ports on `graft-bridge-revoked`.
- The service worker re-checks `frameId === 0`, trustworthy exact origin,
  Safe Mode, managed policy, incognito isolation, host permission, and approval
  fresh on every `bridge-list`, `bridge-connect`, and `bridge-call` (including
  before each capability dispatch and before returning protected results),
  enforces method-level and capability-level guards without double-charging,
  and logs bridge writes and refusals to Activity. Successful responses rely on
  origin-scoped capabilities, declared output-schema projection, prototype-key
  checks, and a 64 KiB output cap; error messages pass through the bridge error
  sanitizer, which redacts configured API keys and grant metadata.

## Consequences

- `hosts/chrome-extension/adapter/surfaces/chrome.json` gains the `page-bridge`
  slot and updates its surface hash; existing browser examples (`stale-tabs`,
  `open-pages`, `reading-digest`) are re-stamped and re-bundled via the CLI.
- **FocusNote** (`hosts/chrome-extension/fixtures/page-bridge/server.ts`)
  demonstrates a strict-CSP app consuming quantized `presence`, user-activated
  `classifyNote`/`summarizeNote`, and an interactive Bypass Lab (cooldown spam,
  raw URL probe, prototype-key probe, nested iframe refusal, and live
  post-revocation / Safe Mode replay against held handles).
- Extension manifest invariants remain unchanged: zero `<all_urls>`, zero
  `externally_connectable`, zero `web_accessible_resources`, and zero
  `eval`/`new Function` across Chrome and Firefox builds (including
  `bridge-main.js`).
