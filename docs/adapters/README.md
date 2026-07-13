# Cirrus Adapter Registry

> Devnet-alpha only. Unaudited. This registry is documentation, not an on-chain
> mechanism. Listing an adapter here is not a privacy guarantee, an audit claim,
> or a statement of mainnet readiness.

---

## What this is

This repository is evolving from a single shielded-SOL-withdrawal app into a
Solana-native **private action adapter layer**. The shared core — a note
commitment tree, a windowed allowed-roots set, a protocol-wide nullifier
keyspace, and on-chain Groth16 verification — validates *private actions*. What
an action *does* is defined per adapter.

Every adapter validates the same core invariant:

```text
proof + root + global_nullifier + intent_hash = valid private action
```

| Term | Role |
|---|---|
| `proof` | Groth16/BN254 proof that the prover knows a note opening consistent with the public inputs. |
| `root` | A Merkle root in the adapter's root domain; must be in the on-chain allowed-roots set. |
| `global_nullifier` | Note-derived value consumed at most once **protocol-wide**, across all adapters. |
| `intent_hash` | Domain-separated commitment to the exact action, recomputed on-chain from real accounts/params. |

An adapter is one fixed, versioned tuple of: circuit + locked public-input
order + intent-hash schema + nullifier policy + verifying key + instruction
handler + settlement effect + event policy. Adapters are added **additively**;
an existing adapter is never edited in place — any change to its circuit,
public-input order, or intent-hash schema is a *new* adapter id.

The design foundation lives in [`../ADAPTER_MODEL.md`](../ADAPTER_MODEL.md)
(generic adapter shape) and [`../PRIVACY_SURFACE_MODEL.md`](../PRIVACY_SURFACE_MODEL.md)
(what an action can reveal). This registry records the **concrete, implemented**
adapters. Before adding an adapter, work through the
[`CONFORMANCE_CHECKLIST.md`](CONFORMANCE_CHECKLIST.md) — every item is
mandatory for adapter #3 and later.

---

## Registry

| adapter_id | status | public_inputs | nullifier_policy | settlement_effect | event_policy | spec |
|---|---|---|---|---|---|---|
| `WITHDRAW_SOL_V1` | frozen reference; deployed devnet-alpha; one live devnet withdrawal | `[root, nullifier_hash, tx_hash]` | `GLOBAL_V1` | `SOL_TRANSFER` | `NullifierConsumed` + `ZkWithdrawExecuted` | [`WITHDRAW_SOL_V1.md`](WITHDRAW_SOL_V1.md) |
| `PRIVATE_CLAIM_V1` | source-integrated (devnet-alpha); deterministic suites wired into `test:zk-indexer`; Stage 5C e2e rehearsed on a local validator; completed a guarded **manual devnet promotion run** — devnet-only, manual, unaudited, not mainnet-ready ([result](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md), [plan](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md)) | `[claim_root, claim_nullifier, claim_intent_hash]` | `GLOBAL_V1` | `NONE` | none (no event) | [`PRIVATE_CLAIM_V1.md`](PRIVATE_CLAIM_V1.md) |

Both adapters consume the **same generic note family**
(`note_leaf = Poseidon(TAG_LEAF, secret, denomination)`), anchor to the **same
root domain** (the shared `note_tree`), and consume the **same global nullifier
keyspace**. They are candidate-set compatible: a deposited note does not reveal
which adapter will consume it (see
[`../DELAYED_ADAPTER_BINDING.md`](../DELAYED_ADAPTER_BINDING.md)), and a note
consumed by one adapter is permanently unavailable to the other.

---

## Domain tag registry

Every Poseidon hash in the adapter layer is domain-separated by a position-0
tag. Tag values are hash-frozen: renumbering an existing tag changes hash
outputs and is therefore a new adapter, not an edit. The full tag list and the
adapter each tag belongs to live in two code registries (same names and values,
cross-pinned by tests):

- TypeScript: [`lib/zk_indexer/domain_tag_registry.ts`](../../lib/zk_indexer/domain_tag_registry.ts)
  (values sourced from `lib/zk_indexer/constants.ts`)
- Rust: [`programs/shielded_pool_anchor/src/domain_tags.rs`](../../programs/shielded_pool_anchor/src/domain_tags.rs)
  (values sourced from `zk_hash.rs`; constants-and-tests only, no handler reachability)

| owner | tag | value | role |
|---|---|---|---|
| shared | `TAG_NULLIFIER` | 1 | `GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret)` |
| shared | `TAG_LEAF` | 2 | `note_leaf = Poseidon(TAG_LEAF, secret, denomination)` |
| shared | `TAG_NODE` | 3 | note tree internal nodes |
| `WITHDRAW_SOL_V1` | `TAG_TX` | 4 | `tx_hash` — the adapter's intent hash |
| `WITHDRAW_SOL_V1` | `TAG_TX_INNER` | 5 | `pubkeys_hash` folded into `tx_hash` |
| `PRIVATE_CLAIM_V1` | `DOMAIN_CLAIM_ACTION_V1` | 6 | `claim_action_context_hash` |
| `PRIVATE_CLAIM_V1` | `DOMAIN_CLAIM_CONTEXT_V1` | 7 | `claim_context_commitment` |
| `PRIVATE_CLAIM_V1` | `DOMAIN_CLAIM_INTENT_V1` | 8 | `claim_intent_hash` — the adapter's intent hash |

**Allocation rule for new adapters.** A new adapter MUST allocate fresh tags
starting at `NEXT_AVAILABLE_DOMAIN_TAG` (currently **9**) and register them in
both code registries in the same change. Tags are never reused, never
renumbered, and never shared between adapters. Uniqueness is asserted by
registry-driven tests (`tests/zk_domain_tag_registry.ts` and the Rust
`domain_tags::tests` module) — a colliding tag fails CI without anyone
maintaining a hardcoded list.

**Circuit literals are still hand-synced.** The circom sources
(`circuits/*.circom`) inline tag values as literals with `must match
lib/zk_indexer/constants.ts` comments; no automated check reaches into circuit
source. When adding an adapter, verify its circuit literals against the
registry as part of circuit review (hash parity tests catch a mismatch
end-to-end, since a wrong in-circuit tag produces different public inputs).

---

## Common fields

Every adapter spec in this directory records the following fields.

| Field | Meaning |
|---|---|
| `adapter_id` | Stable, versioned identifier of the action family. Immutable once artifacts exist. |
| `status` | Implementation/deployment state: design, integrated, rehearsed, deployed, frozen. |
| `circuit` | The circom circuit source implementing the adapter's statement. |
| `circuit_version` | The on-chain supported version constant; a mismatched version is rejected. |
| `domain_tags` | Poseidon domain-separation constants owned by the adapter. Pairwise distinct across all adapters. |
| `public_inputs` | The locked-order Groth16 public-input vector (always the invariant triple; `nPublic = 3`). |
| `nullifier_policy` | Which nullifier domain the adapter consumes and when the marker is written. |
| `root_policy` | Which root domain the proof anchors to and how roots are governed. |
| `verifying_key` | The binary-embedded VK module and its sha256 provenance chain. |
| `settlement_effect` | What moves on success: `SOL_TRANSFER`, `NONE`, … . |
| `event_policy` | Exactly which events the handler emits (possibly none). |
| `metadata_profile` | The action-time metadata surfaces the adapter exposes, per [`../PRIVACY_SURFACE_MODEL.md`](../PRIVACY_SURFACE_MODEL.md). |
| `replay_boundary` | What prevents replay: nullifier single-use plus everything the intent hash binds. |
| `promotion_status` | Whether the artifacts/setup behind the adapter are promotable beyond devnet-alpha (currently: never). |

---

## Non-goals

- No on-chain adapter registry, router, or dispatcher. Adapters are explicit
  instructions; this registry is docs-only.
- No cross-adapter "universal" proof. Each adapter has its own circuit,
  verifying key, and verify function.
- No mainnet claim. Every current adapter is devnet-alpha, unaudited, and built
  on non-promotable trusted-setup material.
- A valid proof under any adapter is well-formedness and uniqueness — it is not
  privacy, not entitlement, and not identity correctness.
