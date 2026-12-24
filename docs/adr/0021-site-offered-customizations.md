# ADR 0021: Site-offered customizations in the browser extension

- Status: Proposed (prototype in `hosts/chrome-extension`)
- Date: 2026-12-23
- Builds on: [ADR 0001](0001-architecture.md), [ADR 0002](0002-authoring-and-operations.md), [ADR 0008](0008-agency-sites.md), [ADR 0009](0009-a2ui.md), [ADR 0010](0010-scheduled-actions.md), [ADR 0011](0011-browser-extension-host.md), [ADR 0013](0013-operating-and-recovering.md), [ADR 0014](0014-customizations-of-ones-own.md), [ADR 0017](0017-browser-activity-undo-and-triggers.md), [ADR 0018](0018-preview-and-safe-mode-in-the-extension.md), [ADR 0019](0019-ui-format-upgrades.md), [ADR 0020](0020-mcp-ai-capabilities-and-nightly.md)

## Context

Paul Kinlan's ["building a browser at runtime"](https://aifoc.us/building-a-browser-at-runtime/)
(`spec-runtime`) explores a web page declaring capabilities it wants the
browser to build on demand: inline WebIDL or prose, external
SRI-pinned `<link rel="capability-spec">`, lazy `<link rel="spec">`
proxies, and zero-spec `window.api.*` discovery. It splits the system
into an untrusted browser half (LLM-generated JavaScript) and a trusted
Node host half (pre-audited transports behind a router over CDP).

That is the same split Graft makes, and the same thread of work behind
ADR 0001 and ADR 0017. The difference is what gets generated.
`spec-runtime` generates JavaScript and injects it into the page over
CDP, rewriting CSP headers. Page scripts can bypass the generated shim,
spoof `userActivation` across IPC, or read and exfiltrate whatever a
transport returns. Its `--allow-host-synthesis` mode goes further and
lets the model write new OS bridges.

Graft can test the declarative alternative inside a normal Manifest V3
browser extension (Chrome and Firefox). A website offers a Graft spec
(or a pre-built bundle). The extension implements it as A2UI data over
the browser's existing, pre-audited `host: chrome` surface, rendered in
the extension's own side panel. No code is generated or fetched, no CSP
is rewritten, and the website does not receive the browser data the
customization displays.

This flips one assumption of earlier ADRs: **the spec author is now
untrusted.** In WordPress, EmDash, and the earlier extension, specs came
from the user, an administrator, an agency, or the extension package.
Here, any website can write the spec.

This ADR covers **step 1: site-offered `host: chrome` customizations**.
**Step 2: site-declared `host: browser` surfaces** (a cooperating site
publishing its own surface instead of being described and probed from the
outside like Tasklet) and **step 3: non-UI adapters and environment
brokers** are left for follow-up ADRs and sketched below.

## Decision

### 1. Markup: `<link rel="graft-spec">` and `<link rel="graft-bundle">`

A top-level HTML page offers a customization with `<link>` elements in
`<head>`:

```html
<link rel="graft-spec"
      href="/graft/open-pages.md"
      integrity="sha384-..."
      title="Open pages (from spec)">

<link rel="graft-bundle"
      href="/graft/open-pages.bundle.json"
      integrity="sha384-..."
      title="Open pages (pre-built)">
```

- **Document `<head>` only.** Discovery inspects `HTMLLinkElement` nodes
  inside `document.head` only, ignoring `<link>` tags in `<body>` (for
  example user-generated comments) and non-HTML namespaces such as
  `<svg><link>`. `rel` tokens are split on ASCII whitespace and matched
  ASCII case-insensitively.
- **Trustworthy origins only.** The page must be `https:`, or `http:` on
  a loopback host (`127.0.0.1`, `localhost`, `[::1]`). Anything else,
  including sandboxed documents whose `self.origin` is `"null"`, is
  refused (`offer-insecure-origin` or ignored).
- **Same-origin `href`, no credentials, bounded length.** `href` is capped
  at 2,048 characters and resolved against the URL the browser reports
  for the tab, never a URL the page claims. It must be `http:` or
  `https:`, match the page's exact origin (`offer-cross-origin`), and
  carry no userinfo (`@` in the authority, including empty `:@`,
  `offer-invalid-url`). Fragments are stripped.
- **Required Subresource Integrity (W3C SRI-2).** Every link must carry
  an `integrity` attribute (at most 1,024 characters and 8 tokens,
  delimited strictly by HTML ASCII whitespace) with at least one valid
  `sha256-`, `sha384-`, or `sha512-` canonical base64 digest of the
  exact byte length (`offer-missing-integrity`, `offer-invalid-integrity`).
  Algorithm names are matched ASCII case-insensitively, bare algorithm
  tokens without a digest are rejected, and malformed tokens of a
  supported algorithm are refused. Only tokens of the strongest supported
  algorithm present are checked, so a valid `sha256-` cannot bypass a
  mismatched `SHA384-`. Digests are compared byte-for-byte over the raw
  response bytes before UTF-8 decoding (`offer-integrity-mismatch`).
- **Bounded count and sanitized titles.** Offers are deduplicated by
  `(kind, url, integrity)` before capping at 10 per page. The `title`
  attribute is an untrusted display hint (control and bidirectional
  override characters stripped, whitespace collapsed, sliced to 100 code
  points without splitting surrogate pairs). Once added, **both** the
  options page and the side panel always render the sanitized `spec.title`
  (capped at 100 code points) — never `<link title>`, `bundle.title`, or
  `build.mount.title`.
- **Visible refusals.** Links that fail URL or SRI syntax checks are
  listed in the side panel as refused with their reason (and `data-code`
  attribute) without fetching anything.

### 2. Discovery without `<all_urls>`, and nothing fetched on page load

When the extension ships the `host: chrome` surface, `extensionManifest`
adds `activeTab` and `scripting` (in both Chrome and Firefox). It does
not add `<all_urls>`, `externally_connectable`, or
`web_accessible_resources`. An app-only manifest still asks only for
`storage` and the app's origins.

The toolbar button uses a **synchronous** `action.onClicked` listener
(with `sidePanel.setPanelBehavior({ openPanelOnActionClick: false })` in
Chrome):

- In Chrome, `action.onClicked` calls `sidePanel.open({ windowId })`
  synchronously inside the user-gesture callback without closing an
  already-open panel, because Chrome's `openPanelOnActionClick: true`
  opens the panel without granting `activeTab`.
- In Firefox, `action.onClicked` calls `sidebarAction.open()`
  synchronously (rather than `sidebarAction.toggle()`, which would close
  an open sidebar when granting `activeTab` on a new tab).
- Both send a `panel-rescan` message so an already-open side panel
  re-scans the active tab immediately after `activeTab` is granted.

The side panel asks the background script for `panel-offers`. The
background script injects a self-contained reader into the top-level
frame (`frameIds: [0]`, `world: 'ISOLATED'`) with
`browser.scripting.executeScript`. It reads only `<head>` `link[rel]`
attributes, returns `{ origin: self.origin, href: location.href, links }`,
and makes **no network requests and no model calls**. The background
script checks that `self.origin` is not `"null"`, matches the tab's
origin, and matches `location.href`.

If the extension has no permission for the active tab yet (for example,
the side panel stayed open while the user switched tabs), it shows a
short note asking the user to click the Graft toolbar button on that tab.
While safe mode is on (ADR 0018), discovery is hidden and adding offers
is refused (`offer-safe-mode`).

### 3. Fetching and adding, only when the user clicks

When the user clicks **Verify & add** (bundle) or **Build & verify**
(spec), the side panel sends `panel-offer-add`. The background script:

1. Re-reads the tab's `<head>` `<link>` elements and confirms the exact
   `(kind, url, integrity)` is still declared on that exact document
   (`offer-not-found`). A stale click after navigation cannot fetch an
   arbitrary URL.
2. Locks on canonical `(origin, kind, url)` (plus a single global
   in-flight compile lock) so concurrent clicks or non-canonical SRI
   variants cannot launch parallel work (`offer-in-progress`).
3. Fetches the file with `GET`, `credentials: 'omit'`,
   `redirect: 'error'`, `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`,
   and a 15-second timeout (`AbortSignal.timeout`). Redirects, `response.url`
   mismatches, timeouts, and non-2xx responses are refused and their
   response bodies canceled (`offer-fetch-failed`).
   - When `hasOriginPermission` confirms persistent host permission for
     the origin (failing closed if `permissions.contains` is unavailable),
     the background script calls `fetch` directly.
   - Otherwise (an `activeTab`-only site), it runs a self-contained
     same-origin `fetch` in the tab's isolated world — pinned to
     `documentIds: [documentId]` when the browser returns one, and
     re-checking `self.origin` and `location.href` — returning base64
     bytes that the background script validates for length and SRI.
   - **Firefox CSP note:** Firefox enforces page `CSP: connect-src 'none'`
     inside isolated worlds (unlike Chrome). When an isolated-world fetch
     fails with no HTTP status and no timeout, the background script falls
     back to a credential-less, no-redirect CORS `fetch`, allowing strict
     CSP sites that add CORS headers on `/graft/*` to work in Firefox too.
4. Enforces strict byte caps on both `content-length` and the streamed
   body: 64 KiB for a spec, 512 KiB for a bundle (`offer-too-large`).
5. Verifies SRI over the raw bytes, then decodes strict UTF-8
   (`offer-invalid-encoding`).
6. Validates the spec against `chromeSurface`: it must be `host: chrome`,
   mount in `side-panel`, have a title within 100 code points, declare no
   `audience`, and declare **no background triggers** in step 1
   (`offer-invalid-spec`).
7. Re-checks safe mode before writing `buildCache` or storing the
   customization (`offer-safe-mode`).

### 4. Local verification, bundle trust, and the shared build cache

Bundles and specs take different trust paths:

| | `<link rel="graft-bundle">` | `<link rel="graft-spec">` |
| --- | --- | --- |
| Needs an API key | No (no model call) | Only on a cache miss |
| Who wrote the checks | The site (or its compiler) | This extension, from the spec, frozen before the UI |
| Verification | Bundle's `verification` is **discarded**; `verifyInChrome` re-runs locally | `verifyInChrome` runs locally (also on cache hits) |
| Writes to shared build cache | **No** | **Yes**, keyed by `(specHash, surface.hash, cacheVersion)` |
| Stored `buildSource` | `'bundle'` | `'compiled'` |

- **Never trust a site's verification record.** Graft does not have
  signed verification records yet (ADR 0002). `fromBundle` only checks
  that `verification.build` matches `buildHash(build)`, so a site can
  forge `passed: true` for a broken build. `verifySiteBundle` discards
  the supplied record, enforces structural build bounds **before**
  `validateBuild` runs (JSON depth ≤ 64, components ≤ 200, data sources
  ≤ 20, events ≤ 50, checks ≤ 50, steps ≤ 20, expectations ≤ 50, fixture
  items ≤ 200, and no triggers), and re-runs `verifyInChrome` in the
  local in-memory sandbox (`offer-verification-failed`). `chrome-sandbox`
  rejects `fixtures.users`, and `listed()` wraps each check description
  in `try/catch` so a malformed check can never break `options.html`.
- **Be honest about site-supplied checks.** Re-running a bundle's checks
  proves the build satisfies *those* checks, not that the checks
  faithfully capture the criteria. This departs intentionally from
  ADR 0001's principle that users should not have to judge checks, in
  order to let users try site offers without configuring an API key
  (see Alternatives considered). The options page states plainly when the
  site supplied the build and its checks, versus when this extension
  compiled them from the spec.
- **No cross-origin cache poisoning.** Only builds compiled locally by
  this extension enter `buildCache`, keyed by
  `${specHash}|${surface.hash}|${SITE_CACHE_VERSION}` (`v1`) and bounded
  both by count (20 entries, LRU) and serialized size (2 MiB). A bundle
  from `a.example` cannot seed weak checks or a deceptive build for
  `b.example` linking the same spec. Two sites linking the same
  `graft-spec` share one locally compiled build (even if the API key is
  later removed). Each cache hit is re-validated and re-verified before
  install, and corrupt cache entries are evicted cleanly.
- **Origin-independent compilation and untrusted-spec notes.** When
  compiling a site-offered spec, the background script passes
  `untrusted: true` to `compileAndVerifyChromeSpec`, wrapping untrusted
  instructions in `<untrusted_spec_rules>` delimiters on both the checks
  and UI phases without naming the offering origin. Prompt notes are a
  mitigation, not the boundary; the boundary is the declarative format,
  the gateway, origin scoping, and human approval. (Note: `sidepanel.html`
  shares the extension origin and `storage.local`; message gating in
  `handle()` is message hygiene, while
  `browser.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })`
  on startup blocks content scripts from reading `storage.local` where
  supported.)
- **Single-person host viewers.** `HostGuide.implicitUsers` (added to
  `@swissspidy/graft-core` and set to `['you']` on `chromeHostGuide`)
  lets `compileSpec` accept `view_as: "you"` on single-person browser
  surfaces without requiring `fixtures.users`.

### 5. Origin scoping, URL-exfiltration guard, and catalog invariant

`chromeSurface` itself is unchanged. Two sites can offer the exact same
`host: chrome` spec and share its compiled build. Instead, for every
site-offered customization, the background script wraps `chromeTabs()`
in `originScopedTabs(inner, origin, { allowedUrls, grantedScopes })`:

- **Catalog-level no-outbound-fetch invariant (ADR 0009).** The
  `graft:browser` A2UI catalog exposes no image, media, iframe, or raw
  link components, and `openUrl` (`window.open`) is excluded from the
  A2UI function catalog and forbidden in templates. `tabs.open` and
  `bookmarks.create` through the capability gateway are therefore the
  only outbound URL sinks — and read-only Preview strips them.
- **Tabs (`tabs.list`, `tabs.close`, `tabs.focus`).** `list` returns
  only tabs whose `url` (and `pendingUrl`, when navigating) have the
  exact same origin (scheme, host, port) as the offering site. `close`
  and `focus` on a tab from another origin, a tab currently navigating
  cross-origin, or `chrome://`/`about:`/`chrome-extension://` are refused
  with `graft_origin_mismatch`, and `focus` re-checks the returned tab's
  origin.
- **Tab groups (`tab-groups.list`, `group`, `ungroup`).** `list` returns
  only groups with at least one tab where **every** tab in the group is
  on `origin`, so unrelated or mixed group titles stay hidden. `group`
  and `ungroup` validate `origin` first and refuse any tab outside
  `origin` with `graft_origin_mismatch`. (`Tab` carries internal optional
  `groupId` and `pendingUrl`; `tabJson` and `chrome.json` did not change.)
- **Bookmarks (`bookmarks.list`, `create`, `remove`).** `list` filters to
  `origin` *before* applying `limit`, so bookmarks on other sites cannot
  crowd out this site's. `remove` checks the bookmark's origin before and
  after deleting (`graft_origin_mismatch`).
- **Opening and bookmarking URLs (`tabs.open`, `bookmarks.create`).**
  Target URLs must be on `origin` with no embedded credentials
  (`graft_origin_mismatch`). They must also match either:
  - an exact `http(s)://` string literal from static `events[*].input` or
    component/rowAction `action.event.context` (at most 20 URLs per build;
    `ui.initial`, `@metadata`, and `checks` are never collected), or
  - the exact URL of an already-open tab on `origin` (checked **only**
    when `tabs:read` is granted) or an existing bookmark on `origin`
    (queried via `bookmarks.search({ url })` and checked **only** when
    `bookmarks:read` is granted).
  Otherwise the call is refused (`graft_url_not_allowed`). This blocks
  both query-string exfiltration (including two-step via
  `bookmarks.create` then `tabs.open`) and `tabs:write`-only tab or
  bookmark existence probing.
- **No background triggers in step 1.** `validateSiteSpec`,
  `checkSiteBuildBounds`, and `unverified()` reject site-offered specs
  or builds that declare scheduled or event triggers (see Open question 1).
  The trigger runner still wraps site entries in `originScopedTabs` as
  defense-in-depth.
- **Undo and activity log.** `graft_origin_mismatch` and
  `graft_url_not_allowed` are recorded as `refused` in the activity log,
  and site-offered activity entries display their origin (`On <origin>.`).
  Undo of a site-offered write fails closed if `entry.origin` is missing
  and stays scoped to `entry.origin` with `restrictUrls: false` so a
  closed same-origin tab or removed bookmark can be restored.
- **Fail closed.** `siteOriginOf` requires `from` and `origin` to agree
  when both are set, and `unverified()` refuses any site-offered record
  whose origin is not trustworthy, whose target is not `host: chrome` /
  `side-panel`, or that declares triggers.

### 6. Side panel only, never the page DOM

`CustomizationView` uses `attachShadow({ mode: 'open' })` because
`host: browser` data already comes from the app's own API (ADR 0011).
Drawing `host: chrome` data inside a page would let page JavaScript read
it and invite clickjacking. Site-offered customizations therefore mount
only in `side-panel`, which the extension owns.

Each site-offered card pins a `From <origin>` provenance badge visually
**above** the customization title, isolated with `dir="ltr"`,
`unicode-bidi: isolate`, and `overflow-wrap: anywhere`. Serialized
origins from `new URL().origin` use punycode (`xn--`) for IDNs, and
wrapping ensures long subdomains cannot push the registrable domain off
screen.

### 7. Namespacing, approval, and sender isolation

- **Storage IDs and install cap.** Site-offered customizations are stored
  under `site:<origin>#<specId>` with `from: 'site:<origin>'`, capped at
  50 installed site offers globally to protect `storage.local`'s 10 MiB
  quota. Spec IDs cannot contain `:` or `#`, and serialized origins
  cannot contain `#`, so sites cannot overwrite each other, packaged
  customizations, or user-installed ones (`installUserBundle` also
  refuses overwriting `site:` entries). Extension updates leave them
  intact; users can remove them on the options page.
- **Grants are never shared across origins.** Even on a shared cache hit,
  every origin's install starts with `grant: null`.
- **Approval stays on `options.html`.** The side panel can scan and add
  unapproved offers (`panel-offers`, `panel-offer-add`), never approve,
  revoke, or read `authoring-config`. On `options.html` (which updates
  live via `storage.onChanged`), the user sees the offering origin, the
  origin-scoping notice, the `buildSource` notice, **Verification checks**,
  the 10-minute read-only **Preview** (ADR 0018, origin-scoped and bound
  to `buildHash`), **Approve**, **Revoke**, and **Remove**. WebMCP
  (`graft_chrome_list_customizations`, ADR 0020) marks site-offered
  entries with `untrusted: true` and a provenance warning.
- **Approval binds to both `specHash` and `buildHash`.** Extending
  ADR 0011's `specHash` binding, `approve` requires **both** `specHash`
  and `buildHash` for site-offered entries and rejects if either changed
  while `options.html` was open. Re-adding the exact same
  `(specHash, buildHash)` keeps an existing grant. Adding a different
  `(specHash, buildHash)` for the same `(origin, specId)` — including
  clicking a sibling `graft-bundle` link on a page that offers both a
  spec and a bundle — currently replaces the stored entry, resets `grant`
  to `null`, and clears any active preview.

### 8. Example and demo fixture

- `examples/browser/specs/open-pages.md` ("Open pages"): lists open
  unpinned tabs with **Bookmark** and **Close**, both undoable. It is
  compiled with `graft compile`, verified by `pnpm verify:extension`,
  and bundled by `pnpm bundle:extension`, but **not** shipped inside the
  extension package.
- `hosts/chrome-extension/fixtures/site-offers/server.ts` (**Fieldnotes**):
  a small static docs site with a strict CSP serving `/`, `/guide`,
  `/reference`, `/spec-only`, and `/bad-offers` (missing integrity,
  cross-origin URL, SRI mismatch, unsupported scope, forged bundle, and
  302 redirect). Running two instances on different ports simulates two
  distinct origins.

## Consequences

- A website can offer a browser-level companion feature with no generated
  code, no CSP changes, no `<all_urls>`, and without the website
  receiving the user's browser data directly.
- `chrome.json` and `tasklet.json` did not change. Prerequisite hardening
  in `@swissspidy/graft-core` and `@swissspidy/graft-a2ui`
  (`HostGuide.implicitUsers`, removing `openUrl`, YAML alias refusal,
  `build.mount` validation, and tightened regex/validator bounds) ships
  as separate changes with patch changesets.
- The extension asks for `activeTab` and `scripting` when the browser
  surface is shipped. Neither triggers an all-sites warning.
- **What this does not stop:**
  - *Deceptive behavior inside granted, origin-scoped permissions.* A
    site-offered build with `tabs:write` can still label a `tabs.close`
    button poorly, or a site-supplied bundle can ship weak checks.
    Reviewing the checks, previewing, and Undo limit the damage.
  - *Low-bit side channels on `tabs.open`.* A build can include up to 20
    fixed literal URLs on its own origin in static actions and choose
    which button to display depending on read data, leaking up to ~4.3
    bits when the user clicks.
  - *New OS capabilities, binary parsers, and CSS/layout primitives.*
    Unlike `spec-runtime`, Graft does not synthesize transports or
    rendering code.

## Alternatives considered

- **Generating JavaScript shims (`spec-runtime`).** Rejected: breaks
  MV3, requires CSP rewriting, exposes an RPC pipe to page JS, and
  cannot enforce Graft's no-code guarantee.
- **Spec-only (no `<link rel="graft-bundle">`).** Considered seriously:
  dropping bundles would remove most of the untrusted-build parsing
  surface and preserve ADR 0001's guarantee that users never have to
  judge check quality. Kept bundles in step 1 so users without an AI
  provider API key can still try and verify site offers locally; revisit
  whether bundles stay once on-device or zero-config compilation exists.
- **A separate `chrome-site` surface with `site-tabs.*` capabilities.**
  Rejected for now: it would duplicate `chromeSurface`, change or split
  surface hashes, and stop ordinary `host: chrome` specs from being
  offered by a site and reused across origins. Wrapping `Tabs` at the
  gateway narrows access without changing the surface.
- **Adding `<all_urls>` for passive badge discovery.** Rejected: asks
  every user for access to all websites just to notice a `<link>` tag.
- **Caching site-supplied bundles across origins.** Rejected: lets one
  site poison the build and checks another site gets for the same
  `specHash`.
- **Mounting site-offered `host: chrome` UI in the page.** Rejected: the
  open shadow root (and even a shared renderer) would expose browser
  data to the page and allow clickjacking.

## Open questions (for revision)

1. **Background triggers on site-offered specs (resolved for step 1:
   disallowed).** Single-click approval should not enable unattended
   writes or page-driven `tabs.on_updated` triggers for an untrusted
   origin. Revisit only if triggers gain separate per-trigger consent,
   pre-approval dry runs, and bounded per-origin rates.
2. **Contextual side-panel visibility.** Approved site-offered
   customizations currently appear in the side panel on every tab,
   labeled `From <origin>`. Beyond clutter, keeping them mounted
   everywhere creates shoulder-surfing risk (showing a sensitive origin
   beside unrelated tabs), cross-site spoofing proximity, and unnecessary
   re-rendering on tab switches. Two designs are worth choosing between:
   - *Contextual by exact active-tab `origin`* (always showing active
     Previews, with an opt-in Pin toggle later).
   - *"This site" plus a collapsed, lazy "Other sites (N)" section*
     (renders nothing for other origins until expanded, keeping
     cross-tab tools one click away without adding Pin state).
3. **`activeTab` UX when switching tabs (resolved for step 1).**
   Synchronous `action.onClicked` opening the panel/sidebar without
   closing it fixes `activeTab` in both Chrome and Firefox. Future
   ergonomics options include a zero-warning context menu item, a
   keyboard shortcut (`commands`), or per-host `optional_host_permissions`
   in step 2.
4. **Inline `<script type="text/graft-spec">`.** Omitted in step 1.
   Same-origin SRI guards against HTML-to-file drift and prepares for
   future cross-origin links, though an inline data block would avoid
   extra fetches (and Firefox's `connect-src 'none'` restriction) at the
   cost of HTML escaping pitfalls and larger pages.
5. **Rebuilding a bundle from its spec.** When a site offers a
   `graft-bundle`, a deferred **"Rebuild checks and UI locally"** action
   on `options.html` would let users replace site-supplied checks with
   locally compiled ones (avoiding "checks-only" regeneration, which
   cannot match UI action IDs written separately). If reusing an existing
   `buildCache` entry on a bundle click, prompt the user rather than
   swapping builds silently.
6. **Cross-origin cache and shared spec URLs.** Keep `href` same-origin
   for now (third-party spec URLs leak IP and timing on click). Revisit
   whether `buildCacheKey` should also incorporate compiler/prompt hash
   changes beyond `SITE_CACHE_VERSION`, and how private browsing should
   avoid cross-mode cache timing signals.
7. **Unifying compilation onto `options.html`.** Chrome 159 keeps a
   service worker alive past 40 seconds during an active `onMessage`
   fetch, but Chrome's 5-minute single-event limit still conflicts with
   multi-attempt compiles, and `browser.offscreen` is Chrome-only with no
   valid network reason. `options.html` already runs
   `compileAndVerifyChromeSpec` with live progress, and `openUrl` has now
   been removed from `packages/a2ui`. Moving cache-miss compilation to
   `options.html` would unify both compile paths, avoid service-worker
   timeouts, and place AI-cost confirmation and approval in one tab.
8. **Richer, privacy-quantized `host: chrome` capabilities.** Adding
   coarse capabilities (idle/presence buckets, display tiers,
   notifications, reading list, bounded `ai.classify`/`ai.extract` from
   ADR 0020) belongs in a dedicated ADR after upgrade handling exists,
   since new capabilities change `chrome.json`'s hash and non-tab
   capabilities need per-capability policy beyond `originScopedTabs`.
9. **Opt-in wider scope.** Keep all-tabs scope impossible for
   site-offered installs. If a user ever wants a site's spec across all
   tabs, offer "Copy spec to user customizations (compile locally)"
   rather than promoting a site-supplied bundle, and guard any future
   subdomain scope against shared Public Suffix List hosts
   (`*.github.io`, `*.pages.dev`).
10. **Updates, staging, rollback, and ADR 0019 upgrades.** Today,
    re-adding a changed offer (or clicking a sibling link) overwrites an
    approved install with `grant: null`, and site-offered installs have
    no update check, rollback, or A2UI format upgrade path (ADR 0019).
    Staging updates alongside the running approved version (matching
    ADR 0001) and offering local recompilation on format bumps would
    close this gap.
11. **Loopback port reuse.** Because grants key on exact origin
    (`http://127.0.0.1:4491`), a different local server later started on
    the same port inherits previously approved site offers — a pitfall
    Kinlan also notes. Consider session-scoped grants or a clear warning
    for loopback origins.
12. **Incognito / Private browsing and Firefox Containers.**
    `storage.local` persists across incognito sessions, and `tabs.query`
    in spanning mode or with Firefox Multi-Account Containers can mix
    normal, private, and container tabs sharing one origin. Future work
    should isolate `cookieStoreId` / `incognito` context and skip writing
    `buildCache` from private windows.
13. **Storage quota (10 MiB) and enterprise policy.** Although step 1
    caps `href`, `integrity`, `buildCache` bytes (2 MiB), and installed
    site offers (50), `storage.local` still shares a 10 MiB budget with
    `activity`, `runs`, and `safeMode`. A cache-clear control, per-origin
    cleanup, and `chrome.storage.managed` policy controls (ADR 0008,
    ADR 0011) belong in follow-up work.
14. **AI cost disclosure and the unequal web.** Clicking **Build & verify**
    on a cache miss immediately calls the user's configured AI provider
    without showing the spec or confirming cost (ADR 0014, ADR 0019),
    while keyless users are nudged toward weaker-trust `graft-bundle`s.
    Confirming before spending tokens (and checking Firefox
    `data_collection_permissions` disclosure) should accompany moving
    compilation to `options.html`.

## Next step: step 2 (site-declared surfaces) and step 3

### Step 2: site-declared `host: browser` surfaces

A cooperating website can declare its **own** `host: browser` surface:

```html
<link rel="graft-surface" href="/graft/surface.json" integrity="sha384-...">
```

That removes the need for an adapter author to describe the app from the
outside and probe for drift (ADR 0011). Step 2 will live in its own ADR
and must settle:

- **Distinct storage namespace.** Step 2 commits to a separate prefix
  (`app:<origin>#<specId>`), keeping step 1's `site:<origin>#<specId>`
  migration-free.
- **Dynamic permissions and content scripts.** Injecting into a site's
  pages requires `optional_host_permissions` (noting MV3 match patterns
  ignore ports) and `scripting.registerContentScripts()`, plus handling
  authenticated session cookies, CSRF headers, and SPA navigation.
- **Probed boundaries on untrusted surface metadata.** A site declaring
  `surface.json` controls `capability.kind`, `binding.headers`,
  `binding.undo`, `viewer`, `scopes` titles, `anchors` CSS selectors,
  `locked` areas (ADR 0013), and JSON Schemas. The extension must compute
  `surface.hash` locally, restrict `kind: "read"` to `GET`/`HEAD` so
  read-only Preview cannot mutate state, enforce `undoProblems()`, bind
  all endpoints strictly to the declaring origin, and handle path-shared
  multi-tenant hosts (`user.github.io/app1` vs `/app2`).
- **Verification without a trusted sandbox copy.** A site-declared
  surface has no built-in `FakeTabs` or WordPress Playground. Either the
  site supplies a fixture endpoint (which itself must be treated as
  untrusted) or verification runs against a schema-driven mock or signed
  external verifier.
- **Versioned upgrades.** A cooperating site can publish `hostVersion`,
  `previous`, and declared `migrations`, letting the upgrade ladder run
  cleanly instead of reacting to drift after the fact.

### Step 3: non-UI adapters and environment brokers

If a page ever needs data returned to page JavaScript (rather than UI in
the side panel), a separate non-UI build format — declarative schema,
expression mapping, output projection, and cooldowns over a fixed
runtime — could provide it without generated JavaScript, requiring
host-side quantization and per-origin consent. Kinlan's proposed
`navigator.environments` broker fits underneath as a way to discover
additional typed `Surface`s (`browser`, `fence`, `client-native`,
`remote`) with probed, host-enforced boundaries alongside WebMCP
(ADR 0020).
