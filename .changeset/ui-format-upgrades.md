---
"@swissspidy/graft-core": minor
"@swissspidy/graft-a2ui": minor
---

The upgrade ladder now upgrades builds whose UI is in an earlier version of their format. A `UiFormat` can report such a build (`outdated`) and offer a mechanical rewrite into the current version (`upgrade`). The ladder never re-verifies an outdated build as it is: the rewrite runs in the `migrate` rung, together with the surface's migrations, and without one the build is regenerated. `upgradeBuild` accepts the same surface as `from` and `to` for this. graft-a2ui reports builds in A2UI versions other than v1.0 as outdated (`outdatedA2UI`), and tells the compiler when the previous build it regenerates from is in an earlier version. Canary entries carry the reason a build's UI is outdated (`outdated`), and the report shows it.
