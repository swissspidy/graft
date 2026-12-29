# Graft for web apps, through a browser extension

A prototype host for customizing web apps you do not control: SaaS tools
with no plugin API. A Manifest V3 extension draws verified A2UI builds
into the app's own pages, and a gateway in its service worker makes
every call to the app's API with your session, only as far as you
approved. The same extension also customizes the browser itself: a
second surface whose capabilities cover your tabs, tab groups,
bookmarks, quantized presence (`idle.state`), notifications, reading list,
privacy-quantized history search, isolated per-customization storage,
user-activated active-page context, and bounded user AI (`ai.classify`,
`ai.extract`, `ai.summarize`), and whose slot is the extension's side panel.
Higher-sensitivity browser APIs (`idle`, `notifications`, `readingList`,
`history`) live behind MV3 `optional_permissions` requested on approval rather
than at install time. Everything
customizations change is in an activity log, with Undo where the change
can be put back, and customizations can run on their own on a schedule or
on tab events. Websites can also offer `host: chrome` customizations for
the side panel with SRI-pinned `<link rel="graft-spec">` and
`<link rel="graft-bundle">` tags; the extension verifies them locally,
scopes them to the offering origin, and waits for your approval. The
design and its limits are in
[ADR 0011](../../docs/adr/0011-browser-extension-host.md),
[ADR 0017](../../docs/adr/0017-browser-activity-undo-and-triggers.md),
[ADR 0018](../../docs/adr/0018-preview-and-safe-mode-in-the-extension.md),
[ADR 0021](../../docs/adr/0021-site-offered-customizations.md),
[ADR 0023](../../docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md),
[ADR 0024](../../docs/adr/0024-site-declared-app-surfaces.md),
[ADR 0026](../../docs/adr/0026-page-consumable-declarative-bridge-builds.md),
and [ADR 0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md).
Websites can also offer `page-bridge` (`graft-bridge/1.0`) bundles that expose
redacted, gateway-enforced methods to the offering origin on `navigator.graft`
over a browser-owned `MessagePort` with zero generated JavaScript, and the
extension supports typed execution environments (`Surface.environment`, Ed25519
key-pinned identity, `sandbox-probe/1` boundary reports, and
`navigator.environments`).

The target app here is **Tasklet** (`fixtures/tasklet`), a small task
tracker standing in for a third-party app: pages with ARIA landmarks, a
JSON API behind a session cookie, a CSRF header on writes, roles, a
strict CSP, and three versions that change the way real apps do. Tests
never touch a real site.

## Try it

Download a nightly build from GitHub Pages (rebuilt on every push to
`main`):

- **Chrome:** [`graft-chrome-extension.zip`](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip)
  (metadata in [`latest.json`](https://swissspidy.github.io/graft/chrome-extension/latest.json))
- **Firefox (140+, unsigned):** [`graft-firefox-extension.xpi`](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi)
  (updates via [`updates.json`](https://swissspidy.github.io/graft/firefox-extension/updates.json);
  metadata in [`latest.json`](https://swissspidy.github.io/graft/firefox-extension/latest.json))

Or build from source, and start the local Tasklet fixture app:

```sh
pnpm install
pnpm build:extension           # the unpacked Chrome extension in hosts/chrome-extension/adapter/dist/extension
pnpm build:extension:firefox   # the unpacked Firefox extension in hosts/chrome-extension/adapter/dist/firefox-extension
pnpm serve:extension           # Tasklet on http://127.0.0.1:4490 (--version 2 or 3 for a changed app)
```

1. In Chrome, open `chrome://extensions`, turn on Developer mode, click
   **Load unpacked**, and pick the unzipped nightly folder or
   `hosts/chrome-extension/adapter/dist/extension`.
   In Firefox (140+), open `about:debugging#/runtime/this-firefox`, click
   **Load Temporary Add-on…**, and pick the nightly `.xpi` or
   `hosts/chrome-extension/adapter/dist/firefox-extension/manifest.json`
   (or install the nightly `.xpi` in Firefox Developer Edition / Nightly
   with `xpinstall.signatures.required` set to `false` to keep it across
   restarts and receive updates).
2. Open the extension's options: **My open tasks** waits for approval,
   with what it may do and the checks it passed. **Preview** shows it
   in Tasklet with your data for ten minutes, without its buttons.
   Approve it.
3. Sign in to Tasklet at http://127.0.0.1:4490/login?as=ada (a member;
   `grace` is a guest, `lin` the owner). The project's sidebar now shows
   Ada's open tasks, the overdue one marked, with **Done** buttons.
4. Mark a task **Done**, then find it under **Activity** on the options
   page: **Undo** opens it again in Tasklet.
5. Approve **Stale tabs** too and click the extension's toolbar button:
   the side panel (sidebar in Firefox) lists tabs you have not used for
   more than a week. Under **Runs on its own**, try a dry run, pause it,
   or run it now. Whatever it closes can be opened again from **Activity**.
6. **Turn on safe mode** at the top of the options page: nothing is
   shown or run until you turn it off, and the options page still works.

Restart Tasklet with `--version 2`: the sidebar's test id is renamed, and
the customization is still there, found by its landmark. With
`--version 3` the API renames a field and the customization says its data
no longer matches, rather than showing anything wrong.

### Try all four runtime demos (showcase)

To run all four runtime demos at once behind a single local landing page, start
the showcase hub after building and loading the extension:

```sh
pnpm demo:runtime
# Default hub: http://127.0.0.1:4492 (--port, --host, or PORT supported)
```

The hub launches each demo on its own ephemeral `127.0.0.1` port so approvals,
storage, and capability grants stay isolated by origin. You can also launch any
demo (or Tasklet) on its own using its standalone default port:

| Demo | Showcase route | Standalone command / default port | ADR |
| --- | --- | --- | --- |
| Tasklet (not in hub) | — | `pnpm serve:extension` (`4490`) | [0011](../../docs/adr/0011-browser-extension-host.md) |
| Fieldnotes | `/digest` | `fixtures/site-offers/server.ts` (`4491`) | [0021](../../docs/adr/0021-site-offered-customizations.md), [0023](../../docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md) |
| IssueDesk | `/` | `fixtures/site-surface/server.ts` (`4493`) | [0024](../../docs/adr/0024-site-declared-app-surfaces.md) |
| FocusNote | `/` | `fixtures/page-bridge/server.ts` (`4494`) | [0026](../../docs/adr/0026-page-consumable-declarative-bridge-builds.md) |
| Environment Workbench | `/` | `fixtures/environments/server.ts` (`4495`) | [0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md) |

### Try site-offered customizations

Start **Fieldnotes**, a small static docs site that offers **Open pages**
(`examples/browser/specs/open-pages.md`) via `<link rel="graft-bundle">`
and `<link rel="graft-spec">` with `sha384-` integrity digests:

```sh
pnpm exec tsx hosts/chrome-extension/fixtures/site-offers/server.ts
# Optional second origin to see origin scoping and separate approvals:
pnpm exec tsx hosts/chrome-extension/fixtures/site-offers/server.ts --port 4492 --name Almanac
```

Open http://localhost:4491 (which exercises `activeTab` without
persistent host permission; http://127.0.0.1:4491 also works via the
fixture Tasklet host permission) and click the Graft toolbar button to
open the side panel. Nothing is fetched or compiled until you click
**Verify & add** (re-verifies the pre-built bundle in the local sandbox)
or **Build & verify** (reuses a cached locally compiled build or opens
the options page to review the spec and confirm AI compilation cost
before compiling). Review, preview, and approve it on the options page:
approvals for localhost / loopback origins default to session-only
(cleared on browser restart unless you opt in), and approved site offers
show in the side panel for their matching origin (with other origins
kept inside a collapsed, lazy **Other sites** section). On the options
page you can also rebuild a site bundle's checks and UI locally, copy a
site spec to user customizations, check for and stage updates without
disrupting the active version, roll back one step, or clear the build
cache. Visit http://localhost:4491/bad-offers to see missing integrity,
cross-origin links, SRI mismatches, unsupported scopes, forged bundles,
and redirects refused. (Note: Firefox enforces page
`CSP: connect-src 'none'` inside isolated worlds, so strict-CSP sites
that want Firefox `activeTab` support without host permissions can serve
CORS headers on `/graft/*`.)

### Try quantized capabilities and bounded AI (Fieldnotes `/digest`)

With Fieldnotes running (either via `pnpm demo:runtime` or standalone on port
`4491`), open `/digest` (for example `http://127.0.0.1:4491/digest`) to try the
**Adaptive Reading Digest** (`examples/browser/specs/reading-digest.md`,
[ADR 0023](../../docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md)).
It exercises privacy-quantized `host: chrome` capabilities (`idle.state`,
reading list, history search, user-activated `page.context`), capability guards,
and bounded user AI (`ai.summarize`, `ai.classify`) against your configured
provider without reading page inputs such as password fields.

### Try site-declared app surfaces (IssueDesk)

Start **IssueDesk**, a cooperating issue tracker that is NOT packaged inside the
extension. It declares its own `host: browser` surface via
`<link rel="graft-surface">` and offers a bundle and spec pinned with `sha384-`
integrity digests:

```sh
pnpm exec tsx hosts/chrome-extension/fixtures/site-surface/server.ts
# Or bind to localhost to exercise optional host permission approval on the options page:
pnpm exec tsx hosts/chrome-extension/fixtures/site-surface/server.ts --host localhost
```

Open http://127.0.0.1:4493 (or http://localhost:4493 when started with
`--host localhost`), click the Graft toolbar button, click **Enable surface**,
then click **Verify & add** on **Open issue triage**. Approve it on the options page: the customization mounts in IssueDesk's sidebar, closes
issues with your session cookie (`alice`, maintainer), records undoable
activity, hides the **Close** button for `/login?as=bob` (viewer), remounts
across SPA board navigation (`/boards/core` ↔ `/boards/ops`), and migrates
offline via `ContractSandbox` when IssueDesk upgrades from `v1` to `v2`. Visit
http://127.0.0.1:4493/bad-surfaces to see all hostile surface refusals, and
http://127.0.0.1:4493/app1 vs `/app2` for `basePath` isolation.

### Try page-consumable capabilities (FocusNote)

Start **FocusNote**, a strict-CSP (`script-src 'self'`) note workspace that
offers a `page-bridge` (`graft-bridge/1.0`, namespace `focusNote`) bundle and
spec pinned with `sha384-` integrity digests:

```sh
pnpm exec tsx hosts/chrome-extension/fixtures/page-bridge/server.ts
# Default: http://127.0.0.1:4494 (--port and --host supported)
```

Open http://127.0.0.1:4494, click the Graft toolbar button, click **Verify &
add**, and approve **FocusNote bridge** on the options page. FocusNote can then
call `navigator.graft.connect('focusNote')` over a browser-owned `MessagePort`
to read quantized `presence` (without raw tab URLs), run user-activated
`classifyNote` and `summarizeNote` against your configured AI provider, and
exercise the **Bypass Lab** (cooldown spam, raw URL / undeclared capability
probe, prototype-key probe, `/iframe-probe` subframe isolation, and live
post-revocation / Safe Mode replay against held handles).

### Try typed environments (Environment Workbench)

Start **Environment Workbench**, a strict-CSP app that offers a `page-bridge`
bundle (namespace `workbench`) and exposes local test execution environments
for [ADR 0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md):

```sh
pnpm exec tsx hosts/chrome-extension/fixtures/environments/server.ts
# Default: http://127.0.0.1:4495 (--port and --host supported)
```

Open http://127.0.0.1:4495, click the Graft toolbar button, click **Verify &
add**, and approve **Environment Workbench bridge** on the options page. On
`options.html`, you can inspect the built-in static `fence` worker and pair the
Ed25519 key-pinned `/env/pinned/` environment. Back on the workbench page, use
`navigator.environments` and the **6-Vector Falsification Lab** to test
key-swap detection, lying sandbox probes, timeout aborts, oversized chunked
streams, concurrency caps, and revocation replay.

## Layout

| Path | What |
| --- | --- |
| `fixtures/tasklet/server.ts` | The target app, and the fixture protocol (`/__fixture/*`) that makes a copy of it a sandbox |
| `fixtures/site-offers/server.ts` | Fieldnotes: a small docs site offering `open-pages` via `<link rel="graft-spec">` and `<link rel="graft-bundle">`, `reading-digest` at `/digest`, plus `/spec-only` and `/bad-offers` |
| `fixtures/site-surface/server.ts` | IssueDesk: a cooperating issue tracker declaring its own `host: browser` surface via `<link rel="graft-surface">` (`v1`/`v2` migrations, SPA navigation, `/bad-surfaces`, and multi-tenant `/app1` vs `/app2`) |
| `fixtures/page-bridge/server.ts` | FocusNote: a strict-CSP app offering a `graft-bridge/1.0` `page-bridge` bundle (`presence`, `classifyNote`, `summarizeNote`), Bypass Lab, and `/iframe-probe` ([ADR 0026](../../docs/adr/0026-page-consumable-declarative-bridge-builds.md)) |
| `fixtures/environments/server.ts` | Environment Workbench: Ed25519 key-pinned test environments, `workbench` bridge offer, and the 6-Vector Falsification Lab ([ADR 0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md)) |
| `fixtures/showcase/server.ts` | Unified showcase hub (`pnpm demo:runtime`) that starts Fieldnotes, IssueDesk, FocusNote, and Environment Workbench on separate ephemeral loopback ports |
| `adapter/src/apps/tasklet.ts` | Tasklet described from the outside: slots as DOM anchors, capabilities as API bindings, scopes as app roles, and where the drift probe looks. A description may also list `locked` areas (a payment form, legal text): an anchor found inside one is broken, never re-anchored there ([ADR 0013](../../docs/adr/0013-operating-and-recovering.md)) |
| `adapter/src/host` | The browser host: surface model, URL patterns, HTTP bindings and output projection, anchor resolution (including mandatory locked areas), the `graft:browser` catalog and view renderer, the gateway |
| `adapter/src/host/offers.ts` | Site-offered customizations: origin checks, SRI verification, bounded credential-less fetching, local bundle re-verification, and the shared build cache ([ADR 0021](../../docs/adr/0021-site-offered-customizations.md)) |
| `adapter/src/host/site-surfaces.ts`, `contract-sandbox.ts` | Site-declared app surface boundary validation (Contract 3), MV3 optional host permission & dynamic script helpers, and browser-safe zero-network `ContractSandbox` ([ADR 0024](../../docs/adr/0024-site-declared-app-surfaces.md)) |
| `adapter/src/host/environments.ts` | Typed environment validation, Ed25519 key-pinning, `sandbox-probe/1`, `voicebox-transport/1`, and runtime ceiling checks ([ADR 0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md)) |
| `adapter/src/host/undo.ts`, `activity.ts`, `runner.ts` | Undo declared next to a write's binding, the activity log, and running triggers through the gateway |
| `adapter/src/browser` | The browser's own surface (`host: chrome`): the side panel and page-bridge slots, privacy-quantized browser capabilities, bounded AI bindings, and `originScopedTabs` for site-offered customizations |
| `adapter/src/extension` | The MV3 background script (service worker in Chrome, event page in Firefox: gateway, guards, isolated KV store, bounded AI runtime, dynamic content scripts, page-bridge gateway, activity, undo, triggers), SPA-aware content script, static `bridge-main.ts` (`navigator.graft`, `navigator.environments`), side panel/sidebar, options page, generated manifest |
| `adapter/src/extension/environments.ts`, `fence-worker.ts`, `fence-offscreen.*` | Extension-side environment registry/pairing, built-in static `fence` worker, and MV3 offscreen host for fenced execution ([ADR 0027](../../docs/adr/0027-typed-environments-and-navigator-environments.md)) |
| `adapter/src/node` | The sandbox, the drift probe, upgrading after drift, and the CLI |
| `adapter/src/node/native-host.ts` | Native Messaging host shim for pairing a `client-native` execution environment |
| `adapter/surfaces/tasklet.json` | The Tasklet surface, fingerprinted against Tasklet 1 |
| `adapter/surfaces/chrome.json` | The browser surface, generated from `src/browser` |
| `e2e` | Playwright with the unpacked extension in Chromium, and the drift tests |

The example customizations are in
[`examples/chrome-extension`](../../examples/chrome-extension) (for
Tasklet) and [`examples/browser`](../../examples/browser) (for the
browser): their specs, builds, and bundles (`my-tasks` and `stale-tabs`
ship inside the extension; `open-pages` and `reading-digest` are offered
by the Fieldnotes fixture site rather than bundled into the extension).

## Commands

```sh
pnpm surface:extension [--check]           # write (or check) surfaces/tasklet.json and surfaces/chrome.json
pnpm drift:extension [--app-version 2] [--url <app>] [--out observed.json] \
  [--spec examples/chrome-extension/specs [--sandbox <copy url>]] examples/chrome-extension/builds/my-tasks.json
pnpm verify:extension                      # the example builds' checks: against a Tasklet copy, and in an in-memory browser
pnpm bundle:extension                      # verify them and write their bundles
pnpm build:extension [--target chrome|firefox] [--surface <file>]... [--bundle <file>]...
pnpm build:extension:firefox               # shorthand for --target firefox
pnpm demo:runtime                          # launch the showcase hub (default :4492) and all 4 runtime demos
pnpm test                                  # all workspace unit tests
pnpm exec vitest run hosts/chrome-extension/adapter/test  # extension adapter unit tests only
pnpm test:e2e:extension                    # build, then Playwright in Chromium
pnpm test:e2e:extension showcase.spec.ts                  # run a single E2E spec
```

`drift` probes the app (a fixture Tasklet unless `--url`), prints which
slots and capabilities drifted, writes the observed surface, and with
`--spec` takes each build up the upgrade ladder, verified in a copy of
the changed app. It exits 1 when the app drifted.

A build made for an earlier version of Graft, which drew customizations
in another A2UI version, or for an older `chrome.json` surface hash, is
not served, previewed or triggered. The options page says so and runs
the upgrade ladder ([ADR 0019](../../docs/adr/0019-ui-format-upgrades.md)):
compatible surface bumps re-verify locally with zero model calls while
keeping your grant, and A2UI format bumps offer cost-confirmed local
recompilation reusing the frozen checks. Every update of the extension
reinstalls its packaged bundles while leaving user-installed and
site-offered customizations in place.

The drift probe, the surface command and the end-to-end tests need
Chromium: Playwright's own (`pnpm exec playwright install chromium`), or
another one with `CHROMIUM=/path/to/chrome`.
