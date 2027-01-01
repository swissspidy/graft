# Graft

**Malleable software you can actually trust in production.**

Let people and agents extend applications in plain English—compiled to
declarative data ([A2UI](https://a2ui.org/) v1.0 for UI, or `graft-bridge/1.0`
for page-consumable capability methods), proven against frozen checks in a
sandbox before anyone uses it, enforced by a capability gateway, and upgraded
safely when the host changes—all with **zero generated code**.

[![Website](https://img.shields.io/badge/Website-swissspidy.github.io%2Fgraft-18181b?style=for-the-badge)](https://swissspidy.github.io/graft/)
[![Try Live Web Demo](https://img.shields.io/badge/Try%20Live%20Web%20Demo-%40graft%2Fweb-1d4ed8?style=for-the-badge)](https://swissspidy.github.io/graft/web/)
[![Try in WordPress Playground](https://img.shields.io/badge/WordPress%20Playground-3F57E1?style=for-the-badge&logo=WordPress&logoColor=ffffff)](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json)

Nightly builds:
[WordPress plugin](https://swissspidy.github.io/graft/wordpress/graft.zip) ·
[Chrome extension](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) ·
[Firefox extension](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi)
([install notes](#nightly-builds))

---

> Looking for the visual overview and live demos? Visit the **[Graft website](https://swissspidy.github.io/graft/)**
> (or point your coding agent at [`llms.txt`](https://swissspidy.github.io/graft/llms.txt)).
> This README is the developer hub for the monorepo, CLI, packages, and host adapters.

## Architecture at a glance

Every team has workflows their software doesn't quite fit. Rather than shipping
unreviewed, vibe-coded scripts that break on the next release, Graft enforces
one host-agnostic contract across every environment:

1. **Readable specs (`graft: 1`).** Plain Markdown with YAML frontmatter
   declaring the target `host`, `mount` slot, `audience` roles, `permissions`,
   and objectively testable acceptance criteria—diffable, hashable, and
   portable.
2. **Content-hashed surfaces.** Each host publishes a deterministic surface of
   slots, capabilities, scopes, guards, and optional environment contracts.
3. **Frozen checks first.** Acceptance criteria are compiled into executable
   checks *before* any build exists, so the model never grades its own
   homework. Subjective criteria and all-vacuous generated suites are rejected
   by the compiler before freezing, and `graft check --audit` flags coverage
   blind spots as advisory warnings on existing suites.
4. **Declarative builds—zero generated code.** Builds compile strictly to
   declarative data: **[A2UI](https://a2ui.org/) v1.0** for rendered UI (with
   live reactive read subscriptions) or **`graft-bridge/1.0`** for
   page-consumable capability methods with pure projection/redaction
   expressions.
5. **Capability gateway & diagnostics.** Every read, write, bridge call, and
   bounded AI call (`ai.classify`, `ai.extract`, `ai.summarize`, defaulting to
   zero spend) passes through a gateway enforcing audience, approved scopes,
   guards (`cooldownMs`, `rateLimit`, `userActivation`, timeouts, output/concurrency
   ceilings), optimistic concurrency, conflict-aware undo, and a PII-scrubbed
   `HealthReport`.
6. **4-rung upgrade ladder & canary.** When a host surface changes, builds step
   up `reverify → migrate → re-anchor → regenerate` against the original frozen
   checks, with optional `--diff` snapshot comparison and multi-tenant
   `graft canary` testing ahead of releases.

### Example spec

```markdown
---
graft: 1
id: live-task-queue
host: web
mount:
  slot: board.sidebar
audience: [viewer, member, admin]
permissions:
  - tasks:read
  - tasks:write
---

# Live Task Queue

Display board tasks reactively in the board sidebar and let members mark open tasks done.

## Acceptance Criteria

- Lists tasks from the board with their title, status, and priority.
- Members can mark an open task done using the Mark Done row action.
- Viewers see the tasks but do not see the Mark Done action.
```

Explore examples across every host in [`examples/web`](examples/web),
[`examples/specs`](examples/specs), [`examples/agency`](examples/agency),
[`examples/emdash`](examples/emdash),
[`examples/chrome-extension`](examples/chrome-extension), and
[`examples/browser`](examples/browser).

## Four hosts, one core

[`@swissspidy/graft-core`](packages/core/README.md) has zero I/O and zero
framework coupling. Four host adapters implement the same surface, verification,
and gateway contract:

| Host | Target | Highlights | Docs & Demo |
| --- | --- | --- | --- |
| **Standalone Web** (`@graft/web`) | Any React or Vanilla JS web app (zero extension, zero CMS) | `defineWebSurface`, zero-network `ContractSandbox`, open Shadow DOM & React slots, `BroadcastChannel` live cross-tab sync, Try & Remix/Fork provenance (`forkedFrom`), zero-spend AI allowances, conflict-aware undo, `HealthReport` | [README](hosts/web/README.md) · [Live React Demo](https://swissspidy.github.io/graft/web/) · [Vanilla Demo](https://swissspidy.github.io/graft/web/vanilla/) |
| **WordPress** | In-app malleable CMS (WordPress 7.1+, PHP 7.4+) | Contextual admin-bar *Customize*, native `@wordpress/components` A2UI renderer, Playground iframe sandbox, personal & shared scopes, spec proposals, scheduled triggers, agency policies, MCP & WebMCP | [README](hosts/wordpress/README.md) · [WordPress Playground](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json) |
| **EmDash** | Astro CMS plugin (native & `workerd`-sandboxed) | Block Kit pages, Dashboard widgets & editor panels, in-admin authoring, local sandbox verification, `graft site` pull & canary workflows | [README](hosts/emdash/README.md) |
| **Browser Extension** | Chrome & Firefox MV3 declarative runtime | Site-offered SRI-pinned tools, site-declared app surfaces (`<link rel="graft-surface">`), privacy-quantized browser APIs & bounded user AI, `navigator.graft` declarative bridges (`graft-bridge/1.0`), `navigator.environments` Ed25519 key-pinned execution environments | [README](hosts/chrome-extension/README.md) |

## Upgrade ladder

When a host surface or UI format changes, Graft climbs the cheapest safe rung
until a candidate passes the original frozen checks:

| Rung | When | Outcome |
| --- | --- | --- |
| `reverify` | Nothing the build uses changed | `survived` |
| `migrate` | Every change has a declared migration (renames) | `migrated` |
| `re-anchor` | Only the mount point moved | `re-anchored` |
| `regenerate` | Anything else: recompile against the frozen checks | `regenerated` |

A candidate needing a permission outside its current grant pauses at
*needs approval*; if nothing passes, the outcome is *failed*.

## Nightly builds

Every push to `main` that passes the demo test publishes the landing site,
static `@graft/web` demo, WordPress Playground demo, and nightly builds to
GitHub Pages ([ADR 0020](docs/adr/0020-mcp-ai-capabilities-and-nightly.md)).
Each archive is also kept for 14 days as an artifact on the
[nightly workflow](https://github.com/swissspidy/graft/actions/workflows/demo.yml).

| Target | Download | Install | Updates |
| --- | --- | --- | --- |
| Standalone Web Demo | [React](https://swissspidy.github.io/graft/web/) · [Vanilla Shadow DOM](https://swissspidy.github.io/graft/web/vanilla/) | Opens directly in the browser | Rebuilt on every push to `main` |
| WordPress plugin (7.1+, PHP 7.4+) | [`graft.zip`](https://swissspidy.github.io/graft/wordpress/graft.zip) | Upload under **Plugins → Add Plugin → Upload Plugin** and activate | From the Plugins screen via [`update.json`](https://swissspidy.github.io/graft/wordpress/update.json) (`Update URI`) |
| Chrome extension (MV3) | [`graft-chrome-extension.zip`](https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip) | Unzip into a folder, open `chrome://extensions`, turn on Developer mode, and click **Load unpacked** | Manual; metadata in [`latest.json`](https://swissspidy.github.io/graft/chrome-extension/latest.json) |
| Firefox extension (MV3, 140+) | [`graft-firefox-extension.xpi`](https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi) | Unsigned. Load temporarily at `about:debugging#/runtime/this-firefox`, or install in Developer Edition / Nightly with `xpinstall.signatures.required` set to `false` | Via [`updates.json`](https://swissspidy.github.io/graft/firefox-extension/updates.json) when installed; metadata in [`latest.json`](https://swissspidy.github.io/graft/firefox-extension/latest.json) |

## Run it locally

Requires Node 24+ and pnpm.

### Standalone Web (`@graft/web`)

Fastest way to try Graft locally—no backend, no CMS, no browser extension:

```sh
pnpm install
pnpm demo:web   # React on http://127.0.0.1:4495/ · Vanilla Shadow DOM on /vanilla
```

Open both `/` and `/vanilla` in two tabs to see `BroadcastChannel` live reactive
sync, Try & Remix/Fork provenance, zero-spend AI allowances, conflict-aware
undo, optimistic concurrency, Safe Mode, and `HealthReport`.

### WordPress Playground

WordPress Playground is fetched on demand (network access needed the first time):

```sh
pnpm build                                   # bundle the WordPress plugin client
pnpm exec tsx hosts/wordpress/e2e/server.ts  # seeded newsroom WordPress on :9400
```

Log in at `http://127.0.0.1:9400/wp-login.php` as `admin`, `editor`,
`contributor`, or `subscriber` (password `password`). For the agency client site
(Riverside Arts Centre, custom post types and policy), run
`pnpm exec tsx hosts/wordpress/e2e/agency-server.ts` on `:9402`.

### Browser extension runtime showcase

```sh
pnpm build:extension
pnpm demo:runtime   # unified showcase hub on http://127.0.0.1:4492
```

Launches Fieldnotes (`/digest`), IssueDesk (`<link rel="graft-surface">`),
FocusNote (`navigator.graft` + Bypass Lab), and Environment Workbench
(`navigator.environments` + 6-Vector Falsification Lab). See
[hosts/chrome-extension/README.md](hosts/chrome-extension/README.md) for loading
the unpacked extension.

### Static landing site

```sh
pnpm site:build --out dist/site
```

Builds the GitHub Pages landing page (`site/`) and bundles the static
`@graft/web` React and Vanilla demos into `dist/site/web/`.

## Commands

```sh
# Validate, inspect, check, verify, and bundle across any host
pnpm graft validate --surface examples/web/surface.json examples/web/specs
pnpm graft validate --surface hosts/wordpress/plugin/surfaces/7.1.json examples/specs
pnpm graft build examples/builds/review-queue.json \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs/review-queue.md [--fix-refs] [--audit]
pnpm graft check examples/specs examples/builds --surface hosts/wordpress/plugin/surfaces/7.1.json [--audit]
pnpm check:builds   # fast integrity check across every example and canary build on every host
pnpm verify:web
pnpm graft verify --surface hosts/wordpress/plugin/surfaces/7.1.json --spec examples/specs examples/builds/*.json
pnpm graft verify --surface hosts/emdash/adapter/surfaces/1.8.json --spec examples/emdash/specs examples/emdash/builds/*.json
pnpm graft bundle --spec examples/web/specs/live-task-queue.md --surface examples/web/surface.json \
  --out live-task-queue.bundle.json examples/web/builds/live-task-queue.json

# Compile a spec into a verified build, or extract a spec from legacy code
# (ANTHROPIC_API_KEY, or GEMINI_API_KEY with --model gemini-*)
pnpm graft compile examples/web/specs/live-task-queue.md \
  --surface examples/web/surface.json --out live-task-queue.build.json
pnpm graft extract legacy-widget.php \
  --surface hosts/wordpress/plugin/surfaces/7.1.json --out extracted-spec.md

# Surfaces and upgrade canary
pnpm graft canary --corpus fixtures/canary/tenants \
  --from hosts/wordpress/plugin/surfaces/7.1.json --scenario move-row-actions [--diff]   # or --to <surface.json>
pnpm surface:web [--check]
pnpm surface:generate [--wp nightly] [--check]
pnpm surface:emdash [--check]
pnpm surface:extension [--check]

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
| `pnpm check:builds` | Example and canary builds and bundles still match their specs and surfaces (no sandbox, seconds) |
| `pnpm test:packages` | Published npm packages packed, installed outside the workspace, imported, and typechecked |
| `pnpm verify:web` | Standalone web host example builds' checks in zero-network `ContractSandbox` |
| `pnpm test:e2e:web` | Playwright against the standalone web host demo (`pnpm demo:web`): React + Vanilla Shadow DOM slots, `BroadcastChannel` multi-tab reactive subscriptions, Try & Remix/Fork provenance, zero-spend AI allowances, conflict-aware undo, optimistic concurrency, Safe Mode, and `HealthReport` |
| `pnpm test:wp` | WordPress plugin smoke tests in Playground on PHP 7.4 and 8.4: abilities, store, lifecycle, gateway, host changes, triggers, contextual authoring, proposals, discovery, security regressions |
| `pnpm verify:examples` | WordPress example builds' checks in a sandbox |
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
| `pnpm verify:extension` | Browser extension example builds' checks against the fixture app and in-memory browser |
| `pnpm test:e2e:extension` | Playwright with the unpacked extension in Chromium: approval, CSP-safe injection, gateway, drift/upgrades, activity log and undo, side panel, triggers, previews, safe mode, site-offered customizations, quantized capabilities and bounded `ai.*`, site-declared app surfaces, page-consumable `graft-bridge/1.0` (`navigator.graft`), typed environments (`navigator.environments`), 4-tier browser acceptance suites (`e2e/acceptance/`), and the unified demo showcase smoke test |

For compatible WordPress suites, with PHP 8.6 (and its SQLite extension)
installed, prefix commands with `GRAFT_PHP=native` to run on native PHP instead
of Playground's WebAssembly PHP (~20× faster):
`GRAFT_PHP=native pnpm verify:examples`. Suites targeting PHP 7.4 or 8.4 (such
as `pnpm test:wp`) still run in Playground, because native mode requires PHP
8.6. CI runs all of these, plus a weekly canary against WordPress nightly.

## Design and status

Graft is a working prototype across four host targets—**[Standalone Web (`@graft/web`)](hosts/web/README.md)**,
**[WordPress](hosts/wordpress/README.md)**, **[EmDash](hosts/emdash/README.md)**,
and the **[Chrome & Firefox MV3 browser runtime](hosts/chrome-extension/README.md)**—all
sharing the same host-agnostic core and A2UI packages.

**Benchmarks and audits:** The
[December 2026 A2UI benchmark](docs/benchmarks/2026-12-a2ui-gemini.md) (with
committed raw JSONL logs) runs 28 end-to-end A2UI compiles across all WordPress
and EmDash specs with Gemini models (19/28 verified).
[Compiling with Claude](docs/compiling-with-claude.md) records an earlier
pre-A2UI run against the tree format. [docs/audit-2026-11.md](docs/audit-2026-11.md)
records a full code audit and compares Graft with
[Extensible Web Apps](https://extensibleweb.app/).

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

**Known limits:**

- A host verifies its own builds. Signed verification records from an external
  verifier are [future work](docs/adr/0002-authoring-and-operations.md#future-work).
- Each tenant gets its own copy of a spec; specs that inherit from a shared
  upstream template and follow its upgrades are not built yet.
- The WordPress host requires WordPress 7.1 or later (PHP 7.4+).

## Repository layout

| Path | What |
| --- | --- |
| `site/` | Static marketing landing page deployed to GitHub Pages (`pnpm site:build`) |
| `docs/adr` | Architecture decision records |
| `schemas/` | JSON Schemas for spec, surface, and build, plus the spec lifecycle table |
| `packages/core` | Host-agnostic, no I/O: specs, surfaces, builds (`BuildFormat`, `graft-bridge/1.0`), capability guards, typed environments (Ed25519, `sandbox-probe/1`, `voicebox-transport/1`), discovery & health formatting, bundle provenance, optimistic concurrency, conflict-aware undo, reactive read subscriptions, expressions, verifier, check auditing & snapshot diffing, compiler & `extractSpec`, upgrade ladder, canary ([`@swissspidy/graft-core`](packages/core/README.md) on npm) |
| `packages/a2ui` | The A2UI format on `@a2ui/web_core`: Graft catalog, validation, refs, snapshots, migrations, and the compiler's UI phase ([`@swissspidy/graft-a2ui`](packages/a2ui/README.md) on npm) |
| `packages/renderer-react` | Loads a build's data through the capability gateway (including live reactive subscriptions) and runs its actions; the format's renderer draws it |
| `packages/cli` | The `graft` CLI |
| `hosts/web` | Standalone embeddable web-app host (`@graft/web`): zero-extension, zero-CMS frontend adapter with `defineWebSurface`, zero-network `ContractSandbox`, `BroadcastChannel` reactive subscriptions, Try & Remix/Fork provenance, zero-spend AI allowances, conflict-aware undo, `HealthReport`, Vanilla Shadow DOM + React mounts, and interactive demo ([README](hosts/web/README.md)) |
| `hosts/wordpress` | WordPress host adapter: plugin, A2UI client, surface generator, sandbox (Playground + native PHP), tests ([README](hosts/wordpress/README.md)) |
| `hosts/emdash` | EmDash host adapter: native plugin serving Block Kit, surface, sandbox, tests ([README](hosts/emdash/README.md)) |
| `hosts/chrome-extension` | Chrome & Firefox MV3 browser runtime host: third-party apps, site-declared app surfaces (`ContractSandbox`), quantized browser APIs & bounded user AI, `navigator.graft` bridges, `navigator.environments` typed environments, `HealthReport` / WebMCP `graft_read_health`, conflict-aware undo, and the 4-demo showcase ([README](hosts/chrome-extension/README.md)) |
| `examples/` | Example specs and verified builds for the standalone web host, WordPress, the agency client site, EmDash, and the browser extension |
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
