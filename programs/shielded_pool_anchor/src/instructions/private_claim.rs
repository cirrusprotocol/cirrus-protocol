use anchor_lang::prelude::*;

use crate::constants::{is_canonical_fr, PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION};
use crate::errors::ShieldedPoolError;
use crate::state::{NullifierMarker, VerifierConfig};

// PRIVATE_CLAIM_V1 — Stage 5B verifier integration (devnet-alpha only).
//
// The deterministic pre-verifier checks run first, in the locked Stage 5A
// order; the recomputed claim_intent_hash they produce is then verified with
// zk_verifier::verify_private_claim_v1_proof over exactly
// [claim_root, claim_nullifier, claim_intent_hash]. The nullifier marker is
// consumed only after Groth16 success — every failure path returns before
// that single mutation, so transaction atomicity rolls back the marker init
// and no persistent state survives a failed claim.
//
// A claim moves nothing by design: there is no pool account, recipient,
// relayer, fee, settlement amount, or withdraw coupling anywhere in this
// instruction's arguments or accounts. chain_id is read from config, never
// caller-supplied. claim_context_commitment is an opaque field element bound
// into claim_intent_hash; it is not a Groth16 public signal and carries no
// raw claim metadata. No event is emitted.
//
// A verifying proof means only that the action is well-formed and unique. It
// is not privacy, claim truth, entitlement, identity correctness, or safe
// metadata, and the underlying setup is a dev rehearsal — not a production
// trusted setup, not mainnet-ready, not audited.

#[derive(Accounts)]
#[instruction(
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    claim_root: [u8; 32],
    claim_nullifier: [u8; 32],
)]
pub struct PrivateClaim<'info> {
    #[account(mut)]
    pub submitter: Signer<'info>,

    #[account(
        seeds = [b"verifier_config"],
        bump = config.bump,
    )]
    pub config: Account<'info, VerifierConfig>,

    // Shared global nullifier keyspace — the same seeds withdraw_zk uses. A
    // nullifier consumed by either adapter blocks the other (sacrificial-note
    // model). On any failure path the handler errors before the marker is
    // consumed, so the init performed here is reverted with the transaction.
    #[account(
        init_if_needed,
        payer = submitter,
        space = NullifierMarker::LEN,
        seeds = [b"nullifier", claim_nullifier.as_ref()],
        bump,
    )]
    pub nullifier_marker: Account<'info, NullifierMarker>,

    pub system_program: Program<'info, System>,
}

// Deterministic pre-verifier checks, in locked order. Pure function over plain
// values so the full check sequence is unit-testable without a validator.
//
// Order (Stage 5A plan §8): paused → expiry → circuit_version → canonical-Fr
// (claim_root, claim_nullifier, claim_intent_hash, claim_context_commitment) →
// allowed roots → nullifier unused → recompute claim_action_context_hash →
// recompute claim_intent_hash → compare with the provided claim_intent_hash.
//
// On success, returns the recomputed claim_intent_hash (proven byte-equal to
// the provided argument by the final check) so the verifier consumes the
// trusted on-chain recomputation rather than the caller-supplied bytes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_private_claim_pre_verifier_checks(
    paused: bool,
    current_slot: u64,
    allowed_roots: &[[u8; 32]],
    nullifier_used: bool,
    program_id: &Pubkey,
    config_pda: &Pubkey,
    submitter: &Pubkey,
    chain_id: u64,
    claim_root: &[u8; 32],
    claim_nullifier: &[u8; 32],
    claim_intent_hash: &[u8; 32],
    claim_context_commitment: &[u8; 32],
    expiry_slot: u64,
    circuit_version: u64,
) -> Result<[u8; 32]> {
    require!(!paused, ShieldedPoolError::Paused);

    require!(current_slot <= expiry_slot, ShieldedPoolError::ClaimExpired);

    require!(
        circuit_version == PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION,
        ShieldedPoolError::InvalidCircuitVersion
    );

    require!(is_canonical_fr(claim_root), ShieldedPoolError::NonCanonicalRoot);
    require!(
        is_canonical_fr(claim_nullifier),
        ShieldedPoolError::NonCanonicalNullifierHash
    );
    require!(
        is_canonical_fr(claim_intent_hash),
        ShieldedPoolError::NonCanonicalClaimIntentHash
    );
    require!(
        is_canonical_fr(claim_context_commitment),
        ShieldedPoolError::NonCanonicalClaimContextCommitment
    );

    require!(
        !allowed_roots.is_empty(),
        ShieldedPoolError::NoAllowedRootsConfigured
    );
    require!(
        allowed_roots.iter().any(|r| r == claim_root),
        ShieldedPoolError::UnknownMerkleRoot
    );

    require!(!nullifier_used, ShieldedPoolError::NullifierAlreadyUsed);

    // Recompute the intent binding from trusted context only: real account
    // keys, config.chain_id (never a caller argument), and the checked
    // expiry_slot / circuit_version. Formulas live in zk_hash and are
    // parity-pinned; they are not restated here.
    let claim_action_context_hash = crate::zk_hash::compute_claim_action_context_hash(
        program_id,
        config_pda,
        submitter,
        chain_id,
        expiry_slot,
        circuit_version,
    )?;
    let recomputed_claim_intent_hash = crate::zk_hash::compute_claim_intent_hash(
        &claim_action_context_hash,
        claim_context_commitment,
    )?;
    require!(
        recomputed_claim_intent_hash == *claim_intent_hash,
        ShieldedPoolError::ClaimIntentHashMismatch
    );

    Ok(recomputed_claim_intent_hash)
}

pub fn handler(
    ctx: Context<PrivateClaim>,
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    claim_root: [u8; 32],
    claim_nullifier: [u8; 32],
    claim_intent_hash: [u8; 32],
    claim_context_commitment: [u8; 32],
    expiry_slot: u64,
    circuit_version: u64,
) -> Result<()> {
    let config = &ctx.accounts.config;
    let clock = Clock::get()?;
    let config_key = config.key();
    let submitter_key = ctx.accounts.submitter.key();

    let recomputed_claim_intent_hash = run_private_claim_pre_verifier_checks(
        config.paused,
        clock.slot,
        &config.allowed_roots,
        ctx.accounts.nullifier_marker.used,
        ctx.program_id,
        &config_key,
        &submitter_key,
        config.chain_id,
        &claim_root,
        &claim_nullifier,
        &claim_intent_hash,
        &claim_context_commitment,
        expiry_slot,
        circuit_version,
    )?;

    // Groth16 verification over exactly the locked public-input order. The
    // intent-hash slot carries the trusted on-chain recomputation (byte-equal
    // to the caller argument, enforced above). claim_context_commitment is
    // never a public input; neither is chain_id or any settlement field.
    let public_inputs: [[u8; 32]; crate::zk_verifier::PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT] = [
        claim_root,
        claim_nullifier,
        recomputed_claim_intent_hash,
    ];

    crate::zk_verifier::verify_private_claim_v1_proof(
        &proof_a,
        &proof_b,
        &proof_c,
        &public_inputs,
    )?;

    // Consume the global nullifier — the single state mutation of this
    // instruction, reachable only after verifier success. Nothing else is
    // mutated: no pool debit/credit, no note-tree write, no transfer, no
    // event.
    ctx.accounts.nullifier_marker.used = true;

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::constants::BN254_FR_MODULUS;

    // Locked Stage 1B parity vectors (identical constants are pinned in the
    // zk_hash tests, tests/zk_claim_intent_parity.ts, and the circom circuit
    // rehearsals): synthetic action context program_id=0x0a*32,
    // config_pda=0x0b*32, submitter=0x0c*32, chain_id=7, expiry_slot=123456,
    // circuit_version=1, with the Stage 1B claim_context_commitment below,
    // must yield the locked claim_intent_hash.
    const STAGE1B_CLAIM_CONTEXT_COMMITMENT: [u8; 32] = [
        0x2f, 0xa9, 0xd6, 0xc1, 0x2a, 0x84, 0xa4, 0xb5, 0x2f, 0xfc, 0xb6, 0x99, 0x5e, 0x4a,
        0xd3, 0x66, 0x7d, 0xb3, 0xfc, 0x4b, 0x17, 0x4f, 0x9f, 0xe0, 0xcf, 0xcb, 0x6b, 0x3a,
        0xc4, 0x46, 0x30, 0x00,
    ];
    const STAGE1B_CLAIM_INTENT_HASH: [u8; 32] = [
        0x25, 0xe9, 0x16, 0xb8, 0xeb, 0x70, 0x2f, 0xbe, 0x2d, 0x58, 0x83, 0x6a, 0xbf, 0x32,
        0x7d, 0xf8, 0x98, 0xe8, 0xe0, 0xb4, 0xcb, 0xa1, 0xc8, 0xd9, 0x6b, 0x18, 0xf3, 0x2d,
        0x26, 0xa4, 0xbb, 0xce,
    ];

    #[derive(Clone)]
    struct Fixture {
        paused: bool,
        current_slot: u64,
        allowed_roots: Vec<[u8; 32]>,
        nullifier_used: bool,
        program_id: Pubkey,
        config_pda: Pubkey,
        submitter: Pubkey,
        chain_id: u64,
        claim_root: [u8; 32],
        claim_nullifier: [u8; 32],
        claim_intent_hash: [u8; 32],
        claim_context_commitment: [u8; 32],
        expiry_slot: u64,
        circuit_version: u64,
    }

    impl Fixture {
        fn run(&self) -> Result<[u8; 32]> {
            run_private_claim_pre_verifier_checks(
                self.paused,
                self.current_slot,
                &self.allowed_roots,
                self.nullifier_used,
                &self.program_id,
                &self.config_pda,
                &self.submitter,
                self.chain_id,
                &self.claim_root,
                &self.claim_nullifier,
                &self.claim_intent_hash,
                &self.claim_context_commitment,
                self.expiry_slot,
                self.circuit_version,
            )
        }
    }

    fn base_fixture() -> Fixture {
        let program_id = Pubkey::new_from_array([0x0a; 32]);
        let config_pda = Pubkey::new_from_array([0x0b; 32]);
        let submitter = Pubkey::new_from_array([0x0c; 32]);
        let chain_id = 7;
        let expiry_slot = 123_456;
        let circuit_version = PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION;
        let claim_root = [0x22; 32];
        let claim_nullifier = [0x11; 32];
        let claim_context_commitment = STAGE1B_CLAIM_CONTEXT_COMMITMENT;

        let action = crate::zk_hash::compute_claim_action_context_hash(
            &program_id,
            &config_pda,
            &submitter,
            chain_id,
            expiry_slot,
            circuit_version,
        )
        .unwrap();
        let claim_intent_hash =
            crate::zk_hash::compute_claim_intent_hash(&action, &claim_context_commitment)
                .unwrap();

        Fixture {
            paused: false,
            current_slot: 100,
            allowed_roots: vec![claim_root],
            nullifier_used: false,
            program_id,
            config_pda,
            submitter,
            chain_id,
            claim_root,
            claim_nullifier,
            claim_intent_hash,
            claim_context_commitment,
            expiry_slot,
            circuit_version,
        }
    }

    fn assert_err<T: std::fmt::Debug>(res: Result<T>, expected: ShieldedPoolError) {
        let expected_name = expected.name();
        match res {
            Ok(v) => panic!("expected {expected_name}, got Ok({v:?})"),
            Err(Error::AnchorError(e)) => assert_eq!(e.error_name, expected_name),
            Err(other) => panic!("expected {expected_name}, got {other:?}"),
        }
    }

    // 1. The base fixture passes every pre-verifier check, its derived intent
    //    hash reproduces the locked Stage 1B parity vector, and the checks
    //    return that same recomputed hash for the verifier binding.
    #[test]
    fn base_fixture_passes_and_matches_stage1b_vector() {
        let f = base_fixture();
        assert_eq!(f.claim_intent_hash, STAGE1B_CLAIM_INTENT_HASH);
        let recomputed = f.run().expect("base fixture must pass all checks");
        assert_eq!(recomputed, STAGE1B_CLAIM_INTENT_HASH);
    }

    // 2. Claim circuit version is claim-specific and pinned to 1.
    #[test]
    fn claim_circuit_version_constant_is_one() {
        assert_eq!(PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION, 1);
    }

    #[test]
    fn paused_rejected() {
        let mut f = base_fixture();
        f.paused = true;
        assert_err(f.run(), ShieldedPoolError::Paused);
    }

    #[test]
    fn expired_slot_rejected() {
        let mut f = base_fixture();
        f.current_slot = f.expiry_slot + 1;
        assert_err(f.run(), ShieldedPoolError::ClaimExpired);
    }

    // Expiry is inclusive: current_slot == expiry_slot still passes (the same
    // boundary semantics as withdraw_zk).
    #[test]
    fn expiry_boundary_slot_passes() {
        let mut f = base_fixture();
        f.current_slot = f.expiry_slot;
        assert!(f.run().is_ok());
    }

    #[test]
    fn wrong_circuit_version_rejected() {
        let mut f = base_fixture();
        f.circuit_version = 2;
        assert_err(f.run(), ShieldedPoolError::InvalidCircuitVersion);
    }

    #[test]
    fn non_canonical_claim_root_rejected() {
        let mut f = base_fixture();
        f.claim_root = BN254_FR_MODULUS;
        assert_err(f.run(), ShieldedPoolError::NonCanonicalRoot);
    }

    #[test]
    fn non_canonical_claim_nullifier_rejected() {
        let mut f = base_fixture();
        f.claim_nullifier = BN254_FR_MODULUS;
        assert_err(f.run(), ShieldedPoolError::NonCanonicalNullifierHash);
    }

    #[test]
    fn non_canonical_claim_intent_hash_rejected() {
        let mut f = base_fixture();
        f.claim_intent_hash = BN254_FR_MODULUS;
        assert_err(f.run(), ShieldedPoolError::NonCanonicalClaimIntentHash);
    }

    #[test]
    fn non_canonical_claim_context_commitment_rejected() {
        let mut f = base_fixture();
        f.claim_context_commitment = BN254_FR_MODULUS;
        assert_err(
            f.run(),
            ShieldedPoolError::NonCanonicalClaimContextCommitment,
        );
    }

    #[test]
    fn empty_allowed_roots_rejected() {
        let mut f = base_fixture();
        f.allowed_roots.clear();
        assert_err(f.run(), ShieldedPoolError::NoAllowedRootsConfigured);
    }

    #[test]
    fn unknown_root_rejected() {
        let mut f = base_fixture();
        f.allowed_roots = vec![[0x23; 32]];
        assert_err(f.run(), ShieldedPoolError::UnknownMerkleRoot);
    }

    #[test]
    fn used_nullifier_rejected() {
        let mut f = base_fixture();
        f.nullifier_used = true;
        assert_err(f.run(), ShieldedPoolError::NullifierAlreadyUsed);
    }

    #[test]
    fn tampered_intent_hash_rejected() {
        let mut f = base_fixture();
        f.claim_intent_hash[31] ^= 0x01; // still canonical, no longer matching
        assert_err(f.run(), ShieldedPoolError::ClaimIntentHashMismatch);
    }

    #[test]
    fn tampered_commitment_rejected() {
        let mut f = base_fixture();
        f.claim_context_commitment[31] ^= 0x01;
        assert_err(f.run(), ShieldedPoolError::ClaimIntentHashMismatch);
    }

    // Context binding: a different submitter (or chain_id) changes the
    // recomputed action-context hash, so the provided intent hash no longer
    // matches. The caller cannot pin an intent hash for someone else's
    // context.
    #[test]
    fn different_submitter_rejected() {
        let mut f = base_fixture();
        f.submitter = Pubkey::new_from_array([0x0e; 32]);
        assert_err(f.run(), ShieldedPoolError::ClaimIntentHashMismatch);
    }

    #[test]
    fn different_chain_id_rejected() {
        let mut f = base_fixture();
        f.chain_id = 8;
        assert_err(f.run(), ShieldedPoolError::ClaimIntentHashMismatch);
    }

    // Check order is pinned: the first failing check in the locked order
    // determines the error.
    #[test]
    fn check_order_paused_before_expiry() {
        let mut f = base_fixture();
        f.paused = true;
        f.current_slot = f.expiry_slot + 1;
        assert_err(f.run(), ShieldedPoolError::Paused);
    }

    #[test]
    fn check_order_expiry_before_circuit_version() {
        let mut f = base_fixture();
        f.current_slot = f.expiry_slot + 1;
        f.circuit_version = 2;
        assert_err(f.run(), ShieldedPoolError::ClaimExpired);
    }

    #[test]
    fn check_order_root_before_nullifier() {
        let mut f = base_fixture();
        f.allowed_roots = vec![[0x23; 32]];
        f.nullifier_used = true;
        assert_err(f.run(), ShieldedPoolError::UnknownMerkleRoot);
    }

    #[test]
    fn check_order_nullifier_before_intent_mismatch() {
        let mut f = base_fixture();
        f.nullifier_used = true;
        f.claim_intent_hash[31] ^= 0x01;
        assert_err(f.run(), ShieldedPoolError::NullifierAlreadyUsed);
    }
}
