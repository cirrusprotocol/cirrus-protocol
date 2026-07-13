# PRIVATE_CLAIM_V1 Devnet Promotion Result

Status: **PASS**

This document records the PRIVATE_CLAIM_V1 devnet promotion evidence for a single manual devnet run.

PRIVATE_CLAIM_V1 remains a manual devnet adapter. This result is not an audit, not a privacy guarantee, not an anonymity guarantee, not a mainnet-readiness statement, and not legal/compliance/entitlement evidence.

Run ID: 20260707T233923Z

## Commits

- Program binary/source commit: 90806f90fd736fdbe98acaea5833128661a2ec9b
- Operator tooling commit: 0f4f8cf9743c81d6df20a2f068e7ce2fb63479cc

## Devnet Program

- Program ID: E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq
- Confirmed deployed binary prefix hash: ae2ecb10e09ecb8625f9e00a77fac45eb9951d831137ef7a602043cc9a791517
- Last deployed slot after upgrade: 474660907
- Upgrade signature: 1Ms3db9cnQ3CisiyQfBUohCWM5CeBgf6joA8DJMnT5QXZq9zKwYQ9dc2KGH9Fj4XnBR9GiZRRACbvcdUAZ66h3T

## Fresh Note / Snapshot / Root

- Deposit signature: 3Ls4Vpbp5TjLNdre1LfGPZm5QpPi3Jpa5WEU7Smujo5Uu6G8GgKFnhFkgrQ19eNUpL2g2xe35RijLgbuApAeRt58
- Fresh deposit leaf index: 9
- Snapshot leaf_count: 10
- Claim root: 2b02d0e07bdbb194d1e72401ccb170c32cc1e84b3cbdda79716d266c258e155c
- Root submit signature: 4z2fE1VK64hMRMsoNBSd5dcaQCGHiuaj9gXkyJqis4uQf5b6wsDyK4UDph4eVqqL7YoiVAVD8oKuv3NjYDX3AuNq
- Root present after submit: true
- allowed_roots after submit/send: 7/10

## Simulate

- positiveSimulationOk: true
- positiveUnitsConsumed: 113195
- positiveEventObserved: false
- allNegativesRejected: true
- wrong_intent_hash: ClaimIntentHashMismatch
- expired_slot: ClaimExpired
- wrong_circuit_version: InvalidCircuitVersion
- rehearsalOk: true

## Live Send

- Signature: 2V4M1C1XTwdgBJDq9jgc7rAe19nSM7uHHT3qe1N2vqZY1KfWrw57k4HM6QEKSNetkqKATPnsbXybZtfz8s68Xwvn
- Submitter: FTu67mwyPuoaRB7U3zewHfAmRXvHC7y7zEt5a5eEwx8o
- Claim nullifier: 1ec0833ed261339697030450ab3beeeeb80a1931cf2c062d82383f1e78d6a539
- Claim intent hash: 224a7a768c4dadfab3589c10205a9fa5433708cbf03b1c121c7845045e7028ef
- Nullifier marker: CT2dgfat7j4zEY5GgTaVDgKvRFCRVMeLFXwJRWKfCVXS
- markerUsed: true
- eventObserved: false
- replay attempted: false

## Scope Boundaries

- Devnet only.
- Not audited.
- Not mainnet-ready.
- Not a privacy guarantee.
- Not an anonymity guarantee.
- Not legal/compliance/entitlement evidence.
- Claim adapter moved no SOL and emitted no event.

## Post-Send Marker / Repo Scan

- Nullifier marker account verified after send.
- Marker owner: E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq
- Marker account space: 9 bytes
- Replay attempted: false
- Replay note: the live-send invocation did not include replay flags. The existing runner supports replay only immediately after the same successful send invocation; rerunning --send after marker consumption is not the intended replay path.
- Substitute evidence: marker was absent before send and program-owned/used after send.
- Repo artifact/secret scan: clean; matches were tracked source/test/library files, not generated secrets, witness, proof, public JSON, or claim-input files.
