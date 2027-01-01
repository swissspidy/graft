---
"@swissspidy/graft-core": minor
"@swissspidy/graft-a2ui": minor
---

Add host-agnostic health reporting, bundle provenance, optimistic concurrency, conflict-aware undo preconditions, and declarative reactive read subscriptions (ADR 0028):

- **`HealthReport` & `formatHealthReport()`** (`@swissspidy/graft-core` and `./runtime`): typed per-customization health summaries (`notServedReason`, gateway `refusalsByCode`, PII-scrubbed `driftEvents`, `triggerFailures`, `checkAudit`) with `scrubHealthLocation()`.
- **Bundle provenance** (`CustomizationBundle.provenance`, `forkBundle()`, `validateBundleProvenance()`, `hasUpstreamChanged()`): optional `forkedFrom` lineage on bundles without altering existing bundle shapes when omitted.
- **Optimistic concurrency** (`checkOptimisticConcurrency()`): host-agnostic `baseVersion` / `baseHash` conflict detection (`spec-version-conflict`, `spec-base-required`).
- **Conflict-aware undo preconditions** (`UndoPrecondition`, `resolveUndoCall()`, `evaluateUndoPrecondition()`): optional precondition checks before running reverse writes (`undo-conflict`, `undo-precondition-failed`).
- **Declarative reactive read subscriptions**: optional `Capability.subscription` on read capabilities, `DataSource.live` on builds, static validation (`data-source-not-subscribable`, `data-source-subscription-mode-disallowed`), `refs.subscriptions`, gateway `createSubscriptionGateway()` / `subscribe()` and `processSubscriptionEvent()` with live revocation and output projection, and verifier `{ push }` steps.
