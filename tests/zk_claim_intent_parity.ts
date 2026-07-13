import { expect } from "chai";
import { initPoseidon, hexToFrBigInt } from "../lib/zk_indexer/poseidon";
import {
  DOMAIN_CLAIM_ACTION_V1,
  DOMAIN_CLAIM_CONTEXT_V1,
  DOMAIN_CLAIM_INTENT_V1,
  CLAIM_CIRCUIT_VERSION,
  CIRCUIT_VERSION,
} from "../lib/zk_indexer/constants";
import {
  computeClaimContextCommitment,
  computeClaimActionContextHash,
  computeClaimIntentHash,
  computePubkeysHash,
  computeTxHash,
} from "../lib/zk_prover/witness";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../lib/zk_prover/public_inputs";

// ── Synthetic parity inputs (clearly non-real placeholders) ─────────────────────
// Pubkeys are repeated-nibble byte patterns, NOT real Solana addresses. Commitment
// inputs are synthetic canonical BN254 Fr field elements, NOT real claim metadata.
const SYN_PROGRAM_ID = "0a".repeat(32);
const SYN_CONFIG_PDA = "0b".repeat(32);
const SYN_SUBMITTER = "0c".repeat(32);

const SYN_CHAIN_ID = 7n;
const SYN_EXPIRY_SLOT = 123456n;

const SYN_CLAIM_DOMAIN_COMMITMENT = hexToFrBigInt("0d".repeat(32));
const SYN_VERIFIER_CONTEXT_COMMITMENT = hexToFrBigInt("0e".repeat(32));
const SYN_REQUEST_METADATA_COMMITMENT = hexToFrBigInt("0f".repeat(32));
const SYN_CLAIM_BLINDING = hexToFrBigInt("10".repeat(32));

// Parity vectors: identical expected constants are hardcoded in the Rust
// zk_hash::tests module. Computed from circomlibjs 0.1.7 via the functions below;
// the Rust solana_poseidon native path asserts the same values (cross-impl parity).
const EXPECTED_CLAIM_CONTEXT_COMMITMENT =
  "2fa9d6c12a84a4b52ffcb6995e4ad3667db3fc4b174f9fe0cfcb6b3ac4463000";
const EXPECTED_CLAIM_ACTION_CONTEXT_HASH =
  "15d13ffc9b1ac3429b850b7ae412a816d662fe7041be8a0283bb4f5cb1451b49";
const EXPECTED_CLAIM_INTENT_HASH =
  "25e916b8eb702fbe2d58836abf327df898e8e0b4cba1c8d96b18f32d26a4bbce";

function ccBase(): string {
  return computeClaimContextCommitment(
    SYN_CLAIM_DOMAIN_COMMITMENT,
    SYN_VERIFIER_CONTEXT_COMMITMENT,
    SYN_REQUEST_METADATA_COMMITMENT,
    SYN_CLAIM_BLINDING
  );
}

function acBase(): string {
  return computeClaimActionContextHash(
    SYN_PROGRAM_ID,
    SYN_CONFIG_PDA,
    SYN_SUBMITTER,
    SYN_CHAIN_ID,
    SYN_EXPIRY_SLOT,
    CLAIM_CIRCUIT_VERSION
  );
}

describe("zk_claim_intent_parity: PRIVATE_CLAIM_V1 TypeScript/Rust hash parity", function () {
  this.timeout(60_000);

  before(async () => {
    await initPoseidon();
  });

  // ── Domain tags ──────────────────────────────────────────────────────────────

  // 1. Claim tags are exactly 6/7/8 (hash-frozen pins). Pairwise uniqueness across
  //    ALL registered tags — including disjointness from the shared and
  //    WITHDRAW_SOL_V1 tags — is registry-driven in tests/zk_domain_tag_registry.ts
  //    (lib/zk_indexer/domain_tag_registry.ts), replacing the hand-maintained
  //    1..5 list previously kept here.
  it("claim domain tags are 6/7/8 (uniqueness: see zk_domain_tag_registry)", () => {
    expect(DOMAIN_CLAIM_ACTION_V1).to.equal(6n);
    expect(DOMAIN_CLAIM_CONTEXT_V1).to.equal(7n);
    expect(DOMAIN_CLAIM_INTENT_V1).to.equal(8n);
  });

  // ── Positive vectors ───────────────────────────────────────────────────────────

  // 2. claim_context_commitment matches the parity vector.
  it("computeClaimContextCommitment matches EXPECTED_CLAIM_CONTEXT_COMMITMENT", () => {
    expect(ccBase()).to.equal(EXPECTED_CLAIM_CONTEXT_COMMITMENT);
  });

  // 3. claim_action_context_hash matches the parity vector.
  it("computeClaimActionContextHash matches EXPECTED_CLAIM_ACTION_CONTEXT_HASH", () => {
    expect(acBase()).to.equal(EXPECTED_CLAIM_ACTION_CONTEXT_HASH);
  });

  // 4. claim_intent_hash matches the parity vector.
  it("computeClaimIntentHash matches EXPECTED_CLAIM_INTENT_HASH", () => {
    expect(computeClaimIntentHash(acBase(), ccBase())).to.equal(
      EXPECTED_CLAIM_INTENT_HASH
    );
  });

  // ── Negatives: claim_context_commitment inputs ───────────────────────────────────

  // 5. Changing claim_domain_commitment changes claim_context_commitment.
  it("changing claim_domain_commitment changes claim_context_commitment", () => {
    const alt = computeClaimContextCommitment(
      SYN_CLAIM_DOMAIN_COMMITMENT + 1n,
      SYN_VERIFIER_CONTEXT_COMMITMENT,
      SYN_REQUEST_METADATA_COMMITMENT,
      SYN_CLAIM_BLINDING
    );
    expect(alt).to.not.equal(ccBase());
  });

  // 6. Changing verifier_context_commitment changes claim_context_commitment.
  it("changing verifier_context_commitment changes claim_context_commitment", () => {
    const alt = computeClaimContextCommitment(
      SYN_CLAIM_DOMAIN_COMMITMENT,
      SYN_VERIFIER_CONTEXT_COMMITMENT + 1n,
      SYN_REQUEST_METADATA_COMMITMENT,
      SYN_CLAIM_BLINDING
    );
    expect(alt).to.not.equal(ccBase());
  });

  // 7. Changing request_metadata_commitment changes claim_context_commitment.
  it("changing request_metadata_commitment changes claim_context_commitment", () => {
    const alt = computeClaimContextCommitment(
      SYN_CLAIM_DOMAIN_COMMITMENT,
      SYN_VERIFIER_CONTEXT_COMMITMENT,
      SYN_REQUEST_METADATA_COMMITMENT + 1n,
      SYN_CLAIM_BLINDING
    );
    expect(alt).to.not.equal(ccBase());
  });

  // 8. Changing claim_blinding changes claim_context_commitment.
  it("changing claim_blinding changes claim_context_commitment", () => {
    const alt = computeClaimContextCommitment(
      SYN_CLAIM_DOMAIN_COMMITMENT,
      SYN_VERIFIER_CONTEXT_COMMITMENT,
      SYN_REQUEST_METADATA_COMMITMENT,
      SYN_CLAIM_BLINDING + 1n
    );
    expect(alt).to.not.equal(ccBase());
  });

  // ── Negatives: claim_action_context_hash inputs ──────────────────────────────────

  // 9. Changing program_id changes claim_action_context_hash.
  it("changing program_id changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      "1a".repeat(32),
      SYN_CONFIG_PDA,
      SYN_SUBMITTER,
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION
    );
    expect(alt).to.not.equal(acBase());
  });

  // 10. Changing config_pda changes claim_action_context_hash.
  it("changing config_pda changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      "1b".repeat(32),
      SYN_SUBMITTER,
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION
    );
    expect(alt).to.not.equal(acBase());
  });

  // 11. Changing submitter changes claim_action_context_hash.
  it("changing submitter changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA,
      "1c".repeat(32),
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION
    );
    expect(alt).to.not.equal(acBase());
  });

  // 12. Changing chain_id changes claim_action_context_hash.
  it("changing chain_id changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA,
      SYN_SUBMITTER,
      SYN_CHAIN_ID + 1n,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION
    );
    expect(alt).to.not.equal(acBase());
  });

  // 13. Changing expiry_slot changes claim_action_context_hash.
  it("changing expiry_slot changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA,
      SYN_SUBMITTER,
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT + 1n,
      CLAIM_CIRCUIT_VERSION
    );
    expect(alt).to.not.equal(acBase());
  });

  // 14. Changing circuit_version changes claim_action_context_hash.
  it("changing circuit_version changes claim_action_context_hash", () => {
    const alt = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA,
      SYN_SUBMITTER,
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION + 1n
    );
    expect(alt).to.not.equal(acBase());
  });

  // ── Negatives: claim_intent_hash fold ────────────────────────────────────────────

  // 15. Changing claim_context_commitment changes claim_intent_hash.
  it("changing claim_context_commitment changes claim_intent_hash", () => {
    const altCc = computeClaimContextCommitment(
      SYN_CLAIM_DOMAIN_COMMITMENT,
      SYN_VERIFIER_CONTEXT_COMMITMENT,
      SYN_REQUEST_METADATA_COMMITMENT,
      SYN_CLAIM_BLINDING + 1n
    );
    expect(computeClaimIntentHash(acBase(), altCc)).to.not.equal(
      computeClaimIntentHash(acBase(), ccBase())
    );
  });

  // 16. Changing claim_action_context_hash changes claim_intent_hash.
  it("changing claim_action_context_hash changes claim_intent_hash", () => {
    const altAc = computeClaimActionContextHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA,
      SYN_SUBMITTER,
      SYN_CHAIN_ID + 1n,
      SYN_EXPIRY_SLOT,
      CLAIM_CIRCUIT_VERSION
    );
    expect(computeClaimIntentHash(altAc, ccBase())).to.not.equal(
      computeClaimIntentHash(acBase(), ccBase())
    );
  });

  // ── Locked public-input order ─────────────────────────────────────────────────

  // 17. Public input order is locked: [claim_root, claim_nullifier, claim_intent_hash].
  it("PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER is [claim_root, claim_nullifier, claim_intent_hash]", () => {
    expect([...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER]).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
  });

  // ── Cross-adapter separation ─────────────────────────────────────────────────────

  // 18. For analogous inputs, claim_intent_hash and a WITHDRAW_SOL_V1 tx_hash are
  //     domain-separated by distinct position-0 domain tags (DOMAIN_CLAIM_INTENT_V1=8 vs
  //     TAG_TX=4), so a withdraw proof is not structurally replayable as a claim under the
  //     intended schema (and vice versa).
  it("claim_intent_hash differs from withdraw tx_hash for analogous synthetic inputs", () => {
    const claimIntent = computeClaimIntentHash(acBase(), ccBase());
    const pkh = computePubkeysHash(
      SYN_PROGRAM_ID,
      SYN_CONFIG_PDA, // analogous pool_pda slot
      SYN_CONFIG_PDA,
      SYN_SUBMITTER, // analogous recipient slot
      SYN_SUBMITTER // analogous relayer slot
    );
    const txHash = computeTxHash(
      pkh,
      1_000_000_000n,
      0n,
      SYN_CHAIN_ID,
      SYN_EXPIRY_SLOT,
      CIRCUIT_VERSION
    );
    expect(claimIntent).to.not.equal(txHash);
  });
});
