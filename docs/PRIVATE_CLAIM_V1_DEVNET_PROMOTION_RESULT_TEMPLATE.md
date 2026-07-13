# PRIVATE_CLAIM_V1 devnet promotion result — TEMPLATE

> **This is an unfilled template, not a result.** The completed promotion run
> is recorded in its own filled result at
> [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md);
> the existence of this template file is not itself promotion evidence. This
> scaffold is retained for producing such a result: copy to
> `docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md` after a separately
> authorized promotion run (see
> [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md)),
> fill every `<placeholder>`, complete the redaction checklist, and commit the
> copy — never edit this template as if it were a result.
>
> This template/result does not by itself imply mainnet readiness, audit
> status, privacy, entitlement, identity correctness, or legal/compliance
> meaning.

---

## 1. Header / status

| Field | Value |
|---|---|
| Date | `<YYYY-MM-DD>` |
| Operator | `<operator id — role name, not a personal secret>` |
| Repo commit | `<promoting commit sha>` |
| Branch | `<branch>` |
| Promotion mode | `<simulate-only / live-send>` |
| **Final verdict** | **NOT RUN** `<change to PASS / FAIL / PARTIAL only when filled>` |

This template/result does not by itself imply mainnet readiness, audit
status, privacy, entitlement, identity correctness, or legal/compliance
meaning.

## 2. Promotion decision

- **Why this run was executed:** `<reason / authorization reference>`
- **Live send authorized:** `<yes — by whom, when / no — simulate-only>`
- **Value-backed sacrificial note used:** `<yes — denomination, forfeiture
  acknowledged in writing / no — minimal-denomination note>`
- **No-event policy accepted for this run:** `<yes — marker-account
  observability accepted / no — promotion deferred>`

All four decisions must have been recorded **before** the first devnet
transaction (plan section 4).

## 3. Deployment / program evidence

| Field | Value |
|---|---|
| Program id | `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq` (must be unchanged) |
| Deployed binary / promoting commit | `<build provenance: commit sha, upgrade signature, slot>` |
| Upgrade procedure | per [`DEVNET_UPGRADE_RUNBOOK.md`](DEVNET_UPGRADE_RUNBOOK.md): `<record reference>` |
| Config PDA | `<config PDA address>` |
| Claim handler + VK present | `<evidence: IDL snapshot match, VK sha256 in deployed binary source == 46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8>` |
| Paused status | `<paused = false at execution time — evidence>` |
| Chain id | `<on-chain config chain_id>` |
| Root / nullifier accounts used | `<allowed-roots entries touched; nullifier marker PDA address>` |

## 4. Artifact provenance

| Field | Value |
|---|---|
| Circuit | `circuits/PRIVATE_CLAIM_V1.circom`, `circuit_version = 1` |
| Verification key | `zk_vk_private_claim_v1.rs`, expected sha256 `46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8` |
| Proving key | `<zkey sha256, must match artifact metadata and manifest>` |
| Artifact manifest | `tests/fixtures/zk/private_claim_v1/artifact_manifest.json` — `<matched / mismatch>` |
| Retained external artifact dir | `<retained-artifact-dir>` (placeholder only — do not record a real local path) |
| Checksums verified | `<zkey / wasm / exported-VK hash table, or reference to the check output>` |

Secrets, proving material, witnesses, and proof files are **never**
committed. If any check above failed, the run stops and section 8 records it.

## 5. Public inputs

Locked order — must be exactly:

```text
public[0] = claim_root
public[1] = claim_nullifier
public[2] = claim_intent_hash        // nPublic = 3; there is no public[3]
```

| Field | Value |
|---|---|
| `claim_root` | `<hex — record only if already public on-chain; else "redacted (simulate-only)">` |
| `claim_nullifier` | `<hex — same rule>` |
| `claim_intent_hash` | `<hex — same rule>` |
| `circuit_version` | `1` |
| `expiry_slot` | `<slot>` |
| `chain_id` | `<value — read from config on-chain, not a Groth16 public input>` |
| Config/program binding | `<program id + config PDA + submitter bound into claim_intent_hash — confirmed / not confirmed>` |

No recipient, relayer, fee, amount, or any settlement field is a public
input for this adapter; `claim_context_commitment` is an opaque instruction
argument, not a public input.

## 6. Execution evidence

| Step | Result |
|---|---|
| Artifact check (fail-closed) | `<pass / fail — reference>` |
| Fresh note / secret handling | `<summary only: fresh secret + blinding generated client-side, never logged or committed; deposit signature + slot. NEVER the secret itself>` |
| Claim root setup | `<root computed by indexer, submitted via authorized root submitter; signature + slot; presence in allowed set confirmed>` |
| Proof generation | `<local snarkjs verify pass; tampered-signal check failed as expected — pass/fail>` |
| Simulation | `<success / failure; compute units; error if any>` |
| Live send (optional) | `<not authorized / not run / success / failure>` |
| Transaction signature | `<signature + slot, live send only; else N/A>` |
| Explorer / log references | `<links or "none">` |
| Local files generated + cleanup | `<scratch dir created outside repo; deleted and verified absent; repo artifact scan clean>` |

## 7. Success criteria checklist

Mirrors plan section 6 — every box must be checked for a PASS verdict.

- [ ] Proof accepted on devnet by the deployed verifier
- [ ] Public inputs match the locked order exactly (`nPublic = 3`)
- [ ] Global nullifier consumed exactly once (marker PDA program-owned,
      `used = true`, created by the success transaction)
- [ ] Replay rejected with `NullifierAlreadyUsed`, marker unchanged
- [ ] Tamper / mismatch cases rejected without consuming any nullifier
      (at minimum: wrong intent hash, expired slot, wrong circuit version)
- [ ] No SOL settlement effect (pool lamports and data unchanged; no
      recipient / relayer / fee anywhere)
- [ ] No event emitted (no-event policy still in force)
- [ ] No witness/secret leakage in logs, evidence, or committed files
- [ ] This result doc contains no raw secret, witness value, private note
      material, proof bytes, or real local artifact path

## 8. Failure / ambiguity handling

Fill only the rows that occurred; write `did not occur` otherwise.

| Event | Record |
|---|---|
| Simulation failed | `<classification: artifact drift / missing root / intent-hash mismatch / binary drift; no on-chain effect — confirmed>` |
| Live send failed | `<signature, error code, slot; marker PDA verified absent — confirmed>` |
| Nullifier marker ambiguous | `<how resolved: marker queried until finalized; note treated as possibly consumed; secret never reused>` |
| Transaction landed, evidence incomplete | `<what is missing, why, and what was re-collected>` |
| Evidence retained | `<failing signatures, error codes, slots, account snapshots — where recorded>` |
| Status after this run | `<remains "not yet devnet-promoted as a live public adapter" unless section 9 recommends otherwise on a full PASS>` |

## 9. Status recommendation

Exactly one:

- [x] **Keep not promoted** (template default — any FAIL / PARTIAL / NOT RUN)
- [ ] **Promote to devnet-promoted** (requires: verdict PASS, live send, all
      section-7 boxes checked, decisions recorded, reviewer sign-off)
- [ ] **Partial / blocked** — `<what blocks, and the follow-up needed>`

**Required follow-up PRs:** `<list — e.g. the status-flip docs PR (registry
row + adapter spec status), or fixes discovered during the run>`

**Allowed wording after a full PASS (and only after):**
"devnet-promoted as a live public adapter"; "one live devnet claim completed
end-to-end"; registry status mirroring `WITHDRAW_SOL_V1`'s form. Every
allowed phrase must still carry the standing caveats (devnet-alpha only,
unaudited, non-promotable trusted setup, a valid claim is not privacy /
claim truth / entitlement / identity correctness / safe metadata).

**Forbidden before success:** "devnet-promoted", "live on devnet",
"deployed on devnet", or any equivalent applied to `PRIVATE_CLAIM_V1`.

**Forbidden always:** "anonymous claims", "private claims" as an
unqualified property, "production ready", "audited", "entitlement",
"mainnet ready".

## 10. Appendix

### Commands run

`<list the exact commands executed, in order, with their sending behavior
made explicit — e.g. "simulation only, no send">`. This template ships with
**no** commands; no command referenced by a result may send a transaction by
default.

### Redaction checklist (complete before committing the filled copy)

- [ ] No note secret, claim blinding, witness value, Merkle path, or
      nullifier preimage anywhere in this document
- [ ] No proof bytes or proof/public JSON blobs
- [ ] Public-input values recorded only if already public on-chain
- [ ] No real local filesystem path for retained artifacts (placeholder
      only)
- [ ] No private keys, keypair files, or RPC credentials
- [ ] Scratch material deleted and repo artifact scan clean (section 6)

### Reviewer checklist

- [ ] Verdict is consistent with section 7 (PASS requires every box)
- [ ] Section 9 wording rules respected everywhere in the diff
- [ ] Status flip (if recommended) is in a separate follow-up PR, not
      smuggled into this result
- [ ] Redaction checklist completed truthfully
- [ ] Decisions in section 2 predate the first devnet transaction

### References

- Promotion plan:
  [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md)
- Adapter spec:
  [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md)
- Conformance checklist:
  [`adapters/CONFORMANCE_CHECKLIST.md`](adapters/CONFORMANCE_CHECKLIST.md)
- Stage 5C rehearsal result:
  [`PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md`](PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md)
