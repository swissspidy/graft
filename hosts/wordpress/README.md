# WordPress host adapter

Everything Graft needs to target WordPress 7.1+.

Try it in
[WordPress Playground](https://playground.wordpress.net/?blueprint-url=https://swissspidy.github.io/graft/blueprint.json),
or download the latest nightly
[`graft.zip`](https://swissspidy.github.io/graft/wordpress/graft.zip) and
upload it under **Plugins → Add Plugin → Upload Plugin**. Nightly builds
carry an `Update URI` pointing at
[`update.json`](https://swissspidy.github.io/graft/wordpress/update.json),
so installed sites can update from the Plugins screen.

| Path          | What                                                                                  |
| ------------- | ------------------------------------------------------------------------------------- |
| `plugin/`     | The `graft` plugin: abilities, the host half of the surface, the spec store, lifecycle, REST API, capability gateway and slot mounting. |
| `adapter/`    | TypeScript: the A2UI catalog for WordPress (`src/a2ui.ts`) and its renderer on a2ui-wp (`src/client`), ability schema normalization, surface generator, Playground driver. |
| `e2e/`        | Playwright tests of the runtime in wp-admin, against a seeded Playground.            |
| `plugin/surfaces/` | Generated surface snapshots, one per WordPress version. Checked in so host upgrades show up as diffs, and shipped with the plugin so it can tell which surface it runs on (by `fingerprint`). |
| `playground/` | Blueprint and scripts run inside WordPress Playground (surface dump, smoke test, e2e seed), and `sandbox/`, the verification endpoint. |

## Surface v0

- **Slots:** `admin.page` and `dashboard.widget` (owned),
  `posts.list.row-actions` (extension slot on the Posts screen, anchored to
  the `post_row_actions` filter, provides the row's post), and
  `post.editor.panel` (a panel in the block editor's sidebar, provides the
  post being edited).
- **UI:** builds are A2UI surfaces in the `graft:wordpress` catalog
  ([ADR 0009](../../docs/adr/0009-a2ui.md)); the catalog belongs to the
  adapter, not the surface.
- **Capabilities:** `posts.list`, `terms.list`, `posts.update_status`,
  `posts.update_review_status` (draft ↔ pending only),
  `posts.update_fields` (title and excerpt), `posts.update_meta` (custom
  fields, on sites that expose some), `posts.set_terms`, and bounded AI
  capabilities `ai.classify` and `ai.extract` (Graft abilities;
  [ADR 0020](../../docs/adr/0020-mcp-ai-capabilities-and-nightly.md)), plus
  `site.info` and `users.current` (core abilities). Builds only ever
  reference these names; the ability behind a name can change, and that
  change is a surface migration.
- **Scopes:** `posts:read`, `posts:write`, `posts.meta:write`,
  `posts.terms:write`, `posts.review:write`, `posts.status:write`,
  `ai:read`, `site:read`, `users.current:read`, each with the WordPress
  capabilities it maps to.
- **Triggers:** the events, capabilities and limits a customization may
  use when it acts on its own ([ADR 0010](../../docs/adr/0010-scheduled-actions.md)).

`plugin/surfaces/7.1.json` is the full list; this section only names it.
- **Audiences:** the roles of a fresh install.

## Sites with their own content, and agencies

Sites built by an agency expose their own content, and the agency sets
what the site's administrators may do
([ADR 0008](../../docs/adr/0008-agency-sites.md)). Both are code (filters,
typically in a must-use plugin), never wp-admin settings:

- **`graft_content_model`**: post types customizations may use, with the
  custom fields (registered meta keys) and taxonomies of each. The surface
  carries the result as `model`. `posts.list` takes a `post_type`, a term
  filter and `meta.<field>` ordering. Posts come with `meta` and `terms`.
  Exposed fields and taxonomies add `posts.update_meta`,
  `posts.set_terms` and `terms.list`. The row-action and editor-panel
  slots take a `post_type` option. Default: posts (categories, tags) and
  pages.
- **`graft_policy`**: who maintains the site (`managed_by`, `contact`),
  whether its people may write customizations (`authoring`), which slots
  (`slots`) and permission scopes (`scopes`) they may use, and a directory
  of customization bundles the maintainer ships (`managed`, written by
  `graft bundle`). Those are installed, updated and archived with the
  code, and locked in wp-admin. `triggers` forbids customizations that act
  on their own (`false`) or narrows them (`scopes`, `events`,
  `min_interval`, `max_per_run`); see below.
- **`graft_surface_triggers`**: what triggers may do on the site (events,
  capabilities, bounds); null for none.

A site whose surface no shipped snapshot describes records its own from
Tools → Customizations: the admin's browser assembles it from the host
dump, and the plugin keeps it once it matches the site's fingerprint. The same screen upgrades customizations after a
content model change, verified in Playground in the browser.

The surface hash covers the contract only (not `hostVersion`, `previous`
or `migrations`), so WordPress versions that expose the same surface share
a hash and need no rebuild.

## Runtime

- **Store.** A private `graft_spec` post per spec (post name = spec id)
  with `graft_spec_version` children, one per immutable version: source,
  manifest, content hash, lifecycle state, grant, and builds keyed by
  surface hash. One site is one tenant. The manifest arrives already parsed
  by the TypeScript core (PHP has no YAML parser) and is re-validated
  against the surface on the server.
- **Lifecycle.** `schemas/spec-lifecycle.json`, copied into `plugin/build`
  by `pnpm build`. A verified build activates its version when the grant
  covers its scopes, otherwise the version waits for approval. A new
  version inherits the active version's grant, so unchanged permissions
  need no new approval. Unverified builds only move the state with
  `GRAFT_ALLOW_UNVERIFIED_BUILDS` (development), and are flagged.
- **Which surface.** The plugin computes a fingerprint of its host surface
  (structure only: no translated text, version or roles) and serves the
  builds for the shipped snapshot with the same fingerprint. An unknown
  surface serves nothing.
- **Gateway.** `POST /graft/v1/call {spec, capability, input}` is the only
  way a rendered build reaches data. It checks that the spec serves the
  current user (scope and audience), that the build uses the capability,
  and that the grant covers the capability's scopes, then runs the ability,
  whose own permission check applies on top.
- **Slots.** `admin.page` adds a menu page, `dashboard.widget` a widget,
  `posts.list.row-actions` a row action on the Posts screen with the row's
  post as slot props. The runtime (`plugin/build/runtime.js`) loads data
  through the gateway and `plugin/build/a2ui.js` draws the A2UI surface
  with a2ui-wp, using React and `@wordpress/components` from WordPress.
  The catalog's Table uses wp-admin list-table markup
  (`src/client/table.tsx`). Draggable Cards drop on containers with a
  `dropTarget`, pressing the card's button for it
  (`src/client/drag.tsx`, [ADR 0012](../../docs/adr/0012-drag-and-drop.md)).
- **Admin screen.** Tools → Customizations (administrators) lists every
  spec with its state, the permissions it requests in plain language
  (granted or not), and each check rendered as a sentence next to the
  criterion it proves, with Approve, Decline, Archive and upgrade actions.
  Built from `adapter/src/client/admin.tsx` into `plugin/build/admin.js`.
- **Authoring.** "New customization" (or contextual admin-bar **Customize**
  links on the Dashboard, Posts list, and block editor, plus **Edit** / **Fork**
  links on mounted customizations; `includes/context.php`,
  [ADR 0022](../../docs/adr/0022-contextual-authoring-proposals-and-discovery.md))
  opens the authoring panel with plain-English spec drafting, starter ideas,
  A2UI clarifying questions ([ADR 0020](../../docs/adr/0020-mcp-ai-capabilities-and-nightly.md)),
  and a live-validated spec editor. Model requests go to `POST /graft/v1/generate`
  (administrators, and people writing for themselves within their daily
  limit), which answers through `wp_ai_client_prompt()`, so provider keys
  stay in the site's AI settings; the `graft_pre_generate` filter can answer
  instead (the e2e tests script it). Builds verify in-browser inside a
  throwaway Playground iframe, or from a terminal via `graft site verify`.
  Needs a secure context (HTTPS or localhost) for hashing.
- **Triggers** ([ADR 0010](../../docs/adr/0010-scheduled-actions.md)).
  A build's triggers run on a schedule (an hourly WP-Cron tick,
  `graft_triggers_tick`, starts those that are due) or on an event (a
  post published or submitted for review queues a `graft_trigger_event`
  job; events that a trigger run causes start nothing). They run as
  `graft-automation`, a user with no role that cannot sign in and gets,
  only while a run is in progress, the WordPress capabilities that
  trigger's approved scopes map to. Each trigger has its own grant
  (`grant.triggers.<id>`), and each call goes through the gateway's
  checks for triggers (`includes/triggers.php`). Runs are capped (the
  spec's `limit`, `maxPerRun`), event triggers rate-limited, and a trigger
  that fails three runs in a row pauses itself. Tools → Customizations
  shows each trigger with its grant, state, last and next run, with
  pause, dry run and run now, a pause-all switch and the recent runs
  (`graft_trigger_ran` fires for each). `GRAFT_DISABLE_TRIGGERS` turns
  them off for good.
- **Getting back.** `define( 'GRAFT_SAFE_MODE', true )` in `wp-config.php`
  serves no customization and runs no trigger; Tools → Customizations
  still works and says so, so the one that causes trouble can be archived
  ([ADR 0013](../../docs/adr/0013-operating-and-recovering.md)).
- **What happened.** An active customization that shows nowhere says why
  ("Not showing": no build for the site as it is now, permissions not
  approved, ...). **History** lists who wrote, built, approved, declined
  and archived what, and what each approval allowed
  (`GET /graft/v1/changes`; `graft_change_recorded` fires for each).
- **For one person.** "Only for me" when writing a customization shows it
  to its author alone, as one of the roles its audience names. People who can edit posts and are not
  administrators have the same screen for customizations of their own:
  one that only reads and has no triggers goes live when its checks pass,
  anything else waits for an administrator, and model calls go through the site's AI provider
  up to a daily limit
  ([ADR 0014](../../docs/adr/0014-customizations-of-ones-own.md);
  `graft_personal_authoring`, `graft_self_service_scopes`,
  `graft_personal_generate_limit`).
- **Forking and spec proposals** (`includes/proposals.php`,
  [ADR 0022](../../docs/adr/0022-contextual-authoring-proposals-and-discovery.md)).
  Authors who pass `can_author_personal()` can list active shared
  customizations they can see (`GET /graft/v1/specs/readable`), read their
  Markdown spec source without builds or grants
  (`GET /graft/v1/specs/<id>/spec`), fork them into a personal draft
  (`?action=fork&spec=<id>` or **Fork**), and submit a `graft_proposal` to
  edit a shared customization or promote a personal one site-wide.
  Administrators review proposals with a line diff and highlighted new
  scopes; accepting creates a draft version for the normal compile, verify,
  and approval flow.
- **MCP, WebMCP, and agent discovery** (`includes/mcp-abilities.php`,
  `includes/discovery.php`, [ADR 0020](../../docs/adr/0020-mcp-ai-capabilities-and-nightly.md),
  [ADR 0022](../../docs/adr/0022-contextual-authoring-proposals-and-discovery.md)).
  Graft registers `graft/describe-surface`, `graft/list-customizations`,
  `graft/save-spec`, and `graft/attach-build` with the WordPress Abilities
  API (for MCP Adapter) and exposes browser tools via WebMCP. Authenticated
  `GET /graft/v1/discover` returns a plain-English guide (`Accept: text/plain`
  or `?format=text`) or structured JSON of the site's surface, policy,
  endpoints, MCP abilities, and current user limits, advertised on wp-admin
  screens via `Link` headers and `<link rel="graft-discovery">`.
- **REST.** `GET /graft/v1/discover` (authenticated agent discovery),
  `GET /graft/v1/surface` (the site's current surface),
  `GET /graft/v1/host-surface`, `GET /graft/v1/surfaces` and
  `/surfaces/<hash>` (what the host offers now, and the snapshots the
  plugin knows), `GET /graft/v1/audit` (the gateway's latest refusals),
  `GET /graft/v1/changes` (who changed what),
  `POST /graft/v1/generate` (a model request through the site's AI
  client), `GET /graft/v1/sandbox-package` (what in-browser verification
  installs), `POST /graft/v1/call` (the capability gateway; any signed-in
  user), `GET/POST /graft/v1/specs`,
  `GET /graft/v1/specs/readable`, `GET /graft/v1/specs/<id>/spec`,
  `POST /graft/v1/specs/<id>/promote`,
  `POST /graft/v1/specs/<id>/versions/<n>/builds|approve|decline|archive`
  (administrators; users may create `user`-scoped specs),
  `GET/POST /graft/v1/proposals`,
  `POST /graft/v1/proposals/<id>/withdraw|accept|decline`,
  `GET /graft/v1/triggers` and
  `POST /graft/v1/triggers/pause-all|resume-all`,
  `POST /graft/v1/triggers/<spec>/<trigger>/pause|resume|run`
  (administrators; `run` takes `dry_run`, and `post` for an event
  trigger).

## Verification

`graft verify` (or `verifyInWordPress()`) boots a throwaway Playground with
the plugin and the sandbox endpoint (`playground/sandbox/`, token-protected,
never shipped). For every check it resets the site, seeds the check's
fixtures, renders the build headlessly for the `view_as` user, with data
from real ability calls, performs the steps, and evaluates the
expectations over a semantic snapshot.

- **Fixtures:** `{ users: [{ as, role }], posts: [{ title, status, author?, excerpt?, type?, meta?, terms? }], terms? }`,
  where `author` is a user alias.
- **Expectations:** `rows` (primary labels of the table, any order),
  `columns`, `text`, `action` (with optional `row` matcher and
  `available`), `run` (what the latest trigger run did), and the host
  assertion `post` (`{ title }` with any of `status`, `excerpt`, `meta`, `terms`).
- **Triggers:** the step `{ trigger, target? }` runs one with the plugin's
  own runner (the sandbox's `fire` operation), as the automation user with
  the permissions the spec lists for it, at the check's clock. For an event
  trigger the sandbox first publishes (or submits) the post `target`
  names.
- **Slot instances:** owned slots render once; `posts.list.row-actions`
  renders once per post in the Posts screen's "All" view for that user.
- **Snapshots** come from the A2UI format (`@swissspidy/graft-a2ui`), resolved with the
  same web_core and catalog the browser uses; table cells read as
  `adapter/src/cells.ts` formats them for both.

The grant is simulated as the spec's requested permissions. The gateway's
checks (capability in the build, scopes granted) are applied by the
verifier before it calls the sandbox, which runs the ability itself; the
plugin's own gateway is covered by `pnpm test:wp` and `pnpm test:e2e`.

## Upgrades

- Builds are stored per surface hash, so builds for the next WordPress can
  be attached before it is installed (`graft canary --out` writes them).
  Re-anchored builds may mount elsewhere than the spec says, and upgraded
  builds may need scopes beyond the grant: those are stored but not served
  until approved.
- On every admin and REST request the plugin compares its surface and the
  UI protocol it draws with the last ones it saw (`graft_surface_hash`,
  `graft_ui_protocol`). On a change, active versions with a verified build
  for the new surface, in the current protocol, keep serving, those whose
  build needs a wider grant move to `needs_approval`, and the rest move to
  `upgrading` and are hidden until a build arrives (`upgraded`). Admins
  see a notice listing them. `upgrade_failed` and `retry` are available as
  REST events.
- **Check and upgrade** in Tools → Customizations runs the upgrade ladder
  for those versions in the browser, verified in Playground. A build in
  an earlier UI protocol is rewritten when the format has a rewrite, and
  otherwise recompiled through the site's AI client, where the policy
  allows writing customizations (ADR 0019).
- The sandbox's `canary.php` mu-plugin applies synthetic host changes
  (renamed or removed capabilities, changed scopes, aliased and deprecated
  slots, an ability with a different input) through the plugin's surface
  filters, for the canary scenarios.

## Commands

Run from the repository root. Playground CLI is fetched on demand through
`npx` (pinned in `adapter/src/playground.ts`) and needs network access the
first time it downloads WordPress.

```sh
pnpm surface:generate               # boot WordPress 7.1, write surfaces/7.1.json
pnpm surface:generate --wp nightly  # any version Playground knows: 7.1, latest, beta, nightly
pnpm surface:generate --check       # fail if the plugin changed and the snapshot was not regenerated
pnpm build                          # bundle the client runtime into plugin/build
pnpm test:wp                        # smoke test abilities, store, lifecycle and gateway on WordPress 7.1 with PHP 7.4 and 8.4
pnpm test:e2e                       # Playwright against a seeded Playground (editor, contributor, subscriber)
pnpm verify:examples                # verify the example builds in a sandbox
pnpm surface:agency [--check]       # the agency example site's surface (surface:generate --site <mu-plugin>)
pnpm verify:agency                  # verify the agency example builds against it
pnpm bundle:agency                  # write the agency's managed customization bundle
pnpm test:e2e:agency                # Playwright on the agency example site (Riverside Arts Centre)
pnpm test:canary                    # run every canary scenario against fixtures/canary
pnpm graft validate --surface hosts/wordpress/plugin/surfaces/7.1.json examples/specs
```
