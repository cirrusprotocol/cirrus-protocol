//! LiteSVM integration tests: PRIVATE_CLAIM_V1 deterministic negative paths.
//!
//! Since Stage 5B a Groth16 verifier is integrated, so this suite proves two
//! things: every invalid input is rejected by the deterministic pre-verifier
//! checks in the locked order, and an input that passes those checks but
//! carries garbage proof bytes is rejected by the verifier (InvalidProof)
//! with NO persistent state change (the failed transaction reverts the
//! nullifier-marker init). The real-proof success path and the
//! verifier-level tamper matrix live in litesvm_private_claim_real_proof.rs.
//!
//! Setup mirrors litesvm_real_proof.rs (instruction-chain initialization). The
//! used-nullifier test consumes a nullifier through the REAL withdraw_zk
//! Groth16 path first, pinning the shared cross-adapter nullifier keyspace.
//!
//! The claim-side test vectors (claim_intent_hash for the synthetic submitter
//! 0x0c*32 under chain_id=1, expiry_slot=500000, circuit_version=1, opaque
//! commitment 0x0d*32) were derived with the repository's parity-pinned
//! TypeScript helpers computeClaimActionContextHash / computeClaimIntentHash.
//!
//! These tests are marked `#[ignore]` because they require a prebuilt BPF
//! artifact from `anchor build` (plain build, real verifier). Run:
//!
//!   anchor build
//!   cargo test --manifest-path programs/shielded_pool_anchor/Cargo.toml \
//!       --test litesvm_private_claim_scaffold -- --ignored --nocapture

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

// ── Anchor instruction discriminators (SHA256("global:name")[0..8]) ───────────

const DISC_INIT_POOL: [u8; 8] = [0x5f, 0xb4, 0x0a, 0xac, 0x54, 0xae, 0xe8, 0x28];
const DISC_INIT_CONFIG: [u8; 8] = [0xd0, 0x7f, 0x15, 0x01, 0xc2, 0xbe, 0xc4, 0x46];
const DISC_ADD_ROOT: [u8; 8] = [0xc5, 0x0a, 0x27, 0x4d, 0x75, 0x57, 0xe4, 0xe9];
const DISC_WITHDRAW_ZK: [u8; 8] = [0xc8, 0x9d, 0x25, 0x36, 0x3c, 0x6a, 0x81, 0xcc];
const DISC_UPDATE_CONFIG: [u8; 8] = [0x74, 0xf2, 0x5a, 0xdb, 0xba, 0xa2, 0xb1, 0x0c];
const DISC_PRIVATE_CLAIM: [u8; 8] = [0x75, 0xd5, 0x17, 0x22, 0xaa, 0xf0, 0x12, 0x50];

// ── Claim scaffold test vectors ────────────────────────────────────────────────

const CHAIN_ID: u64 = 1;
const CLAIM_EXPIRY_SLOT: u64 = 500_000;
const CLAIM_CIRCUIT_VERSION: u64 = 1;

// Synthetic submitter (0x0c * 32) — never a real key; sigverify is disabled.
const SUBMITTER: [u8; 32] = [0x0c; 32];

// Canonical Fr test values.
const CLAIM_ROOT: [u8; 32] = [0x22; 32];
const CLAIM_NULLIFIER: [u8; 32] = [0x11; 32];
const CLAIM_CONTEXT_COMMITMENT: [u8; 32] = [0x0d; 32];

// claim_intent_hash = Poseidon(DOMAIN_CLAIM_INTENT_V1,
//   Poseidon(DOMAIN_CLAIM_ACTION_V1, program_id, CONFIG_PDA, SUBMITTER,
//            CHAIN_ID, CLAIM_EXPIRY_SLOT, CLAIM_CIRCUIT_VERSION),
//   CLAIM_CONTEXT_COMMITMENT)
// derived with the repo TS helpers (parity-pinned against zk_hash.rs).
const CLAIM_INTENT_HASH: [u8; 32] = [
    0x2a, 0xbb, 0x5b, 0x6a, 0x95, 0xc8, 0xc0, 0xaa, 0x5a, 0x96, 0x27, 0xd8, 0xb1, 0xe9, 0x63,
    0x89, 0x7c, 0xe1, 0x1a, 0x29, 0xd7, 0x6b, 0xd3, 0x66, 0x6d, 0x9f, 0x95, 0x4d, 0xb0, 0x64,
    0x07, 0x2f,
];

// PDA for seeds=[b"nullifier", CLAIM_NULLIFIER] under PROGRAM_ID.
const CLAIM_NULLIFIER_MARKER_PDA: [u8; 32] = [
    0x64, 0xdb, 0x21, 0x49, 0x1b, 0x33, 0xff, 0x01, 0x60, 0x4d, 0x99, 0x74, 0x08, 0xee, 0xf1,
    0x0a, 0xdc, 0xa4, 0x36, 0x37, 0xa9, 0x41, 0x84, 0xc9, 0xb4, 0x77, 0x16, 0x36, 0x77, 0xaa,
    0xc5, 0x9c,
];

// BN254 Fr modulus — the smallest non-canonical 32-byte value.
const BN254_FR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29, 0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58,
    0x5d, 0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91, 0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00,
    0x00, 0x01,
];

// PDA for seeds=[b"nullifier", BN254_FR_MODULUS] under PROGRAM_ID.
const MODULUS_NULLIFIER_MARKER_PDA: [u8; 32] = [
    0x91, 0xc8, 0x23, 0x1c, 0xe3, 0x50, 0xdd, 0x1f, 0x6f, 0x98, 0xb8, 0xef, 0x1c, 0xc0, 0xe2,
    0x9f, 0xc3, 0x76, 0xbc, 0x4e, 0xbb, 0x11, 0xf8, 0x9b, 0xbb, 0x7c, 0x17, 0xd8, 0xcd, 0x50,
    0xa8, 0x70,
];

// ── Real WITHDRAW_SOL_V1 proof constants (from litesvm_real_proof.rs) ─────────
// Used only by the shared-nullifier-keyspace test: a real Groth16 withdraw
// consumes NULLIFIER_HASH, then private_claim on the same nullifier must be
// rejected with NullifierAlreadyUsed.

const PROOF_A: [u8; 64] = [
    0x11, 0xf3, 0xd8, 0x6e, 0x5d, 0xd5, 0xcf, 0xbd, 0xd9, 0xaf, 0xe8, 0x71, 0x0c, 0x7e, 0x47,
    0x74, 0xf6, 0x1e, 0xad, 0x7a, 0xa3, 0x2d, 0xf1, 0xe1, 0x0b, 0x5f, 0x90, 0xce, 0xeb, 0x12,
    0x81, 0xa8, 0x18, 0x91, 0xa4, 0x96, 0x3d, 0x25, 0x37, 0xf5, 0x96, 0x71, 0xc6, 0xb3, 0xaa,
    0x50, 0xa5, 0xcd, 0x0b, 0x77, 0x51, 0x1d, 0x52, 0xca, 0xc2, 0x8f, 0x32, 0x57, 0x0c, 0xe0,
    0x10, 0xcb, 0x77, 0xa4,
];

const PROOF_B: [u8; 128] = [
    0x10, 0xcb, 0x11, 0xcc, 0x4d, 0xfc, 0x54, 0xe6, 0x84, 0x9c, 0x8c, 0x00, 0x09, 0x83, 0x12,
    0x27, 0x32, 0xdf, 0xf2, 0x29, 0xf0, 0xc9, 0xe0, 0x4f, 0x29, 0x46, 0xc7, 0x17, 0x92, 0x18,
    0x53, 0x85, 0x22, 0x2c, 0x2c, 0xd4, 0xf6, 0x80, 0xbf, 0x7b, 0xc6, 0x7c, 0x1d, 0x4f, 0xdb,
    0x97, 0x5a, 0x8f, 0x02, 0x4a, 0x4e, 0x68, 0xa1, 0x4d, 0xbd, 0x00, 0xf3, 0xb2, 0x0f, 0x11,
    0x34, 0x78, 0x62, 0x9b, 0x29, 0x2c, 0x92, 0x02, 0x54, 0xc6, 0xbf, 0xfa, 0x33, 0xe6, 0xd3,
    0x76, 0xb1, 0xbd, 0x03, 0x02, 0x93, 0x3d, 0xf8, 0x46, 0xa0, 0x0e, 0x24, 0x87, 0x79, 0x60,
    0x34, 0x73, 0x7a, 0x16, 0x6e, 0x94, 0x21, 0x67, 0x90, 0x68, 0x4f, 0x9f, 0x9f, 0xdb, 0xce,
    0x13, 0x99, 0x9c, 0x06, 0xe9, 0xb2, 0x25, 0x35, 0x65, 0x09, 0x28, 0xbc, 0x84, 0xe9, 0xbb,
    0xc5, 0xb4, 0x75, 0xe9, 0xe0, 0x27, 0xb6, 0x17,
];

const PROOF_C: [u8; 64] = [
    0x29, 0x41, 0x8e, 0x2a, 0x1d, 0xd2, 0x57, 0xea, 0xc1, 0xb7, 0x00, 0x82, 0x9a, 0x34, 0x10,
    0xc1, 0xe9, 0x4c, 0x32, 0x54, 0xd0, 0xbd, 0xf0, 0xb8, 0x48, 0xa9, 0xaa, 0xd2, 0xf1, 0x32,
    0x97, 0xd3, 0x1c, 0xc2, 0x1c, 0x91, 0x7e, 0x90, 0x08, 0x10, 0x0b, 0x5a, 0xb3, 0x1c, 0x4a,
    0xaf, 0xa6, 0xb4, 0x12, 0xdb, 0xad, 0x71, 0x80, 0x5b, 0xae, 0x28, 0x0a, 0x50, 0x78, 0x3c,
    0x3d, 0xda, 0x27, 0x74,
];

const ROOT: [u8; 32] = [
    0x01, 0x94, 0x84, 0xfc, 0x7e, 0x68, 0x25, 0x7f, 0x3b, 0xbf, 0xbd, 0x27, 0x7b, 0xea, 0xbb,
    0x5a, 0x60, 0x82, 0xbc, 0x0d, 0xd6, 0xf9, 0x61, 0x54, 0xbd, 0xeb, 0xde, 0x0b, 0x81, 0xb7,
    0x2f, 0x38,
];

const NULLIFIER_HASH: [u8; 32] = [
    0x27, 0xcb, 0x78, 0xd0, 0x54, 0x1f, 0x39, 0x12, 0xc8, 0x64, 0x5b, 0xd6, 0x0a, 0xcb, 0xe7,
    0xa7, 0x20, 0x52, 0x25, 0xe0, 0xe6, 0xf5, 0x5a, 0x17, 0xf4, 0x84, 0x3a, 0xc7, 0x19, 0xe3,
    0xea, 0xfe,
];

const RELAYER: [u8; 32] = [
    0x5d, 0x2c, 0x09, 0x0e, 0xd5, 0xcd, 0xb7, 0xfe, 0x80, 0xbd, 0x29, 0xc0, 0x8c, 0x92, 0x8b,
    0x10, 0xe1, 0x6d, 0xe1, 0xac, 0xe2, 0x7f, 0x22, 0xe2, 0x19, 0xdd, 0xc4, 0xfc, 0xf7, 0x40,
    0xcc, 0xe5,
];

const RECIPIENT: [u8; 32] = [
    0xd6, 0xe7, 0x9d, 0x45, 0xa5, 0x82, 0xad, 0x49, 0x2c, 0x5b, 0x5d, 0x80, 0xaa, 0x0f, 0x55,
    0xbf, 0x7d, 0x98, 0xc7, 0xb2, 0x49, 0x26, 0x55, 0x19, 0xe1, 0x99, 0x89, 0xd7, 0x51, 0xac,
    0x24, 0x60,
];

// PDA for seeds=[b"nullifier", NULLIFIER_HASH] under PROGRAM_ID.
const WITHDRAW_NULLIFIER_MARKER_PDA: [u8; 32] = [
    0x12, 0xd6, 0x45, 0x83, 0x46, 0x33, 0xf9, 0xf1, 0xda, 0x61, 0x78, 0xfe, 0x2e, 0x37, 0x81,
    0x12, 0x4e, 0xc5, 0x95, 0xe4, 0x02, 0x99, 0x62, 0x95, 0x33, 0xe6, 0x05, 0xf0, 0x25, 0xaa,
    0xe1, 0xbb,
];

// ComputeBudget111111111111111111111111111111
const COMPUTE_BUDGET_PROGRAM_ID: [u8; 32] = [
    0x03, 0x06, 0x46, 0x6f, 0xe5, 0x21, 0x17, 0x32, 0xff, 0xec, 0xad, 0xba, 0x72, 0xc3, 0x9b,
    0xe7, 0xbc, 0x8c, 0xe5, 0xbb, 0xc5, 0xf7, 0x12, 0x6b, 0x2c, 0x43, 0x9b, 0x3a, 0x40, 0x00,
    0x00, 0x00,
];

const DENOMINATION: u64 = 1_000_000_000;
const FEE: u64 = 10_000_000;
const WITHDRAW_EXPIRY_SLOT: u64 = 500_000;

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

// Instruction-chain setup mirroring litesvm_real_proof.rs, plus the claim test
// root. Returns the SVM and the admin key (needed for the pause test).
fn setup() -> (LiteSVM, Address) {
    let program = load_program();
    let mut svm = LiteSVM::new().with_sigverify(false);
    svm.add_program(Address::from(PROGRAM_ID), &program)
        .expect("failed to load shielded_pool_anchor program");

    let admin = Keypair::new();
    let pk = admin.pubkey();
    svm.airdrop(&pk, 100_000_000_000).unwrap();
    svm.airdrop(&Address::from(SUBMITTER), 100_000_000_000).unwrap();
    svm.airdrop(&Address::from(RELAYER), 100_000_000_000).unwrap();
    svm.airdrop(&Address::from(RECIPIENT), 1_000_000).unwrap();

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

    // 3. add_allowed_root: the claim test root and the withdraw proof root.
    for root in [CLAIM_ROOT, ROOT] {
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

    // 4. fund pool (needed only by the real-withdraw shared-keyspace test)
    svm.airdrop(&Address::from(POOL_STATE_PDA), 2 * DENOMINATION)
        .unwrap();

    (svm, pk)
}

struct ClaimArgs {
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
    //
    // Proof bytes are zeros: for the pre-verifier rejection tests they are
    // never inspected; for the garbage-proof tests they reach the integrated
    // Groth16 verifier and are rejected with InvalidProof.
    let mut data = DISC_PRIVATE_CLAIM.to_vec();
    data.extend_from_slice(&[0u8; 64]); // proof_a
    data.extend_from_slice(&[0u8; 128]); // proof_b
    data.extend_from_slice(&[0u8; 64]); // proof_c
    data.extend_from_slice(&args.claim_root);
    data.extend_from_slice(&args.claim_nullifier);
    data.extend_from_slice(&args.claim_intent_hash);
    data.extend_from_slice(&args.claim_context_commitment);
    data.extend_from_slice(&args.expiry_slot.to_le_bytes());
    data.extend_from_slice(&args.circuit_version.to_le_bytes());

    // Groth16 verification needs more than the default per-tx compute budget
    // (the withdraw real-proof benchmark exceeds 100k CU), so every claim tx
    // carries the same SetComputeUnitLimit the withdraw tests use.
    let cb_ix = Instruction {
        program_id: Address::from(COMPUTE_BUDGET_PROGRAM_ID),
        accounts: vec![],
        data: vec![0x02, 0xc0, 0x5c, 0x15, 0x00], // SetComputeUnitLimit(1_400_000)
    };
    let ix = Instruction {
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
    let mut msg = Message::new(&[cb_ix, ix], Some(&submitter_addr));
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

fn build_withdraw_tx(svm: &LiteSVM) -> Transaction {
    let mut data = DISC_WITHDRAW_ZK.to_vec();
    data.extend_from_slice(&PROOF_A);
    data.extend_from_slice(&PROOF_B);
    data.extend_from_slice(&PROOF_C);
    data.extend_from_slice(&ROOT);
    data.extend_from_slice(&NULLIFIER_HASH);
    data.extend_from_slice(&DENOMINATION.to_le_bytes());
    data.extend_from_slice(&FEE.to_le_bytes());
    data.extend_from_slice(&WITHDRAW_EXPIRY_SLOT.to_le_bytes());
    data.extend_from_slice(&1u64.to_le_bytes()); // withdraw circuit_version

    let cb_ix = Instruction {
        program_id: Address::from(COMPUTE_BUDGET_PROGRAM_ID),
        accounts: vec![],
        data: vec![0x02, 0xc0, 0x5c, 0x15, 0x00], // SetComputeUnitLimit(1_400_000)
    };
    let withdraw_ix = Instruction {
        program_id: Address::from(PROGRAM_ID),
        accounts: vec![
            AccountMeta::new(Address::from(RELAYER), true),
            AccountMeta::new(Address::from(POOL_STATE_PDA), false),
            AccountMeta::new_readonly(Address::from(CONFIG_PDA), false),
            AccountMeta::new(Address::from(WITHDRAW_NULLIFIER_MARKER_PDA), false),
            AccountMeta::new(Address::from(RECIPIENT), false),
            AccountMeta::new_readonly(Address::from(SYSTEM_PROGRAM_ID), false),
        ],
        data,
    };

    let relayer_addr = Address::from(RELAYER);
    let mut msg = Message::new(&[cb_ix, withdraw_ix], Some(&relayer_addr));
    msg.recent_blockhash = svm.latest_blockhash();
    let n = msg.header.num_required_signatures as usize;
    Transaction {
        signatures: vec![Signature::default(); n],
        message: msg,
    }
}

// ── Verifier rejection leaves no state ─────────────────────────────────────────

// An input that passes every pre-verifier check but carries garbage proof
// bytes is rejected by the integrated Groth16 verifier with InvalidProof —
// and leaves NO persistent state: the nullifier marker does not exist
// afterwards and the pool balance is untouched.
#[test]
#[ignore]
fn private_claim_garbage_proof_rejected_without_state_change() {
    let (mut svm, _admin) = setup();
    let pool_before = svm
        .get_account(&Address::from(POOL_STATE_PDA))
        .expect("pool exists")
        .lamports;

    let tx = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx, "InvalidProof");

    assert!(
        svm.get_account(&Address::from(CLAIM_NULLIFIER_MARKER_PDA))
            .is_none(),
        "nullifier marker must NOT persist after a verifier rejection"
    );
    let pool_after = svm
        .get_account(&Address::from(POOL_STATE_PDA))
        .expect("pool exists")
        .lamports;
    assert_eq!(pool_before, pool_after, "pool balance must not change");
}

// Repeating the same garbage-proof claim gives the same verifier error — not
// NullifierAlreadyUsed — proving the first rejection persisted nothing.
#[test]
#[ignore]
fn private_claim_repeat_after_verifier_rejection_not_nullifier_used() {
    let (mut svm, _admin) = setup();
    let tx1 = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx1, "InvalidProof");

    svm.expire_blockhash();
    let tx2 = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx2, "InvalidProof");
}

// ── Pre-verifier rejections (each must fire before the verifier gate) ─────────

#[test]
#[ignore]
fn private_claim_paused_rejected() {
    let (mut svm, admin) = setup();

    // update_verifier_config(new_threshold=1, new_verifiers=[admin], paused=true)
    let mut data = DISC_UPDATE_CONFIG.to_vec();
    data.push(1u8); // new_threshold
    data.extend_from_slice(&1u32.to_le_bytes()); // new_verifiers len=1
    data.extend_from_slice(admin.as_ref());
    data.push(1u8); // paused=true
    let ix = Instruction {
        program_id: Address::from(PROGRAM_ID),
        accounts: vec![
            AccountMeta::new_readonly(admin, true),
            AccountMeta::new(Address::from(CONFIG_PDA), false),
        ],
        data,
    };
    send_tx(&mut svm, &[ix], &admin);

    let tx = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx, "Paused");
}

#[test]
#[ignore]
fn private_claim_expired_slot_rejected() {
    let (mut svm, _admin) = setup();
    svm.warp_to_slot(CLAIM_EXPIRY_SLOT + 1);
    let tx = build_private_claim_tx(&svm, &base_claim_args());
    assert_fails_with(&mut svm, tx, "ClaimExpired");
}

#[test]
#[ignore]
fn private_claim_wrong_circuit_version_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.circuit_version = 2;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "InvalidCircuitVersion");
}

#[test]
#[ignore]
fn private_claim_non_canonical_root_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_root = BN254_FR_MODULUS;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "NonCanonicalRoot");
}

#[test]
#[ignore]
fn private_claim_non_canonical_nullifier_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_nullifier = BN254_FR_MODULUS;
    args.marker_pda = MODULUS_NULLIFIER_MARKER_PDA;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "NonCanonicalNullifierHash");
}

#[test]
#[ignore]
fn private_claim_non_canonical_intent_hash_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_intent_hash = BN254_FR_MODULUS;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "NonCanonicalClaimIntentHash");
}

#[test]
#[ignore]
fn private_claim_non_canonical_commitment_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_context_commitment = BN254_FR_MODULUS;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "NonCanonicalClaimContextCommitment");
}

#[test]
#[ignore]
fn private_claim_unknown_root_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_root = [0x23; 32]; // canonical, but never added to allowed_roots
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "UnknownMerkleRoot");
}

#[test]
#[ignore]
fn private_claim_intent_hash_mismatch_rejected() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.claim_intent_hash[31] ^= 0x01; // still canonical, no longer matching
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "ClaimIntentHashMismatch");
}

// Context binding at the instruction level: a different submitter signs, so
// the on-chain recomputed action-context hash no longer matches the provided
// claim_intent_hash.
#[test]
#[ignore]
fn private_claim_wrong_submitter_rejected_as_intent_mismatch() {
    let (mut svm, _admin) = setup();
    let mut args = base_claim_args();
    args.submitter = RELAYER; // funded in setup, but not the bound submitter
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "ClaimIntentHashMismatch");
}

// ── Shared cross-adapter nullifier keyspace ────────────────────────────────────

// A nullifier consumed by the REAL withdraw_zk Groth16 path blocks
// private_claim on the same nullifier: both adapters share the
// [b"nullifier", …] marker keyspace (sacrificial-note model).
#[test]
#[ignore]
fn private_claim_nullifier_consumed_by_real_withdraw_rejected() {
    let (mut svm, _admin) = setup();

    let withdraw_tx = build_withdraw_tx(&svm);
    svm.send_transaction(withdraw_tx)
        .expect("real-proof withdraw_zk must succeed (run `anchor build` without features)");

    let mut args = base_claim_args();
    args.claim_nullifier = NULLIFIER_HASH;
    args.marker_pda = WITHDRAW_NULLIFIER_MARKER_PDA;
    let tx = build_private_claim_tx(&svm, &args);
    assert_fails_with(&mut svm, tx, "NullifierAlreadyUsed");
}
