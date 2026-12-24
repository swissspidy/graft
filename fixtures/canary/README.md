# Canary corpus

Tenants with their active customizations: either referenced from `examples/` in
`corpus.json` (so shared specs and builds live in one place) or stored in a
tenant directory (`<tenant>/<name>.md` next to `<name>.json`, as written by
`graft site pull`).

In `tenants/`: `daily-news` and `campus-blog` run the identical review queue, so
the canary upgrades it once and shares the result; `agency` runs its own variant
(`editorial-inbox`). `solo` shares the quick-approve action with `daily-news`,
and `newsdesk` runs the three Dashboard and editor widgets.

Used by `pnpm test:canary`, which runs every synthetic scenario in
`hosts/wordpress/adapter/src/canary.ts` against this corpus.

`emdash/` is the same for EmDash: `newsroom` runs the publish queue, the drafts
widget and the go-live panel, and `studio` runs the identical publish queue and
drafts widget, and the status board. Used by `pnpm test:canary:emdash`
(scenarios in `hosts/emdash/adapter/src/node/canary.ts`).
