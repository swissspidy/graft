# ADR 0024: Check-strength auditing, differential upgrade snapshots, and legacy spec extraction

- Status: Accepted
- Date: 2026-12-28
- Builds on: [ADR 0001](0001-architecture.md), [ADR 0009](0009-a2ui.md), [ADR 0019](0019-ui-format-upgrades.md), [ADR 0020](0020-mcp-ai-capabilities-and-nightly.md)

## Context

Graft splits every customization into a **solid perimeter** (host surface, A2UI catalog, capability gateway, human-approved scopes, frozen checks, sandbox) and a **liquid build** (compiled declarative UI regenerated as the host moves on)—the same split Georgios Konstantopoulos calls ["liquid software inside solid worlds"](https://www.paradigm.xyz/writing/liquid-software).

That split surfaces three practical gaps in the solid perimeter:

1. **Who verifies the checks?** A verifier only proves what its checks assert. If Phase 1 produces checks that pass trivially on an empty or unmounted surface, skips testing unprivileged audience roles on a write-capable customization, or mutates persistent data (statuses, post meta, terms) without asserting the resulting host state, a broken or drifting build can slip past verification.
2. **Unasserted behavioral drift during upgrades.** When the upgrade ladder migrates, re-anchors, or regenerates a build—or upgrades an A2UI v0.9 build to v1.0—the frozen checks prove the criteria still hold, but they may not spell out sort order, column formatting, or secondary labels that the incumbent build rendered. Graft already produces deterministic semantic `Snapshot`s during verification, yet does not diff incumbent vs. candidate snapshots on upgrade.
3. **Starting from legacy code instead of a blank page.** Real WordPress sites already have thousands of small utility plugins and `functions.php` snippets (dashboard widgets, row actions, pre-publish checks, scheduled nudges). Operators need a structured way to extract a validated Graft spec from existing code while explicitly surfacing behaviors that fall outside the host surface and preserving persistent data contracts (meta keys, taxonomy slugs, value formats).

## Decisions

### 1. Deterministic check-strength and blind-spot auditing (`auditChecks`)

Add `isVacuousCheck()` and `auditChecks(spec, checks, options?)` to `@swissspidy/graft-core` (`packages/core/src/verifier/strength.ts`), returning standard `Diagnostic[]` entries with stable codes:

- **`checks-suite-vacuous` (`error`):** Every check in the suite has no steps and only expectations satisfied by an empty/unmounted snapshot (`rows: []`, `columns: []`, `action` with `available: false`, or empty `text: ""`). Because a blank build would pass the entire suite, `compileSpec()` rejects vacuous suites in Phase 1 before freezing checks and sends the diagnostic back to the model.
- **`check-vacuous` (`warning`):** A criterion's checks are all vacuous (no steps, only empty/negative UI assertions). Flagged as a warning rather than an error because some host slots (such as conditional row actions) legitimately have absence-only criteria alongside positive criteria.
- **`check-audience-gap` (`warning`):** A spec names two or more audience roles and requests write scopes, yet its checks only view as a single audience role (leaving the other role(s) untested).
- **`check-write-state-unverified` (`warning`):** A spec or build uses persistent write capabilities, yet no check contains a host-state expectation (such as `post`, `entry`, or `record`) asserting the persisted data contract.

`compileSpec()` attaches non-fatal audit warnings to `CompileResult.checkAudit`, and `graft build --audit` prints check-strength diagnostics alongside normal build validation.

### 2. Differential snapshot oracle on upgrades (`diffSnapshots`, `diffVerifications`)

- **Opt-in snapshot capture in `verifyBuild()`.** `VerifyOptions` accepts `captureSnapshots?: boolean` (default `false` so serialized bundle and REST verification records stay unchanged). When enabled, each `CheckResult` includes the final rendered `snapshots: Snapshot[]` for that check.
- **Deterministic semantic diffing (`packages/core/src/verifier/diff.ts`).** `diffSnapshots(before, after)` compares rendered instance counts, table counts, columns, row order/labels, cell text/tone, available actions, inputs, and visible texts. `diffVerifications(baseline, candidate)` aligns checks by `(criterion, check)` index and returns a structured `UpgradeDrift` report plus `formatUpgradeDrift()`.
- **Ladder and canary integration.** `UpgradeOptions` accepts an optional `baseline?: Verification` (captured against the incumbent build before upgrading). When both baseline and candidate results carry snapshots, `upgradeBuild()` attaches `drift: UpgradeDrift` to `UpgradeResult`, `runCanary()` carries it onto `CanaryEntry`, and `formatCanaryReport()` notes any unasserted drift next to the upgrade outcome.

### 3. Legacy spec extraction (`extractSpec` and `graft extract`)

- **Core extractor (`packages/core/src/compiler/extract.ts`).** Add `'extract'` to `ModelPurpose` (and WordPress's `POST /graft/v1/generate` enum) and export `extractSpec(options)` in `@swissspidy/graft-core`. Given legacy source code, a target `Surface`, and a `ModelClient`, it requests structured `{ spec, gaps, stateContracts }`:
  - `spec`: a Graft Markdown spec validated against `surface` via `validateSpec()`, retrying with diagnostics up to `maxAttempts` (default 2).
  - `gaps`: behaviors in the legacy code that fall outside the host's safe surface (direct SQL, external HTTP, arbitrary hooks/settings), surfaced explicitly rather than silently dropped or hallucinated.
  - `stateContracts`: persistent data contracts detected in the legacy code (meta keys, taxonomy slugs, post statuses, value formats) that must stay stable across future regenerations.
- **CLI command (`graft extract`).** `pnpm graft extract <file> --surface <surface> [--out <spec.md>] [--model <id>] [--notes <text>] [--json]` runs `extractSpec()` on a local source file and prints the extracted spec, detected state contracts, and surface gaps.

## Consequences

- Phase 1 of compilation rejects completely vacuous check suites automatically before checks are frozen, closing a major reward-hacking blind spot without weakening legitimate absence checks.
- Upgrade runs can detect unasserted visual and behavioral drift between an incumbent build and a migrated/regenerated candidate using snapshots the verifier already produces.
- Agencies and site owners get a clear, honest on-ramp from legacy PHP snippets and utility plugins into verified Graft specs, with explicit reporting of what does and does not fit Graft's safe perimeter.
- Because `auditChecks`, `diffSnapshots`, `diffVerifications`, and `extractSpec` extend `@swissspidy/graft-core`, this ships with a changeset and full package verification (`pnpm test:packages`).
