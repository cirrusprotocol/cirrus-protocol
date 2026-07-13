//! Domain tag / adapter id registry for the private action adapter layer.
//!
//! Single Rust-side list of every position-0 Poseidon domain tag in use, plus
//! the adapter each tag belongs to. Constants-and-tests only: nothing here is
//! reachable from any instruction handler, and no hash construction is changed.
//!
//! Tag values used by on-chain hashing stay declared in `crate::zk_hash`
//! (hash-frozen, referenced here — not redeclared). `TAG_NULLIFIER`, `TAG_LEAF`
//! and `TAG_NODE` are enforced in-circuit and in `lib/zk_indexer`; they have no
//! prior Rust declaration and are recorded here for registry completeness.
//!
//! TypeScript mirror: `lib/zk_indexer/domain_tag_registry.ts` (same names and
//! values; pinned by `tests/zk_domain_tag_registry.ts` and the tests below).
//!
//! Allocation rule (see docs/adapters/README.md): a new adapter MUST allocate
//! fresh tags starting at `NEXT_AVAILABLE_DOMAIN_TAG` and register them here
//! and in the TypeScript mirror in the same change. Tags are never reused and
//! never renumbered — renumbering changes hash outputs and is therefore a new
//! adapter, not an edit.

// The module is private and its items are consumed only by the tests below,
// so non-test builds see them as dead code (same pattern as the reference-only
// claim helpers in zk_hash.rs; the claim hash functions themselves are wired
// into the PRIVATE_CLAIM_V1 handler since Stage 5B).
#![allow(dead_code)]

use crate::zk_hash::{
    DOMAIN_CLAIM_ACTION_V1, DOMAIN_CLAIM_CONTEXT_V1, DOMAIN_CLAIM_INTENT_V1, TAG_TX,
    TAG_TX_INNER,
};

// Shared generic-note-family tags (in-circuit / lib/zk_indexer; no on-chain use).
pub const TAG_NULLIFIER: u64 = 1;
pub const TAG_LEAF: u64 = 2;
pub const TAG_NODE: u64 = 3;

/// Owner of a domain tag: a specific adapter, or the shared note family / tree.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DomainTagOwner {
    Shared,
    WithdrawSolV1,
    PrivateClaimV1,
}

/// One registered position-0 Poseidon domain tag: (name, value, owner, role).
pub type DomainTagEntry = (&'static str, u64, DomainTagOwner, &'static str);

pub const DOMAIN_TAG_REGISTRY: [DomainTagEntry; 8] = [
    (
        "TAG_NULLIFIER",
        TAG_NULLIFIER,
        DomainTagOwner::Shared,
        "GLOBAL_NULLIFIER_V1 nullifier: Poseidon(TAG_NULLIFIER, secret)",
    ),
    (
        "TAG_LEAF",
        TAG_LEAF,
        DomainTagOwner::Shared,
        "note commitment: note_leaf = Poseidon(TAG_LEAF, secret, denomination)",
    ),
    (
        "TAG_NODE",
        TAG_NODE,
        DomainTagOwner::Shared,
        "note tree internal nodes: Poseidon(TAG_NODE, left, right)",
    ),
    (
        "TAG_TX",
        TAG_TX,
        DomainTagOwner::WithdrawSolV1,
        "tx_hash — the WITHDRAW_SOL_V1 intent hash",
    ),
    (
        "TAG_TX_INNER",
        TAG_TX_INNER,
        DomainTagOwner::WithdrawSolV1,
        "pubkeys_hash folded into tx_hash",
    ),
    (
        "DOMAIN_CLAIM_ACTION_V1",
        DOMAIN_CLAIM_ACTION_V1,
        DomainTagOwner::PrivateClaimV1,
        "claim_action_context_hash (public claim action context)",
    ),
    (
        "DOMAIN_CLAIM_CONTEXT_V1",
        DOMAIN_CLAIM_CONTEXT_V1,
        DomainTagOwner::PrivateClaimV1,
        "claim_context_commitment (opaque hiding commitment)",
    ),
    (
        "DOMAIN_CLAIM_INTENT_V1",
        DOMAIN_CLAIM_INTENT_V1,
        DomainTagOwner::PrivateClaimV1,
        "claim_intent_hash — the PRIVATE_CLAIM_V1 intent hash",
    ),
];

/// Position-0 tag of each adapter's intent-binding hash — the tag that
/// domain-separates one adapter's intent_hash from every other adapter's.
pub const WITHDRAW_SOL_V1_INTENT_TAG: u64 = TAG_TX;
pub const PRIVATE_CLAIM_V1_INTENT_TAG: u64 = DOMAIN_CLAIM_INTENT_V1;

/// Smallest tag value a future adapter may allocate. Pinned by tests to
/// max(registry values) + 1 so it cannot silently drift.
pub const NEXT_AVAILABLE_DOMAIN_TAG: u64 = 9;

#[cfg(test)]
mod tests {
    use super::*;

    // 1. Every registered tag value is unique. This replaces hand-maintained
    //    "disjoint from 1..5"-style lists: adding a colliding tag for adapter #3
    //    fails here without anyone updating a hardcoded array.
    #[test]
    fn all_registered_tag_values_are_unique() {
        for i in 0..DOMAIN_TAG_REGISTRY.len() {
            for j in (i + 1)..DOMAIN_TAG_REGISTRY.len() {
                let (name_i, value_i, _, _) = DOMAIN_TAG_REGISTRY[i];
                let (name_j, value_j, _, _) = DOMAIN_TAG_REGISTRY[j];
                assert_ne!(
                    value_i, value_j,
                    "domain tag collision: {name_i} and {name_j} both = {value_i}"
                );
            }
        }
    }

    // 2. Exact name→value pins. These values are hash-frozen; renumbering any of
    //    them changes hash outputs and must fail loudly.
    #[test]
    fn registry_pins_exact_frozen_values() {
        let expected: [(&str, u64); 8] = [
            ("TAG_NULLIFIER", 1),
            ("TAG_LEAF", 2),
            ("TAG_NODE", 3),
            ("TAG_TX", 4),
            ("TAG_TX_INNER", 5),
            ("DOMAIN_CLAIM_ACTION_V1", 6),
            ("DOMAIN_CLAIM_CONTEXT_V1", 7),
            ("DOMAIN_CLAIM_INTENT_V1", 8),
        ];
        assert_eq!(DOMAIN_TAG_REGISTRY.len(), expected.len());
        for ((name, value, _, _), (exp_name, exp_value)) in
            DOMAIN_TAG_REGISTRY.iter().zip(expected.iter())
        {
            assert_eq!(name, exp_name);
            assert_eq!(value, exp_value, "{name} renumbered — hash-frozen value");
        }
    }

    // 3. Adapter intent tags are registered, adapter-owned, and distinct.
    #[test]
    fn adapter_intent_tags_are_registered_and_distinct() {
        assert_ne!(WITHDRAW_SOL_V1_INTENT_TAG, PRIVATE_CLAIM_V1_INTENT_TAG);
        for (tag, owner) in [
            (WITHDRAW_SOL_V1_INTENT_TAG, DomainTagOwner::WithdrawSolV1),
            (PRIVATE_CLAIM_V1_INTENT_TAG, DomainTagOwner::PrivateClaimV1),
        ] {
            let entry = DOMAIN_TAG_REGISTRY
                .iter()
                .find(|(_, value, _, _)| *value == tag)
                .expect("intent tag missing from DOMAIN_TAG_REGISTRY");
            assert_eq!(entry.2, owner);
        }
    }

    // 4. The published next-available tag is exactly max(registry) + 1.
    #[test]
    fn next_available_tag_is_max_plus_one() {
        let max = DOMAIN_TAG_REGISTRY
            .iter()
            .map(|(_, value, _, _)| *value)
            .max()
            .unwrap();
        assert_eq!(NEXT_AVAILABLE_DOMAIN_TAG, max + 1);
    }
}
