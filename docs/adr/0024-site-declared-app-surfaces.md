# ADR 0024: Site-declared app surfaces and zero-network contract verification

**Status:** Accepted

## Context

Prior to this decision, the Chrome extension host supported two modes:

1. **Extension-packaged app surfaces (`host: browser`)** such as Tasklet
   ([ADR 0011](0011-browser-extension-host.md)), whose surface JSON, static host
   permissions, and static content scripts ship inside the extension bundle.
2. **Site-offered browser customizations (`host: chrome`)**
   ([ADR 0021](0021-site-offered-customizations.md)), where any website can link
   `<link rel="graft-spec">` or `<link rel="graft-bundle">` targeting the
   browser's own `side-panel` slot, verified in an in-memory Chrome sandbox.

A cooperating web application that wants to publish its *own* DOM anchors,
API bindings, and roles (`host: browser`)—without waiting for the extension
maintainer to ship a hardcoded adapter—had no way to declare its surface at
runtime. Accepting a surface document from an untrusted website introduces four
constraints:

1. **Strict surface boundary validation.** A hostile site must not be able to
   declare cross-origin API bindings, wildcard origins, `POST` reads that mutate
   state during read-only previews, forbidden headers (`Authorization`,
   `Cookie`, `X-HTTP-Method-Override`, `X-Forwarded-*`), unsafe undo graphs,
   `owned` slots, or tampered surface hashes.
2. **Least-privilege permissions and dynamic injection.** The extension must
   never request `<all_urls>` at install time. Host permissions and dynamic
   content scripts must be granted per origin on explicit user action, and
   ports must never shadow one another on `http://127.0.0.1`.
3. **Zero-network local verification.** Site-declared app builds cannot spin up
   a disposable copy of the live web app inside a browser extension. They must
   be locally re-verified offline against the surface contract and its frozen
   checks, and those checks must survive `v1 -> v2` surface migrations.
4. **In-page DOM safety and SPA lifecycle.** Mandatory locked areas
   (`input[type="password"]`, `[data-graft-locked]`) must always apply even if a
   site omits `locked`, and client-side `pushState` navigation must tear down
   and remount views cleanly without touching the page's MAIN world.

## Decision

### 1. SRI-pinned `<link rel="graft-surface">` discovery and boundary validation

Websites on trustworthy origins (`https:`, or loopback `http:`) may declare a
`host: browser` surface via:

```html
<link rel="graft-surface" href="/graft/surface.json" integrity="sha384-..." title="App surface">
```

Discovery reuses the existing on-demand `activeTab` + `scripting` scan in the
side panel (`ISOLATED` world) with zero speculative fetching. Clicking **Enable
surface** fetches the surface credential-lessly (`credentials: 'omit'`,
`redirect: 'error'`, capped at 256 KiB), checks W3C Subresource Integrity, and
runs `validateSiteSurface()` before storing anything. Validation refuses
violations with twelve stable error codes:

- `surface-insecure-origin` — non-HTTPS, non-loopback origin
- `surface-cross-origin` — `<link>` `href` points off-origin
- `surface-missing-integrity` — missing SRI `integrity` attribute
- `surface-integrity-mismatch` — fetched bytes fail SRI digest verification
- `surface-too-large` — payload exceeds 256 KiB (or stored surface cap)
- `surface-hash-mismatch` — declared `surface.hash` disagrees with `hashSurface()`
- `surface-invalid` — invalid JSON, schema, depth, `host !== "browser"`, triggers, or titles
- `surface-unsafe-read-method` — `kind: "read"` or `viewer.binding` uses anything other than `GET`/`HEAD` or declares a `body`
- `surface-cross-origin-binding` — `model.app.origins` differs from `[<pageOrigin>/*]`, path traversal (`..`, `\`, encoded traversal), off-origin URL, or `basePath` escape
- `surface-forbidden-header` — non-`X-*` headers, forbidden override/forwarding headers, control characters, or more than 5 headers
- `surface-invalid-undo` — malformed undo declaration or `undoProblems()` failure
- `surface-invalid-slot` — `kind !== "extension"`, missing/orphan `model.anchors`, or invalid anchor shape

`validateSiteSurface()` computes `surface.hash` locally without mutating any
hashed field (`surface.model.anchors[*].locked`, titles, etc.), preserving
contract hash purity.

### 2. Optional host permissions, port-exact routing, `basePath`, and dynamic content scripts

- `extensionManifest()` emits `optional_host_permissions: ["http://127.0.0.1/*", "http://localhost/*", "https://*/*"]`
  (omitting IPv6 `[::1]` literals unsupported by Chrome MV3 match patterns, and
  never requesting `<all_urls>`).
- On the options page, clicking **Enable surface** invokes
  `browser.permissions.request({ origins: [pattern] })` synchronously inside
  the click handler (before any `await`) so Chrome and Firefox preserve user
  activation.
- Enabled site surfaces are stored in `storage.local` under `siteSurfaces`
  (keyed by exact origin including port; private windows use
  `storage.session` `incognitoSiteSurfaces`) and reconciled into deterministic
  MV3 dynamic content scripts (`graft-site-<fnv1a(origin)>`, `allFrames: false`,
  `runAt: 'document_idle'`). `browser.permissions.onRemoved` re-syncs and
  unregisters scripts when host permission is revoked.
- `surfaceFor(url)` checks exact-origin enabled site surfaces (including port
  and optional `model.app.basePath` on a strict segment boundary, so `/app1`
  never matches `/app10` or `/app2`) before falling back to extension-packaged
  surfaces such as Tasklet.
- Customizations targeting a site-declared app surface live in the distinct
  `app:<origin>#<specId>` namespace (`from: "app:<origin>"`), isolated from
  browser side-panel site offers (`site:<origin>#<specId>`). They never mount
  in the side panel, cannot declare triggers, and require explicit review and
  approval on `options.html`.

### 3. Zero-network `ContractSandbox` and offline v1 -> v2 upgrades

`host/contract-sandbox.ts` implements `@swissspidy/graft-core`'s `Sandbox`
interface with zero `node:*` imports and zero network calls:

- Enforces viewer role-to-scope permissions (`host_forbidden`), dry-runs
  `buildRequest()` (path placeholders, traversal, `basePath`), projects and
  validates outputs against capability schemas (`graft_drift`), and supports
  both explicit contract fixtures (`slots`, `responses`, `errors`) and domain
  collection fixtures (`issues: [...]`).
- Honors `surface.migrations` (`op: "rename"`, `kind: "slot" | "capability"`)
  so frozen checks written against `v1` pass unchanged when `upgradeBuild()`
  migrates a build from `v1` to `v2`.
- When a site publishes an updated `<link rel="graft-surface">` with
  `previous` and `migrations`, checking for updates runs `upgradeBuild()`
  locally in `ContractSandbox` and stages the migrated build alongside the
  running `v1` customization. Clicking **Approve update** atomically promotes
  both the active `siteSurfaces[origin]` entry and the customization in one
  storage transaction.

### 4. Mandatory locked DOM areas and ISOLATED-world SPA content script

- `host/anchor.ts` always enforces `DEFAULT_LOCKED_AREAS = ['input[type="password"]', '[data-graft-locked]']`
  at runtime (merged onto `MountInfo.anchor.locked` without mutating the hashed
  surface), blocking direct targeting, `before`/`after` insertion beside a
  password field, and mounting inside password-bearing forms or `[data-graft-locked]`
  subtrees.
- `extension/content.ts` guards against duplicate injection (`__graftContentActive`),
  stays active on unslotted SPA landing routes, and tears down and remounts
  shadow roots cleanly across `navigation.currententrychange`, `popstate`,
  `hashchange`, `MutationObserver` URL checks, and `tabs.onUpdated`
  `graft-route-change` messages—strictly inside the ISOLATED world.

## Consequences

- Cooperating web apps (demonstrated by **IssueDesk** in
  `hosts/chrome-extension/fixtures/site-surface/server.ts`) can expose
  authenticated, role-gated, undoable in-page customizations without modifying
  the extension or shipping third-party code.
- Packaged Tasklet surfaces (`hosts/chrome-extension/adapter/surfaces/tasklet.json`)
  and browser surfaces (`chrome.json`) keep their existing hashes unchanged.
- Live-app drift remains caught at runtime by output projection (`graft_drift`),
  anchor resolution (`moved`/`broken`), and HTTP status checks (`401`/`403`).
