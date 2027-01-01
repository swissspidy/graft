# Graft

**Malleable software—and a capability-gated browser runtime—you can actually trust in production.**

Let people customize WordPress and multi-tenant apps from the inside in plain
English, and let cooperating web apps safely declare surfaces, consume
privacy-quantized browser capabilities and user AI (`navigator.graft`), or
delegate bounded work to verified execution environments
(`navigator.environments`)—all with **zero generated code**, verified before
anyone uses it, and built to survive updates.

[![Try in WordPress Playground](https://img.shields.io/badge/Try%20in%20WordPress%20Playground-3F57E1?style=for-the-badge&logo=WordPress&logoColor=ffffff)](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json)

Nightly builds:
[WordPress plugin](https://swissspidy.github.io/graft/wordpress/graft.zip) ·
[Chrome extension](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) ·
[Firefox extension](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi)
([install notes](#nightly-builds))

---

Every team has small workflows their software doesn't quite fit: a newsroom
wants a one-click review queue for pending posts, a pre-publish checklist in
the block editor, or a morning nudge for drafts stuck in review. Until now, you
had three bad options: live with the friction, wait months for a bespoke plugin,
or vibe-code raw PHP and JavaScript that nobody wants to review and that breaks
on the next update.

Graft solves this with one shared architecture—**readable specs, content-hashed
surfaces, declarative builds, frozen checks, and a capability gateway**—across
two complementary worlds:

- **Malleable apps from the inside (WordPress & EmDash).** Notice a gap on your
  Dashboard, Posts list, or block editor, click **Customize** right there, and
  describe what you want in plain English. Start personal (read-only personal
  customizations activate as soon as checks pass), then fork and propose
  changes to your team with a line diff and highlighted permissions.
- **A declarative browser & web-app runtime (Chrome & Firefox MV3).** Websites
  can offer SRI-pinned side-panel tools, declare their own in-page app surfaces
  via `<link rel="graft-surface">` (verified offline in `ContractSandbox`),
  expose redacted browser capabilities and bounded user AI directly to
  strict-CSP pages over `navigator.graft` (`graft-bridge/1.0`), and delegate
  bounded compute to Ed25519 key-pinned, empirically probed execution
  environments over `navigator.environments`—with zero generated JavaScript,
  zero CSP weakening, and zero `<all_urls>`.
- **Safe enough for production.** Graft never runs arbitrary generated scripts.
  Every customization compiles to declarative data ([A2UI](https://a2ui.org/)
  v1.0 for UI, or `graft-bridge/1.0` for page-consumable capability methods),
  runs behind a capability gateway with explicit guards and human-approved
  permissions, proves itself against frozen checks in a sandbox, and upgrades
  along a structured ladder when the host changes.
- **Open to agents, governed by humans.** External agents can orient themselves
  in one request (`GET /graft/v1/discover` or `graft site discover`) and author
  through MCP and WebMCP, while site-wide activation and elevated permissions
  stay human-only.

## From a sentence to a verified native tool

Suppose an editor wants a dedicated review queue under **Posts**:

1. **Ask in plain English** from the screen you're on:
   *"Show me pending posts with title, author, and submission date, with a
   one-click Approve button for editors only."*
2. **Graft drafts a short, readable spec** (asking clarifying questions when
   anything is ambiguous). You don't have to write it by hand, but keeping it
   plain Markdown makes every customization diffable, hashable, and portable:

   ```markdown
   ---
   graft: 1
   id: review-queue
   host: wordpress
   mount:
     slot: admin.page
     menu: { parent: posts, title: Review queue }
   audience: [editor, contributor]
   permissions:
     - posts:read
     - posts.status:write
   ---

   # Review queue for editors

   Editors see only posts that need review, with title, author and submission
   date, and can approve with one click.

   ## Acceptance criteria

   - Only posts with status "pending" are listed {#pending-only}
   - Columns: title, author, submitted date {#columns}
   - "Approve" sets status to "publish" and removes the row {#approve}
   - Contributors cannot see the approve button {#contributors-no-approve}
   - When nothing is pending, the page says "Nothing to review" {#empty-state}
   ```

3. **Graft compiles and verifies it in a sandbox.** The model turns the
   acceptance criteria into frozen executable checks first (without seeing any
   UI implementation), compiles a declarative [A2UI](https://a2ui.org/) build,
   and runs those checks in a throwaway [WordPress Playground](https://wordpress.org/playground/)
   against fixture data—never touching live content.
4. **Review in plain English, go live, and survive updates.** An administrator
   reads the requested permissions and every check rendered as a sentence next
   to the criterion it proves, clicks **Approve**, and the review queue mounts
   natively under **Posts**. When WordPress updates later, pre-verified builds
   switch over seamlessly, and builds that need changes pause safely until
   upgraded against those same frozen checks.

Explore more examples in [`examples/specs`](examples/specs) (admin pages, row
actions, Dashboard widgets, a block editor checklist, a Kanban board, scheduled
automation), [`examples/agency`](examples/agency) (a custom-post-type client
site with agency policy), [`examples/emdash`](examples/emdash),
[`examples/chrome-extension`](examples/chrome-extension), and
[`examples/browser`](examples/browser) (browser-surface tools plus the
canonical `graft-bridge/1.0` `focus-note` bridge).

## Try it

Click **Try in WordPress Playground** above to launch a throwaway WordPress
newsroom right in your browser—pre-seeded with drafts, pending posts, and
example customizations (every account's password is `password`):

- **Dashboard:** See the **Headline check**, **Stale drafts**, and **Pending by
  author** widgets running live.
- **Approval & checks:** Open **Tools → Customizations** as `admin` to read
  every customization's permissions and checks in plain language, and approve
  **Waiting for review**.
- **Role-aware UI:** Sign in as `edna` (editor) to use **Posts → Review queue**
  and the one-click **Approve** row action on pending posts, or sign in as `ada`
  (contributor) to see the same queue without the Approve button.
- **Drag-and-drop & block editor:** Open **Posts → Board** to move post cards
  between Draft, Pending review, and Published columns (`ada` can submit drafts
  for review but cannot publish). Open a draft such as *"Year in review
  (outline)"* as `edna` to try the **Publish checklist** sidebar panel.
- **Scheduled automation:** As `admin`, check **Waiting too long** under
  *Running on their own*—every morning it tags posts left in review for over a
  week as Graft automation. Try a dry run or run it now.
- **In-place authoring & forking:** Use the admin bar **Customize** links on
  the Dashboard, Posts list, or block editor—or the **Edit** / **Fork** links on
  mounted customizations—to jump straight into authoring.

The demo is rebuilt from `main` on every push (`pnpm demo:build`,
`pnpm test:demo`).

### Nightly builds

Every push to `main` that passes the demo test publishes nightly builds to
GitHub Pages ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)).
Each archive is also kept for 14 days as an artifact on the
[nightly workflow](https://github.com/swissspidy/graft/actions/workflows/demo.yml).

| Target | Download | Install | Updates |
| --- | --- | --- | --- |
| WordPress plugin (7.1+, PHP 7.4+) | [`graft.zip`](https://swissspidy.github.io/graft/wordpress/graft.zip) | Upload under **Plugins → Add Plugin → Upload Plugin** and activate | From the Plugins screen via [`update.json`](https://swissspidy.github.io/graft/wordpress/update.json) (`Update URI`) |
| Chrome extension (MV3) | [`graft-chrome-extension.zip`](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) | Unzip into a folder, open `chrome://extensions`, turn on Developer mode, and click **Load unpacked** | Manual; metadata in [`latest.json`](https://swissspidy.github.io/graft/chrome-extension/latest.json) |
| Firefox extension (MV3, 140+) | [`graft-firefox-extension.xpi`](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi) | Unsigned. Load temporarily at `about:debugging#/runtime/this-firefox`, or install in Developer Edition / Nightly with `xpinstall.signatures.required` set to `false` | Via [`updates.json`](https://swissspidy.github.io/graft/firefox-extension/updates.json) when installed; metadata in [`latest.json`](https://swissspidy.github.io/graft/firefox-extension/latest.json) |

See the [WordPress](hosts/wordpress/README.md),
[browser extension](hosts/chrome-extension/README.md), and
[EmDash](hosts/emdash/README.md) READMEs for host-specific details.

## The ramp: personal, shared, and agent-assisted

- **Author in place:** Click **Customize Dashboard**, **Customize Posts list**,
  or **Customize Post editor** in the admin bar—or **Edit** / **Fork** on a
  mounted customization—to open the guided **Describe → Review → Build &
  verify** flow pre-targeted to that screen
  ([ADR 0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md)).
  Pick a starter idea, describe what you need in plain English, or switch to
  **Import from PHP snippet** to extract a spec along with its persistent state
  contracts and surface gaps; drafts open as a readable summary card (with the
  Markdown editor tucked away until needed) and any clarifying questions render
  as interactive A2UI controls
  ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)). Model calls
  go through the site's WordPress AI client so keys never reach the browser,
  and checks run in a hidden Playground iframe (or from a terminal with
  `graft site verify` when offline).
- **Live with it privately:** Anyone who can edit posts can author personal
  customizations shown only to them (administrators can still inspect stored
  specs and checks). Read-only, trigger-free personal customizations (without
  AI calls) activate automatically once their checks pass; anything wider waits
  for an administrator ([ADR 0014](docs/adr/0014-customizations-of-ones-own.md)).
- **Fork, propose, and share:** Non-administrators can read the Markdown spec
  of any active shared customization they see, fork it into a personal draft
  (**Fork** button or `?action=fork&spec=<id>`), and submit a **spec proposal**
  to edit a shared customization or promote a personal one site-wide.
  Administrators see a line diff and highlighted new scopes; accepting opens a
  draft for normal compilation, verification, and approval
  ([ADR 0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md)).
  Verified builds can also be exported as `.graft.json` bundles and re-verified
  in Playground on import.
- **Bring your own agent:** Authenticated `GET /graft/v1/discover` returns a
  plain-English guide (`Accept: text/plain` or `?format=text`) or structured
  JSON describing the site's surface, slots, scopes, policy, REST endpoints,
  MCP abilities, and user limits—advertised on wp-admin screens via `Link`
  headers and `<link rel="graft-discovery">` and reachable via
  `graft site discover`. WordPress also exposes Graft authoring operations as
  WordPress Abilities over MCP and WebMCP
  ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)).

## Beyond in-app UI: a declarative browser & web-app runtime

The same core contract—content-hashed surfaces, declarative builds, frozen
checks, and a capability gateway—powers Graft's Chrome and Firefox MV3
extension ([hosts/chrome-extension](hosts/chrome-extension/README.md)), turning
the browser into a zero-generated-JS runtime for cooperating web apps:

- **Privacy-quantized browser capabilities & bounded user AI
  ([ADR 0023](docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md)):**
  Six browser capability families behind MV3 `optional_permissions`
  (`idle.state` buckets, `notifications.notify`, `reading-list.*`,
  privacy-quantized `history.search`, isolated `storage.*`, and user-activated
  `page.context`) plus bounded user-LLM calls (`ai.classify`, `ai.extract`,
  `ai.summarize`) with daily UTC budgets and prompt-injection delimiters—offered
  by any site via SRI-pinned `<link rel="graft-bundle">` / `<link rel="graft-spec">`
  (**Fieldnotes `/digest`**).
- **Site-declared app surfaces
  ([ADR 0024](docs/adr/0024-site-declared-app-surfaces.md)):** Cooperating web
  apps can declare their own `host: browser` DOM anchors, API bindings, and
  roles at runtime via SRI-pinned `<link rel="graft-surface">`—no hardcoded
  extension adapter needed. Builds re-verify locally with zero network calls in
  `ContractSandbox` (including offline `v1 → v2` migrations), respect mandatory
  locked areas (`input[type="password"]`, `[data-graft-locked]`), and survive
  SPA route changes (**IssueDesk**).
- **Page-consumable declarative bridges on `navigator.graft`
  ([ADR 0026](docs/adr/0026-page-consumable-declarative-bridge-builds.md)):**
  Builds are no longer limited to UI. Strict-CSP (`script-src 'self'`) pages
  can consume redacted, schema-projected browser capabilities and bounded user
  AI over a browser-owned `MessagePort` (`navigator.graft.connect(namespace)`)
  using **`graft-bridge/1.0`** builds, pure projection/redaction expressions,
  fail-closed `ISOLATED`-world `userActivation`, and live revocation/Safe Mode
  teardown (**FocusNote** + Bypass Lab).
- **Typed execution environments on `navigator.environments`
  ([ADR 0027](docs/adr/0027-typed-environments-and-navigator-environments.md)):**
  Approved pages can discover, verify, and delegate bounded compute to typed
  execution environments—a built-in zero-network static `fence` worker earning
  `L1.5`, the `browser` gateway, or Ed25519 key-pinned HTTP and
  `native://<hostName>` Native Messaging hosts (`client-native`/`remote`, behind
  `optional_permissions: ["nativeMessaging"]`)—with per-call challenge-response,
  empirical `sandbox-probe/1` boundary admission, `voicebox-transport/1`
  file-transfer validation, and hard timeout, streaming-byte, and concurrency
  ceilings (**Environment Workbench** + 6-Vector Falsification Lab).

Run `pnpm build:extension && pnpm demo:runtime` to launch all four interactive
demos together behind one local hub.

## Under the hood

- **A build is data, not code ([ADR 0009](docs/adr/0009-a2ui.md),
  [ADR 0026](docs/adr/0026-page-consumable-declarative-bridge-builds.md)).** No
  generated PHP or JavaScript ever runs on your site or in your browser. Core's
  `BuildFormat` supports two declarative formats under the same `graft: 1`
  envelope: **[A2UI](https://a2ui.org/) v1.0** for rendered UI (components from
  the host's catalog, a data model, and single- or multi-step declarative
  events), and **`graft-bridge/1.0`** for page-consumable capability methods
  with pure projection, redaction, and quantization expressions (`$pick`,
  `$omit`, `$filter`, `$map`, `$bucket`, `$clamp`, `$truncate`). In wp-admin,
  [`@swissspidy/a2ui-wp`](https://github.com/swissspidy/a2ui-wp) renders A2UI
  surfaces with native `@wordpress/components`. Here is the entire `"approve"`
  event from the review queue:

  ```json
  {
    "approve": {
      "call": "posts.update_status",
      "input": { "id": { "$context": "id" }, "status": "publish" },
      "then": ["remove-row:queue"],
      "notice": "Post approved and published."
    }
  }
  ```

- **Capability gateway, guards, AI actions, triggers, and environments.** Every
  read, write, and bridge call goes through a gateway enforcing viewer
  audience, build refs, human-approved scopes, host capabilities, and core
  `Capability.guards` (`cooldownMs`, `rateLimit`, `userActivation`,
  `previewable`, `timeoutMs`, `maxOutputBytes`, `maxConcurrency`;
  [ADR 0023](docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md)).
  Bounded AI capabilities (`ai.classify`, `ai.extract`, `ai.summarize`)—strict
  JSON schemas, no tool loop, daily call budgets, and deterministic sandbox
  fixtures—scheduled/event **triggers**
  ([ADR 0010](docs/adr/0010-scheduled-actions.md)), and typed execution
  **environments** (`Surface.environment`, Ed25519 key-pinning,
  `sandbox-probe/1`, `voicebox-transport/1`;
  [ADR 0027](docs/adr/0027-typed-environments-and-navigator-environments.md))
  run under the same explicit grants, ceilings, and audit logs.
- **Independent verification.** The model writes checks from the criteria
  before seeing any implementation—so it never grades its own homework.
  Subjective criteria (*"looks clean"*) are sent back to the author, vacuous
  check suites are rejected before freezing, and `graft build --audit`,
  `graft check --audit`, and approval cards in wp-admin and the browser
  extension flag coverage blind spots (untested roles or write builds missing
  host-state checks)
  ([ADR 0025](docs/adr/0025-check-strength-diff-oracle-and-extraction.md)).
  The same verifier checks UI snapshots, trigger runs, and `graft-bridge/1.0`
  method invocations (`invoke` steps, `returned`, `returnedMatches`,
  `returnedExcludesKeys`, `invokeRefused`). Offline `graft check` verifies
  spec/surface hashes and verification records in CI in seconds.
- **Upgrade ladder & canary.** Every host version publishes a content-hashed
  **surface** (slots, capabilities, scopes, trigger bounds, and optional
  environment contract). When the surface or build format changes, builds step
  up the ladder until a candidate passes the frozen checks (with optional
  `--diff` snapshot and bridge-invocation diffing against the incumbent build
  to surface unasserted visual or behavioral drift):

| Rung | When | Outcome |
| --- | --- | --- |
| `reverify` | Nothing the build uses changed | `survived` |
| `migrate` | Every change has a declared migration (renames) | `migrated` |
| `re-anchor` | Only the mount point moved | `re-anchored` |
| `regenerate` | Anything else: recompile against the frozen checks | `regenerated` |

A candidate needing a permission outside its current grant pauses at
*needs approval*; if nothing passes, the outcome is *failed*. `graft canary`
runs this ahead of an upgrade across a multi-tenant corpus, deduplicating
identical customizations so builds for the next WordPress are ready before it
ships.

## Run it locally

Requires Node 24+ and pnpm. WordPress Playground is fetched on demand (network
access needed the first time).

```sh
pnpm install
pnpm build                                   # bundle the WordPress plugin client
pnpm exec tsx hosts/wordpress/e2e/server.ts  # seeded newsroom WordPress on :9400
```

Log in at http://127.0.0.1:9400/wp-login.php as `admin`, `editor`,
`contributor`, or `subscriber` (password `password`).

To explore an agency-built site with custom post types, fields, terms, policy,
and a managed customization instead, run:

```sh
pnpm exec tsx hosts/wordpress/e2e/agency-server.ts  # Riverside Arts Centre on :9402
```

To try the four browser-extension runtime demos together, build the extension
and start the unified showcase hub (default `http://127.0.0.1:4492`, override
with `--port` or `PORT`). Each demo launches on its own ephemeral loopback port;
see [the browser extension README](hosts/chrome-extension/README.md) for how to
load the unpacked extension and run demos individually.

```sh
pnpm build:extension
pnpm demo:runtime
```

| Demo | What it shows | ADR |
| --- | --- | --- |
| Fieldnotes (`/digest`) | Site-offered `host: chrome` customization, quantized browser capabilities, and bounded user AI | [0021](docs/adr/0021-site-offered-customizations.md), [0023](docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md) |
| IssueDesk | Site-declared `host: browser` app surface via `<link rel="graft-surface">` and offline `v1`/`v2` migration | [0024](docs/adr/0024-site-declared-app-surfaces.md) |
| FocusNote | Page-consumable `graft-bridge/1.0` capabilities on `navigator.graft` and Bypass Lab | [0026](docs/adr/0026-page-consumable-declarative-bridge-builds.md) |
| Environment Workbench | Typed execution environments on `navigator.environments` and 6-Vector Falsification Lab | [0027](docs/adr/0027-typed-environments-and-navigator-environments.md) |

## Commands

```sh
# Specs, builds, and bundles
pnpm graft validate --surface hosts/wordpress/plugin/surfaces/7.1.json examples/specs
pnpm graft build examples/builds/review-queue.json \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs/review-queue.md [--fix-refs] [--audit]
pnpm graft check examples/specs examples/builds --surface hosts/wordpress/plugin/surfaces/7.1.json [--audit]
pnpm check:builds   # fast integrity check across every example and canary build on every host
pnpm graft verify --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs examples/builds/*.json
pnpm graft verify --surface hosts/emdash/adapter/surfaces/1.8.json --spec examples/emdash/specs examples/emdash/builds/*.json
pnpm graft bundle --spec examples/agency/specs/upcoming-events.md --surface examples/agency/surface.json \
  --out upcoming-events.bundle.json examples/agency/builds/upcoming-events.json

# Compile a spec into a verified A2UI build, or extract a spec from legacy code (ANTHROPIC_API_KEY, or GEMINI_API_KEY with --model gemini-*)
pnpm graft compile examples/specs/review-queue.md \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --out review-queue.build.json
pnpm graft extract legacy-widget.php \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --out extracted-spec.md

# Surfaces and upgrade canary
pnpm graft canary --corpus fixtures/canary/tenants \
  --from hosts/wordpress/plugin/surfaces/7.1.json --scenario move-row-actions [--diff]   # or --to <surface.json>
pnpm surface:generate [--wp nightly] [--check]
pnpm surface:generate --site <mu-plugin.php> --name <site> --out-dir <dir>

# Live sites: WordPress (application password) or EmDash (admin API token)
pnpm graft site discover --site <url> --user <user> --password <app password>
pnpm graft site verify --site <url> --user <admin> --password <app password>
pnpm graft site pull --site <url> --user <admin> --password <app password> --out corpus/<tenant>
pnpm graft site install examples/emdash/specs/publish-queue.md examples/emdash/builds/publish-queue.json --site <url> --token <token>
pnpm graft site verify --site <url> --token <token>
```

## Tests

| Command | What |
| --- | --- |
| `pnpm typecheck`, `pnpm test` | Types, unit tests (core, A2UI, renderer, CLI, adapters), and core contract/boundary/adversarial acceptance tests (`packages/core/test/acceptance/`) |
| `pnpm test:wp` | WordPress plugin smoke tests in Playground on PHP 7.4 and 8.4: abilities, store, lifecycle, gateway, host changes, triggers, contextual authoring, proposals, discovery, security regressions |
| `pnpm check:builds` | Example and canary builds and bundles still match their specs and surfaces (no sandbox, seconds) |
| `pnpm verify:examples` | Example builds' checks in a WordPress sandbox |
| `pnpm verify:agency` | Agency example builds' checks against the Riverside Arts Centre content model |
| `pnpm test:compile` | Compile pipeline with a scripted model against WordPress (wrong build rejected, fix accepted) |
| `pnpm test:canary` | Six synthetic host changes, each forcing one ladder rung, against a five-tenant corpus |
| `pnpm test:e2e` | Playwright in wp-admin: serving, gateway and audit log, Dashboard widgets, row actions, block editor checklist, approval, authoring, `graft site`, triggers |
| `pnpm test:e2e:agency` | Playwright on the agency client site: custom post types, fields and terms, policy, managed customization, upgrades |
| `pnpm verify:emdash` | EmDash example builds' checks in a throwaway EmDash |
| `pnpm test:compile:emdash` | Compile pipeline with a scripted model against EmDash |
| `pnpm test:canary:emdash` | Six synthetic EmDash changes, each forcing one rung, against a two-tenant corpus |
| `pnpm test:site:emdash` | `graft site` against a live EmDash: install with local verification, verify drafts, pull into canary |
| `pnpm test:emdash` | EmDash plugin smoke test: install, approve, serve per role, gateway refusals, local state |
| `pnpm test:emdash:sandboxed` | The same, running Graft inside EmDash's plugin sandbox (`workerd`) |
| `pnpm test:author:emdash` | Authoring an A2UI customization in the EmDash admin, natively and sandboxed |
| `pnpm test:e2e:emdash` | Playwright in the EmDash admin: page, widget, and editor panel |
| `pnpm test:packages` | Published npm packages packed, installed outside the workspace, imported, and typechecked |
| `pnpm verify:extension` | Browser extension example builds' checks against the fixture app and in-memory browser |
| `pnpm test:e2e:extension` | Playwright with the unpacked extension in Chromium: approval, CSP-safe injection, gateway, drift/upgrades, activity log and undo, side panel, triggers, previews, safe mode, site-offered customizations, quantized capabilities and bounded `ai.*`, site-declared app surfaces, page-consumable `graft-bridge/1.0` (`navigator.graft`), typed environments (`navigator.environments`), 4-tier browser acceptance suites (`e2e/acceptance/`), and the unified demo showcase smoke test |
| `pnpm verify:web` | Standalone web host example builds' checks in zero-network `ContractSandbox` |
| `pnpm test:e2e:web` | Playwright against the standalone embeddable web host demo (`pnpm demo:web`): React + Vanilla Shadow DOM slots, `BroadcastChannel` multi-tab reactive subscriptions, Try & Remix/Fork provenance, zero-spend AI allowances, conflict-aware undo, optimistic concurrency, Safe Mode, and `HealthReport` |

The WordPress suites boot Playground, whose WebAssembly PHP takes about a
second per request. With PHP 8.6 (and its SQLite extension) installed, set
`GRAFT_PHP=native` to run them on it instead, some 20 times as fast, with the
same WordPress release and SQLite driver:
`GRAFT_PHP=native pnpm verify:examples`. CI does; the PHP 7.4 and 8.4 smoke
tests, one example's verification and the demo still run in Playground there,
on PHP 8.3 unless said otherwise: it has no PHP 8.6 yet.

CI runs all of these, plus a weekly canary against WordPress nightly. As of
WordPress 7.3-alpha the surface is unchanged (same hash as 7.1) and every
customization re-passes its checks.

## Design and status

Graft is a working prototype across three host targets—**WordPress** (in-app
malleable CMS), **[EmDash](hosts/emdash/README.md)** (Astro CMS, native and
`workerd`-sandboxed), and the **[browser extension runtime](hosts/chrome-extension/README.md)**
(Chrome & Firefox MV3: third-party apps, site-declared app surfaces,
privacy-quantized browser capabilities & user AI, `navigator.graft` declarative
bridges, and `navigator.environments` typed execution environments)—all sharing
the same host-agnostic core and A2UI packages.

**Benchmarks and examples:** Seven WordPress demo customizations are A2UI
surfaces compiled from specs by Claude and checked in so tests run offline; the
Kanban board and *Waiting too long* were written by hand to explore catalog
limits ([ADR 0012](docs/adr/0012-drag-and-drop.md),
[ADR 0010](docs/adr/0010-scheduled-actions.md)). The
[December 2026 A2UI benchmark](docs/benchmarks/2026-12-a2ui-gemini.md) (with
committed raw JSONL logs) runs 28 end-to-end A2UI compiles across all WordPress
and EmDash specs with Gemini models (19/28 verified, including
`waiting-too-long` from scratch). [Compiling with Claude](docs/compiling-with-claude.md)
records an earlier pre-A2UI run against the tree format.

### Architecture decision records

| ADR | What |
| --- | --- |
| [0001](docs/adr/0001-architecture.md) | Specs, surfaces, builds, verification, compilation, and the upgrade ladder |
| [0002](docs/adr/0002-authoring-and-operations.md) | Authoring in wp-admin, operating live sites, hardening |
| [0003](docs/adr/0003-emdash-host.md) | [EmDash](hosts/emdash/README.md) as a second host |
| [0004](docs/adr/0004-emdash-sandbox-and-authoring.md) | Graft in EmDash's plugin sandbox, and authoring in the EmDash admin |
| [0005](docs/adr/0005-sandboxed-functions.md) | Pure functions in QuickJS/WebAssembly where the declarative language runs out (superseded by 0009) |
| [0006](docs/adr/0006-interactive-widgets.md) | Interactive widgets that keep state, drawn with the host's components (superseded by 0009) |
| [0007](docs/adr/0007-editorial-tools.md) | Widgets that take input, and a panel in the block editor |
| [0008](docs/adr/0008-agency-sites.md) | Agency-built sites: custom content models, policies, and managed customizations |
| [0009](docs/adr/0009-a2ui.md) | A2UI surfaces as a build's UI, replacing trees |
| [0010](docs/adr/0010-scheduled-actions.md) | Triggers: scheduled and event-driven actions under a scoped automation user (WordPress) |
| [0011](docs/adr/0011-browser-extension-host.md) | A browser extension host for web apps without a plugin API ([README](hosts/chrome-extension/README.md)) |
| [0012](docs/adr/0012-drag-and-drop.md) | Dragging a card as another way to press its button (WordPress) |
| [0013](docs/adr/0013-operating-and-recovering.md) | Safe mode, change log, "not showing" diagnostics, locked areas, personal scope |
| [0014](docs/adr/0014-customizations-of-ones-own.md) | Non-administrators writing customizations for themselves (WordPress) |
| [0015](docs/adr/0015-website-host.md) | A website as a host, for experiments that change a site's source (archived with [the lab](https://github.com/swissspidy/lab)) |
| [0016](docs/adr/0016-experiments.md) | Experiments: a customization for a share of its audience (removed after the lab was archived) |
| [0017](docs/adr/0017-browser-activity-undo-and-triggers.md) | Browser extension activity log and undo, triggers on `chrome.alarms`, and the browser as a surface |
| [0018](docs/adr/0018-preview-and-safe-mode-in-the-extension.md) | Previews with your own data before approval, and safe mode, in the browser extension |
| [0019](docs/adr/0019-ui-format-upgrades.md) | Upgrading builds through the ladder when their UI format moves on |
| [0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md) | External agent authoring (WordPress Abilities API / MCP Adapter and WebMCP), plain-English spec drafting, bounded AI capabilities (`ai.classify`, `ai.extract`), and nightly builds |
| [0021](docs/adr/0021-site-offered-customizations.md) | Site-offered customizations in the browser extension: SRI-pinned `<link rel="graft-spec">` and `<link rel="graft-bundle">`, contextual side panel, cost-confirmed `options.html` compilation, local bundle rebuild, staged updates and rollback, ADR 0019 upgrades, incognito/container/loopback isolation, and `storage.managed` policy |
| [0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md) | Contextual in-place authoring entry points, forking and spec proposals, and agent-readable plain-text and JSON discovery |
| [0023](docs/adr/0023-chrome-capabilities-guards-and-bounded-ai.md) | Core `Capability.guards` and runtime ceilings, six privacy-quantized browser capability families behind `optional_permissions`, declarative event `store`/`steps`, and bounded user-LLM capabilities (`ai.classify`, `ai.extract`, `ai.summarize`) |
| [0024](docs/adr/0024-site-declared-app-surfaces.md) | Site-declared app surfaces (`<link rel="graft-surface">`), Contract 3 boundary validation, optional host permissions and dynamic content scripts, zero-network `ContractSandbox`, mandatory locked areas, and SPA route remounting |
| [0025](docs/adr/0025-check-strength-diff-oracle-and-extraction.md) | Check-strength auditing, differential snapshot comparison on upgrades, and legacy code spec extraction (`graft extract`) |
| [0026](docs/adr/0026-page-consumable-declarative-bridge-builds.md) | Page-consumable declarative bridge builds (`graft-bridge/1.0`), pure projection/redaction/quantization expressions, verifier `invoke` checks, static `bridge-main.js` (`navigator.graft`), and `ISOLATED`-world `MessagePort` enforcement |
| [0027](docs/adr/0027-typed-environments-and-navigator-environments.md) | Typed execution environments (`Surface.environment`), Ed25519 key-pinned identity, `sandbox-probe/1` boundary reports, `voicebox-transport/1` bilateral validation, static `fence` worker, enforced runtime ceilings, and `navigator.environments` |
| [0028](docs/adr/0028-host-agnostic-health-reactive-subscriptions-and-web-host.md) | Host-agnostic `HealthReport`, bundle provenance (`forkedFrom`), optimistic concurrency, conflict-aware undo preconditions, declarative reactive read subscriptions, and the standalone embeddable web-app host (`@graft/web`) |

[docs/audit-2026-11.md](docs/audit-2026-11.md) records a full code audit and
compares Graft with [Extensible Web Apps](https://extensibleweb.app/).

**Known limits:**

- WordPress 7.1 or later (PHP 7.4+).
- A site verifies its own builds. Signed verification records from an external
  verifier are [future work](docs/adr/0002-authoring-and-operations.md#future-work).
- Each tenant gets its own copy of a spec; specs that inherit from a shared
  upstream template and follow its upgrades are not built yet.

## Repository layout

| Path | What |
| --- | --- |
| `docs/adr` | Architecture decision records |
| `schemas/` | JSON Schemas for spec, surface, and build, plus the spec lifecycle table |
| `packages/core` | Host-agnostic, no I/O: specs, surfaces, builds (`BuildFormat`, `graft-bridge/1.0`), capability guards, typed environments (Ed25519, `sandbox-probe/1`, `voicebox-transport/1`), discovery & health formatting, bundle provenance, optimistic concurrency, conflict-aware undo, reactive read subscriptions, expressions, verifier, check auditing & snapshot diffing, compiler & `extractSpec`, upgrade ladder, canary ([`@swissspidy/graft-core`](packages/core/README.md) on npm) |
| `packages/a2ui` | The A2UI format on `@a2ui/web_core`: Graft catalog, validation, refs, snapshots, migrations, and the compiler's UI phase ([`@swissspidy/graft-a2ui`](packages/a2ui/README.md) on npm) |
| `packages/renderer-react` | Loads a build's data through the capability gateway (including live reactive subscriptions) and runs its actions; the format's renderer draws it |
| `packages/cli` | The `graft` CLI |
| `hosts/wordpress` | WordPress host adapter: plugin, A2UI client, surface generator, sandbox (Playground + native PHP), tests ([README](hosts/wordpress/README.md)) |
| `hosts/emdash` | EmDash host adapter: native plugin serving Block Kit, surface, sandbox, tests ([README](hosts/emdash/README.md)) |
| `hosts/chrome-extension` | Chrome & Firefox MV3 browser runtime host: third-party apps, site-declared app surfaces (`ContractSandbox`), quantized browser APIs & bounded user AI, `navigator.graft` bridges, `navigator.environments` typed environments, `HealthReport` / WebMCP `graft_read_health`, conflict-aware undo, and the 4-demo showcase ([README](hosts/chrome-extension/README.md)) |
| `hosts/web` | Standalone embeddable web-app host (`@graft/web`): zero-extension, zero-CMS frontend adapter with `defineWebSurface`, zero-network `ContractSandbox`, `BroadcastChannel` reactive subscriptions, Try & Remix/Fork provenance, zero-spend AI allowances, conflict-aware undo, `HealthReport`, Vanilla Shadow DOM + React mounts, and interactive demo ([README](hosts/web/README.md)) |
| `examples/` | Example specs and verified builds for WordPress, the agency client site, EmDash, the browser extension, and the standalone web host |
| `fixtures/canary` | Multi-tenant corpus for upgrade canary testing |

## Packages on npm

[`@swissspidy/graft-core`](https://www.npmjs.com/package/@swissspidy/graft-core)
and [`@swissspidy/graft-a2ui`](https://www.npmjs.com/package/@swissspidy/graft-a2ui)
are published from `packages/core` and `packages/a2ui`. Inside the workspace
they export TypeScript sources; `pnpm build:packages` bundles each into `dist/`
(ES modules and `.d.ts` declarations), which `publishConfig.exports` points at.
All other workspace packages are private.

Releases use [changesets](.changeset/README.md): add one to any PR that changes
a published package (`pnpm changeset`; both packages share a version). On
`main`, the release workflow opens a "Version packages" PR; merging it stages
the new versions on npm with provenance (via npm trusted publishing) and
creates GitHub releases. A maintainer approves staged versions with 2FA on
npmjs.com or with `npm stage approve <stage-id>`.

## License

Apache-2.0
