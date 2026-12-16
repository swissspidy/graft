# ADR 0019: Upgrading builds when their UI format moves on

- Status: Accepted
- Date: 2026-12-15
- Builds on: [ADR 0001](0001-architecture.md) (section 7, the upgrade ladder), [ADR 0009](0009-a2ui.md)

## Context

The upgrade ladder takes a build from one surface to another when the
host changes. A second kind of change makes a build stale without any
host change: Graft's renderer starts drawing a new version of the UI
format. The move from A2UI v0.9 to v1.0 was one. Every stored build had
to be compiled again by hand, and a site that still held v0.9 builds
would have served them to a renderer that could not draw them.

Rewriting the build while the page renders is not an option. Viewers
would then get something that was never verified. Graft rests on the
rule that what is verified is what is served.

## Decision

### A format change runs the ladder

A UI format can say that a build is in an earlier version of the format
(`UiFormat.outdated`), and can offer a mechanical rewrite into the
current one (`UiFormat.upgrade`). The ladder treats an outdated build
like a build that needs a migration:

- An outdated build never reaches `reverify`: it cannot be served as it
  is, so the ladder starts at `migrate`, or later if the surface changed
  in a way that starts it later.
- In the `migrate` rung, the format's rewrite runs first, then the
  surface's migrations. The candidate is validated and verified with the
  frozen checks like any other. When it passes, the outcome is
  `migrated`, which activates automatically.
- Without a rewrite, or when the rewrite does not produce a valid
  build, the ladder escalates as usual: to `reanchor` when the slot is
  affected, then to `regenerate`. The compiler is told that the
  previous build is in an earlier version of the format, so it keeps
  what the build shows and does but writes it in the current syntax.
- `from` and `to` may be the same surface.

A rewrite is written once per version pair, in the format's package. It
is worth writing when many builds would otherwise be regenerated. When
there is none, regeneration is the general fallback: it needs a model,
and its result must pass the same frozen checks.

graft-a2ui reports builds in A2UI versions other than v1.0 as outdated.
It has no rewrite from v0.9, so v0.9 builds are regenerated.

### WordPress treats a protocol change like a surface change

- The plugin records the UI protocol it draws (`graft_ui_protocol`) next
  to the surface hash. When either changes, active versions without a
  verified build for the current surface in the current protocol move to
  `upgrading`, as after a WordPress update.
- A build in another protocol is never served (`not_served_reason` gives
  `outdated_ui`), even before that check runs. Approving a version whose
  build is in another protocol leaves it `upgrading`, not active.
- The protocol and surface are recorded only after every version was
  handled, so a request cut short leaves the rest to the next one.
- An upgraded build puts a version back only while it still owns the
  active slot. A version activated in the meantime is not superseded by
  an older one that finishes upgrading later. **Check and upgrade** then
  says that the build was saved but the version is not shown again.
- Tools → Customizations lists those versions under **Check and upgrade**.
  The ladder runs in the browser and verifies each candidate in
  Playground. Where the policy allows writing customizations, its last
  rung recompiles through the site's AI client. A version that is still
  upgrading with a verified build already saved, because a request was
  cut short, is listed too: its build is checked again and attached.
- A site takes only builds in the protocol it draws: before the update
  it refuses a build in the new protocol, and after it a build in the
  earlier one is not ready, whatever its surface. A protocol change
  therefore always leaves a gap, with or without a surface change, that
  lasts until a build in the new protocol is installed.
- Managed bundles keep that gap short. A bundle in a protocol ahead of
  the site is skipped, and the protocol is part of the sync digest, so
  the first admin or REST request after the update installs it. It
  replaces a build in an earlier protocol for the same surface and keeps
  a current one. A sync cut short after saving the build finishes it on
  the next run. **Check and upgrade** does not replace a build a
  maintainer shipped, and the version says that their next bundle does.
  A build made on the site for a managed customization, for a surface
  the bundle has none for, is the site's: **Check and upgrade** and the
  REST route replace it. Only the bundle installer marks a build as the
  maintainer's (`runner: managed`), whatever runner the bundle carries,
  and a sync marks a build it kept from an earlier install the same way
  when it is the one the bundle ships. The installer approves a version
  only when the build for the live surface is the maintainer's: a build
  made on the site that needs more than the grant waits, until the
  maintainer's next bundle ships a build for that surface and replaces
  it. A version that waits for a wider grant after an upgrade takes
  upgraded builds as an upgrading one does, so that build may need the
  wider grant too. A build stored unverified is attached again from the
  bundle, not only marked.
- **Check and upgrade** says before it starts when rebuilding would send
  a customization's spec, checks and earlier build to the site's AI
  service.

### EmDash and the extension hold outdated builds back

Neither host runs the ladder on its own after an update. Both stop
serving a build in an earlier protocol, say why, and take a replacement
through the path they already use for new builds.

- EmDash serves an active version only when its build is in the current
  protocol, as it already requires the current surface. The Manage tab
  says that the version was built for an earlier version of Graft. To
  upgrade, export the site with `graft site pull`, run
  `graft canary --regenerate --out <dir>` with the site's surface as
  both `--from` and `--to`, and install each upgraded build with
  `graft site install`. Its verified build goes live at once when it
  needs no scope beyond the grant. The canary report names the outdated
  builds, with or without `--regenerate`.
- The extension treats such a build like one for another surface: it is
  not served, previewed or triggered, and the options page says why.
  Its builds come only from the bundles it ships, and every update of
  the extension installs them again. A bundle compiled for the new
  version replaces the build and keeps the grant while the spec version
  is the same. To make one, compile the spec again and write the bundle
  (`bundle:extension`). `drift:extension --spec` lists an outdated build
  as a failed upgrade: it has no model to regenerate with.

## Consequences

- An update of Graft that changes the UI format no longer requires every
  customization to be compiled again by hand. On WordPress,
  customizations disappear until an administrator runs **Check and
  upgrade**, or, for managed ones, until the first admin or REST request
  installs the maintainer's bundle. They always disappear for a while.
- A format change that comes with a rewrite costs no model calls. One
  without a rewrite costs one compile per customization.
- The WordPress plugin does not run the ladder on the server, so a site
  with no administrator visit keeps those customizations hidden. This is
  the same trade-off as for surface changes (ADR 0001).
- Regeneration compiles the spec, as it always has, so the rebuilt
  customization goes where the spec puts it. A build that was
  re-anchored to another slot moves back to the spec's slot when that
  slot exists and the frozen checks pass there. Otherwise, without a
  rewrite, it fails to upgrade and needs its spec edited and compiled
  again. The same holds for a build that needs scopes the spec does not
  request.
- A hidden customization's triggers do not run either, and the events
  they missed are not replayed once it is back. A run that was queued
  before the update and comes due during the gap is dropped, not
  deferred. The same holds after a surface change.
- On EmDash and in the extension, an outdated customization stays
  hidden until someone runs the canary or ships a new bundle. Neither
  host compiles on its own.
