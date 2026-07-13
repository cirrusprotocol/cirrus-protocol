// Domain tag / adapter id registry for the private action adapter layer.
//
// This is the single TypeScript-side list of every position-0 Poseidon domain
// tag in use, plus the adapter-level identity each tag belongs to. Tag VALUES
// are not declared here — they come from ./constants (unchanged, hash-frozen);
// this module only aggregates them so uniqueness is testable instead of
// hand-maintained across files.
//
// Rust mirror: programs/shielded_pool_anchor/src/domain_tags.rs (must list the
// same names/values; pinned by tests/zk_domain_tag_registry.ts and the Rust
// domain_tags::tests module).
//
// Allocation rule (see docs/adapters/README.md): a new adapter MUST allocate
// fresh tags starting at NEXT_AVAILABLE_DOMAIN_TAG and add them here and to the
// Rust mirror in the same change. Tags are never reused and never renumbered —
// renumbering an existing tag changes hash outputs and is therefore a new
// adapter, not an edit.

import {
  TAG_NULLIFIER,
  TAG_LEAF,
  TAG_NODE,
  TAG_TX,
  TAG_TX_INNER,
  DOMAIN_CLAIM_ACTION_V1,
  DOMAIN_CLAIM_CONTEXT_V1,
  DOMAIN_CLAIM_INTENT_V1,
} from "./constants";

export type AdapterId = "WITHDRAW_SOL_V1" | "PRIVATE_CLAIM_V1";

// SHARED tags belong to the generic note family / note tree consumed by every
// adapter; adapter-owned tags belong to exactly one adapter.
export type DomainTagOwner = AdapterId | "SHARED";

export interface DomainTagEntry {
  // Constant name exactly as exported from ./constants.
  readonly name: string;
  // Position-0 Poseidon tag value. Hash-frozen once artifacts exist.
  readonly value: bigint;
  readonly owner: DomainTagOwner;
  // Required: which hash construction uses this tag at position 0.
  readonly role: string;
}

export const DOMAIN_TAG_REGISTRY: readonly DomainTagEntry[] = [
  {
    name: "TAG_NULLIFIER",
    value: TAG_NULLIFIER,
    owner: "SHARED",
    role: "GLOBAL_NULLIFIER_V1 nullifier: Poseidon(TAG_NULLIFIER, secret)",
  },
  {
    name: "TAG_LEAF",
    value: TAG_LEAF,
    owner: "SHARED",
    role: "note commitment: note_leaf = Poseidon(TAG_LEAF, secret, denomination)",
  },
  {
    name: "TAG_NODE",
    value: TAG_NODE,
    owner: "SHARED",
    role: "note tree internal nodes: Poseidon(TAG_NODE, left, right)",
  },
  {
    name: "TAG_TX",
    value: TAG_TX,
    owner: "WITHDRAW_SOL_V1",
    role: "tx_hash — the WITHDRAW_SOL_V1 intent hash",
  },
  {
    name: "TAG_TX_INNER",
    value: TAG_TX_INNER,
    owner: "WITHDRAW_SOL_V1",
    role: "pubkeys_hash folded into tx_hash",
  },
  {
    name: "DOMAIN_CLAIM_ACTION_V1",
    value: DOMAIN_CLAIM_ACTION_V1,
    owner: "PRIVATE_CLAIM_V1",
    role: "claim_action_context_hash (public claim action context)",
  },
  {
    name: "DOMAIN_CLAIM_CONTEXT_V1",
    value: DOMAIN_CLAIM_CONTEXT_V1,
    owner: "PRIVATE_CLAIM_V1",
    role: "claim_context_commitment (opaque hiding commitment)",
  },
  {
    name: "DOMAIN_CLAIM_INTENT_V1",
    value: DOMAIN_CLAIM_INTENT_V1,
    owner: "PRIVATE_CLAIM_V1",
    role: "claim_intent_hash — the PRIVATE_CLAIM_V1 intent hash",
  },
];

// Smallest tag value a future adapter may allocate. Pinned by tests to
// max(registry values) + 1 so it cannot silently drift.
export const NEXT_AVAILABLE_DOMAIN_TAG = 9n;

export interface AdapterRegistryEntry {
  readonly adapterId: AdapterId;
  // Position-0 tag of the adapter's intent-binding hash. This is the tag that
  // domain-separates one adapter's intent_hash from every other adapter's.
  readonly intentTag: bigint;
  // Names (per DOMAIN_TAG_REGISTRY) of the tags this adapter owns.
  readonly ownedTags: readonly string[];
  readonly nullifierPolicy: "GLOBAL_V1";
  readonly settlementEffect: "SOL_TRANSFER" | "NONE";
  // Locked public-input order; label-checked against lib/zk_prover/public_inputs.ts
  // in tests (not imported here to keep zk_indexer free of zk_prover imports).
  readonly publicInputs: readonly [string, string, string];
}

export const ADAPTER_REGISTRY: readonly AdapterRegistryEntry[] = [
  {
    adapterId: "WITHDRAW_SOL_V1",
    intentTag: TAG_TX,
    ownedTags: ["TAG_TX", "TAG_TX_INNER"],
    nullifierPolicy: "GLOBAL_V1",
    settlementEffect: "SOL_TRANSFER",
    publicInputs: ["root", "nullifier_hash", "tx_hash"],
  },
  {
    adapterId: "PRIVATE_CLAIM_V1",
    intentTag: DOMAIN_CLAIM_INTENT_V1,
    ownedTags: [
      "DOMAIN_CLAIM_ACTION_V1",
      "DOMAIN_CLAIM_CONTEXT_V1",
      "DOMAIN_CLAIM_INTENT_V1",
    ],
    nullifierPolicy: "GLOBAL_V1",
    settlementEffect: "NONE",
    publicInputs: ["claim_root", "claim_nullifier", "claim_intent_hash"],
  },
];
