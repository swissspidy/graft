# ADR 0028: Host-agnostic health, provenance, optimistic concurrency, reactive read subscriptions, and the standalone web host

- Status: Accepted
- Date: 2026-12-31
- Builds on: [ADR 0009](0009-a2ui.md), [ADR 0017](0017-browser-activity-undo-and-triggers.md), [ADR 0020](0020-mcp-ai-capabilities-and-nightly.md), [ADR 0022](0022-contextual-authoring-proposals-and-discovery.md), [ADR 0023](0023-chrome-capabilities-guards-and-bounded-ai.md), [ADR 0024](0024-site-declared-app-surfaces.md)

## Context

Recent malleable-software experiments—Paul Kinlan's Selvedge (`fabric-harness`, built on Steve Krouse's Fabric protocol) and Earendil's Pi Roam (`@earendil-works/chord`)—highlight three capabilities that make live software customization feel immediate and collaborative across *any* web host, not only CMS backends:

1. **Uniform runtime observability, provenance, and safe conflict handling.** Operators and external agents need a single, PII-scrubbed view of why a customization is not serving, what the gateway refused, and what drifted; forked bundles should remember their upstream origin; concurrent human + agent spec edits should not silently overwrite each other; and undo should refuse to overwrite records modified by someone else since the original write.
2. **Reactive, live-updating UI surfaces.** Multiplayer workspaces update views as data changes without forcing full reloads or imperative client scripts. Graft's A2UI builds previously only pulled data on mount and after local actions.
3. **A standalone, embeddable web-app host.** Graft supported WordPress, EmDash, and the MV3 browser extension, but had no zero-extension, zero-CMS adapter that an arbitrary React or vanilla frontend could drop in directly to mount Graft slots, verify bundles locally in a zero-network `ContractSandbox`, and sync updates across browser tabs.

None of these require inventing a custom authentication layer (auth remains host-owned) or weakening Graft's invariants: zero generated code, content-hashed surfaces, frozen checks before activation, capability gateway enforcement, and unchanged hashes for all existing surfaces.

## Decision

### 1. Core-first observability, provenance, concurrency, and conflict-aware undo (`@swissspidy/graft-core`)

All four contracts live in `@swissspidy/graft-core` (with browser-safe helpers re-exported from `@swissspidy/graft-core/runtime`) and use strictly optional fields so existing surfaces and builds keep identical hashes:

- **Host-agnostic `HealthReport` (`packages/core/src/health.ts`):**
  - Typed `HealthReport` / `CustomizationHealth` recording per-spec status, `serving`, `notServedReason`, gateway `refusalsByCode`, `driftEvents`, `triggerFailures`, and `checkAudit` summaries.
  - `scrubHealthLocation()` strips query strings, fragments, and URL credentials before any location enters a report.
  - `formatHealthReport()` renders a concise plain-English summary for operators and external agents.
  - Wired into the Chrome/Firefox extension (options UI **Health** panel + WebMCP `graft_read_health` tool) and the standalone `@graft/web` host.
- **Bundle provenance (`packages/core/src/bundle.ts`):**
  - Optional `CustomizationBundle.provenance?: { forkedFrom?: { url?, specId?, hash, title? }, createdAt? }` (omitted when absent).
  - `createBundle()` preserves optional provenance, `forkBundle()` records lineage from an upstream bundle, `validateBundleProvenance()` validates structure with `bundle-invalid-provenance`, and `hasUpstreamChanged()` reports whether an upstream spec hash has moved on.
- **Optimistic concurrency (`packages/core/src/lifecycle/concurrency.ts`):**
  - `checkOptimisticConcurrency(current, expected, options?)` checks `baseVersion` and `baseHash` before saving edits, returning stable diagnostics (`spec-version-conflict`, `spec-base-required`) so concurrent human and agent edits fail loudly rather than clobbering each other.
- **Conflict-aware `undo` preconditions (`packages/core/src/undo.ts`, `packages/core/src/undo-runtime.ts`):**
  - Surface-declared undo bindings gain an optional `precondition` (`capability`, `input`, `pointer`, `expect`, `mode?: 'equals' | 'hash'`).
  - `resolveUndoCall()` snapshots the expected post-write value; `evaluateUndoPrecondition()` checks current host state before executing the reverse write and refuses with `undo-conflict` or `undo-precondition-failed` if another actor modified the record in the meantime.
  - Wired into both `hosts/chrome-extension` (`undo.ts`, `site-surfaces.ts`, `background.ts`) and `@graft/web`.

### 2. Declarative reactive read subscriptions (`@swissspidy/graft-core`, `@swissspidy/graft-a2ui`, `@graft/renderer-react`)

- **Surface & build schemas (`schemas/surface.schema.json`, `schemas/build.schema.json`):**
  - Read capabilities may optionally declare `subscription?: { modes: ('snapshot' | 'patch' | 'invalidate')[], minIntervalMs?: number, rateLimit?: CapabilityRateLimit, maxSubscribers?: number }` (write capabilities cannot be subscribable; existing surfaces omit it and keep identical hashes).
  - Build `data` sources may optionally opt into live updates via `live?: boolean | { mode?: 'snapshot' | 'patch' | 'invalidate' }`.
- **Static validation & refs (`packages/core/src/build/subscriptions.ts`, `refs.ts`, `validate.ts`, `upgrade/static-check.ts`):**
  - Refuses `live` on capabilities not declared subscribable (`data-source-not-subscribable`), disallowed update modes (`data-source-subscription-mode-disallowed`), and tracks active live capabilities in `build.refs.subscriptions` (omitted when empty).
- **Gateway enforcement (`packages/core/src/gateway/subscriptions.ts`):**
  - `createSubscriptionGateway()` / `subscribe()` and `processSubscriptionEvent()` verify viewer audience, granted scopes, `Safe Mode`, rate limits, patch byte ceilings, prototype-key safety, and strict output-schema projection on every pushed event (`graft_drift` on mismatch), tearing down live subscriptions immediately on revocation or Safe Mode.
- **React renderer & verifier (`packages/renderer-react/src/renderer.tsx`, `packages/core/src/verifier/run.ts`):**
  - `Gateway` gains an optional `subscribe(capability, input, onEvent)` method; `GraftRoot` opens live subscriptions for `live` data sources, applies validated `snapshot` / `patch` / `invalidate` updates reactively into the A2UI data model, and cleans up on unmount or revocation.
  - Verifier checks support `{ push: { capability, event } }` steps to simulate live updates deterministically and assert on the resulting A2UI snapshot.

### 3. Standalone embeddable web-app host (`hosts/web`, `@graft/web`)

`hosts/web/adapter` (`@graft/web`, with `.`, `./react`, and `./host` entry points) lets any frontend embed Graft without a browser extension or CMS backend:

- **In-app surface & zero-network `ContractSandbox`:** `defineWebSurface()` creates a content-hashed `host: 'web'` surface with slots, capabilities, scopes, roles, optional `subscribable` reads, and conflict-aware `undo` bindings. `createWebContractSandbox()` and `verifyBundleInBrowser()` re-verify specs and bundles locally before activation (never trusting caller-supplied `verification.passed`).
- **Capability gateway:** Enforces viewer roles, scopes, `Capability.guards`, zero-spend-until-granted per-customization AI allowances, optimistic concurrency (`baseVersion` / `baseHash`), conflict-aware undo, Safe Mode, and live `HealthReport` generation.
- **Cross-tab reactivity:** A `BroadcastChannel` transport bridges write invalidations and snapshots into WS2 reactive subscriptions so mounted slots update live across tabs.
- **Browser-local Try & Remix / Fork:** Export/import `CustomizationBundle` JSON with `forkedFrom` provenance, fork a customization locally, inspect diffs and scopes, re-verify in `ContractSandbox`, and activate—with both a Shadow DOM vanilla mount (`mountWebSlot`) and React bindings (`<GraftWebProvider>`, `<GraftSlot>`).
- **CLI & examples:** `@graft/cli` registers `host: 'web'` via `@graft/web/host`; `examples/web/` ships the generated demo board surface (`pnpm surface:web`), two canonical specs (`live-task-queue`, `ai-triage-brief`), verified builds (`pnpm verify:web`), and bundles (`pnpm bundle:web`). An interactive demo runs via `pnpm demo:web` and is covered by 27 Playwright E2E tests (`pnpm test:e2e:web`).

## Consequences

- `@swissspidy/graft-core` and `@swissspidy/graft-a2ui` ship a minor changeset with zero breaking changes to existing surface hashes, specs, builds, or host adapters.
- Chrome/Firefox extension users and WebMCP agents gain `graft_read_health` and conflict-aware undo without adding new browser permissions.
- Any web frontend can now embed Graft directly via `@graft/web` with live reactive A2UI slots, offline contract verification, and browser-local bundle remixing.
