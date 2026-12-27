# Graft

Durable, spec-driven customizations for multi-tenant apps.

AI makes generating per-tenant customizations cheap, but what it produces is
usually raw code that breaks when the host app updates and that nobody wants
to maintain. In Graft, a customization's source of truth is a short
**spec**: a structured Markdown intermediate representation (IR) of what it
should do, how we verify it, and what it may touch. Graft compiles the spec
into a declarative [A2UI](https://a2ui.org/) **build** for one version of the
host, **verifies** the build against the spec's acceptance criteria in a
sandbox, and when the host changes, **migrates, re-anchors or regenerates**
the build and verifies it again. The spec is the contract, the criteria are
the guarantee, and the platform can change underneath.

## Try it

[![Try in WordPress Playground](https://img.shields.io/badge/Try%20in%20WordPress%20Playground-3F57E1?style=for-the-badge&logo=WordPress&logoColor=ffffff)](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json)

Nightly builds:
[WordPress plugin](https://swissspidy.github.io/graft/wordpress/graft.zip) ·
[Chrome extension](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) ·
[Firefox extension](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi)
([install notes](#nightly-builds))

The Playground demo opens a throwaway WordPress in your browser with Graft and
the example customizations installed, in a small newsroom with pending posts
and drafts.
The Dashboard shows the headline check, stale drafts and the "Pending by
author" widget. **Tools → Customizations** lists every customization with
its checks in plain language, and "Waiting for review" is left for you to
approve. Every account's password is `password`. Sign in as `edna` (editor)
for the review queue under **Posts** and the quick-approve row action, or
as `ada` (contributor) to see the same queue without the Approve button.
**Posts → Board** shows posts as cards in Draft, Pending review and
Published columns: drag a card, or use its buttons, to move it. `ada` can
send their drafts for review but not publish them.
Admins also find **Waiting too long** under "Running on their own":
every morning it tags posts left in review for over a week, as Graft
automation; try a dry run or run it now.
Open any draft in the editor (as `edna`, try "Year in review (outline)")
for the **Publish checklist** in the sidebar: fix the headline and
excerpt there, watch the checklist follow as you type, save, and publish.
The demo is rebuilt from `main` on every push
(`pnpm demo:build`, `pnpm test:demo`).

The seven original WordPress example customizations in the demo are A2UI
surfaces Claude compiled from the specs, checked in so the tests run without
a model. The two newer examples—the Kanban board and "Waiting too long"—were
written by hand to explore catalog limits
([ADR 0012](docs/adr/0012-drag-and-drop.md), [ADR 0010](docs/adr/0010-scheduled-actions.md)).
The [December 2026 A2UI benchmark](docs/benchmarks/2026-12-a2ui-gemini.md)
(with committed raw JSONL logs) runs 28 end-to-end A2UI compiles across all
WordPress and EmDash specs with Gemini models (19/28 verified, including
`waiting-too-long` from scratch; `kanban-board` 0/2).
[Compiling with Claude](docs/compiling-with-claude.md) records an earlier
pre-A2UI run against the tree format.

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
[browser extension](hosts/chrome-extension/README.md) and
[EmDash](hosts/emdash/README.md) READMEs for host-specific setup.

## A customization

The Markdown file with YAML frontmatter and `{#criterion-id}` anchors is
Graft's spec IR—the contract the compiler, verifier and upgrade ladder read.
It is not meant to be the end-user authoring UI (a form or chat interface can
emit it); keeping it plain text makes specs diffable, hashable and portable
across tools.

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

More in [`examples/specs`](examples/specs): an admin page, a row action on
the existing Posts screen, Dashboard widgets, a publish checklist in
the block editor with fields to fix the headline and excerpt, an
editorial board whose cards move between statuses, and a widget whose
triggers tag posts left in review for over a week. The same ideas for
EmDash are in [`examples/emdash`](examples/emdash): a publish queue, a
panel in the entry editor, dashboard widgets, and a status board that
switches between drafts and published posts.

## How it works

**Build.** A build is data, not code: an [A2UI](https://a2ui.org/) surface
of components from Graft's catalog for the host (table, button, text,
inputs, ...), bindings into data sources, and events bound to the host's
capabilities (WordPress abilities). A trusted renderer draws it with native
wp-admin components ([ADR 0009](docs/adr/0009-a2ui.md)). It also carries
executable **checks**, one or more per acceptance criterion.

**Serve.** The WordPress plugin mounts active builds in their slots. Every
data read and action goes through a gateway that checks the viewer, that the
build uses the capability, and that an admin granted its permission scope,
before the ability's own WordPress permission check runs.

**Verify.** The verifier renders a build headlessly for a fixture user
inside a throwaway WordPress, through real ability calls, and asserts over a
semantic snapshot (rows, columns, text, available actions, resulting post
state). No tenant data is ever touched. `graft check` is the fast check
before it: without a sandbox, it confirms every build and bundle in a
directory still carries the hash of the spec next to it and of a current
surface, and that its refs and checks still match its content, so a spec
edited without recompiling, or a build edited by hand, fails CI in seconds.
A verification record names the build it verified by content hash, so a
bundled build changed after it was verified, even in a way that keeps it
valid, is not verified any more: not for `graft check`, and not for the
EmDash and browser hosts that install it.

**Compile.** Claude writes the checks from the criteria first, without
seeing any implementation, and those checks are frozen. It then builds the
UI against them; each candidate is validated against the host's surface
and verified, and failures go back to the model. The model never grades its
own homework. Criteria that can't be checked objectively ("looks clean") are
sent back to the author instead of getting a weak check.

**Act on its own.** A build may also have **triggers**: on a schedule or
when something happens on the site, one capability call per target, as
an automation user that holds only the permissions an admin approved for
that trigger, only while it runs. Every run is capped, logged and can be
paused; checks run triggers in the sandbox like any other step
([ADR 0010](docs/adr/0010-scheduled-actions.md)).

**Upgrade.** Each host version publishes a **surface** (slots, components,
capabilities, scopes) with a content hash. When it changes, every build goes
up a ladder until a candidate passes its frozen checks on the new host:

| Rung | When | Outcome |
| --- | --- | --- |
| reverify | nothing the build uses changed | survived |
| migrate | every change has a declared migration (renames) | migrated |
| re-anchor | only the mount point moved | re-anchored |
| regenerate | anything else: recompile with the frozen checks | regenerated |

A candidate that needs a permission outside the grant stops at *needs
approval*; if nothing passes, the outcome is *failed*. `graft canary` runs
this for every tenant ahead of an upgrade, sharing work between identical
customizations, so builds for the next WordPress are ready before it is
installed.

## Authoring in wp-admin

1. An administrator opens **Tools → Customizations → New customization**,
   writes or pastes a spec IR (the prototype screen edits the Markdown spec
   directly, validated against the site as they type) and clicks
   **Build it**. The compiler runs in the browser and builds an A2UI
   surface ([ADR 0009](docs/adr/0009-a2ui.md)); model requests go through
   the site's WordPress AI client, so provider keys never reach the browser.
2. The checks run in a private, throwaway WordPress started in the admin's
   browser ([Playground](https://wordpress.org/playground/) in a hidden
   iframe, with this site's plugin installed). Failing candidates go back to
   the compiler; a passing build is saved verified.
3. The administrator reviews the permissions and every check in plain
   language, next to the criterion it proves, and approves it.

People who can edit posts and are not administrators have the same screen
for customizations of their own. Such a customization is shown to its
author alone; administrators see it in their list, with its checks. One
that only reads and has no triggers is live as soon as its checks pass;
anything else waits for an administrator
([ADR 0014](docs/adr/0014-customizations-of-ones-own.md)).

Where Playground can't start (offline, blocked), the build is saved as an
unverified draft, and
`graft site verify --site <url> --user <admin> --password <application password>`
verifies it from a terminal instead.

## Run it locally

Requires Node 24+ (the current LTS) and pnpm. Playground is fetched on demand (network access
needed the first time).

```sh
pnpm install
pnpm build                             # bundle the plugin's client
pnpm exec tsx hosts/wordpress/e2e/server.ts   # a seeded WordPress on :9400
```

Log in at http://127.0.0.1:9400/wp-login.php as `admin`, `editor`,
`contributor` or `subscriber` (password `password`). Editors find **Posts →
Review queue**, **Posts → Board** and an **Approve** row action on pending posts. Admins find
**Tools → Customizations**, where "Waiting for review" waits for approval
before it appears on the Dashboard.

`pnpm exec tsx hosts/wordpress/e2e/agency-server.ts` serves a client site an
agency built instead, on :9402: the Riverside Arts Centre, with events and
Lumen Studio's policy. Admins see the policy and the agency's managed
**Upcoming events** widget in Tools → Customizations, and approve the
centre's own **Family friendly** row action for **Events**.

## Commands

```sh
# Specs and builds
pnpm graft validate --surface hosts/wordpress/plugin/surfaces/7.1.json examples/specs
pnpm graft build examples/builds/review-queue.json \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs/review-queue.md [--fix-refs]
pnpm graft check examples/specs examples/builds --surface hosts/wordpress/plugin/surfaces/7.1.json   # fast: every build still matches its spec and surface
pnpm check:builds   # the same for every example and canary build, on every host
pnpm graft verify --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs examples/builds/*.json
pnpm graft verify --surface hosts/emdash/adapter/surfaces/1.7.json --spec examples/emdash/specs examples/emdash/builds/*.json
pnpm graft bundle --spec examples/agency/specs/upcoming-events.md --surface examples/agency/surface.json \
  --out upcoming-events.bundle.json examples/agency/builds/upcoming-events.json   # a verified customization as one file

# Compile with Claude (ANTHROPIC_API_KEY; default claude-opus-5-5): an A2UI surface.
pnpm graft compile examples/specs/review-queue.md \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --out review-queue.build.json

# Upgrades
pnpm graft canary --corpus fixtures/canary/tenants \
  --from hosts/wordpress/plugin/surfaces/7.1.json --scenario move-row-actions   # or --to <surface.json>
pnpm surface:generate [--wp nightly] [--check]
pnpm surface:generate --site <mu-plugin.php> --name <site> --out-dir <dir>   # a site with its own content model

# A live site: WordPress (application password) or EmDash (API token with the admin scope)
pnpm graft site discover --site <url> --user <admin> --password <app password>
pnpm graft site verify --site <url> --user <admin> --password <app password>
pnpm graft site pull --site <url> --user <admin> --password <app password> --out corpus/<tenant>
pnpm graft site install examples/emdash/specs/publish-queue.md examples/emdash/builds/publish-queue.json --site <url> --token <token>
pnpm graft site verify --site <url> --token <token>
```

## Tests

| Command | What |
| --- | --- |
| `pnpm typecheck`, `pnpm test` | Types and unit tests (core, A2UI, renderer, CLI, adapters) |
| `pnpm test:wp` | Plugin smoke test in Playground on PHP 7.4 and 8.4: abilities, store, lifecycle, gateway, host changes, security regressions, triggers (the automation user, schedule, events, bounds, policy) |
| `pnpm check:builds` | The example and canary builds and bundles still match their specs and surfaces (no sandbox, seconds) |
| `pnpm verify:examples` | The example builds' checks in a WordPress sandbox |
| `pnpm verify:agency` | The agency example builds' checks, in a sandbox that reproduces the client site's content model |
| `pnpm test:compile` | The compile pipeline with a scripted model against WordPress: a wrong A2UI build is rejected in verification, the fix accepted |
| `pnpm test:canary` | Six synthetic host changes, each forcing one rung, against a five-tenant corpus |
| `pnpm test:e2e` | Playwright in wp-admin: serving, gateway and its audit log, Dashboard widgets with local state, row actions, the publish checklist in the block editor, approval, authoring, `graft site`, triggers (dry run, pause, run now, an event trigger from WP-Cron) |
| `pnpm test:e2e:agency` | Playwright on a client site an agency built: custom post types, fields and terms, the agency's policy and managed customization, and upgrading after the agency changes the content model |
| `pnpm verify:emdash` | The EmDash example builds' checks in a throwaway EmDash |
| `pnpm test:compile:emdash` | The compile pipeline with a scripted model against EmDash, building an A2UI surface |
| `pnpm test:canary:emdash` | Six synthetic EmDash changes, each forcing one rung, against a two-tenant corpus |
| `pnpm test:site:emdash` | `graft site` against a live EmDash: install with local verification, verify drafts, pull into the canary |
| `pnpm test:emdash` | EmDash plugin smoke test: install, approve, serve per role, forged and refused actions, the status board's local state and actions |
| `pnpm test:emdash:sandboxed` | The same, with Graft in EmDash's plugin sandbox (workerd) |
| `pnpm test:author:emdash` | Writing a customization (an A2UI surface) in the EmDash admin, with a stubbed Claude API, natively and sandboxed |
| `pnpm test:e2e:emdash` | Playwright in the EmDash admin: the page, the widget and the editor panel |
| `pnpm test:packages` | The npm packages, packed as published, installed outside the workspace and imported |
| `pnpm verify:extension` | The browser extension example builds' checks: against a copy of the fixture app, and in an in-memory browser |
| `pnpm test:e2e:extension` | Playwright with the unpacked extension in Chromium: approval, the injected panel under the app's CSP, the gateway's refusals, drift and the upgrade ladder after it, the activity log and undo, the side panel, triggers (dry run, pause, a scheduled run, pause all), previews before approval, safe mode, and site-offered customizations (discovery, SRI, local re-verification, origin scoping, cache reuse) |

CI runs all of them, plus a weekly canary against WordPress nightly. As of
7.2-alpha the surface is unchanged (same hash as 7.1) and every
customization re-passes its checks there.

## Design and status

Graft is a working prototype. All six MVP milestones of
[ADR 0001](docs/adr/0001-architecture.md) are built, and each is tested
against real WordPress in [Playground](https://wordpress.org/playground/).
Later decisions each have their own record:

| ADR | What |
| --- | --- |
| [0001](docs/adr/0001-architecture.md) | Specs, surfaces, builds, verification, compilation and the upgrade ladder |
| [0002](docs/adr/0002-authoring-and-operations.md) | Authoring in wp-admin, operating live sites, hardening |
| [0003](docs/adr/0003-emdash-host.md) | [EmDash](hosts/emdash/README.md) as a second host |
| [0004](docs/adr/0004-emdash-sandbox-and-authoring.md) | Graft in EmDash's plugin sandbox, and authoring in the EmDash admin |
| [0005](docs/adr/0005-sandboxed-functions.md) | Pure functions in QuickJS/WebAssembly where the declarative language runs out (superseded by 0009) |
| [0006](docs/adr/0006-interactive-widgets.md) | Interactive widgets that keep state, drawn with the host's components (superseded by 0009) |
| [0007](docs/adr/0007-editorial-tools.md) | Widgets that take input, and a panel in the block editor |
| [0008](docs/adr/0008-agency-sites.md) | Sites an agency builds: their own content model, policy and managed customizations |
| [0009](docs/adr/0009-a2ui.md) | A2UI surfaces as a build's UI, replacing trees |
| [0010](docs/adr/0010-scheduled-actions.md) | Triggers: customizations that act on a schedule or an event, as an automation user with its own grant (proposed; WordPress) |
| [0011](docs/adr/0011-browser-extension-host.md) | A browser extension as the host for web apps without a plugin API (exploratory prototype against a local fixture app; [README](hosts/chrome-extension/README.md)) |
| [0012](docs/adr/0012-drag-and-drop.md) | Dragging a card as another way to press its button (WordPress) |
| [0013](docs/adr/0013-operating-and-recovering.md) | Safe mode, a change log, why a customization is not showing, locked areas, customizations for one person |
| [0014](docs/adr/0014-customizations-of-ones-own.md) | People who are not administrators writing customizations for themselves (WordPress) |
| [0015](docs/adr/0015-website-host.md) | A website as a host, for experiments that change a site's source (archived with [the lab](https://github.com/swissspidy/lab)) |
| [0016](docs/adr/0016-experiments.md) | Experiments: a customization for a share of its audience (removed after the lab was archived) |
| [0017](docs/adr/0017-browser-activity-undo-and-triggers.md) | The browser extension's activity log and undo, triggers on `chrome.alarms`, and the browser itself as a surface (exploratory prototype) |
| [0018](docs/adr/0018-preview-and-safe-mode-in-the-extension.md) | Previews with your own data before approval, and safe mode, in the browser extension (exploratory prototype) |
| [0019](docs/adr/0019-ui-format-upgrades.md) | Upgrading builds through the ladder when their UI format moves on, and WordPress treating a protocol change like a surface change |
| [0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md) | External agent authoring (WordPress Abilities API / MCP Adapter and WebMCP), plain-English spec drafting, bounded AI capabilities (`ai.classify`, `ai.extract`), and nightly WordPress plugin and browser extension builds |
| [0021](docs/adr/0021-site-offered-customizations.md) | Site-offered customizations in the browser extension: SRI-pinned `<link rel="graft-spec">` and `<link rel="graft-bundle">`, local re-verification, origin scoping, and shared cache for locally compiled builds (proposed; exploratory prototype) |
| [0022](docs/adr/0022-contextual-authoring-proposals-and-discovery.md) | Contextual in-place authoring entry points, forking and spec proposals, and agent-readable plain-text and JSON discovery |

[docs/audit-2026-11.md](docs/audit-2026-11.md) lists what a full read of the
code found, what was fixed and what is still open, and compares Graft with
[Extensible Web Apps](https://extensibleweb.app/).

Known limits:

- WordPress 7.1 or later.
- A site verifies its own builds. Signed verification records from a
  verifier outside the site are
  [future work](docs/adr/0002-authoring-and-operations.md#future-work).
- Each tenant gets its own copy of a spec. Specs that extend a shared
  template and follow its upgrades are not built yet.

## Layout

| Path | What |
| --- | --- |
| `docs/adr` | Architecture decision records |
| `schemas/` | JSON Schemas for spec, surface and build, and the spec lifecycle table |
| `packages/core` | Host-agnostic, no I/O: specs, surfaces, builds, expression evaluator, verifier, compiler, upgrade ladder, canary ([`@swissspidy/graft-core`](packages/core/README.md) on npm) |
| `packages/a2ui` | The A2UI format on `@a2ui/web_core`: the Graft catalog, validation, refs, snapshots, migrations and the compiler's UI phase ([`@swissspidy/graft-a2ui`](packages/a2ui/README.md) on npm) |
| `packages/renderer-react` | Loads a build's data through the capability gateway and runs its actions; the format's renderer draws it |
| `packages/cli` | The `graft` command |
| `hosts/wordpress` | The WordPress adapter: plugin, A2UI client, surface generator, sandbox, tests ([README](hosts/wordpress/README.md)) |
| `hosts/emdash` | The EmDash adapter: a native plugin that serves builds as Block Kit, surface, sandbox, test site, tests ([README](hosts/emdash/README.md)) |
| `hosts/chrome-extension` | Exploratory prototype host for web apps without a plugin API, tested against a local fixture app ([README](hosts/chrome-extension/README.md)) |
| `examples/` | Example specs and their A2UI builds (WordPress; EmDash in `examples/emdash`; an agency-built client site in `examples/agency`; exploratory extension prototypes in `examples/chrome-extension` and `examples/browser`) |
| `fixtures/canary` | A multi-tenant corpus for the canary |

## Packages on npm

[`@swissspidy/graft-core`](https://www.npmjs.com/package/@swissspidy/graft-core)
and [`@swissspidy/graft-a2ui`](https://www.npmjs.com/package/@swissspidy/graft-a2ui)
are published from `packages/core` and `packages/a2ui`. In the workspace they
export their TypeScript sources; `pnpm build:packages` bundles each into `dist/`
(ES modules and type declarations), which is what `publishConfig.exports`
points the published packages at. The other packages stay private.

Releases use [changesets](.changeset/README.md): add one to a pull request
that changes a published package (`pnpm changeset`; the two packages share
a version, so one changeset covers both). On `main`, the release workflow
opens a "Version packages" pull request; merging it stages the new versions
on npm with provenance, authenticated by npm trusted publishing, and tags
and creates their GitHub releases. A staged version goes public once a
maintainer approves it with 2FA, under Staged Packages on npmjs.com or with
`npm stage approve <stage-id>` (the run's summary lists the IDs).

## License

Apache-2.0
