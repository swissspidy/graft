---
"@swissspidy/graft-core": patch
---

Add optional `HostGuide.implicitUsers` so `compileSpec` accepts checks whose `view_as` names a viewer the host sandbox always provides without listing it in `fixtures.users` (such as `"you"` on single-person hosts like `chrome`).
