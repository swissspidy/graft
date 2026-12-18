---
"@swissspidy/graft-core": patch
---

Use prototype-safe own-property lookups across build validation, surface validation, spec validation, verification, upgrades, and the cfworker schema engine. Enforce allowed keys per expectation kind and reject empty `run.trigger` selectors in `expectationProblem`, guard malformed trigger entries and unknown criterion IDs in the compiler, fix trigger capability removal and object `additionalProperties` checks in `staticCheck`, handle unregistered UI formats cleanly in `upgradeBuild`, report duplicate acceptance criteria sections even when the first is empty, and preserve `previousId` when refining a partially-invalid draft spec.
