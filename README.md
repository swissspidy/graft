# Graft

**Durable, verified customizations for WordPress and multi-tenant apps—without raw generated code.**

[![Try in WordPress Playground](https://img.shields.io/badge/Try%20in%20WordPress%20Playground-3F57E1?style=for-the-badge&logo=WordPress&logoColor=ffffff)](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json)

Nightly builds:
[WordPress plugin](https://swissspidy.github.io/graft/wordpress/graft.zip) ·
[Chrome extension](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) ·
[Firefox extension](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi)
([install notes](#nightly-builds))

---

AI makes generating per-site customizations cheap, but raw generated code is
risky to trust, expensive to review, and fragile whenever the host app updates.

Graft flips the model. A customization's source of truth is a short, readable
**spec**: what it should do, how to prove it works, and what permissions it
needs. Graft compiles that spec into a declarative [A2UI](https://a2ui.org/)
**build** (data, not arbitrary code), **verifies** it against frozen acceptance
criteria in a throwaway sandbox, and **upgrades** it through a structured
ladder when the host changes underneath.

- **Declarative UI, not arbitrary code.** Builds are A2UI component graphs
  rendered with native host UI; every read and action passes through a
  capability gateway with explicit, human-approved scopes.
- **Verified before anyone sees it.** Acceptance criteria become frozen checks
  run in a throwaway sandbox against fixture data—the model never grades its
  own homework.
- **Built to survive upgrades.** When WordPress or another host updates,
  pre-verified builds switch over seamlessly, and builds that need rebuilding
  pause safely until upgraded along a structured ladder (*reverify → migrate →
  re-anchor → regenerate*) against the same frozen checks.
- **Designed for teams and agents.** Author in plain English right from the
  screen you're on, build personal tools for yourself, fork shared
  customizations, propose changes with diffs and scope highlights, or let
  external agents orient via `/graft/v1/discover` and MCP.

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

## What a customization looks like

Every customization is backed by a short Markdown spec with YAML frontmatter and
`{#criterion-id}` anchors—the contract the compiler, verifier, and upgrade
ladder share. You don't have to write it by hand: Graft drafts specs from plain
English (asking clarifying questions when needed) or forks an existing spec,
while keeping the underlying IR diffable, hashable, and portable across tools.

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

Explore more examples in [`examples/specs`](examples/specs) (admin pages, row
actions, Dashboard widgets, a block editor checklist, a Kanban board, scheduled
automation), [`examples/agency`](examples/agency) (a custom-post-type client
site with agency policy), [`examples/emdash`](examples/emdash), and
[`examples/chrome-extension`](examples/chrome-extension).

## How it works

1. **Draft.** Describe what you want in plain English—optionally anchored to the
   screen you're already on—answer any clarifying questions, or fork a
   customization you already use.
2. **Compile.** The model (Claude, Gemini, or any WordPress AI connector) writes
   executable **checks** from the acceptance criteria first, without seeing any
   implementation, and freezes them. It then compiles a declarative
   [A2UI](https://a2ui.org/) surface ([ADR 0009](docs/adr/0009-a2ui.md)) against
   those frozen checks. Subjective criteria (*"looks clean"*) are sent back to
   the author instead of getting weak checks.
3. **Verify.** The verifier renders each candidate headlessly for fixture users
   inside a throwaway host sandbox, through real capability calls, and asserts
   over a semantic snapshot (rows, columns, text, available actions, resulting
   state). Live tenant data is never touched. Fast offline integrity checks
   (`graft check`) catch out-of-sync specs, builds, or tampered verification
   records in CI in seconds.
4. **Approve & serve.** Active builds mount natively in host slots behind a
   **capability gateway** that checks the viewer's audience, the build's
   declared refs, the human-approved permission grant, and the host's own
   permission checks. Bounded AI capabilities (`ai.classify`, `ai.extract`) and
   scheduled/event **triggers** ([ADR 0010](docs/adr/0010-scheduled-actions.md))
   run under the same explicit grants, caps, and audit logs.
5. **Upgrade.** Each host version publishes a **surface** (slots, capabilities,
   scopes, trigger bounds) with a content hash. When the surface or UI protocol
   changes, builds move up the upgrade ladder until a candidate passes its
   frozen checks:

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

## Authoring, collaboration, and agents

### In-place authoring in wp-admin

- **Start where you notice the gap:** Click **Customize Dashboard**,
  **Customize Posts list**, or **Customize Post editor** in the admin bar, or
  **Edit** / **Fork** on any mounted customization
  ([ADR 0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md)),
  or open **Tools → Customizations → New customization**.
- **Plain English or spec source:** Describe what you want (or pick a starter
  idea), answer any clarifying questions rendered natively with A2UI
  ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)), and optionally
  inspect or edit the Markdown spec validated against the site as you type.
- **In-browser compilation & verification:** Model calls route through the
  site's WordPress AI client so provider keys never reach the browser. Checks
  run in a private, throwaway [WordPress Playground](https://wordpress.org/playground/)
  iframe with this site's plugin installed; failing candidates loop back to the
  compiler. Where Playground can't start (offline or blocked), drafts can be
  verified from a terminal with `graft site verify`.
- **Human approval:** Administrators review requested scopes and every check in
  plain language next to the criterion it proves before putting a build live.

### Personal customizations, forking, and proposals

- **Build for yourself:** Anyone who can edit posts can author personal
  customizations visible only to them (administrators can still inspect stored
  specs and checks). Read-only, trigger-free personal customizations go live as
  soon as their checks pass; anything wider waits for an administrator
  ([ADR 0014](docs/adr/0014-customizations-of-ones-own.md)).
- **Fork and propose back:** Non-administrators can read the Markdown spec of
  any active shared customization they see, fork it into a personal draft
  (**Fork** button or `?action=fork&spec=<id>`), and submit a **spec proposal**
  to edit a shared customization or promote a personal one site-wide.
  Administrators review open proposals with a line diff and highlighted new
  scopes; accepting creates a draft version for the normal compile, verify, and
  approval flow ([ADR 0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md)).

### External agents (MCP, WebMCP, and Discovery)

- **One-request orientation:** Authenticated `GET /graft/v1/discover` returns
  either a concise plain-English guide (`Accept: text/plain` or `?format=text`)
  or structured JSON containing the site's surface hash, slots, scopes, policy,
  REST endpoints, MCP abilities, and the signed-in user's role and limits—also
  advertised on wp-admin screens via `Link` headers and `<link rel="graft-discovery">`,
  and accessible from the CLI via `graft site discover`.
- **MCP & WebMCP:** WordPress registers Graft authoring operations as WordPress
  Abilities (`graft/describe-surface`, `graft/list-customizations`,
  `graft/save-spec`, `graft/attach-build`) for MCP Adapter and exposes browser
  tools over WebMCP ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)).
  Site-wide activation and non-self-service permission grants remain human-only.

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

## Commands

```sh
# Specs, builds, and bundles
pnpm graft validate --surface hosts/wordpress/plugin/surfaces/7.1.json examples/specs
pnpm graft build examples/builds/review-queue.json \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs/review-queue.md [--fix-refs]
pnpm graft check examples/specs examples/builds --surface hosts/wordpress/plugin/surfaces/7.1.json
pnpm check:builds   # fast integrity check across every example and canary build on every host
pnpm graft verify --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs examples/builds/*.json
pnpm graft verify --surface hosts/emdash/adapter/surfaces/1.7.json --spec examples/emdash/specs examples/emdash/builds/*.json
pnpm graft bundle --spec examples/agency/specs/upcoming-events.md --surface examples/agency/surface.json \
  --out upcoming-events.bundle.json examples/agency/builds/upcoming-events.json

# Compile a spec into a verified A2UI build (ANTHROPIC_API_KEY, or GEMINI_API_KEY with --model gemini-*)
pnpm graft compile examples/specs/review-queue.md \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --out review-queue.build.json

# Surfaces and upgrade canary
pnpm graft canary --corpus fixtures/canary/tenants \
  --from hosts/wordpress/plugin/surfaces/7.1.json --scenario move-row-actions   # or --to <surface.json>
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
| `pnpm typecheck`, `pnpm test` | Types and unit tests (core, A2UI, renderer, CLI, adapters) |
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
| `pnpm test:e2e:extension` | Playwright with the unpacked extension in Chromium: approval, CSP-safe injection, gateway, drift/upgrades, activity log and undo, side panel, triggers, previews, safe mode, site-offered customizations |

CI runs all of these, plus a weekly canary against WordPress nightly. As of
WordPress 7.2-alpha the surface is unchanged (same hash as 7.1) and every
customization re-passes its checks.

## Design and status

Graft is a working prototype across three host targets—WordPress (primary),
[EmDash](hosts/emdash/README.md), and an exploratory
[browser extension](hosts/chrome-extension/README.md)—with shared host-agnostic
core and A2UI packages.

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
| [0011](docs/adr/0011-browser-extension-host.md) | A browser extension host for web apps without a plugin API (exploratory prototype; [README](hosts/chrome-extension/README.md)) |
| [0012](docs/adr/0012-drag-and-drop.md) | Dragging a card as another way to press its button (WordPress) |
| [0013](docs/adr/0013-operating-and-recovering.md) | Safe mode, change log, "not showing" diagnostics, locked areas, personal scope |
| [0014](docs/adr/0014-customizations-of-ones-own.md) | Non-administrators writing customizations for themselves (WordPress) |
| [0015](docs/adr/0015-website-host.md) | A website as a host, for experiments that change a site's source (archived with [the lab](https://github.com/swissspidy/lab)) |
| [0016](docs/adr/0016-experiments.md) | Experiments: a customization for a share of its audience (removed after the lab was archived) |
| [0017](docs/adr/0017-browser-activity-undo-and-triggers.md) | Browser extension activity log and undo, triggers on `chrome.alarms`, and the browser as a surface (exploratory prototype) |
| [0018](docs/adr/0018-preview-and-safe-mode-in-the-extension.md) | Previews with your own data before approval, and safe mode, in the browser extension (exploratory prototype) |
| [0019](docs/adr/0019-ui-format-upgrades.md) | Upgrading builds through the ladder when their UI format moves on |
| [0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md) | External agent authoring (WordPress Abilities API / MCP Adapter and WebMCP), plain-English spec drafting, bounded AI capabilities (`ai.classify`, `ai.extract`), and nightly builds |
| [0021](docs/adr/0021-site-offered-customizations.md) | Site-offered customizations in the browser extension: SRI-pinned `<link rel="graft-spec">` and `<link rel="graft-bundle">`, local re-verification, origin scoping, and shared build cache (exploratory prototype) |
| [0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md) | Contextual in-place authoring entry points, forking and spec proposals, and agent-readable plain-text and JSON discovery |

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
| `packages/core` | Host-agnostic, no I/O: specs, surfaces, builds, discovery formatting, expressions, verifier, compiler, upgrade ladder, canary ([`@swissspidy/graft-core`](packages/core/README.md) on npm) |
| `packages/a2ui` | The A2UI format on `@a2ui/web_core`: Graft catalog, validation, refs, snapshots, migrations, and the compiler's UI phase ([`@swissspidy/graft-a2ui`](packages/a2ui/README.md) on npm) |
| `packages/renderer-react` | Loads a build's data through the capability gateway and runs its actions; the format's renderer draws it |
| `packages/cli` | The `graft` CLI |
| `hosts/wordpress` | WordPress host adapter: plugin, A2UI client, surface generator, sandbox, tests ([README](hosts/wordpress/README.md)) |
| `hosts/emdash` | EmDash host adapter: native plugin serving Block Kit, surface, sandbox, tests ([README](hosts/emdash/README.md)) |
| `hosts/chrome-extension` | Exploratory browser extension host for web apps without a plugin API ([README](hosts/chrome-extension/README.md)) |
| `examples/` | Example specs and verified A2UI builds for WordPress, the agency client site, EmDash, and the browser extension |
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
