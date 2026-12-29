---
"@swissspidy/graft-core": minor
---

Add optional `Surface.environment` contract metadata (placement kind, optional Ed25519 public key, isolation profile, and mandatory positive runtime ceilings, hashed automatically by `hashSurface()`), pure Web Crypto Ed25519 identity helpers (`fingerprintPublicKey`, `buildChallengePayload`, `signChallenge`, `verifyChallengeSignature`), `sandbox-probe/1` boundary report validation and admission checks (`validateBoundaryReport`, `checkBoundaryAdmission`), `voicebox-transport/1` transfer bundle validation (`validateVoiceboxBundle`), and `GuardTracker.acquireConcurrency()` across both the main and `./runtime` entry points.
