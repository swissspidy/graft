# A2UI compile benchmark (December 2026, Gemini)

28 end-to-end A2UI compile runs through Graft's real pipeline (`compileSpec`:
checks written from the acceptance criteria first and frozen, then an A2UI
surface built against them, max 3 attempts per phase), each candidate verified
in a throwaway WordPress 7.1 (Playground) or EmDash 1.7 sandbox.

This replaces the pre-A2UI tree benchmark from [Issue #23](https://github.com/swissspidy/graft/issues/23)
(October 2026) with reproducible A2UI runs and committed raw logs:
[`2026-12-a2ui-gemini.jsonl`](2026-12-a2ui-gemini.jsonl) (28 records, zero
infrastructure errors).

## Summary

Setup: 14 example specs (all 9 WordPress specs, including the two previously
handwritten specs `kanban-board` and `waiting-too-long`, plus all 5 EmDash
specs) × 2 Gemini models × 1 run = **28 compiles**.

| Model | Verified | First try | Rescued on retry | Failed | Median model time | Avg tokens (in / out / thoughts) |
| --- | --- | --- | --- | --- | --- | --- |
| `gemini-4-neon` | 10/14 (71%) | 10 | 0 | 4 | 168 s | 15.0k / 2.6k / 31.5k |
| `gemini-3.8-flash` | 9/14 (64%) | 8 | 1 | 5 | 168 s | 16.9k / 2.7k / 38.0k |
| **Total** | **19/28 (68%)** | **18** | **1** | **9** | | |

By host:

- **EmDash:** 8/10 (80%) — both models passed 4/5 specs on the first try.
- **WordPress:** 11/18 (61%) — `gemini-4-neon` passed 6/9 (all first try),
  `gemini-3.8-flash` passed 5/9 (4 first try, 1 rescued on attempt 2).

## Per-spec results

Attempts are `(checks, ui)`. `ref` is how many checks from the checked-in
reference build passed when run against the freshly compiled build (disagreements
are mostly column labels, action ids and wording left open by the spec).

| Host / Spec | `gemini-3.8-flash` | `gemini-4-neon` |
| --- | --- | --- |
| `emdash/drafts-glance` | verified (1, 1) · ref 3/3 | verified (1, 1) · ref 3/3 |
| `emdash/go-live` | failed (1, 3) | failed (1, 3) |
| `emdash/publish-queue` | verified (1, 1) · ref 5/5 | verified (1, 1) · ref 5/5 |
| `emdash/stale-drafts` | verified (1, 1) · ref 0/5 | verified (1, 1) · ref 0/5 |
| `emdash/status-board` | verified (1, 1) · ref 4/7 | verified (1, 1) · ref 4/7 |
| `wordpress/headline-check` | failed (1, 3) | verified (1, 1) · ref 0/6 |
| `wordpress/kanban-board` | failed (1, 3) | failed (1, 3) |
| `wordpress/pending-by-author` | verified (1, 1) · ref 5/5 | failed (1, 3) |
| `wordpress/publish-checklist` | failed (1, 3) | verified (1, 1) · ref 2/13 |
| `wordpress/quick-approve` | failed (1, 3) | failed (1, 3) |
| `wordpress/review-queue` | verified (1, 1) · ref 4/5 | verified (1, 1) · ref 4/5 |
| `wordpress/stale-drafts` | verified (1, 1) · ref 0/5 | verified (1, 1) · ref 0/5 |
| `wordpress/waiting-posts` | verified (1, 1) · ref 3/3 | verified (1, 1) · ref 3/3 |
| `wordpress/waiting-too-long` | verified (2, 2) · ref 8/9 | verified (1, 1) · ref 8/9 |

## Previously handwritten specs

- **`waiting-too-long` (triggers + Dashboard widget):** both models compiled
  and verified it from scratch (`gemini-4-neon` on the first try,
  `gemini-3.8-flash` on attempt 2), and both builds passed 8/9 of the
  handwritten reference checks.
- **`kanban-board` (drag-and-drop columns):** 0/2. `gemini-3.8-flash` kept
  emitting an invalid `values` key inside `Button.checks`; `gemini-4-neon`
  passed validation and most checks, failing only `columns` and `not-offered`
  (extra posts appearing in the `publish` column). The checked-in
  `examples/builds/kanban-board.json` remains handwritten.

## Why the 9 runs failed

- **Hidden containers vs. `direct: true` checks (5/9 failures):** both models
  failed `emdash/go-live` and `wordpress/quick-approve`, and `gemini-4-neon`
  failed `wordpress/pending-by-author`, on the same pattern: a frozen check
  calls an action with `"direct": true` to verify the host refuses it, but the
  UI hides a parent container (or omits the button for that row) rather than
  hiding the `Button` itself, so the snapshot has no action to call directly
  (`Step 1: no "<action>" action`). This matches the open inconsistency noted
  in [`docs/audit-2026-11.md`](../audit-2026-11.md).
- **Kanban board (2/9 failures):** schema error on `gemini-3.8-flash`; column
  filtering logic on `gemini-4-neon`.
- **Bad frozen checks (1/9 failures):** on `wordpress/headline-check`,
  `gemini-3.8-flash` wrote `cell` expectations without a `column` key
  (`Expected the "undefined" cell`), which no UI attempt could satisfy once
  frozen.
- **Checklist counts / gating (1/9 failures):** on `wordpress/publish-checklist`,
  `gemini-3.8-flash` failed text assertions for live character/word counts and
  its `publish` button stayed disabled after filling the form.

## Reproduce

Requires `GEMINI_API_KEY` (or `ANTHROPIC_API_KEY` for Claude models):

```sh
pnpm exec tsx scripts/benchmark-a2ui.ts \
  --models gemini-3.8-flash,gemini-4-neon \
  --hosts emdash,wordpress \
  --runs 1 \
  --out docs/benchmarks/2026-12-a2ui-gemini.jsonl
```
