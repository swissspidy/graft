# ADR 0020: External agent authoring (MCP and WebMCP), bounded AI capabilities, and nightly builds

- Status: Accepted
- Date: 2026-12-16
- Builds on: [ADR 0002](0002-authoring-and-operations.md), [ADR 0010](0010-scheduled-actions.md), [ADR 0014](0014-customizations-of-ones-own.md), [ADR 0017](0017-browser-activity-undo-and-triggers.md)

## Context

Three gaps stood between Graft's prototype and daily use:

1. **Authoring friction.** Writing Markdown spec IR by hand is good for
   source control and CI, not for an editor or site owner who just wants to
   describe a customization in plain English or let their own agent author
   it.
2. **Runtime semantic tasks.** Purely declarative filters cannot express
   tasks like classifying a draft's urgency or extracting fields from a
   note, which prompt-driven agent extensions handle easily—but running an
   unconstrained agent loop at runtime breaks verification, Chrome Web
   Store rules, and prompt-injection isolation.
3. **Dogfooding on a real WordPress site.** Installing Graft on a live site
   requires an automatic update channel rather than manual zip uploads.

## Decisions

### 1. External agent authoring over WordPress Abilities API (MCP Adapter) and WebMCP

- All `graft/*` WordPress abilities set `meta.mcp.public = true` so the
  WordPress MCP Adapter exposes them automatically.
- Four authoring and inspection abilities are registered in
  `includes/mcp-abilities.php` (`graft/describe-surface`,
  `graft/list-customizations`, `graft/save-spec`, `graft/attach-build`).
  They are **not** in `surface_capability_map()`, so customizations
  running inside Graft cannot call them.
- On **Tools → Customizations** (and the Chrome extension's options page),
  when `navigator.modelContext` is present, Graft registers matching
  WebMCP tools (`graft_describe_surface`, `graft_list_customizations`,
  `graft_draft_spec`, `graft_compile_and_verify`).
- **Human-only approval.** Neither the Abilities API nor WebMCP exposes an
  approve tool. External agents can inspect, draft, compile, and verify;
  granting scopes remains a human click in wp-admin or the extension.

### 2. Plain-English spec drafting ("Describe what you want")

- `draftSpec()` in `@swissspidy/graft-core` turns a plain-English request
  into a valid Graft Markdown spec against the host's surface, validating
  and retrying with errors, and returning clarifying questions when the
  request is ambiguous or subjective.
- `POST /graft/v1/generate` accepts `purpose: "draft"` alongside `checks`
  and `ui`, and the wp-admin authoring screen offers a "Describe what you
  want" input above the spec editor.

### 3. Bounded runtime AI capabilities (`ai.classify`, `ai.extract`)

- WordPress registers `graft/ai-classify` and `graft/ai-extract` under a
  new `ai:read` scope (mapped to `edit_posts`). Both are registered
  unconditionally so the site's surface hash stays stable whether or not
  an AI provider is configured.
- Each call has a closed JSON input/output schema, no tool loop, explicit
  `<untrusted_text>` data delimiters, and a daily site-wide call budget
  (`graft_ai_capability_daily_limit`, default 200).
- `ai:read` is excluded from default `self_service_scopes()` so non-admins
  cannot self-approve customizations that spend AI calls.
- Short-circuit filters (`graft_pre_ai_classify`, `graft_pre_ai_extract`)
  let the verification sandbox answer deterministically from check
  fixtures without calling a live model.

### 4. Nightly WordPress plugin and browser extension release channels

- `.github/workflows/demo.yml` builds a timestamped nightly WordPress
  plugin archive (`0.1.0.YYYYMMDD.HHMMSS-<sha>`) with `Update URI` stamped
  to `https://swissspidy.github.io/graft/wordpress/update.json`, publishes
  `wordpress/graft.zip`, `wordpress/graft-<version>.zip`,
  `wordpress/update.json`, and `wordpress/archives.json`, and carries
  forward up to 10 previous versioned archives so cached update checks do
  not 404.
- `includes/updater.php` pins downloads to HTTPS on the `Update URI` host,
  cross-checks the unpacked `graft.php` Version header against the offered
  version, and restores active state if a package fails verification.
- The same workflow builds and publishes nightly browser extension archives:
  - Chrome: `https://swissspidy.github.io/graft/chrome-extension/graft-chrome-extension.zip`
    (with a monotonic MV3 numeric `version`, readable `version_name`, and
    `latest.json`, plus a `graft-chrome-extension` workflow artifact) for
    local testing via `chrome://extensions` → **Load unpacked**.
  - Firefox: `https://swissspidy.github.io/graft/firefox-extension/graft-firefox-extension.xpi`
    (Manifest V3 with `background.scripts`, `sidebar_action`, and
    `browser_specific_settings.gecko` pointing `update_url` at
    `https://swissspidy.github.io/graft/firefox-extension/updates.json`
    with SHA-256 `update_hash`, `latest.json`, `archives.json` carrying
    forward up to 10 previous versioned `.xpi` files so cached update
    checks do not 404, and a `graft-firefox-extension` workflow
    artifact). Because the `.xpi` is unsigned, install it in Firefox
    Developer Edition or Nightly with `xpinstall.signatures.required`
    disabled, or load the unpacked build temporarily via
    `about:debugging`.

## Consequences

- External MCP/WebMCP agents and non-technical users can author Graft
  customizations while keeping Graft's sandbox verification, capability
  gateway, and human approval boundary intact.
- Adding `ai.classify` and `ai.extract` updates the WordPress surface hash;
  existing builds are re-stamped and re-verified.
- Installing `https://swissspidy.github.io/graft/wordpress/graft.zip` on a
  WordPress 7.1+ site receives automatic nightly updates from `main`.
