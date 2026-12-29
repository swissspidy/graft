# Working on Graft

Instructions for coding agents and contributors. See [README.md](README.md)
for what Graft does and [docs/adr](docs/adr) for design decisions.

## Where things come from

Change only sources and regenerate everything derived from them:

| What you want to change | Edit | Regenerate with | Checked by |
| --- | --- | --- | --- |
| Core, A2UI, renderer, CLI | `packages/*/src` | nothing | `pnpm typecheck`, `pnpm test` |
| Published packages (`packages/core`, `packages/a2ui`) | its `src` + a changeset | `pnpm changeset` | `pnpm test:packages` |
| What WordPress offers builds | `hosts/wordpress/plugin`, `hosts/wordpress/adapter` | `pnpm surface:generate` | `pnpm surface:generate --check` |
| Agency example site | `hosts/wordpress/playground/sites/riverside.php` | `pnpm surface:agency`, then `pnpm bundle:agency` | `pnpm surface:agency --check`, `pnpm verify:agency` |
| What EmDash offers builds | `hosts/emdash/adapter/src` | `pnpm surface:emdash`, `pnpm manifest:emdash` | the same with `--check` |
| What the browser extension offers builds | `hosts/chrome-extension` | `pnpm surface:extension`, `pnpm bundle:extension` | `pnpm surface:extension --check`, `pnpm verify:extension` |
| An example customization | `examples/**/specs/*.md` | `pnpm graft compile` (`ANTHROPIC_API_KEY`, or `GEMINI_API_KEY` with `--model gemini-*`) | `pnpm validate:examples`, `pnpm check:builds`, `pnpm verify:*` |
| A build's `refs`, spec hash, or surface hash | nothing (computed) | `pnpm graft build <build> --surface <surface> --spec <spec> --fix-refs` | `pnpm check:builds` |
| A canary tenant | `fixtures/canary/**` | as for an example | `pnpm test:canary`, `pnpm test:canary:emdash` |

Never hand-edit generated files: `hosts/**/surfaces/*.json`,
`examples/agency/surface.json`, `hosts/emdash/adapter/emdash-plugin.jsonc`,
bundles (`examples/agency/managed`, `examples/chrome-extension/bundles`,
`examples/browser/bundles`), or a build's `refs`, `spec`, and `surface`
fields. `hosts/wordpress/plugin/build/` is build output (`pnpm build`) and is
not checked in.

## Verification

Run the fast suite on every change:

```sh
pnpm typecheck && pnpm test && pnpm validate:examples && pnpm check:builds
```

Also run the slow suites for every host you touched from the README's Tests
table (e.g. `pnpm test:wp` and `pnpm verify:examples` for WordPress). They
boot Playground, EmDash, or Chromium and need network access on first run; if
you cannot run one locally, say which one and why. With PHP 8.3 installed, prefix
the WordPress ones with `GRAFT_PHP=native`: minutes become seconds.

## Invariants

- Never edit a build's frozen checks to make it pass. When a check fails, the
  build, the host, or the spec is wrong.
- Never use `--fix-refs` to re-stamp a build after changing a spec's criteria,
  mount, audience, or permissions—recompile it instead (or stop and say so if
  no API key is available).
- Never bypass the capability gateway, or widen a scope, slot, or audience to
  make something work.
- Acceptance criteria must be objectively testable (never "looks clean").
- Any change to `packages/core` or `packages/a2ui` requires a changeset. The
  other workspace packages are private and need none.

## Conventions

- Node 24+ and pnpm. TypeScript runs directly via `tsx`; `build*` scripts only
  bundle clients and packages (`pnpm build`, `build:emdash`,
  `build:extension`, `build:packages`).
- PHP 7.4+ compatibility in `hosts/wordpress/plugin` and
  `hosts/wordpress/playground` (`pnpm test:wp` runs on both PHP 7.4 and 8.4).
- Tabs for indentation; ESM imports with `.ts` extensions.
- Diagnostics have a stable `code` (`build-refs-mismatch`) and an actionable
  message; tests assert on codes.
