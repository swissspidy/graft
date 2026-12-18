---
'@swissspidy/graft-core': patch
'@swissspidy/graft-a2ui': patch
---

Split `events.*.then` operations at the first colon in A2UI validation and the verifier so declared data source names containing colons work consistently, while unknown trailing segments, missing colons, and `reload` targets other than `page` are still rejected or ignored. Also run queued `refresh:<source>` operations after `remove-row:<source>` in the verifier (and skip them when `reload:page` re-renders) to match `GraftRoot`.
