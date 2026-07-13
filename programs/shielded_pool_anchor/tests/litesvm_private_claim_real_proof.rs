//! LiteSVM integration tests: PRIVATE_CLAIM_V1 real Groth16 proof path
//! (Stage 5B verifier integration).
//!
//! Proves the full success semantics — a valid proof over exactly
//! [claim_root, claim_nullifier, claim_intent_hash] consumes the global
//! nullifier and moves nothing — plus the verifier-level tamper matrix
//! (tampered proof / root / nullifier fail with InvalidProof and persist no
//! state) and the pre-verifier intent bindings (tampered intent hash,
//! tampered commitment, wrong submitter fail with ClaimIntentHashMismatch
//! and persist no state).
//!
//! ── Proof provenance (no private material embedded) ──────────────────────
//!
//! The proof bytes and public-input constants below were generated in the
//! Stage 5B scratch export against the committed verifying key
//! (VK sha256 46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8,
//! pinned by tests/fixtures/zk/private_claim_v1/artifact_manifest.json and
//! the zk_vk_private_claim_v1.rs header) from SYNTHETIC dev-only inputs:
//! note secret 54321 (decimal), denomination 1_000_000_000, the parity-suite
//! context preimages 0x0d/0x0e/0x0f/0x10 (each repeated 32 bytes, reduced to
//! Fr), submitter 0x0c*32, chain_id 1, expiry_slot 500000,
//! circuit_version 1, and a single-leaf depth-20 note tree. None of these is
//! a real secret; all are documented test vectors. Raw witness / input /
//! proof / public json artifacts are never committed; per the Stage 5B
//! retention policy the dev proving artifacts live only under an
//! operator-local directory outside the repository
//! (<retained-private-claim-v1-artifact-dir>), resolved at runtime.
//!
//! A verifying proof is not privacy, claim truth, entitlement, identity
//! correctness, or safe metadata; this setup is a dev rehearsal, not a
//! production trusted setup.
//!
//! These tests are marked `#[ignore]` because they require a prebuilt BPF
//! artifact from `anchor build` (plain build, real verifier). Run:
//!
//!   anchor build
//!   cargo test --manifest-path programs/shielded_pool_anchor/Cargo.toml \
//!       --test litesvm_private_claim_real_proof -- --ignored --nocapture

use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::{AccountMeta, Address, Instruction, Message, Signature, Transaction};

// ── Shared program constants (identical to litesvm_real_proof.rs) ─────────────

const PROGRAM_ID: [u8; 32] = [
    0xc2, 0x37, 0x59, 0xbe, 0x31, 0xac, 0xe7, 0xbc, 0xda, 0xe3, 0xfb, 0x83, 0x53, 0xdf, 0x50,
    0xb4, 0x89, 0x98, 0x1d, 0xf0, 0xfa, 0xb6, 0xf5, 0x52, 0xa7, 0x10, 0x87, 0x15, 0x99, 0x0c,
    0xa0, 0x58,
];

const POOL_STATE_PDA: [u8; 32] = [
    0xf6, 0xbd, 0x57, 0xae, 0xf0, 0x32, 0xa0, 0x6e, 0x9f, 0x61, 0x4b, 0x8f, 0x05, 0xa0, 0x73,
    0x1d, 0x5d, 0x71, 0xb7, 0x51, 0xd4, 0xed, 0x5e, 0xab, 0xe8, 0xa3, 0xfb, 0xe7, 0xc4, 0x00,
    0x13, 0xa0,
];

const CONFIG_PDA: [u8; 32] = [
    0x4d, 0x7c, 0x86, 0x4a, 0x26, 0x58, 0xb9, 0xf4, 0x30, 0x6f, 0x1d, 0xbb, 0x79, 0xca, 0x72,
    0x88, 0xe2, 0x46, 0x1b, 0x8e, 0x2d, 0x0c, 0x89, 0x40, 0xa9, 0x5a, 0x6e, 0x2e, 0x63, 0x32,
    0x3e, 0x46,
];

const SYSTEM_PROGRAM_ID: [u8; 32] = [0u8; 32];

// ComputeBudget111111111111111111111111111111
const COMPUTE_BUDGET_PROGRAM_ID: [u8; 32] = [
    0x03, 0x06, 0x46, 0x6f, 0xe5, 0x21, 0x17, 0x32, 0xff, 0xec, 0xad, 0xba, 0x72, 0xc3, 0x9b,
    0xe7, 0xbc, 0x8c, 0xe5, 0xbb, 0xc5, 0xf7, 0x12, 0x6b, 0x2c, 0x43, 0x9b, 0x3a, 0x40, 0x00,
    0x00, 0x00,
];

// ── Anchor instruction discriminators (SHA256("global:name")[0..8]) ───────────

const DISC_INIT_POOL: [u8; 8] = [0x5f, 0xb4, 0x0a, 0xac, 0x54, 0xae, 0xe8, 0x28];
const DISC_INIT_CONFIG: [u8; 8] = [0xd0, 0x7f, 0x15, 0x01, 0xc2, 0xbe, 0xc4, 0x46];
const DISC_ADD_ROOT: [u8; 8] = [0xc5, 0x0a, 0x27, 0x4d, 0x75, 0x57, 0xe4, 0xe9];
const DISC_PRIVATE_CLAIM: [u8; 8] = [0x75, 0xd5, 0x17, 0x22, 0xaa, 0xf0, 0x12, 0x50];

// ── Claim action context (bound into the proof) ───────────────────────────────

const CHAIN_ID: u64 = 1;
const CLAIM_EXPIRY_SLOT: u64 = 500_000;
const CLAIM_CIRCUIT_VERSION: u64 = 1;

// Synthetic submitter (0x0c * 32) — never a real key; sigverify is disabled.
const SUBMITTER: [u8; 32] = [0x0c; 32];

// A second funded synthetic signer for the wrong-submitter binding test.
const OTHER_SUBMITTER: [u8; 32] = [0x0e; 32];

// ── Real PRIVATE_CLAIM_V1 proof (Stage 5B scratch export; provenance above) ───
// Encoding: proofA = G1(x_BE‖neg_y_BE), proofB = G2(xc1‖xc0‖yc1‖yc0 each BE),
//           proofC = G1(x_BE‖y_BE). Encoded with lib/zk_prover/proof_encoder.ts.

const PROOF_A: [u8; 64] = [
    0x03, 0x6c, 0x50, 0xae, 0x57, 0xd1, 0x32, 0xfd, 0x26, 0xc3, 0xd1, 0x3b, 0xbf, 0x14, 0xb5,
    0x6a, 0x3c, 0xe8, 0x89, 0x89, 0x26, 0x42, 0x99, 0xf2, 0xfc, 0x90, 0xb3, 0x1e, 0x55, 0x21,
    0x84, 0x46, 0x07, 0xed, 0xbe, 0x28, 0xc7, 0xcf, 0xdb, 0x79, 0xce, 0x22, 0x15, 0x7b, 0xd8,
    0x8a, 0x94, 0x22, 0x0d, 0xe3, 0xb8, 0x26, 0x93, 0x9e, 0xbd, 0x80, 0xe4, 0x55, 0x1f, 0x8f,
    0xa1, 0xf5, 0xc3, 0x41,
];

const PROOF_B: [u8; 128] = [
    0x20, 0x1a, 0x2d, 0x47, 0x37, 0xc9, 0x13, 0x07, 0x60, 0x31, 0x2b, 0xde, 0xd7, 0x67, 0xf8,
    0x9d, 0xeb, 0xd4, 0x70, 0x14, 0x88, 0xc2, 0x16, 0x5e, 0xa3, 0xd8, 0x9e, 0xfe, 0x07, 0x93,
    0x9b, 0xae, 0x1d, 0x81, 0x6c, 0x2a, 0xdb, 0xbb, 0x67, 0x98, 0x81, 0x8e, 0x49, 0x21, 0xa8,
    0x01, 0x81, 0xf2, 0x2b, 0x97, 0x04, 0x0b, 0xa4, 0xd2, 0x9a, 0x91, 0xa2, 0x30, 0xe2, 0xd7,
    0x0f, 0x24, 0xb3, 0x01, 0x1a, 0xba, 0x58, 0x57, 0xb2, 0x69, 0x57, 0x6a, 0x32, 0x87, 0x23,
    0x69, 0xa7, 0xcc, 0xd2, 0xf3, 0x7a, 0xe5, 0x26, 0xc1, 0x0f, 0x6e, 0x61, 0x79, 0x09, 0xfa,
    0x27, 0xce, 0xc5, 0x3e, 0x81, 0x9a, 0x20, 0x5d, 0xeb, 0x59, 0x30, 0xc6, 0xb6, 0x8a, 0x80,
    0x71, 0xcf, 0xf7, 0xb5, 0xe8, 0x34, 0x17, 0x51, 0x03, 0x72, 0x8b, 0xb8, 0xcd, 0xe0, 0x1c,
    0x5f, 0x5a, 0xa5, 0x38, 0xd0, 0x77, 0x35, 0x77,
];

const PROOF_C: [u8; 64] = [
    0x02, 0xc9, 0x4c, 0xd7, 0x18, 0xa5, 0xba, 0x20, 0x8a, 0xc5, 0x34, 0x76, 0xc4, 0x08, 0x74,
    0xfc, 0x60, 0xd6, 0xb0, 0x9d, 0x60, 0x39, 0x77, 0xc2, 0x8a, 0x1d, 0x21, 0xa3, 0x3f, 0xc2,
    0xa6, 0x41, 0x20, 0x10, 0x2e, 0x02, 0x75, 0xa7, 0x93, 0xbc, 0x2d, 0x25, 0x47, 0x6e, 0x5a,
    0x9d, 0x50, 0x4f, 0x8d, 0x8e, 0x1b, 0x18, 0xd4, 0xf0, 0xaf, 0x58, 0x96, 0x25, 0x0b, 0x8c,
    0x3c, 0x4e, 0xf8, 0x32,
];

// ── Public inputs (big-endian) and the opaque commitment argument ─────────────

// Root of the single-leaf depth-20 note tree containing the synthetic note.
const CLAIM_ROOT: [u8; 32] = [
    0x24, 0x1d, 0x3e, 0xe8, 0xcd, 0xde, 0xaa, 0xfe, 0xa4, 0x77, 0xcb, 0x5a, 0xc4, 0x39, 0x7c,
    0x6c, 0x28, 0x86, 0xf4, 0x11, 0x36, 0x68, 0x24, 0xba, 0x85, 0x53, 0x7e, 0x6c, 0x85, 0xa8,
    0x0e, 0xc5,
];

// GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret) for the synthetic note.
const CLAIM_NULLIFIER: [u8; 32] = [
    0x18, 0xac, 0xc8, 0xbc, 0x20, 0xc4, 0xb6, 0x67, 0x79, 0x54, 0x98, 0xb0, 0xad, 0xf4, 0xce,
    0x53, 0xe9, 0xaf, 0x09, 0xf1, 0x0e, 0x84, 0x3b, 0xf7, 0x80, 0x55, 0x29, 0x2b, 0x75, 0x2f,
    0xc0, 0xf8,
];

// Poseidon(DOMAIN_CLAIM_INTENT_V1, claim_action_context_hash,
//          claim_context_commitment) for the context constants above.
const CLAIM_INTENT_HASH: [u8; 32] = [
    0x11, 0xf4, 0x08, 0x45, 0xf8, 0xf8, 0x84, 0x8c, 0x07, 0xa2, 0x16, 0xe2, 0x45, 0xd8, 0xb1,
    0xb7, 0xbe, 0xfa, 0x9c, 0x00, 0xd3, 0x2c, 0x86, 0xc8, 0x55, 0xb7, 0x76, 0xa0, 0xda, 0xff,
    0x1e, 0xc9,
];

// Opaque instruction argument (NOT a Groth16 public input): the in-circuit
// Poseidon(DOMAIN_CLAIM_CONTEXT_V1, 0x0d…, 0x0e…, 0x0f…, 0x10…) — the locked
// Stage 1B parity value.
const CLAIM_CONTEXT_COMMITMENT: [u8; 32] = [
    0x2f, 0xa9, 0xd6, 0xc1, 0x2a, 0x84, 0xa4, 0xb5, 0x2f, 0xfc, 0xb6, 0x99, 0x5e, 0x4a, 0xd3,
    0x66, 0x7d, 0xb3, 0xfc, 0x4b, 0x17, 0x4f, 0x9f, 0xe0, 0xcf, 0xcb, 0x6b, 0x3a, 0xc4, 0x46,
    0x30, 0x00,
];

// PDA for seeds=[b"nullifier", CLAIM_NULLIFIER] under PROGRAM_ID.
const CLAIM_NULLIFIER_MARKER_PDA: [u8; 32] = [
    0x42, 0xf3, 0xe6, 0x61, 0x23, 0x0f, 0xf0, 0xfb, 0xbb, 0x16, 0xaf, 0x6f, 0x48, 0x43, 0x65,
    0x1b, 0x02, 0x4d, 0xd4, 0x73, 0xf5, 0x1b, 0x42, 0x7f, 0x74, 0x62, 0x3f, 0x95, 0x2b, 0xc1,
    0x3f, 0xa8,
];

// CLAIM_NULLIFIER with the last byte flipped (still canonical Fr).
const TAMPERED_NULLIFIER: [u8; 32] = [
    0x18, 0xac, 0xc8, 0xbc, 0x20, 0xc4, 0xb6, 0x67, 0x79, 0x54, 0x98, 0xb0, 0xad, 0xf4, 0xce,
    0x53, 0xe9, 0xaf, 0x09, 0xf1, 0x0e, 0x84, 0x3b, 0xf7, 0x80, 0x55, 0x29, 0x2b, 0x75, 0x2f,
    0xc0, 0xf9,
];

// PDA for seeds=[b"nullifier", TAMPERED_NULLIFIER] under PROGRAM_ID.
const TAMPERED_NULLIFIER_MARKER_PDA: [u8; 32] = [
    0xcf, 0xd6, 0x50, 0x6d, 0xf6, 0x74, 0x58, 0x00, 0x36, 0x56, 0x18, 0x60, 0xf3, 0xc6, 0x83,
    0x95, 0x35, 0x31, 0xda, 0xef, 0xa0, 0xc2, 0x40, 0x7b, 0x1a, 0x77, 0x46, 0x93, 0x30, 0x57,
    0x65, 0xf6,
];

// ── Harness helpers ────────────────────────────────────────────────────────────

fn load_program() -> Vec<u8> {
    std::fs::read(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../target/deploy/shielded_pool_anchor.so"
    ))
    .expect("shielded_pool_anchor.so not found — run `anchor build` first")
}

fn send_tx(svm: &mut LiteSVM, ixs: &[Instruction], payer: &Address) {
    let mut msg = Message::new(ixs, Some(payer));
    msg.recent_blockhash = svm.latest_blockhash();
    let n = msg.header.num_required_signatures as usize;
    svm.send_transaction(Transaction {
        signatures: vec![Signature::default(); n],
        message: msg,
    })
    .unwrap_or_else(|e| panic!("setup tx failed: {:?}", e.err));
}

// Instruction-chain setup mirroring litesvm_real_proof.rs. Adds CLAIM_ROOT
// and a wrong-but-allowed sibling root (for the verifier-level root tamper
// test), and funds the pool so no-pool-mutation can be asserted.
fn setup() -> LiteSVM {
    let program = load_program();
    let mut svm = LiteSVM::new().with_sigverify(false);
    svm.add_program(Address::from(PROGRAM_ID), &program)
        .expect("failed to load shielded_pool_anchor program");

    let admin = Keypair::new();
    let pk = admin.pubkey();
    svm.airdrop(&pk, 100_000_000_000).unwrap();
    svm.airdrop(&Address::from(SUBMITTER), 100_000_000_000).unwrap();
    svm.airdrop(&Address::from(OTHER_SUBMITTER), 100_000_000_000)
        .unwrap();

    // 1. initialize_pool
    {
        let data = DISC_INIT_POOL.to_vec();
        let ix = Instruction {
            program_id: Address::from(PROGRAM_ID),
            accounts: vec![
                AccountMeta::new(pk, true),
                AccountMeta::new(Address::from(POOL_STATE_PDA), false),
                AccountMeta::new_readonly(Address::from(SYSTEM_PROGRAM_ID), false),
            ],
            data,
        };
        send_tx(&mut svm, &[ix], &pk);
    }

    // 2. initialize_config (admin as attester and single verifier, chain_id=CHAIN_ID)
    {
        let mut data = DISC_INIT_CONFIG.to_vec();
        data.extend_from_slice(pk.as_ref()); // attester_pubkey
        data.extend_from_slice(&1u32.to_le_bytes()); // verifier_pubkeys len=1
        data.extend_from_slice(pk.as_ref()); // verifier_pubkeys[0]
        data.push(1u8); // threshold=1
        data.extend_from_slice(&CHAIN_ID.to_le_bytes());
        let ix = Instruction {
            program_id: Address::from(PROGRAM_ID),
            accounts: vec![
                AccountMeta::new(pk, true),
                AccountMeta::new(Address::from(CONFIG_PDA), false),
                AccountMeta::new_readonly(Address::from(SYSTEM_PROGRAM_ID), false),
            ],
            data,
        };
        send_tx(&mut svm, &[ix], &pk);
    }

    // 3. add_allowed_root: the proof's root and the wrong-but-allowed sibling.
    for root in [CLAIM_ROOT, wrong_allowed_root()] {
        let mut data = DISC_ADD_ROOT.to_vec();
        data.extend_from_slice(&root);
        let ix = Instruction {
            program_id: Address::from(PROGRAM_ID),
            accounts: vec![
                AccountMeta::new_readonly(pk, true),
                AccountMeta::new(Address::from(CONFIG_PDA), false),
            ],
            data,
        };
        send_tx(&mut svm, &[ix], &pk);
    }

    // 4. fund pool so the no-pool-mutation assertion is meaningful.
    svm.airdrop(&Address::from(POOL_STATE_PDA), 2_000_000_000).unwrap();

    svm
}

// CLAIM_ROOT with the last byte flipped: canonical Fr, registered in
// allowed_roots by setup(), but NOT the root the proof was generated for —
// so it must reach and fail Groth16 verification, not the allowlist check.
fn wrong_allowed_root() -> [u8; 32] {
    let mut r = CLAIM_ROOT;
    r[31] ^= 0x01;
    r
}

struct ClaimArgs {
    proof_a: [u8; 64],
    proof_b: [u8; 128],
    proof_c: [u8; 64],
    claim_root: [u8; 32],
    claim_nullifier: [u8; 32],
    claim_intent_hash: [u8; 32],
    claim_context_commitment: [u8; 32],
    expiry_slot: u64,
    circuit_version: u64,
    submitter: [u8; 32],
    marker_pda: [u8; 32],
}

fn base_claim_args() -> ClaimArgs {
    ClaimArgs {
        proof_a: PROOF_A,
        proof_b: PROOF_B,
        proof_c: PROOF_C,
        claim_root: CLAIM_ROOT,
        claim_nullifier: CLAIM_NULLIFIER,
        claim_intent_hash: CLAIM_INTENT_HASH,
        claim_context_commitment: CLAIM_CONTEXT_COMMITMENT,
        expiry_slot: CLAIM_EXPIRY_SLOT,
        circuit_version: CLAIM_CIRCUIT_VERSION,
        submitter: SUBMITTER,
        marker_pda: CLAIM_NULLIFIER_MARKER_PDA,
    }
}

fn build_private_claim_tx(svm: &LiteSVM, args: &ClaimArgs) -> Transaction {
    // Instruction data layout (Borsh):
    //   8 disc | 64 proof_a | 128 proof_b | 64 proof_c |
    //   32 claim_root | 32 claim_nullifier | 32 claim_intent_hash |
    //   32 claim_context_commitment | 8 expiry_slot | 8 circuit_version
    let mut data = DISC_PRIVATE_CLAIM.to_vec();
    data.extend_from_slice(&args.proof_a);
    data.extend_from_slice(&args.proof_b);
    data.extend_from_slice(&args.proof_c);
    data.extend_from_slice(&args.claim_root);
    data.extend_from_slice(&args.claim_nullifier);
    data.extend_from_slice(&args.claim_intent_hash);
    data.extend_from_slice(&args.claim_context_commitment);
    data.extend_from_slice(&args.expiry_slot.to_le_bytes());
    data.extend_from_slice(&args.circuit_version.to_le_bytes());

    let cb_ix = Instruction {
        program_id: Address::from(COMPUTE_BUDGET_PROGRAM_ID),
        accounts: vec![],
        data: vec![0x02, 0xc0, 0x5c, 0x15, 0x00], // SetComputeUnitLimit(1_400_000)
    };
    let claim_ix = Instruction {
        program_id: Address::from(PROGRAM_ID),
        accounts: vec![
            AccountMeta::new(Address::from(args.submitter), true), // submitter: Signer, mut
            AccountMeta::new_readonly(Address::from(CONFIG_PDA), false), // config: readonly
            AccountMeta::new(Address::from(args.marker_pda), false), // nullifier_marker: init_if_needed
            AccountMeta::new_readonly(Address::from(SYSTEM_PROGRAM_ID), false), // system_program
        ],
        data,
    };

    let submitter_addr = Address::from(args.submitter);
    let mut msg = Message::new(&[cb_ix, claim_ix], Some(&submitter_addr));
    msg.recent_blockhash = svm.latest_blockhash();
    let n = msg.header.num_required_signatures as usize;
    Transaction {
        signatures: vec![Signature::default(); n],
        message: msg,
    }
}

fn assert_fails_with(svm: &mut LiteSVM, tx: Transaction, error_code: &str) {
    match svm.send_transaction(tx) {
        Ok(meta) => panic!(
            "expected failure with {error_code}, but the transaction succeeded:\n{:#?}",
            meta.logs
        ),
        Err(failed) => {
            let needle = format!("Error Code: {error_code}");
            assert!(
                failed.meta.logs.iter().any(|l| l.contains(&needle)),
                "expected \"{needle}\" in logs:\n{:#?}",
                failed.meta.logs
            );
        }
    }
}

fn marker_is_used(svm: &LiteSVM, marker_pda: &[u8; 32]) -> Option<bool> {
    svm.get_account(&Address::from(*marker_pda))
        .map(|acct| acct.data.len() >= 9 && acct.data[8] == 1)
}

fn pool_lamports(svm: &LiteSVM) -> u64 {
    svm.get_account(&Address::from(POOL_STATE_PDA))
        .expect("pool exists")
        .lamports
}

// ── Success semantics ──────────────────────────────────────────────────────────

// A valid PRIVATE_CLAIM_V1 proof succeeds; the ONLY persistent effect is the
// nullifier marker becoming used. The pool balance is untouched (a claim
// moves nothing) and compute stays under the ceiling.
#[test]
#[ignore]
fn private_claim_real_proof_succeeds_and_consumes_nullifier_only() {
    let mut svm = setup();
    let pool_before = pool_lamports(&svm);
    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "marker must not exist before the claim"
    );

    let tx = build_private_claim_tx(&svm, &base_claim_args());
    let meta = svm
        .send_transaction(tx)
        .expect("private_claim should succeed with a real Groth16 proof");

    println!("private_claim CU consumed: {}", meta.compute_units_consumed);
    assert!(
        meta.compute_units_consumed < 1_400_000,
        "CU exceeded compute budget ceiling of 1_400_000, got {}",
        meta.compute_units_consumed
    );

    assert_eq!(
        marker_is_used(&svm, &CLAIM_NULLIFIER_MARKER_PDA),
        Some(true),
        "nullifier marker must be persisted and used after success"
    );
    assert_eq!(
        pool_before,
        pool_lamports(&svm),
        "a claim must not change the pool balance"
    );
}

// Replaying the consumed nullifier fails with NullifierAlreadyUsed.
#[test]
#[ignore]
fn private_claim_repeat_after_success_rejected_nullifier_used() {
    let mut svm = setup();
    let tx1 = build_private_claim_tx(&svm, &base_claim_args());
    svm.send_transaction(tx1).expect("first claim succeeds");

    svm.expire_blockhash();
    let tx2 = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx2, "NullifierAlreadyUsed");

    assert_eq!(
        marker_is_used(&svm, &CLAIM_NULLIFIER_MARKER_PDA),
        Some(true),
        "marker stays used after the rejected replay"
    );
}

// ── Verifier-level tampering (InvalidProof, no state) ─────────────────────────

#[test]
#[ignore]
fn private_claim_tampered_proof_rejected_without_consuming_nullifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.proof_a[0] ^= 0xff;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "InvalidProof");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "tampered proof must not consume the nullifier"
    );
}

// A canonical, allowlisted root that differs from the proof's root reaches
// Groth16 verification and fails there — proving claim_root is a bound
// public input, not just an allowlist lookup.
#[test]
#[ignore]
fn private_claim_wrong_allowed_root_rejected_by_verifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.claim_root = wrong_allowed_root();
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "InvalidProof");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "root tamper must not consume the nullifier"
    );
}

// A canonical tampered nullifier (its own unused marker PDA) reaches Groth16
// verification and fails there — proving claim_nullifier is a bound public
// input.
#[test]
#[ignore]
fn private_claim_tampered_nullifier_rejected_by_verifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.claim_nullifier = TAMPERED_NULLIFIER;
    args.marker_pda = TAMPERED_NULLIFIER_MARKER_PDA;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "InvalidProof");

    assert!(
        svm.get_account(&Address::from(TAMPERED_NULLIFIER_MARKER_PDA))
            .is_none(),
        "nullifier tamper must not consume any marker"
    );
    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "the real nullifier must remain unconsumed too"
    );
}

// ── Pre-verifier intent bindings (ClaimIntentHashMismatch, no state) ──────────

#[test]
#[ignore]
fn private_claim_tampered_intent_hash_rejected_before_verifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.claim_intent_hash[31] ^= 0x01; // still canonical, no longer matching
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "ClaimIntentHashMismatch");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "intent tamper must not consume the nullifier"
    );
}

#[test]
#[ignore]
fn private_claim_tampered_commitment_rejected_before_verifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.claim_context_commitment[31] ^= 0x01;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "ClaimIntentHashMismatch");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "commitment tamper must not consume the nullifier"
    );
}

// The proof binds the submitter through claim_action_context_hash: a
// different signer cannot replay it.
#[test]
#[ignore]
fn private_claim_wrong_submitter_rejected_before_verifier() {
    let mut svm = setup();
    let mut args = base_claim_args();
    args.submitter = OTHER_SUBMITTER;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "ClaimIntentHashMismatch");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "wrong submitter must not consume the nullifier"
    );
}
