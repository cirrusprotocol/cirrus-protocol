use anchor_lang::prelude::*;
use solana_poseidon::{hashv, Endianness, Parameters, PoseidonSyscallError};

use crate::errors::ShieldedPoolError;

// Domain tags (match lib/zk_indexer/constants.ts and spec §1).
// Registered in crate::domain_tags::DOMAIN_TAG_REGISTRY, which asserts
// uniqueness across all adapters. Values are hash-frozen.
pub(crate) const TAG_TX_INNER: u64 = 5;
pub(crate) const TAG_TX: u64 = 4;

// Encode a u64 value as a 32-byte big-endian field element.
// 24 zero bytes followed by the 8-byte big-endian representation.
fn u64_to_be_bytes32(v: u64) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[24..].copy_from_slice(&v.to_be_bytes());
    b
}

// Encode a u128 value as a 32-byte big-endian field element.
// 16 zero bytes followed by the 16-byte big-endian representation.
// Safe: u128::MAX < BN254 Fr modulus.
fn u128_to_be_bytes32(v: u128) -> [u8; 32] {
    let mut b = [0u8; 32];
    b[16..].copy_from_slice(&v.to_be_bytes());
    b
}

// Split a 32-byte Solana pubkey into two 128-bit little-endian field elements.
//
// Convention (locked, must match lib/zk_prover/witness.ts::splitPubkey):
//   lo = pk[0..16]  as little-endian u128
//   hi = pk[16..32] as little-endian u128
fn split_pubkey_le_u128(pk: &Pubkey) -> (u128, u128) {
    let b = pk.to_bytes();
    let lo = u128::from_le_bytes(b[0..16].try_into().unwrap());
    let hi = u128::from_le_bytes(b[16..32].try_into().unwrap());
    (lo, hi)
}

fn poseidon_err(_: PoseidonSyscallError) -> anchor_lang::error::Error {
    error!(ShieldedPoolError::HashComputationFailed)
}

// Compute pubkeys_hash from the five on-chain account pubkeys.
//
// Formula (locked, spec §1):
//   pubkeys_hash = Poseidon(TAG_TX_INNER=5,
//                    program_id_lo, program_id_hi,
//                    pool_pda_lo,   pool_pda_hi,
//                    config_pda_lo, config_pda_hi,
//                    recipient_lo,  recipient_hi,
//                    relayer_lo,    relayer_hi)
//
// Each input is a 32-byte big-endian field element. Pubkey halves use the
// locked little-endian split convention: lo = pk[0..16] as LE u128.
//
// Returns 32-byte big-endian BN254 Fr output. Matches TS computePubkeysHash.
pub(crate) fn compute_pubkeys_hash(
    program_id: &Pubkey,
    pool_pda: &Pubkey,
    config_pda: &Pubkey,
    recipient: &Pubkey,
    relayer: &Pubkey,
) -> Result<[u8; 32]> {
    let (pid_lo, pid_hi) = split_pubkey_le_u128(program_id);
    let (pool_lo, pool_hi) = split_pubkey_le_u128(pool_pda);
    let (cfg_lo, cfg_hi) = split_pubkey_le_u128(config_pda);
    let (rec_lo, rec_hi) = split_pubkey_le_u128(recipient);
    let (rel_lo, rel_hi) = split_pubkey_le_u128(relayer);

    let tag = u64_to_be_bytes32(TAG_TX_INNER);
    let pid_lo_b = u128_to_be_bytes32(pid_lo);
    let pid_hi_b = u128_to_be_bytes32(pid_hi);
    let pool_lo_b = u128_to_be_bytes32(pool_lo);
    let pool_hi_b = u128_to_be_bytes32(pool_hi);
    let cfg_lo_b = u128_to_be_bytes32(cfg_lo);
    let cfg_hi_b = u128_to_be_bytes32(cfg_hi);
    let rec_lo_b = u128_to_be_bytes32(rec_lo);
    let rec_hi_b = u128_to_be_bytes32(rec_hi);
    let rel_lo_b = u128_to_be_bytes32(rel_lo);
    let rel_hi_b = u128_to_be_bytes32(rel_hi);

    let hash = hashv(
        Parameters::Bn254X5,
        Endianness::BigEndian,
        &[
            &tag, &pid_lo_b, &pid_hi_b, &pool_lo_b, &pool_hi_b, &cfg_lo_b, &cfg_hi_b,
            &rec_lo_b, &rec_hi_b, &rel_lo_b, &rel_hi_b,
        ],
    )
    .map_err(poseidon_err)?;

    Ok(hash.to_bytes())
}

// Compute tx_hash from the five account pubkeys plus withdrawal parameters.
//
// Formula (locked, spec §1):
//   tx_hash = Poseidon(TAG_TX=4,
//               pubkeys_hash, denomination, fee,
//               chain_id, expiry_slot, circuit_version)
//
// chain_id must come from config.chain_id — it is NOT an instruction arg.
// Returns 32-byte big-endian BN254 Fr output. Matches TS computeTxHash.
pub(crate) fn compute_tx_hash(
    program_id: &Pubkey,
    pool_pda: &Pubkey,
    config_pda: &Pubkey,
    recipient: &Pubkey,
    relayer: &Pubkey,
    denomination: u64,
    fee: u64,
    chain_id: u64,
    expiry_slot: u64,
    circuit_version: u64,
) -> Result<[u8; 32]> {
    let pubkeys_hash =
        compute_pubkeys_hash(program_id, pool_pda, config_pda, recipient, relayer)?;

    let tag = u64_to_be_bytes32(TAG_TX);
    let denom_b = u64_to_be_bytes32(denomination);
    let fee_b = u64_to_be_bytes32(fee);
    let chain_b = u64_to_be_bytes32(chain_id);
    let expiry_b = u64_to_be_bytes32(expiry_slot);
    let circuit_b = u64_to_be_bytes32(circuit_version);

    // pubkeys_hash is already a 32-byte big-endian field element; pass directly.
    let hash = hashv(
        Parameters::Bn254X5,
        Endianness::BigEndian,
        &[&tag, &pubkeys_hash, &denom_b, &fee_b, &chain_b, &expiry_b, &circuit_b],
    )
    .map_err(poseidon_err)?;

    Ok(hash.to_bytes())
}

// ── PRIVATE_CLAIM_V1 hash schema (additive) ─────────────────────────────────────
//
// New, domain-separated Poseidon schema for the PRIVATE_CLAIM_V1 adapter. Additive
// only — the WITHDRAW_SOL_V1 path above (compute_pubkeys_hash / compute_tx_hash and
// TAG_TX / TAG_TX_INNER) is unchanged and frozen.
//
// Domain tags are distinct from every existing tag (TAG_NULLIFIER=1, TAG_LEAF=2,
// TAG_NODE=3, TAG_TX=4, TAG_TX_INNER=5): claim and withdraw hashes are separated by
// distinct position-0 Poseidon domain tags, so a WITHDRAW_SOL_V1 proof is not
// structurally replayable as a claim under the intended schema (and vice versa).
//
// pool_pda is intentionally NOT bound: PRIVATE_CLAIM_V1 has no settlement and no pool
// mutation, and program_id + config_pda already scope the action to this deployment.
// See docs/PRIVATE_CLAIM_V1.md.
//
// These functions are the locked reference + cross-language parity target (see
// tests/zk_claim_intent_parity.ts) and, since Stage 5B, are wired into the on-chain
// PRIVATE_CLAIM_V1 handler: instructions/private_claim.rs recomputes
// claim_action_context_hash and claim_intent_hash through them on every claim.
// compute_claim_context_commitment remains a reference/parity-only helper (the
// handler treats the commitment as an opaque argument and never recomputes it),
// hence the retained dead_code allowances.
// Registered in crate::domain_tags::DOMAIN_TAG_REGISTRY (uniqueness asserted there).
#[allow(dead_code)]
pub(crate) const DOMAIN_CLAIM_ACTION_V1: u64 = 6;
#[allow(dead_code)]
pub(crate) const DOMAIN_CLAIM_CONTEXT_V1: u64 = 7;
#[allow(dead_code)]
pub(crate) const DOMAIN_CLAIM_INTENT_V1: u64 = 8;

// Compute claim_context_commitment — an opaque, hiding commitment to the private claim
// context. On-chain the handler treats this value as a single opaque field-element
// argument and never recomputes it (the circuit proves knowledge of the preimage). This
// reference exists for prover/tooling parity and cross-language tests only.
//
// Formula (PRIVATE_CLAIM_V1):
//   claim_context_commitment = Poseidon(DOMAIN_CLAIM_CONTEXT_V1,
//     claim_domain_commitment, verifier_context_commitment,
//     request_metadata_commitment, claim_blinding)
//
// Each input is a 32-byte big-endian canonical BN254 Fr element. Matches the TS
// computeClaimContextCommitment.
#[allow(dead_code)]
pub(crate) fn compute_claim_context_commitment(
    claim_domain_commitment: &[u8; 32],
    verifier_context_commitment: &[u8; 32],
    request_metadata_commitment: &[u8; 32],
    claim_blinding: &[u8; 32],
) -> Result<[u8; 32]> {
    let tag = u64_to_be_bytes32(DOMAIN_CLAIM_CONTEXT_V1);
    let hash = hashv(
        Parameters::Bn254X5,
        Endianness::BigEndian,
        &[
            &tag,
            claim_domain_commitment,
            verifier_context_commitment,
            request_metadata_commitment,
            claim_blinding,
        ],
    )
    .map_err(poseidon_err)?;

    Ok(hash.to_bytes())
}

// Compute claim_action_context_hash from the public claim action context.
//
// Formula (PRIVATE_CLAIM_V1; pool_pda intentionally NOT bound):
//   claim_action_context_hash = Poseidon(DOMAIN_CLAIM_ACTION_V1,
//     program_id_lo, program_id_hi, config_pda_lo, config_pda_hi,
//     submitter_lo, submitter_hi, chain_id, expiry_slot, circuit_version)
//
// Each pubkey is split into two little-endian u128 halves (locked split convention,
// shared with WITHDRAW_SOL_V1). chain_id must come from config.chain_id — it is NOT an
// instruction arg. Matches the TS computeClaimActionContextHash.
#[allow(dead_code)]
pub(crate) fn compute_claim_action_context_hash(
    program_id: &Pubkey,
    config_pda: &Pubkey,
    submitter: &Pubkey,
    chain_id: u64,
    expiry_slot: u64,
    circuit_version: u64,
) -> Result<[u8; 32]> {
    let (pid_lo, pid_hi) = split_pubkey_le_u128(program_id);
    let (cfg_lo, cfg_hi) = split_pubkey_le_u128(config_pda);
    let (sub_lo, sub_hi) = split_pubkey_le_u128(submitter);

    let tag = u64_to_be_bytes32(DOMAIN_CLAIM_ACTION_V1);
    let pid_lo_b = u128_to_be_bytes32(pid_lo);
    let pid_hi_b = u128_to_be_bytes32(pid_hi);
    let cfg_lo_b = u128_to_be_bytes32(cfg_lo);
    let cfg_hi_b = u128_to_be_bytes32(cfg_hi);
    let sub_lo_b = u128_to_be_bytes32(sub_lo);
    let sub_hi_b = u128_to_be_bytes32(sub_hi);
    let chain_b = u64_to_be_bytes32(chain_id);
    let expiry_b = u64_to_be_bytes32(expiry_slot);
    let circuit_b = u64_to_be_bytes32(circuit_version);

    let hash = hashv(
        Parameters::Bn254X5,
        Endianness::BigEndian,
        &[
            &tag, &pid_lo_b, &pid_hi_b, &cfg_lo_b, &cfg_hi_b, &sub_lo_b, &sub_hi_b,
            &chain_b, &expiry_b, &circuit_b,
        ],
    )
    .map_err(poseidon_err)?;

    Ok(hash.to_bytes())
}

// Compute claim_intent_hash by folding the on-chain-recomputed action-context hash with
// the opaque claim_context_commitment.
//
// Formula (PRIVATE_CLAIM_V1):
//   claim_intent_hash = Poseidon(DOMAIN_CLAIM_INTENT_V1,
//     claim_action_context_hash, claim_context_commitment)
//
// DOMAIN_CLAIM_INTENT_V1 encodes the adapter id; because it differs from TAG_TX, a
// claim_intent_hash and a WITHDRAW_SOL_V1 tx_hash are domain-separated by distinct
// position-0 Poseidon tags. Both arguments are 32-byte big-endian field elements.
// Matches the TS computeClaimIntentHash.
#[allow(dead_code)]
pub(crate) fn compute_claim_intent_hash(
    claim_action_context_hash: &[u8; 32],
    claim_context_commitment: &[u8; 32],
) -> Result<[u8; 32]> {
    let tag = u64_to_be_bytes32(DOMAIN_CLAIM_INTENT_V1);
    let hash = hashv(
        Parameters::Bn254X5,
        Endianness::BigEndian,
        &[&tag, claim_action_context_hash, claim_context_commitment],
    )
    .map_err(poseidon_err)?;

    Ok(hash.to_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    // ── Test constants (match tests/zk_prover_witness.ts BASE_PARAMS) ──────────
    // E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq
    const TEST_PROGRAM_ID: [u8; 32] = [
        0xc2, 0x37, 0x59, 0xbe, 0x31, 0xac, 0xe7, 0xbc, 0xda, 0xe3, 0xfb, 0x83, 0x53, 0xdf,
        0x50, 0xb4, 0x89, 0x98, 0x1d, 0xf0, 0xfa, 0xb6, 0xf5, 0x52, 0xa7, 0x10, 0x87, 0x15,
        0x99, 0x0c, 0xa0, 0x58,
    ];
    // HcAkT4obzEEaHyevyVvmU7drEtSUg1m4XxF1VTWGoCdm (real pool_state PDA)
    const TEST_POOL_PDA: [u8; 32] = [
        0xf6, 0xbd, 0x57, 0xae, 0xf0, 0x32, 0xa0, 0x6e, 0x9f, 0x61, 0x4b, 0x8f, 0x05, 0xa0,
        0x73, 0x1d, 0x5d, 0x71, 0xb7, 0x51, 0xd4, 0xed, 0x5e, 0xab, 0xe8, 0xa3, 0xfb, 0xe7,
        0xc4, 0x00, 0x13, 0xa0,
    ];
    // 6DUXKzex1nLyFSvAfRRneaukfH1YXrQQ6t58vcYZpHJu (real config PDA)
    const TEST_CONFIG_PDA: [u8; 32] = [
        0x4d, 0x7c, 0x86, 0x4a, 0x26, 0x58, 0xb9, 0xf4, 0x30, 0x6f, 0x1d, 0xbb, 0x79, 0xca,
        0x72, 0x88, 0xe2, 0x46, 0x1b, 0x8e, 0x2d, 0x0c, 0x89, 0x40, 0xa9, 0x5a, 0x6e, 0x2e,
        0x63, 0x32, 0x3e, 0x46,
    ];
    // FTu67mwyPuoaRB7U3zewHfAmRXvHC7y7zEt5a5eEwx8o
    const TEST_RECIPIENT: [u8; 32] = [
        0xd6, 0xe7, 0x9d, 0x45, 0xa5, 0x82, 0xad, 0x49, 0x2c, 0x5b, 0x5d, 0x80, 0xaa, 0x0f,
        0x55, 0xbf, 0x7d, 0x98, 0xc7, 0xb2, 0x49, 0x26, 0x55, 0x19, 0xe1, 0x99, 0x89, 0xd7,
        0x51, 0xac, 0x24, 0x60,
    ];
    // 7GhrwRsxkBrE1bKYdbBUbDZXhY4aBB8bG4d6V1BPAcXe
    const TEST_RELAYER: [u8; 32] = [
        0x5d, 0x2c, 0x09, 0x0e, 0xd5, 0xcd, 0xb7, 0xfe, 0x80, 0xbd, 0x29, 0xc0, 0x8c, 0x92,
        0x8b, 0x10, 0xe1, 0x6d, 0xe1, 0xac, 0xe2, 0x7f, 0x22, 0xe2, 0x19, 0xdd, 0xc4, 0xfc,
        0xf7, 0x40, 0xcc, 0xe5,
    ];

    const TEST_DENOMINATION: u64 = 1_000_000_000;
    const TEST_FEE: u64 = 10_000_000;
    const TEST_CHAIN_ID: u64 = 1;
    const TEST_EXPIRY_SLOT: u64 = 500_000;
    const TEST_CIRCUIT_VERSION: u64 = 1;

    // Expected values computed from circomlibjs 0.1.7 via TS computePubkeysHash /
    // computeTxHash with the constants above. Confirmed identical to the
    // solana_poseidon native path (light-poseidon 0.4.0 hash_bytes_be).
    const EXPECTED_PUBKEYS_HASH: [u8; 32] = [
        0x25, 0x7d, 0xb0, 0x79, 0xc3, 0x7d, 0x4c, 0x65, 0x4e, 0x63, 0x76, 0x3d, 0x53, 0x60,
        0x6e, 0xe5, 0xd3, 0x26, 0x96, 0x92, 0xde, 0xce, 0x03, 0x4e, 0x82, 0x60, 0x6e, 0x8e,
        0xb3, 0x65, 0x7d, 0x7a,
    ];
    const EXPECTED_TX_HASH: [u8; 32] = [
        0x17, 0x11, 0x5e, 0x27, 0x28, 0x98, 0xa4, 0xcc, 0xa8, 0x17, 0x77, 0x91, 0xe2, 0xe9,
        0x9f, 0x51, 0xb2, 0xe0, 0x1e, 0x7b, 0xc2, 0xd1, 0x38, 0x11, 0x64, 0x21, 0x7f, 0x6e,
        0xf9, 0x31, 0xbc, 0xac,
    ];
    // pubkeys_hash when recipient is replaced with the relayer address
    const EXPECTED_PUBKEYS_HASH_ALT_RECIPIENT: [u8; 32] = [
        0x1d, 0xda, 0x74, 0xc4, 0x5b, 0x98, 0x7c, 0x67, 0xa4, 0xc4, 0x6e, 0xd2, 0xaf, 0x67,
        0x28, 0x87, 0x33, 0xca, 0x01, 0xa9, 0x66, 0xe9, 0x23, 0x0f, 0xa8, 0xe1, 0xeb, 0xee,
        0xa0, 0xcb, 0x61, 0x49,
    ];
    // pubkeys_hash when relayer is replaced with the recipient address
    const EXPECTED_PUBKEYS_HASH_ALT_RELAYER: [u8; 32] = [
        0x2d, 0x6b, 0xae, 0x2d, 0x8e, 0x26, 0x17, 0x2c, 0x5e, 0xe2, 0x60, 0x5c, 0x56, 0xc6,
        0x40, 0xf8, 0xcd, 0x05, 0xdb, 0x96, 0x68, 0x6c, 0x1c, 0x1f, 0x69, 0x61, 0x95, 0x5f,
        0x6d, 0x08, 0x64, 0x99,
    ];

    fn pubkey_from(bytes: [u8; 32]) -> Pubkey {
        Pubkey::from(bytes)
    }

    // 1. split_pubkey_le_u128: all-zero pubkey gives (0, 0)
    #[test]
    fn split_all_zero_gives_zero() {
        let (lo, hi) = split_pubkey_le_u128(&Pubkey::from([0u8; 32]));
        assert_eq!(lo, 0u128);
        assert_eq!(hi, 0u128);
    }

    // 2. split_pubkey_le_u128: known LE vector
    //    bytes[0]=0x01 → lo=1; bytes[16]=0x02 → hi=2
    #[test]
    fn split_known_le_vector() {
        let mut b = [0u8; 32];
        b[0] = 0x01;
        b[16] = 0x02;
        let (lo, hi) = split_pubkey_le_u128(&Pubkey::from(b));
        assert_eq!(lo, 1u128);
        assert_eq!(hi, 2u128);
    }

    // 3. compute_pubkeys_hash matches expected circomlibjs/TS vector
    #[test]
    fn compute_pubkeys_hash_matches_ts_vector() {
        let result = compute_pubkeys_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
        )
        .unwrap();
        assert_eq!(result, EXPECTED_PUBKEYS_HASH);
    }

    // 4. compute_tx_hash matches expected circomlibjs/TS vector
    #[test]
    fn compute_tx_hash_matches_ts_vector() {
        let result = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_eq!(result, EXPECTED_TX_HASH);
    }

    // 5. Changing recipient changes pubkeys_hash
    #[test]
    fn changing_recipient_changes_pubkeys_hash() {
        let base = compute_pubkeys_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
        )
        .unwrap();
        let alt = compute_pubkeys_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RELAYER), // use relayer addr as recipient
            &pubkey_from(TEST_RELAYER),
        )
        .unwrap();
        assert_ne!(base, alt);
        assert_eq!(alt, EXPECTED_PUBKEYS_HASH_ALT_RECIPIENT);
    }

    // 6. Changing relayer changes pubkeys_hash
    #[test]
    fn changing_relayer_changes_pubkeys_hash() {
        let base = compute_pubkeys_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
        )
        .unwrap();
        let alt = compute_pubkeys_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RECIPIENT), // use recipient addr as relayer
        )
        .unwrap();
        assert_ne!(base, alt);
        assert_eq!(alt, EXPECTED_PUBKEYS_HASH_ALT_RELAYER);
    }

    // 7. Changing fee changes tx_hash
    #[test]
    fn changing_fee_changes_tx_hash() {
        let base = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        let alt = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE + 1,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(base, alt);
    }

    // 8. Changing expiry_slot changes tx_hash
    #[test]
    fn changing_expiry_slot_changes_tx_hash() {
        let base = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        let alt = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT + 1,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(base, alt);
    }

    // 9. Changing chain_id changes tx_hash
    #[test]
    fn changing_chain_id_changes_tx_hash() {
        let base = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        let alt = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID + 1,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(base, alt);
    }

    // 10. Changing circuit_version changes tx_hash
    #[test]
    fn changing_circuit_version_changes_tx_hash() {
        let base = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION,
        )
        .unwrap();
        let alt = compute_tx_hash(
            &pubkey_from(TEST_PROGRAM_ID),
            &pubkey_from(TEST_POOL_PDA),
            &pubkey_from(TEST_CONFIG_PDA),
            &pubkey_from(TEST_RECIPIENT),
            &pubkey_from(TEST_RELAYER),
            TEST_DENOMINATION,
            TEST_FEE,
            TEST_CHAIN_ID,
            TEST_EXPIRY_SLOT,
            TEST_CIRCUIT_VERSION + 1,
        )
        .unwrap();
        assert_ne!(base, alt);
    }

    // ── PRIVATE_CLAIM_V1 parity (mirror tests/zk_claim_intent_parity.ts) ───────────
    //
    // Synthetic, clearly non-real inputs. Pubkeys are repeated-nibble byte patterns,
    // NOT real Solana addresses. Commitment inputs are synthetic canonical BN254 Fr
    // field elements, NOT real claim metadata.
    const SYN_CLAIM_PROGRAM_ID: [u8; 32] = [0x0a; 32];
    const SYN_CLAIM_CONFIG_PDA: [u8; 32] = [0x0b; 32];
    const SYN_CLAIM_SUBMITTER: [u8; 32] = [0x0c; 32];

    const SYN_CLAIM_CHAIN_ID: u64 = 7;
    const SYN_CLAIM_EXPIRY_SLOT: u64 = 123_456;
    const SYN_CLAIM_CIRCUIT_VERSION: u64 = 1;

    const SYN_CLAIM_DOMAIN_COMMITMENT: [u8; 32] = [0x0d; 32];
    const SYN_VERIFIER_CONTEXT_COMMITMENT: [u8; 32] = [0x0e; 32];
    const SYN_REQUEST_METADATA_COMMITMENT: [u8; 32] = [0x0f; 32];
    const SYN_CLAIM_BLINDING: [u8; 32] = [0x10; 32];

    // Expected outputs computed from circomlibjs 0.1.7 via the TS reference functions;
    // identical constants are hardcoded in tests/zk_claim_intent_parity.ts. Equality
    // under the solana_poseidon native path here is the cross-language parity check.
    const EXPECTED_CLAIM_CONTEXT_COMMITMENT: [u8; 32] = [
        0x2f, 0xa9, 0xd6, 0xc1, 0x2a, 0x84, 0xa4, 0xb5, 0x2f, 0xfc, 0xb6, 0x99, 0x5e, 0x4a,
        0xd3, 0x66, 0x7d, 0xb3, 0xfc, 0x4b, 0x17, 0x4f, 0x9f, 0xe0, 0xcf, 0xcb, 0x6b, 0x3a,
        0xc4, 0x46, 0x30, 0x00,
    ];
    const EXPECTED_CLAIM_ACTION_CONTEXT_HASH: [u8; 32] = [
        0x15, 0xd1, 0x3f, 0xfc, 0x9b, 0x1a, 0xc3, 0x42, 0x9b, 0x85, 0x0b, 0x7a, 0xe4, 0x12,
        0xa8, 0x16, 0xd6, 0x62, 0xfe, 0x70, 0x41, 0xbe, 0x8a, 0x02, 0x83, 0xbb, 0x4f, 0x5c,
        0xb1, 0x45, 0x1b, 0x49,
    ];
    const EXPECTED_CLAIM_INTENT_HASH: [u8; 32] = [
        0x25, 0xe9, 0x16, 0xb8, 0xeb, 0x70, 0x2f, 0xbe, 0x2d, 0x58, 0x83, 0x6a, 0xbf, 0x32,
        0x7d, 0xf8, 0x98, 0xe8, 0xe0, 0xb4, 0xcb, 0xa1, 0xc8, 0xd9, 0x6b, 0x18, 0xf3, 0x2d,
        0x26, 0xa4, 0xbb, 0xce,
    ];

    fn claim_cc_base() -> [u8; 32] {
        compute_claim_context_commitment(
            &SYN_CLAIM_DOMAIN_COMMITMENT,
            &SYN_VERIFIER_CONTEXT_COMMITMENT,
            &SYN_REQUEST_METADATA_COMMITMENT,
            &SYN_CLAIM_BLINDING,
        )
        .unwrap()
    }

    fn claim_ac_base() -> [u8; 32] {
        compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap()
    }

    fn bump_last(mut b: [u8; 32]) -> [u8; 32] {
        b[31] ^= 0x01;
        b
    }

    // 11. Claim domain tags are 6/7/8, pairwise distinct and disjoint from 1..=5.
    #[test]
    fn claim_domain_tags_distinct_and_disjoint() {
        assert_eq!(DOMAIN_CLAIM_ACTION_V1, 6);
        assert_eq!(DOMAIN_CLAIM_CONTEXT_V1, 7);
        assert_eq!(DOMAIN_CLAIM_INTENT_V1, 8);
        // existing position-0 tags: TAG_NULLIFIER=1, TAG_LEAF=2, TAG_NODE=3 (in-circuit /
        // lib/zk_indexer), TAG_TX=4, TAG_TX_INNER=5 (this module).
        assert_eq!(TAG_TX, 4);
        assert_eq!(TAG_TX_INNER, 5);
        let existing = [1u64, 2, 3, 4, 5];
        let claim = [
            DOMAIN_CLAIM_ACTION_V1,
            DOMAIN_CLAIM_CONTEXT_V1,
            DOMAIN_CLAIM_INTENT_V1,
        ];
        for i in 0..claim.len() {
            for j in (i + 1)..claim.len() {
                assert_ne!(claim[i], claim[j]);
            }
            assert!(!existing.contains(&claim[i]));
        }
    }

    // 12. claim_context_commitment matches the parity vector.
    #[test]
    fn compute_claim_context_commitment_matches_ts_vector() {
        assert_eq!(claim_cc_base(), EXPECTED_CLAIM_CONTEXT_COMMITMENT);
    }

    // 13. claim_action_context_hash matches the parity vector.
    #[test]
    fn compute_claim_action_context_hash_matches_ts_vector() {
        assert_eq!(claim_ac_base(), EXPECTED_CLAIM_ACTION_CONTEXT_HASH);
    }

    // 14. claim_intent_hash matches the parity vector.
    #[test]
    fn compute_claim_intent_hash_matches_ts_vector() {
        let r = compute_claim_intent_hash(&claim_ac_base(), &claim_cc_base()).unwrap();
        assert_eq!(r, EXPECTED_CLAIM_INTENT_HASH);
    }

    // 15. Changing claim_domain_commitment changes claim_context_commitment.
    #[test]
    fn changing_claim_domain_commitment_changes_context_commitment() {
        let alt = compute_claim_context_commitment(
            &bump_last(SYN_CLAIM_DOMAIN_COMMITMENT),
            &SYN_VERIFIER_CONTEXT_COMMITMENT,
            &SYN_REQUEST_METADATA_COMMITMENT,
            &SYN_CLAIM_BLINDING,
        )
        .unwrap();
        assert_ne!(alt, claim_cc_base());
    }

    // 16. Changing verifier_context_commitment changes claim_context_commitment.
    #[test]
    fn changing_verifier_context_commitment_changes_context_commitment() {
        let alt = compute_claim_context_commitment(
            &SYN_CLAIM_DOMAIN_COMMITMENT,
            &bump_last(SYN_VERIFIER_CONTEXT_COMMITMENT),
            &SYN_REQUEST_METADATA_COMMITMENT,
            &SYN_CLAIM_BLINDING,
        )
        .unwrap();
        assert_ne!(alt, claim_cc_base());
    }

    // 17. Changing request_metadata_commitment changes claim_context_commitment.
    #[test]
    fn changing_request_metadata_commitment_changes_context_commitment() {
        let alt = compute_claim_context_commitment(
            &SYN_CLAIM_DOMAIN_COMMITMENT,
            &SYN_VERIFIER_CONTEXT_COMMITMENT,
            &bump_last(SYN_REQUEST_METADATA_COMMITMENT),
            &SYN_CLAIM_BLINDING,
        )
        .unwrap();
        assert_ne!(alt, claim_cc_base());
    }

    // 18. Changing claim_blinding changes claim_context_commitment.
    #[test]
    fn changing_claim_blinding_changes_context_commitment() {
        let alt = compute_claim_context_commitment(
            &SYN_CLAIM_DOMAIN_COMMITMENT,
            &SYN_VERIFIER_CONTEXT_COMMITMENT,
            &SYN_REQUEST_METADATA_COMMITMENT,
            &bump_last(SYN_CLAIM_BLINDING),
        )
        .unwrap();
        assert_ne!(alt, claim_cc_base());
    }

    // 19. Changing program_id changes claim_action_context_hash.
    #[test]
    fn changing_program_id_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from([0x1a; 32]),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 20. Changing config_pda changes claim_action_context_hash.
    #[test]
    fn changing_config_pda_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from([0x1b; 32]),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 21. Changing submitter changes claim_action_context_hash.
    #[test]
    fn changing_submitter_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from([0x1c; 32]),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 22. Changing chain_id changes claim_action_context_hash.
    #[test]
    fn changing_chain_id_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID + 1,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 23. Changing expiry_slot changes claim_action_context_hash.
    #[test]
    fn changing_expiry_slot_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT + 1,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 24. Changing circuit_version changes claim_action_context_hash.
    #[test]
    fn changing_circuit_version_changes_action_context_hash() {
        let alt = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION + 1,
        )
        .unwrap();
        assert_ne!(alt, claim_ac_base());
    }

    // 25. Changing claim_context_commitment changes claim_intent_hash.
    #[test]
    fn changing_claim_context_commitment_changes_intent_hash() {
        let alt_cc = compute_claim_context_commitment(
            &SYN_CLAIM_DOMAIN_COMMITMENT,
            &SYN_VERIFIER_CONTEXT_COMMITMENT,
            &SYN_REQUEST_METADATA_COMMITMENT,
            &bump_last(SYN_CLAIM_BLINDING),
        )
        .unwrap();
        let base = compute_claim_intent_hash(&claim_ac_base(), &claim_cc_base()).unwrap();
        let alt = compute_claim_intent_hash(&claim_ac_base(), &alt_cc).unwrap();
        assert_ne!(base, alt);
    }

    // 26. Changing claim_action_context_hash changes claim_intent_hash.
    #[test]
    fn changing_action_context_hash_changes_intent_hash() {
        let alt_ac = compute_claim_action_context_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER),
            SYN_CLAIM_CHAIN_ID + 1,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        let base = compute_claim_intent_hash(&claim_ac_base(), &claim_cc_base()).unwrap();
        let alt = compute_claim_intent_hash(&alt_ac, &claim_cc_base()).unwrap();
        assert_ne!(base, alt);
    }

    // 27. Cross-adapter separation: for analogous synthetic inputs, claim_intent_hash and a
    //     WITHDRAW_SOL_V1 tx_hash are domain-separated by distinct position-0 Poseidon tags
    //     (DOMAIN_CLAIM_INTENT_V1=8 vs TAG_TX=4) and differ here.
    #[test]
    fn claim_intent_hash_differs_from_withdraw_tx_hash() {
        let claim_intent =
            compute_claim_intent_hash(&claim_ac_base(), &claim_cc_base()).unwrap();
        let tx = compute_tx_hash(
            &pubkey_from(SYN_CLAIM_PROGRAM_ID),
            &pubkey_from(SYN_CLAIM_CONFIG_PDA), // analogous pool_pda slot
            &pubkey_from(SYN_CLAIM_CONFIG_PDA),
            &pubkey_from(SYN_CLAIM_SUBMITTER), // analogous recipient slot
            &pubkey_from(SYN_CLAIM_SUBMITTER), // analogous relayer slot
            1_000_000_000,
            0,
            SYN_CLAIM_CHAIN_ID,
            SYN_CLAIM_EXPIRY_SLOT,
            SYN_CLAIM_CIRCUIT_VERSION,
        )
        .unwrap();
        assert_ne!(claim_intent, tx);
    }
}
