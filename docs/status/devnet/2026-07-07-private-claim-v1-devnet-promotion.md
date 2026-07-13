# Devnet PRIVATE_CLAIM_V1 promotion — 2026-07-07

> **Scope:** Guarded manual devnet promotion of the `PRIVATE_CLAIM_V1` adapter
> (adapter #2). A fresh sacrificial note was deposited, a claim root submitted, a
> Groth16 claim proof generated and accepted on devnet, and the note's **global**
> nullifier consumed by a single live claim. No SOL moved and no event was
> emitted. Final verdict: **PASS**.
>
> This is an **index/summary** record. The authoritative evidence is
> [`../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md);
> the adapter spec is
> [`../../adapters/PRIVATE_CLAIM_V1.md`](../../adapters/PRIVATE_CLAIM_V1.md) and the
> procedure is
> [`../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md`](../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md).
>
> **Devnet alpha only. Manual, guarded promotion. Unaudited. Not mainnet-ready.
> Not production-ready. Not a privacy, anonymity, or legal/compliance/entitlement
> guarantee. Not for real funds.** A valid claim proof is well-formedness and
> uniqueness — it is not claim truth, entitlement, identity correctness, or safe
> metadata.

---

## What happened

A single, separately authorized, guarded manual promotion run exercised the
`PRIVATE_CLAIM_V1` path end-to-end on devnet:

1. Deposited a fresh sacrificial note (fresh leaf at index 9; snapshot leaf count
   10 after deposit).
2. Computed the claim root off-chain and submitted it to `allowed_roots` via the
   authorized root submitter; root present after submit.
3. Generated a Groth16 claim proof against the retained external proving
   artifacts (kept outside the repository) and verified it locally before send.
4. Ran the guarded runner in simulate mode: positive simulation succeeded; the
   negative/tamper cases were all rejected without consuming a nullifier.
5. Executed a single live claim send. The deployed verifier accepted the proof,
   the global nullifier marker was created (`used = true`), no SOL moved, and no
   event was emitted.
6. Verified the nullifier marker account after send and ran a repo
   artifact/secret scan (clean).

The run is recorded, with its per-step evidence and redaction checklist, in the
promotion result doc referenced above (Run ID `20260707T233923Z`).

---

## Program and deployment

| Field | Value |
|---|---|
| Program ID | `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq` (unchanged by promotion) |
| Program binary / source commit | `90806f90fd736fdbe98acaea5833128661a2ec9b` |
| Operator tooling commit | `0f4f8cf9743c81d6df20a2f068e7ce2fb63479cc` |
| Last deployed slot after upgrade | `474660907` |
| Upgrade signature | `1Ms3db9cnQ3CisiyQfBUohCWM5CeBgf6joA8DJMnT5QXZq9zKwYQ9dc2KGH9Fj4XnBR9GiZRRACbvcdUAZ66h3T` |

The deployed claim handler + VK provenance (VK sha256
`46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8`) is recorded
in the result doc and the adapter spec.

---

## Fresh note, claim root, and allowed-roots

The fresh note was sacrificial. No secret, witness, Merkle path, blinding, or
nullifier preimage is recorded here or in the result doc.

| Field | Value |
|---|---|
| Deposit signature | `3Ls4Vpbp5TjLNdre1LfGPZm5QpPi3Jpa5WEU7Smujo5Uu6G8GgKFnhFkgrQ19eNUpL2g2xe35RijLgbuApAeRt58` |
| Fresh deposit leaf index | 9 |
| Snapshot leaf count after deposit | 10 |
| Claim root | `2b02d0e07bdbb194d1e72401ccb170c32cc1e84b3cbdda79716d266c258e155c` |
| Root submit signature | `4z2fE1VK64hMRMsoNBSd5dcaQCGHiuaj9gXkyJqis4uQf5b6wsDyK4UDph4eVqqL7YoiVAVD8oKuv3NjYDX3AuNq` |
| Root present after submit | `true` |
| `allowed_roots` after submit/send | 7/10 |

---

## Simulate and negative cases

| Field | Value |
|---|---|
| `positiveSimulationOk` | `true` |
| `positiveUnitsConsumed` | 113,195 |
| `positiveEventObserved` | `false` (no-event policy in force) |
| `allNegativesRejected` | `true` |
| Wrong intent hash | rejected — `ClaimIntentHashMismatch` |
| Expired slot | rejected — `ClaimExpired` |
| Wrong circuit version | rejected — `InvalidCircuitVersion` |

Every negative case failed before any nullifier write; no failed check consumed a
note.

---

## Live claim send

| Field | Value |
|---|---|
| Transaction signature | `2V4M1C1XTwdgBJDq9jgc7rAe19nSM7uHHT3qe1N2vqZY1KfWrw57k4HM6QEKSNetkqKATPnsbXybZtfz8s68Xwvn` |
| Submitter | `FTu67mwyPuoaRB7U3zewHfAmRXvHC7y7zEt5a5eEwx8o` |
| Claim nullifier | `1ec0833ed261339697030450ab3beeeeb80a1931cf2c062d82383f1e78d6a539` |
| Claim intent hash | `224a7a768c4dadfab3589c10205a9fa5433708cbf03b1c121c7845045e7028ef` |
| Nullifier marker PDA | `CT2dgfat7j4zEY5GgTaVDgKvRFCRVMeLFXwJRWKfCVXS` |
| `markerUsed` | `true` |
| `eventObserved` | `false` |
| Marker owner (post-send) | `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq` |
| Marker account space | 9 bytes |

The claim adapter moved no SOL, emitted no event, and consumed the global
nullifier exactly once. Consumption is observable only through the marker account
(and transaction history), not through the event stream — see the adapter spec's
event-policy section.

---

## What this record does not establish

- **Not automated or permissionless.** This was one manually driven, guarded run;
  there is no automated or public claim path.
- **Not mainnet-ready and not production-ready.** Devnet-alpha success is not
  mainnet readiness; the proving artifacts come from a single-machine,
  single-contribution dev rehearsal, not a production ceremony.
- **Not audited.** This codebase has not been independently audited.
- **Not a privacy or anonymity guarantee.** Adapter rarity, claim-context
  linkability, submitter metadata, and deposit→claim timing remain observable per
  the adapter's `metadata_profile`.
- **No entitlement or legal/compliance meaning.** The chain records only that a
  valid note was consumed under a bound claim intent; what that means is an
  off-chain interpretation contract out of scope here.

---

## References

- Authoritative evidence:
  [`../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md)
- Adapter spec:
  [`../../adapters/PRIVATE_CLAIM_V1.md`](../../adapters/PRIVATE_CLAIM_V1.md)
- Promotion plan (procedure):
  [`../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md`](../../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md)
- Adapter registry:
  [`../../adapters/README.md`](../../adapters/README.md)
- Reference withdraw live-send record (adapter #1):
  [`2026-06-08-withdraw-zk-live-send-smoke.md`](2026-06-08-withdraw-zk-live-send-smoke.md)
