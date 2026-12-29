# ADR 0027: Typed execution environments and `navigator.environments`

**Status:** Accepted

## Context

Graft already models every host—WordPress, EmDash, Tasklet, and Chrome—as a
content-hashed `Surface`. ADR 0026 added page-consumable `graft-bridge/1.0`
builds exposed over `navigator.graft`, allowing a cooperating web page to invoke
declarative methods against the browser extension's gateway without generated
JavaScript.

However, a page running under the extension still could not discover, verify, or
delegate bounded work to external execution environments such as an isolated
local worker fence, a paired native host, or a remote compute endpoint. Simply
pointing `fetch()` at a URL or trusting a host's metadata introduces four hard
risks:

1. **Loopback port-reuse hijacking and silent identity swap.** A local URL such
   as `http://127.0.0.1:4495` can be rebound by an unrelated process after the
   user pairs with it. Host identity must be bound to an Ed25519 public key and
   verified via fresh challenge-response before any call is dispatched.
2. **Self-declared sandboxes cannot be trusted.** An untrusted host can claim
   `model.sandboxed: true` while allowing arbitrary filesystem writes, network
   egress, or raw syscalls. Admission to a required isolation tier (`L1` or
   `L1.5`) must rely on an empirical `sandbox-probe/1` boundary report rather
   than self-declared metadata.
3. **Unbounded executors exhaust the browser.** A stalled remote endpoint, a
   chunked response without `Content-Length`, or a concurrency flood can tie up
   the service worker or blow memory budgets. Wall-time, pre-parse streamed
   output bytes, and concurrency ceilings must be enforced by the gateway and
   clamped against hard extension maximums.
4. **File transfer hygiene and zero generated JavaScript.** Moving files to or
   from an environment must reject traversal, dotfiles, duplicates, excessive
   counts, and digest mismatches on both sides. Exposing `navigator.environments`
   to approved pages must reuse the static, primordial-hardened `bridge-main.js`
   with zero `eval`, `new Function`, inline `<script>`, `<all_urls>`,
   `externally_connectable`, or `web_accessible_resources`.

## Decision

### 1. `Surface.environment` schema and contract hashing (`@swissspidy/graft-core`)

`schemas/surface.schema.json` and `packages/core/src/surface/types.ts` add an
optional `environment` block to `Surface`:

- `kind`: one of `'browser'`, `'fence'`, `'client-native'`, or `'remote'`.
- `publicKey`: optional standard Base64 DER-encoded SPKI Ed25519 public key.
- `isolation`: optional `{ network, filesystem }` profile (`network` in
  `'none' | 'same-origin' | 'restricted' | 'unrestricted'`; `filesystem` in
  `'none' | 'scoped' | 'unrestricted'`).
- `ceilings`: required `{ timeoutMs, maxOutputBytes, maxConcurrency }` positive
  integer limits.

`environment` is part of the surface contract and is therefore included in
`hashSurface()` (alongside `slots`, `capabilities`, `scopes`, and `model`). Any
change to an environment's kind, pinned key, isolation profile, or ceilings
produces a new surface hash.

### 2. Ed25519 key-pinned identity and challenge-response

`packages/core/src/environment/identity.ts` implements Web Crypto Ed25519
identity primitives:

- `fingerprintPublicKey(spkiBase64)` computes the lowercase 64-hex SHA-256
  digest of the raw DER SPKI bytes (formatted by the extension as
  `sha256:<64-hex>`).
- `buildChallengePayload({ nonce, origin, surfaceHash })` constructs a canonical
  domain-separated challenge string binding a fresh 32-byte random nonce, the
  environment origin, and the verified `surface.hash`.
- `signChallenge` and `verifyChallengeSignature` sign and verify raw 64-byte
  Ed25519 signatures encoded as standard Base64.

When pairing an HTTP environment, the extension fetches `/surface.json` (falling
back to `/graft/surface.json` and `/.well-known/graft-environment.json`), checks
the schema and computed `hashSurface()`, and posts `{ payload, nonce }` to
`/challenge` (fallback `/graft/challenge`). On every subsequent `call()`, the
extension executes a fresh `/challenge` against the pinned public key **before**
sending `/call`. Any key change, fingerprint discrepancy, or invalid signature
rejects with `environment-key-mismatch` and zero post-swap `/call` requests.

### 3. `sandbox-probe/1` boundary reports and admission

`packages/core/src/environment/boundary.ts` defines `BOUNDARY_SCHEMA =
'sandbox-probe/1'`, `validateBoundaryReport()`, and `checkBoundaryAdmission()`.
Reports carry `level` (`'unmeasured' | 'not-earned' | 'L1' | 'L1.5'`),
`filesystem`, `processes`, `network`, `syscalls`, an ISO-8601 `measuredAt`
timestamp, and `checks: Array<{ name, passed, detail? }>`.

- `pairHttpEnvironment()` queries `/probe` (`GET`/`POST`, fallback
  `/graft/probe`) and defaults to `unmeasured` if missing or invalid. It never
  trusts `surface.model.sandboxed`.
- When a caller requires `minBoundary: 'L1'` or `'L1.5'`,
  `checkBoundaryAdmission()` rejects `unmeasured` with `boundary-unmeasured` and
  `not-earned` (or `L1` when `L1.5` is requested) with `boundary-not-earned`.

### 4. `voicebox-transport/1` bilateral transfer validation

`packages/core/src/environment/voicebox.ts` defines `VOICEBOX_SCHEMA =
'voicebox-transport/1'`, `MAX_VOICEBOX_FILES = 100`, `MAX_VOICEBOX_TOTAL_BYTES =
4 * 1024 * 1024`, and `validateVoiceboxBundle()`. Both sender (`pushVoicebox`)
and receiver (`fetchVoicebox` and server endpoints) validate every bundle:

- Schema shape and file count (`<= 100`, else `too-many-files`).
- Path hygiene: rejects control characters, backslashes, leading `/`, Windows
  drive prefixes, empty segments, and `.` segments (`invalid-transport-path`);
  rejects duplicates (`duplicate-transport-path`); rejects `..` traversal
  (`outside-root`); rejects any path segment starting with `.`
  (`dotfile-refused`).
- Cumulative UTF-8 byte cap (`<= 4 MiB`), declared `bytes` length, and 64-hex
  SHA-256 digest of each file's UTF-8 `content` (`sha256-mismatch`).

### 5. Four typed transports and enforced runtime ceilings

`packages/core/src/gateway/guards.ts` and `hosts/chrome-extension/adapter/src/host/environments.ts`
enforce three runtime ceilings with hard extension maximums
(`MAX_ENV_TIMEOUT_MS = 60_000`, `MAX_ENV_OUTPUT_BYTES = 1_048_576`,
`MAX_ENV_CONCURRENCY = 16`) and effective limits equal to
`min(requested, surfaceCeilings, hardMax)`:

1. **`browser`**: the built-in browser extension capability gateway. Calls on an
   approved namespace route through the existing `bridgeCall` pipeline.
2. **`fence`**: a built-in, zero-network, static Dedicated Worker
   (`fence-worker.js`) that locks down `fetch`, `XMLHttpRequest`, `WebSocket`,
   `EventSource`, `importScripts`, `caches`, `indexedDB`, `BroadcastChannel`,
   `WebTransport`, `RTCPeerConnection`, `RTCDataChannel`, and
   `navigator.sendBeacon` as non-writable, non-configurable `undefined` before
   handling messages. On Chrome MV3 (where service workers cannot spawn
   `Worker` directly), `fence-offscreen.html` and `fence-offscreen.js` host the
   worker inside an offscreen document (`permissions: ['offscreen']`) guarded by
   a single-URL Trusted Types policy (`trusted-types graft-fence`, allowing only
   `createScriptURL` with exact equality to `browser.runtime.getURL('fence-worker.js')`).
   The worker self-probes via `{ op: 'probe' }` and earns `L1.5` only when all
   locked globals remain absent; the host terminates it on `timeoutMs`
   (`graft_timeout`) or UTF-8 JSON `maxOutputBytes` (`graft_output_too_large`).
3. **`client-native`**: currently paired and invoked over key-pinned HTTP
   (`pairHttpEnvironment` / `callHttpEnvironment`). The `connectNativeEnvironment`
   helper (guarded by optional `nativeMessaging` permission) and length-prefixed
   handler in `hosts/chrome-extension/adapter/src/node/native-host.ts` are
   reference scaffolding rather than an integrated paired transport. Native hosts
   report `level: 'not-earned'` and are displayed on `options.html` with an
   explicit unsandboxed Tier X warning and `Confirm Tier X` action.
4. **`remote`**: key-pinned HTTP environments. Pairing uses `credentials: 'omit'`,
   `redirect: 'error'`, and trustworthy origins only (`https:` or loopback
   `http:`). Execution acquires a per-environment concurrency slot
   (`graft_concurrency_limit`), re-verifies the pinned Ed25519 challenge, applies
   an `AbortController` timer (`graft_timeout`), and reads responses through
   streaming `readBoundedBytes()` so chunked responses without `Content-Length`
   are canceled pre-parse (`graft_output_too_large`).

### 6. `navigator.environments` sharing static `bridge-main.js`

`bridge-main.ts` exposes a frozen, non-configurable `navigator.environments`
object (`list`, `get`, `request`) alongside `navigator.graft` using captured
primordials and a separate `__graftEnv` `MessageChannel` relay in `content.ts`.
It is injected only on top-level origins with an approved `page-bridge`
customization (`frameId === 0`, `allFrames: false`):

- `list()` returns visible environments with `fence` first (`L1.5`), followed by
  `browser`, followed by paired environments; returns `[]` under Safe Mode or
  without approval.
- `get(id, namespace)` opens a `MessagePort`-backed handle for an approved
  namespace. `handle.close()` immediately rejects pending and subsequent calls
  with `DOMException(..., 'NotAllowedError')`.
- `request(options?)` validates Safe Mode and origin approval, checks requested
  ceilings against hard maximums **before** `userActivation` and `minBoundary`
  (`unbounded-executor`), requires `ISOLATED`-world transient user activation
  (`graft_user_activation_required`), and enforces `minBoundary`. An optional
  `endpoint` resolves strictly against `senderOrigin` (rejecting cross-origin
  URLs with `NotAllowedError`) and pins the first-seen Ed25519 key in memory
  without ever overwriting on mismatch.
- `graft-env-revoked` tears down only environment ports (leaving independent
  `navigator.graft` bridge ports on other origins intact); revoking a site's
  bridge customization or enabling Safe Mode immediately tears down held and
  fresh handles with `NotAllowedError`.

## Consequences

- `packages/core` ships with a changeset (`.changeset/typed-environments-core.md`)
  covering `Surface.environment`, Ed25519 identity helpers, `sandbox-probe/1`,
  `voicebox-transport/1`, and concurrency guard tracking.
- `options.html` adds an `#environments` section displaying the built-in `fence`
  (`L1.5`, `sandbox-probe/1`) and `browser` environments, a pairing form, single-
  occurrence fingerprint badges, Tier X warnings for `client-native` /
  `not-earned`, `Re-probe`, and `Remove` controls, and `data-code` error
  reporting (`environment-unreachable`).
- **Environment Workbench** (`hosts/chrome-extension/fixtures/environments/server.ts`)
  provides Demo 4: a strict-CSP app with an SRI-pinned `workbench` bridge bundle
  and a self-contained 6-Vector Falsification Lab (key-swap, lying sandbox,
  timeout abort, oversized chunked response, concurrency flood, and revocation
  replay).
- Chrome's `browserSurface` manifest adds only `offscreen` and narrows
  `extension_pages` CSP with `trusted-types graft-fence` (Firefox keeps
  `trusted-types 'none'` and no `offscreen`, running `fence-worker.js` directly).
  All core invariants remain intact: zero `<all_urls>`, zero
  `externally_connectable`, zero `web_accessible_resources`, zero `eval` or
  `new Function` across built scripts, and zero network/import APIs inside
  `fence-worker.js`.
