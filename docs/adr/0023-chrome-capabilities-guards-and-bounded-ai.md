# ADR 0023: Capability guards, privacy-quantized browser capabilities, and bounded user AI

**Status:** Accepted

## Context

The Chrome extension host (`host: chrome`) previously exposed three browser
capability families (`tabs.*`, `tab-groups.*`, `bookmarks.*`), all granted via
install-time manifest permissions. Adding higher-sensitivity browser APIs
(presence, notifications, reading list, browsing history, isolated per-customization
storage, and active-page context) and bounded user-LLM capabilities (`ai.classify`,
`ai.extract`, `ai.summarize`) introduces four constraints that the existing contract
did not express:

1. **Coarse-grained permission sprawl.** Requesting `idle`, `notifications`,
   `readingList`, and `history` at install time warns every user on installation
   even when no installed customization uses them. Firefox also does not
   implement `readingList`.
2. **Privacy leakage through raw browser APIs.** Exact idle durations, raw
   history timestamps, exact visit counts, and URL query strings or fragments
   reveal sensitive browsing detail that declarative customizations do not need.
3. **Abuse of costly or user-gated capabilities.** Passive renders, read-only
   previews, and unattended triggers must never invoke active-page scraping or
   billable user-LLM calls, and rapid button clicks or runaway responses need
   deterministic cooldowns, rate limits, concurrency caps, wall-time timeouts,
   and output byte ceilings.
4. **Declarative composition without generated JavaScript.** A single user click
   such as "Summarize this page" needs to read `page.context`, check quantized
   `idle.state`, and run `ai.summarize` while keeping the result in local UI
   state—without introducing arbitrary JS execution (`eval`, `new Function`,
   or injected scripts).

## Decision

### 1. Core `Capability.guards` and runtime guard primitives (`@swissspidy/graft-core`)

`schemas/surface.schema.json` and `packages/core` add an optional `guards`
object (`CapabilityGuards`) on every declared capability:

- `cooldownMs`: minimum milliseconds between consecutive calls.
- `rateLimit`: `{ maxCalls, windowMs }` sliding window.
- `userActivation`: requires a browser-verified transient user click; statically
  rejected on surface triggers (`surface-trigger-user-activation`) and build
  triggers (`build-trigger-user-activation`), refused at runtime by
  `triggerCallRefusal` (`graft_user_activation_required`), and escalated to
  `regenerate` by `staticCheck` when added to a trigger capability.
- `previewable`: when `false`, excluded from `previewGrant()` and refused in
  preview mode with `graft_preview_not_allowed` before scope checks.
- `timeoutMs`, `maxOutputBytes`, `maxConcurrency`: runtime execution ceilings.

`@swissspidy/graft-core` and `@swissspidy/graft-core/runtime` export zero-I/O
`createGuardTracker()` and `enforceCeilings()` along with `GuardError` and
`GUARD_REFUSAL_CODES`. `checkGuards()` is strictly atomic: any refusal mutates
no cooldown, rate-limit, or concurrency state.

The browser gateway enforces an explicit 9-step precedence order:
1. build refs (`graft_capability_not_in_build`)
2. `previewable === false` in preview (`graft_preview_not_allowed`)
3. write in preview (`graft_preview_read_only`)
4. granted scopes (`graft_not_granted`)
5. input schema (`graft_invalid_input`)
6. `userActivation` (`graft_user_activation_required`)
7. host preflight (`host_unsupported`, `host_permission_missing`, `graft_ai_not_configured`)
8. stateful guards (`graft_concurrency_limit`, `graft_cooldown`, `graft_rate_limited`)
9. runtime ceilings (`graft_timeout`, `graft_output_too_large`) with guaranteed concurrency release.

### 2. Declarative event `store` and bounded `steps` (`schemas/build.schema.json`, `@swissspidy/graft-a2ui`)

Event bindings remain purely declarative JSON and now accept either:
- a single `{ call, input?, store?, then?, notice? }`, or
- a bounded sequence `{ steps: [{ as?, call, input?, store? }, ...], then?, notice? }`
  of 1 to 5 steps where later steps may reference earlier outputs via
  `{"$step": "<as>.<path>"}` (forward-only, own properties only, blocking
  prototype keys).

`store` writes a call's projected output to an absolute local UI JSON Pointer
(never `/slot` or a data source), persisted across re-renders via `localState`.

### 3. Six privacy-quantized Chrome capability families and `optional_permissions`

`host: chrome` adds six capability families while keeping install-time
permissions minimal:

| Family | Capabilities | Scope(s) | Permission tier | Privacy / safety controls |
| --- | --- | --- | --- | --- |
| Presence | `idle.state` | `presence:read` | `optional_permissions: ["idle"]` | Quantized into `active`, `1-5m`, `5-15m`, `15m+`; rate limited 60/min |
| Notifications | `notifications.notify` | `notifications:write` | `optional_permissions: ["notifications"]` | 1.5s cooldown, 5/hr rate limit, site origin `[origin]` attribution, inline data-URL icon |
| Reading list | `reading-list.list`, `reading-list.add`, `reading-list.remove` | `reading_list:read`, `reading_list:write` | Chrome `optional_permissions: ["readingList"]` (omitted on Firefox -> `host_unsupported`) | Undoable add/remove; origin-scoped and URL-restricted for site offers |
| History | `history.search` | `history:read` | `optional_permissions: ["history"]` | Strips query/hash/credentials (`urlPath`), coarsens recency (`today`, `this-week`, `this-month`, `older`) and visit count (`1`, `2-5`, `6-20`, `20+`), empty in incognito, origin-filtered before limit |
| Storage | `storage.get`, `storage.set`, `storage.delete` | `state:read`, `state:write` | Install-time `storage` | Isolated per customization ID; incognito uses `storage.session`; 50 keys, 4 KiB/value, 32 KiB total; cleared on uninstall |
| Page context | `page.context` | `page_context:read` | Existing `activeTab` + `scripting` | `userActivation: true`, `previewable: false`, top-level `ISOLATED` world, skips forms/inputs/passwords, strips query/hash, origin/incognito/container locked |

`optional_permissions` also includes `nativeMessaging` for future local bridge
work; the manifest never requests `<all_urls>`, `externally_connectable`, or
`web_accessible_resources`. Optional permissions are requested synchronously
inside the `Approve`, `Approve update`, and `Grant browser permissions` click
handlers in `options.ts` so Firefox and Chrome preserve user activation.

### 4. Bounded user-LLM capabilities (`ai.classify`, `ai.extract`, `ai.summarize`)

`host: chrome` exposes `ai.classify`, `ai.extract`, and `ai.summarize` under
`ai:read`, running strictly in the MV3 service worker via the user's configured
`authoringConfig` (Gemini, Anthropic, or OpenAI, with optional trustworthy
`baseUrl` override). Every call enforces:

- `userActivation: true`, `previewable: false`, `cooldownMs: 1500`,
  `rateLimit: { maxCalls: 20, windowMs: 3_600_000 }`, `timeoutMs: 30_000`,
  `maxOutputBytes: 16_384`, `maxConcurrency: 1`.
- Atomic daily UTC quota persisted in `storage.local` (`100` global / `20` per
  origin per UTC day, tripping `graft_ai_budget_exceeded`).
- Untrusted text wrapped in per-call randomized `<untrusted_text_<16-hex>>`
  delimiters with `<` and `>` escaped.
- Strict post-parse JSON validation rejecting malformed or out-of-enum model
  outputs with `graft_invalid_model_output`.
- Zero API key exposure to pages, content scripts, builds, or error messages.

## Consequences

- `hosts/chrome-extension/adapter/surfaces/chrome.json` grows cleanly with a new
  surface hash; existing builds (`stale-tabs`, `open-pages`) remain compatible
  and re-stamp cleanly.
- Demo 1 (`examples/browser/specs/reading-digest.md` served on Fieldnotes
  `/digest`) exercises site-offered SRI discovery, local verification, preview
  blocking, `page.context` + `idle.state` + `ai.summarize`, and undoable
  `reading-list.add` end to end without any generated JavaScript.
- Optional permissions degrade cleanly: ungranted permissions return
  `host_permission_missing` without mutating rate limits, and unsupported
  Firefox APIs (`readingList`) return `host_unsupported`.
