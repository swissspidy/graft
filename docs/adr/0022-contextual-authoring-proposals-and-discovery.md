# ADR 0022: Contextual authoring, spec proposals, and agent discovery

- Status: Accepted (section 1 implemented; sections 2 and 3 planned in follow-up PRs #120 and #121)
- Date: 2026-12-26
- Builds on: [ADR 0002](0002-authoring-and-operations.md), [ADR 0014](0014-customizations-of-ones-own.md), [ADR 0020](0020-mcp-ai-capabilities-and-nightly.md), [ADR 0021](0021-site-offered-customizations.md)

## Context

Comparing Graft with Steve Krouse's [Fabric](https://stevekrouse.com/fabric) highlights three ergonomics gaps between Graft's safety model and how people and agents actually want to customize live software:

1. **Authoring is disconnected from where the customization lives.** In WordPress, writing a customization starts under **Tools → Customizations → New customization**, away from the Dashboard, Posts list, or block editor where the person noticed the gap. In the browser extension, the side panel has no direct jump into authoring.
2. **No smooth ramp from using a customization to improving it.** Non-administrators can write personal customizations ([ADR 0014](0014-customizations-of-ones-own.md)), and administrators can promote one (`POST /graft/v1/specs/:id/promote`), export bundles, or import them. People who use a site-wide customization still cannot fork its spec or propose an edit back to an administrator.
3. **External agents have no single orientation endpoint.** [ADR 0020](0020-mcp-ai-capabilities-and-nightly.md) exposes WordPress Abilities over MCP and WebMCP, and the REST API already serves surfaces and specs, but an agent pointed at a site has no single plain-English and JSON entry point that explains what the site allows, which endpoints and MCP abilities exist, and what the signed-in user may do.

None of these require giving up Graft's invariants: builds stay declarative A2UI data, every candidate still passes frozen checks in a sandbox, capabilities stay behind the gateway, and scope approval stays human-only.

## Decisions

### 1. Contextual, in-place authoring entry points

- **`DraftContext` in `@swissspidy/graft-core`.** `DraftSpecOptions` accepts an optional `context` (`slot`, `mountOptions`, `screen`). When `context.slot` names a slot in the target surface, `draftSpec()` instructs the model to target that slot and its mount options unless the author's prose asks for somewhere else.
- **WordPress contextual entry points (`includes/context.php`).**
  - On supported wp-admin screens (Dashboard → `dashboard.widget`, exposed post type list → `posts.list.row-actions`, block editor → `post.editor.panel`, or a Graft `admin.page` customization the user may edit), Graft adds an unobtrusive **Customize** / **Edit customization** item to the admin bar when the user passes `can_author_personal()`, safe mode is off, and the site policy allows authoring and that slot.
  - Mounted `admin.page`, `dashboard.widget`, and `post.editor.panel` customizations show a quiet **Edit** link to users who may edit them (administrators or personal owners of non-managed customizations).
  - **Tools → Customizations** reads `?action=new&slot=...&post_type=...&parent=...` and `?action=edit&spec=...` to open the authoring screen directly with a matching context banner, tailored starter template, prioritized starter ideas, and `DraftContext` passed to `draftSpec()`, and offers an **Edit** button on non-managed customization cards.
- **Browser extension side panel.** The side panel includes a **New customization** button that opens `options.html#author` and focuses the authoring prompt.

### 2. Forking and proposing changes to specs (planned follow-up)

- **Reading and forking visible specs.** Any user who passes `can_author_personal()` and can see an active customization (`applies_to_user()` or administrator) may read its Markdown spec source via `GET /graft/v1/specs/:id/spec` (read-only spec text only—no builds, grants, or other users' personal specs) and fork it into a new draft (`?action=fork&spec=...` or the **Fork** button). Non-administrators fork into personal customizations (`scope: user`).
- **Spec proposals (`graft_proposal` post type).**
  - Any user who passes `can_author_personal()` may submit a proposal (`POST /graft/v1/proposals`) containing a plain-English `note`, a `source` Markdown spec, parsed `manifest`, and an optional target `spec_id` (to propose an edit to a site-wide customization) or `from_spec_id` (to propose promoting a personal customization to site-wide).
  - Proposals are validated against the site's policy (authoring, slot, scopes) on submission. Nothing is compiled, served, or granted when a proposal is submitted.
  - Proposers can list their own proposals and statuses (`open`, `accepted`, `declined`); administrators see all open proposals in **Tools → Customizations** with a line diff against the current spec and a highlight of any newly requested scopes.
  - Accepting a proposal (`POST /graft/v1/proposals/:id/accept`) creates a new draft version on the target site-wide customization (or a new site-wide spec) and opens it for the administrator's normal compile, verify, and human approval flow. Declining (`POST /graft/v1/proposals/:id/decline`) records an optional reason. Both are written to `graft_change_log`.

### 3. Agent-readable plain-text and JSON discovery (planned follow-up)

- **Host-agnostic guide formatter in `@swissspidy/graft-core`.** `formatDiscoveryGuide()` renders a concise plain-English orientation document from a structured `DiscoveryDocument` (host, surface hash, slots, scopes, policy summary, endpoints, MCP abilities, and current user role/limits), so every host and the CLI present the same structure.
- **Authenticated discovery endpoint in WordPress (`GET /graft/v1/discover`).**
  - Requires `can_author_personal()` so unauthenticated visitors never see admin routes, site policy, or internal content models.
  - Content-negotiated: returns `text/plain` when `Accept` prefers `text/plain` or `text/markdown` (or `?format=text`), and structured JSON otherwise (including a `help` field with the plain-English guide).
  - On wp-admin screens, emits `<link rel="graft-discovery" href="...">` and an HTTP `Link` header for users who pass `can_author_personal()`.
- **CLI support.** `graft site discover` fetches `/graft/v1/discover` from a WordPress site and prints either the plain-English guide or `--json`.

## Consequences

- Authoring starts from the screen being customized without widening slots, capabilities, or permissions.
- Non-administrators gain a collaborative path to improve site-wide customizations while keeping compilation, verification, and scope grants under administrator control.
- External agents can orient themselves against a Graft site with a single authenticated request while keeping public site surfaces unexposed.
- Because `DraftContext` and `formatDiscoveryGuide` extend `@swissspidy/graft-core`, they ship with changesets and package verification (`pnpm test:packages`).
