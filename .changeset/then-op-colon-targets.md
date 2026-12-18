---
'@swissspidy/graft-core': patch
'@swissspidy/graft-a2ui': patch
---

Split `events.*.then` operations at the first colon in A2UI validation and the verifier so declared data source names containing colons work consistently, while unknown trailing segments, missing colons, and `reload` targets other than `page` are still rejected or ignored.
