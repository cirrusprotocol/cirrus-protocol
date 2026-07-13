# PRIVATE_CLAIM_V1 — adapter #2 (proof-of-claim, no settlement)

> Devnet-alpha only. Unaudited. `PRIVATE_CLAIM_V1` is the **second adapter
> direction**: it proves and consumes a private note under a bound claim intent
> and moves **nothing**. A valid claim proof is not privacy, claim truth,
> entitlement, identity correctness, or safe metadata. See
> [`README.md`](README.md) for the adapter model and registry.

---

## Summary

`PRIVATE_CLAIM_V1` demonstrates that the private action layer generalizes
beyond value movement. It proves the prover holds a valid note that is a member
of an accepted root, consumes that note's **global** nullifier, and binds the
action to a domain-separated `claim_intent_hash`. That is the entire on-chain
effect — there is no transfer, no recipient, no relayer, no fee, no pool
debit/credit, and no event. It instantiates the core invariant as:

```text
proof + claim_root + claim_nullifier + claim_intent_hash = valid private claim
```

The `claim_*` names are adapter-specific **roles**, not new domains:
`claim_root` is a root in the existing shared allowed-roots set, and
`claim_nullifier` is the existing global nullifier under `GLOBAL_NULLIFIER_V1`.

## Fields

| Field | Value |
|---|---|
| `adapter_id` | `PRIVATE_CLAIM_V1` (versioned, immutable once artifacts exist) |
| `status` | **Current status** — source-integrated (artifact manifest status `integrated-devnet-alpha`); deterministic validator-free suites wired into `test:zk-indexer` (see below); Stage 5C end-to-end rehearsed against a local validator with a fresh proof, replay rejection, and a full tamper matrix ([`../PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md`](../PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md)); has since **completed a guarded manual devnet promotion run** ([result](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md), following the [promotion plan](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md)). It remains **devnet-only, manual, unaudited, and not mainnet-ready** — not automated or permissionless public operation, and not a privacy, anonymity, or legal/compliance/entitlement guarantee |
| `circuit` | [`circuits/PRIVATE_CLAIM_V1.circom`](../../circuits/PRIVATE_CLAIM_V1.circom) |
| `circuit_version` | `1` (`PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION` — a constant separate from the withdraw version) |
| `domain_tags` | `DOMAIN_CLAIM_ACTION_V1 = 6`, `DOMAIN_CLAIM_CONTEXT_V1 = 7`, `DOMAIN_CLAIM_INTENT_V1 = 8` — disjoint from every `WITHDRAW_SOL_V1` tag |
| `public_inputs` | `[claim_root, claim_nullifier, claim_intent_hash]` — locked order, `nPublic = 3`; `claim_context_commitment` and `chain_id` are **not** public inputs |
| `nullifier_policy` | `GLOBAL_V1`; marker written **only after** Groth16 verification succeeds (see below) |
| `root_policy` | The **same** shared note-tree root domain and windowed allowed-roots set as `WITHDRAW_SOL_V1`; no claim-specific tree, root domain, or governance |
| `verifying_key` | `programs/shielded_pool_anchor/src/zk_vk_private_claim_v1.rs`, VK sha256 `46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8` (must match `tests/fixtures/zk/private_claim_v1/artifact_manifest.json`); own VK and verify function — nothing shared with withdraw |
| `settlement_effect` | `NONE` — the only state mutation on success is `nullifier_marker.used = true` |
| `event_policy` | **None.** The handler emits no event of any kind (see below) |
| `metadata_profile` | adapter rarity, claim-context linkability, submitter metadata, candidate set, timing (see below) |
| `replay_boundary` | nullifier single-use + everything `claim_intent_hash` binds + adapter domain separation (see below) |
| `promotion_status` | Not promotable. The proving artifacts come from a single-machine, single-contribution dev rehearsal — not a production ceremony; devnet-alpha success is not mainnet readiness |

## Intent hash schema (`claim_intent_hash`)

Recomputed on-chain from the real accounts and instruction parameters and
compared against both the instruction argument and the proof's public input:

```text
claim_intent_hash = Poseidon(DOMAIN_CLAIM_INTENT_V1 = 8,
    claim_action_context_hash,
    claim_context_commitment)          // opaque instruction argument

claim_action_context_hash = Poseidon(DOMAIN_CLAIM_ACTION_V1 = 6,
    program_id, config_pda, submitter, // pubkeys split into LE u128 halves
    chain_id,                          // read from config on-chain, not an argument
    expiry_slot, circuit_version)

claim_context_commitment = Poseidon(DOMAIN_CLAIM_CONTEXT_V1 = 7,
    claim_domain_commitment, verifier_context_commitment,
    request_metadata_commitment, claim_blinding)   // built off-chain; opaque on-chain
```

- Unlike `WITHDRAW_SOL_V1`, the schema deliberately binds **no `pool_pda`** —
  a claim has no settlement, so no pool account appears in the instruction.
- `claim_context_commitment` reaches the chain only as a single opaque field
  element; raw claim metadata (user id, resource id, receipt id, route, issuer
  data) must never appear on-chain, in logs, or in committed files.
- A recomputation mismatch fails with `ClaimIntentHashMismatch` **before** the
  verifier runs; a wrong submitter, chain id, expiry, or version therefore
  cannot reach a nullifier write.
- `DOMAIN_CLAIM_INTENT_V1` encodes the adapter id: a `WITHDRAW_SOL_V1` proof
  cannot be replayed as a claim, and vice versa.

## Nullifier consumption and value forfeiture (sacrificial note)

`claim_nullifier = Poseidon(TAG_NULLIFIER = 1, secret)` — the **same global
nullifier** the note would have under withdrawal, consumed through the same
shared marker keyspace (`seeds = [b"nullifier", claim_nullifier]`). The marker
is written only after the Groth16 verifier succeeds; every failing check rolls
back atomically, so no failed claim consumes a note.

**Consequence — value forfeiture.** Because consumption is global and
single-use, claiming with a value-backed generic note **permanently forfeits
that note's withdrawable value**: the deposited lamports stay in the pool and
become unwithdrawable through that note. `PRIVATE_CLAIM_V1` does not move,
refund, or settle that value. A note used for a claim is effectively
**sacrificial**, and users must understand this before claiming. Whether claims
should instead use zero-value or dedicated sacrificial notes is an open design
question, not V1 behavior.

## Event policy: none

The implemented handler emits **no event** — not even the global
`NullifierConsumed`. This supersedes the earlier M2 design sketch in
[`../PRIVATE_CLAIM_V1.md`](../PRIVATE_CLAIM_V1.md), which proposed a
claim-specific event. Consequences:

- Nullifier consumption by a claim is observable only through the marker
  account itself (and transaction history), not through the event stream.
- Off-chain indexers watching only events will not see claims; the shared
  double-spend ledger remains authoritative at the account level.
- No adapter-typed event exists to fingerprint — but the instruction shape and
  account list still identify a claim transaction on-chain.

## Metadata risks

- **Adapter rarity.** Claims are rare early on; each claim transaction stands
  out and has a weak effective candidate set.
- **Claim-context linkability.** `claim_context_commitment` is opaque but
  stable once published; it links any later reference to the same claim, and a
  commitment over low-entropy claim context can be brute-forced by enumerating
  preimages unless `claim_blinding` supplies real entropy.
- **Submitter metadata.** The submitter signs and pays for the transaction and
  is bound into the intent hash; submitter reuse, timing, and RPC route are
  observable.
- **Candidate set and timing.** The claim is only as private as the plausible
  note set at `claim_root`; deposit→claim timing correlates like any action.

See [`../PRIVACY_SURFACE_MODEL.md`](../PRIVACY_SURFACE_MODEL.md). As
everywhere: proof privacy is not action privacy.

## Replay boundary

A claim cannot be replayed because (a) the global nullifier marker makes the
note single-use protocol-wide (replay fails with `NullifierAlreadyUsed`), and
(b) `claim_intent_hash` binds the deployment (`program_id`, `config_pda`), the
`submitter`, the chain (`chain_id` from config), a deadline (`expiry_slot`),
the `circuit_version`, and the opaque claim context. Adapter domain separation
(`DOMAIN_CLAIM_INTENT_V1`) closes cross-adapter replay in both directions.

## Testing and CI coverage (Stage 5D)

The deterministic, validator-free `PRIVATE_CLAIM_V1` suites run in the default
quality gate (`npm run test:zk-indexer`): `tests/zk_claim_intent_parity.ts`
(TS↔Rust hash parity), `tests/zk_private_claim_input.ts` (circom input
builder), `tests/zk_private_claim_interface.ts` (handler boundary),
`tests/zk_private_claim_handler_shape.ts` (committed IDL shape),
`tests/zk_private_claim_vk_readiness.ts` (VK shape gates), and
`tests/zk_private_claim_vk_generator.ts` (VK transcription and manifest
consistency). None of them needs a network, wallet, validator, or
non-committed artifact.

The Stage 5C end-to-end rehearsal
(`scripts/ops/private_claim_v1_stage5c_rehearsal.ts`) **remains manual by
design**: it needs the retained external proving artifacts (kept outside the
repository), a locally spawned `solana-test-validator`, and a prebuilt program
artifact — none of which exist in CI. Passing suites and a passing rehearsal
are conformance evidence, not privacy, entitlement, or devnet readiness.
Any future devnet promotion run records its evidence by filling the
[promotion result template](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT_TEMPLATE.md).

## Trust assumptions

- **Not a claim credential system.** The chain records only that a valid note
  was consumed under a bound claim intent. What that consumption *means* is an
  off-chain interpretation contract, out of scope for V1.
- **Trusted setup.** Single-machine, single-contribution dev rehearsal; the
  retained proving artifacts live outside the repository and carry no
  trusted-setup quality claim.
- **Single operator, unaudited, devnet-alpha only.** Same operator trust and
  upgrade-authority blast radius as the rest of the program.
