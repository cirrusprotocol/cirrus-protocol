# PRIVATE_CLAIM_V1 — M2 Completion Summary

> Devnet-alpha only. Unaudited. This document summarizes a completed milestone
> (M2) for colleagues and future contributors. It is a bounded status summary,
> not a marketing claim and not a product announcement. Every statement here is
> constrained to what the underlying docs already record; it adds no new
> technical claim. A valid Groth16 proof under any Cirrus adapter is
> *well-formedness and uniqueness* — it is **not** privacy, anonymity,
> entitlement, identity correctness, or safe metadata.

---

## 1. Summary

M2 delivered Cirrus's **second private-action adapter**, `PRIVATE_CLAIM_V1`, from
source integration through a **guarded manual devnet promotion run** that
recorded a **PASS** ([result](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md),
[index record](status/devnet/2026-07-07-private-claim-v1-devnet-promotion.md)).
Its significance is architectural rather than commercial: it demonstrates that
the shared private-action core can validate an action whose
`settlement_effect = NONE` — an action that **moves nothing and emits no
event** — using the same core invariant as value-moving withdrawals.

`PRIVATE_CLAIM_V1` remains **devnet-only, manual, unaudited, not mainnet-ready,
and not production-ready**, and carries **no** privacy, anonymity,
legal/compliance, or entitlement guarantee. Those boundaries are intrinsic to
the milestone, not caveats bolted on after the fact.

## 2. What M2 Completed

- **Source integration.** The adapter's deterministic, validator-free suites are
  wired into the default quality gate (`npm run test:zk-indexer`): hash parity
  (TS↔Rust), circom input builder, handler boundary, committed-IDL shape, and VK
  readiness/transcription suites. None needs a network, wallet, validator, or
  non-committed artifact.
- **Local end-to-end rehearsal (Stage 5C).** A fresh proof was driven against a
  locally spawned validator with replay rejection and a full tamper matrix
  ([`PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md`](PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md)).
- **Guarded manual devnet promotion — PASS.** A single, separately authorized
  run exercised deposit → root submit → proof → simulate → one live claim on
  devnet, recorded in
  [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md)
  following the
  [promotion plan](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md).
- **Bounded status flip.** Public-facing wording moved from "not yet
  devnet-promoted" to a bounded post-promotion status across the README, the
  adapter registry, and the adapter spec — without overclaiming.
- **Status index record.** The promotion was indexed under the existing
  `docs/status/` convention
  ([record](status/devnet/2026-07-07-private-claim-v1-devnet-promotion.md),
  [index](status/README.md)).
- CI was green; the final status/index change was merged and its branch deleted.

## 3. What PRIVATE_CLAIM_V1 Is

`PRIVATE_CLAIM_V1` proves the prover holds a valid note that is a member of an
accepted root, consumes that note's **global** nullifier, and binds the action
to a domain-separated `claim_intent_hash`. That is the **entire on-chain
effect**: there is no transfer, no recipient, no relayer, no fee, no pool
debit/credit, and no event. It instantiates the core invariant as:

```text
proof + claim_root + claim_nullifier + claim_intent_hash = valid private claim
```

The `claim_*` names are adapter-specific **roles**, not new domains:
`claim_root` is a root in the existing shared allowed-roots set, and
`claim_nullifier` is the existing global nullifier under `GLOBAL_NULLIFIER_V1`.

Because consumption is global and single-use, claiming with a value-backed
generic note **permanently forfeits that note's withdrawable value** — the note
is effectively **sacrificial**. `PRIVATE_CLAIM_V1` does not move, refund, or
settle that value; the deposited lamports simply become unwithdrawable through
that note. See [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md) for
the full specification.

## 4. How It Differs From WITHDRAW_SOL_V1

Both adapters share the **same** generic note family
(`Poseidon(TAG_LEAF, secret, denomination)`), the **same** note-tree root domain,
the **same** protocol-wide global-nullifier keyspace, and the **same** core
invariant. They differ only in what the action *does*:

| Dimension | `WITHDRAW_SOL_V1` (adapter #1, frozen) | `PRIVATE_CLAIM_V1` (adapter #2) |
|---|---|---|
| Settlement effect | `SOL_TRANSFER` — lamports move atomically | `NONE` — **nothing moves** |
| Account surface | recipient + relayer + fee + pool PDA | no recipient / relayer / fee / pool PDA |
| Event policy | `NullifierConsumed` + `ZkWithdrawExecuted` | **no event of any kind** |
| Intent hash | `tx_hash`; binds pool/recipient/relayer/amounts | `claim_intent_hash`; binds **no** `pool_pda` (no settlement) |
| Domain tags | `TAG_TX = 4`, `TAG_TX_INNER = 5` | `DOMAIN_CLAIM_ACTION/CONTEXT/INTENT_V1 = 6/7/8` |
| Public inputs | `[root, nullifier_hash, tx_hash]` | `[claim_root, claim_nullifier, claim_intent_hash]` |
| Circuit + VK | own circuit + own VK | **separate** circuit + **separate** VK — nothing shared with withdraw |

Shared note family + shared root domain make the two adapters **candidate-set
compatible**: a deposited note does not reveal which adapter will consume it. The
shared global-nullifier keyspace means a note can be actioned **exactly once, by
exactly one adapter** (a note used for a claim is permanently unavailable to a
withdrawal, and vice versa).

## 5. What Was Proven On Devnet

The promotion result (verdict **PASS**) and the status index record establish,
for a single guarded manual run:

- The **deployed devnet verifier accepted a real Groth16 claim proof**.
- Public inputs were in the **locked order**, `nPublic = 3`.
- The **global nullifier was consumed exactly once**: the marker account was
  program-owned, `used = true`, 9 bytes — created by the success transaction.
- **Negative / tamper cases were rejected without consuming any nullifier**:
  wrong intent hash → `ClaimIntentHashMismatch`, expired slot → `ClaimExpired`,
  wrong circuit version → `InvalidCircuitVersion`.
- **No SOL settlement effect** and **no event** — the no-event policy held.
- The **program id was unchanged** (`E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq`),
  and the repository artifact/secret scan was clean.

## 6. What Was Not Proven

- **Not audited.** No independent audit of the circuit, VK transcription, or
  handler; no formal verification.
- **Not a privacy or anonymity guarantee.** A valid ZK proof hides the note
  opening — it does **not** hide the action. Adapter rarity,
  `claim_context_commitment` linkability, submitter metadata, and deposit→claim
  timing remain observable. **Valid ZK proof ≠ privacy guarantee.**
- **Not mainnet-ready and not production-ready.** The proving artifacts come from
  a single-machine, single-contribution dev rehearsal, not a production
  ceremony; devnet-alpha success is not mainnet readiness.
- **Not automated or permissionless.** This was one manually driven, guarded
  run; there is no automated or public claim path.
- **No entitlement, claim-truth, identity, or legal/compliance meaning.** The
  chain records only that a valid note was consumed under a bound claim intent.
  What that consumption *means* — entitlement, campaign correctness, claim
  semantics — is an off-chain interpretation contract, out of scope for V1.
- **Live replay was not re-exercised in the send itself.** Replay rejection is
  covered by the Stage 5C rehearsal and the simulate negatives; the live-send
  invocation did not include replay flags (`replay attempted: false`).

## 7. Why This Matters Architecturally

M2's core outcome is a strengthened **multi-adapter narrative**:

- Cirrus should **no longer be described as only a shielded-SOL-withdrawal
  system**. It is a Solana-native **private action adapter layer**: a shared core
  (note commitment tree, windowed allowed-roots set, protocol-wide nullifier
  keyspace, on-chain Groth16 verification) validates *private actions*, and what
  an action *does* is defined per adapter.
- `PRIVATE_CLAIM_V1`, with `settlement_effect = NONE` and no event, is the
  concrete proof that the layer supports **actions that move nothing** — value
  transfer is one instantiation of the invariant, not the invariant itself.
- Adapters are added **additively**. Each is a fixed, versioned, immutable tuple
  (circuit + locked public-input order + intent-hash schema + nullifier policy +
  VK + handler + settlement effect + event policy); an existing adapter is never
  edited in place. See [`ADAPTER_MODEL.md`](ADAPTER_MODEL.md).
- The [conformance checklist](adapters/CONFORMANCE_CHECKLIST.md) makes adapter #3
  and beyond a **repeatable process** rather than a bespoke effort. Domain tags
  are allocated through `8`; `NEXT_AVAILABLE_DOMAIN_TAG = 9`.

## 8. Bounded Status

`PRIVATE_CLAIM_V1` is exactly the following — no more, no less:

> **devnet-only · manual (guarded promotion) · unaudited · not mainnet-ready ·
> not production-ready · no privacy / anonymity / legal / compliance /
> entitlement guarantee.**

Additional bounds worth stating plainly:

- **It is not a reusable identity system.** It does not establish, store, or
  verify identities; it consumes a note under a bound claim intent and nothing
  more.
- **Entitlement, legal/compliance meaning, campaign correctness, and claim
  semantics remain off-chain and out of scope for V1.** The adapter provides no
  on-chain notion of what a claim "entitles" anyone to.
- **A valid proof is well-formedness and uniqueness, not privacy.** This holds
  for every Cirrus adapter.

## 9. Frozen / Immutable Surfaces

- **`WITHDRAW_SOL_V1`** — the frozen reference adapter; its circuit,
  public-input order, intent-hash schema, nullifier policy, handler, and events
  are never edited in place.
- **`PRIVATE_CLAIM_V1`** — immutable now that its artifacts exist: circuit,
  public-input order, intent-hash schema, verifying key (sha256
  `46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8`), and domain
  tags `6/7/8` are hash-frozen. Any change to these is a **new adapter id**, not
  an in-place edit.
- **Program id** `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq`.
- **Hard-freeze and canonical-sync surfaces** per
  [`FREEZE_MATRIX.md`](FREEZE_MATRIX.md): `attestation.rs`, `lib/crypto.ts`,
  `tests/fixtures/parity_vectors.json` (hard-freeze); `instruction.rs`,
  `state.rs`, `idl/shielded_pool_anchor.json` (canonical-sync). More broadly:
  `programs/`, circuits, VK, IDL, generated artifacts, and deployment files.

## 10. Recommended Next Steps

This document itself is the **M2 public-facing summary**; with it, the milestone
is cleanly closed. The natural forward options are:

1. **Market / product adapter exploration** — decide which real private-action
   use case justifies adapter #3, given that claim *semantics* are off-chain.
2. **Adapter #3 design** — a design-only spec (e.g. the hidden-exit commitment
   pattern) that allocates tag `9` and completes the conformance checklist on
   paper, before any code, circuit, or VK work.
3. **Generalized conformance / preflight tooling** — lift the promotion preflight
   and conformance checks into a reusable harness for future adapters.

**Recommendation: option 1 (market / product adapter exploration) as the next
decision gate.** M2 proved the architecture generalizes; the largest open
question is now *which* private action is worth building, not *whether* the layer
can host one. Deciding that first prevents investing in adapter #3 design or
generalized tooling before there is a concrete target for them to serve. This
recommendation commits no code and touches no frozen surface.

---

## References

- [`README.md`](../README.md) — project overview and adapter layer intro
- [`adapters/README.md`](adapters/README.md) — private action adapter registry
- [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md) — full adapter spec
- [`adapters/WITHDRAW_SOL_V1.md`](adapters/WITHDRAW_SOL_V1.md) — frozen reference adapter
- [`adapters/CONFORMANCE_CHECKLIST.md`](adapters/CONFORMANCE_CHECKLIST.md) — per-adapter requirements
- [`ADAPTER_MODEL.md`](ADAPTER_MODEL.md) — generic adapter shape
- [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md) — promotion procedure
- [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md) — promotion evidence (PASS)
- [`status/devnet/2026-07-07-private-claim-v1-devnet-promotion.md`](status/devnet/2026-07-07-private-claim-v1-devnet-promotion.md) — status index record
- [`KNOWN_LIMITATIONS.md`](KNOWN_LIMITATIONS.md) — known limitations and design gaps
- [`FREEZE_MATRIX.md`](FREEZE_MATRIX.md) — frozen / canonical-sync surfaces
