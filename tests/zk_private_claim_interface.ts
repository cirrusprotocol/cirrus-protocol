import { expect } from "chai";
import {
  initPoseidon,
  hexToFrBigInt,
  poseidonHash,
  frBigIntToHex32,
} from "../lib/zk_indexer/poseidon";
import { IncrementalMerkleTree } from "../lib/zk_indexer/incremental_tree";
import {
  TAG_NULLIFIER,
  TREE_DEPTH,
  CLAIM_CIRCUIT_VERSION,
  BN254_FR_MODULUS_HEX,
} from "../lib/zk_indexer/constants";
import {
  computeNoteCommitment,
  computeNullifierHash,
} from "../lib/zk_prover/witness";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../lib/zk_prover/public_inputs";
import {
  buildPrivateClaimV1CircomInput,
  PrivateClaimV1BuildResult,
} from "../lib/zk_prover/private_claim_input";
import {
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
  PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS,
  assertPrivateClaimV1NoSettlementFields,
  buildPrivateClaimV1VerifierPublicInputs,
  normalizePrivateClaimV1PublicJson,
  buildPrivateClaimV1HandlerBoundaryCandidate,
} from "../lib/zk_prover/private_claim_interface";

// ── Synthetic inputs ────────────────────────────────────────────────────────────
// Identical to tests/zk_private_claim_input.ts and the Stage 1B parity vectors:
// deterministic, clearly non-real placeholders. The boundary values derived from
// them must therefore reproduce the locked parity constant below.
const SYN_PROGRAM_ID = "0a".repeat(32);
const SYN_CONFIG_PDA = "0b".repeat(32);
const SYN_SUBMITTER = "0c".repeat(32);

const SYN_CHAIN_ID = 7n;
const SYN_EXPIRY_SLOT = 123456n;

const SYN_CLAIM_DOMAIN_COMMITMENT = hexToFrBigInt("0d".repeat(32));
const SYN_VERIFIER_CONTEXT_COMMITMENT = hexToFrBigInt("0e".repeat(32));
const SYN_REQUEST_METADATA_COMMITMENT = hexToFrBigInt("0f".repeat(32));
const SYN_CLAIM_BLINDING = hexToFrBigInt("10".repeat(32));

const TEST_SECRET = 12345n;
const TEST_DENOMINATION = 1_000_000_000n;

// Locked Stage 1B parity vector (identical to tests/zk_claim_intent_parity.ts,
// tests/zk_private_claim_input.ts, and the Rust zk_hash::tests module).
const EXPECTED_CLAIM_INTENT_HASH =
  "25e916b8eb702fbe2d58836abf327df898e8e0b4cba1c8d96b18f32d26a4bbce";

const BN254_P_DECIMAL = BigInt("0x" + BN254_FR_MODULUS_HEX).toString();

// Exact key sets for the boundary objects (each key exactly once, sorted).
const EXPECTED_VERIFIER_INPUT_KEYS = [
  "claim_intent_hash_be_hex",
  "claim_nullifier_be_hex",
  "claim_root_be_hex",
  "public_inputs_order",
  "public_signals",
];
const EXPECTED_BOUNDARY_KEYS = [
  "circuit_version",
  "claim_context_commitment_be_hex",
  "claim_intent_hash_be_hex",
  "claim_nullifier_be_hex",
  "claim_root_be_hex",
  "expiry_slot",
  "public_signals",
];

// ── Fixtures built once ─────────────────────────────────────────────────────────

let rootBeHex: string;
let builderResult: PrivateClaimV1BuildResult;

function baseBoundaryArgs() {
  return {
    claimRootBeHex: rootBeHex,
    claimNullifierBeHex: computeNullifierHash(TEST_SECRET),
    claimActionContextHashBeHex:
      builderResult.internal.claim_action_context_hash_be_hex,
    claimContextCommitmentBeHex:
      builderResult.internal.claim_context_commitment_be_hex,
    expirySlot: SYN_EXPIRY_SLOT,
    circuitVersion: CLAIM_CIRCUIT_VERSION,
  };
}

describe("zk_private_claim_interface: PRIVATE_CLAIM_V1 Stage 4A integration boundary", function () {
  this.timeout(60_000);

  before(async () => {
    await initPoseidon();
    // Deterministic membership: the consumed note as the single leaf (index 0)
    // of an otherwise-empty depth-20 tree — same fixture as the builder tests.
    const commitment = computeNoteCommitment(TEST_SECRET, TEST_DENOMINATION);
    const tree = new IncrementalMerkleTree(TREE_DEPTH);
    tree.append(commitment, 0);
    const proof = tree.getProofByLeafIndex(0);
    rootBeHex = proof.root_be_hex;

    builderResult = buildPrivateClaimV1CircomInput({
      note: { secret: TEST_SECRET, denomination: TEST_DENOMINATION },
      membership: {
        rootBeHex: proof.root_be_hex,
        pathElementsBeHex: proof.path_elements_be_hex,
        pathIndices: proof.path_indices,
      },
      accounts: {
        programId: SYN_PROGRAM_ID,
        configPda: SYN_CONFIG_PDA,
        submitter: SYN_SUBMITTER,
      },
      context: {
        claimDomainCommitment: SYN_CLAIM_DOMAIN_COMMITMENT,
        verifierContextCommitment: SYN_VERIFIER_CONTEXT_COMMITMENT,
        requestMetadataCommitment: SYN_REQUEST_METADATA_COMMITMENT,
        claimBlinding: SYN_CLAIM_BLINDING,
      },
      params: {
        chainId: SYN_CHAIN_ID,
        expirySlot: SYN_EXPIRY_SLOT,
        circuitVersion: CLAIM_CIRCUIT_VERSION,
      },
    });
  });

  // ── Locked public-input shape ───────────────────────────────────────────────

  // 1. Count and order are locked: [claim_root, claim_nullifier, claim_intent_hash].
  it("public-input count is 3 and the order constant is locked", () => {
    expect(PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT).to.equal(3);
    expect(PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER).to.have.length(
      PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT
    );
    expect([...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER]).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
  });

  // 2. Verifier public inputs built from the real builder output preserve the
  //    locked order and match the builder's publicSignals element-for-element.
  it("buildPrivateClaimV1VerifierPublicInputs matches the builder publicSignals in order", () => {
    const v = buildPrivateClaimV1VerifierPublicInputs({
      claimRootBeHex: rootBeHex,
      claimNullifierBeHex: computeNullifierHash(TEST_SECRET),
      claimIntentHashBeHex: builderResult.internal.claim_intent_hash_be_hex,
    });
    expect(v.public_inputs_order).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
    expect(v.public_signals).to.deep.equal(builderResult.publicSignals);
    expect(Object.keys(v).sort()).to.deep.equal(EXPECTED_VERIFIER_INPUT_KEYS);
  });

  // 3. claim_intent_hash reproduces the locked Stage 1B parity vector.
  it("claim_intent_hash equals the locked Stage 1B parity vector", () => {
    const v = buildPrivateClaimV1VerifierPublicInputs({
      claimRootBeHex: rootBeHex,
      claimNullifierBeHex: computeNullifierHash(TEST_SECRET),
      claimIntentHashBeHex: builderResult.internal.claim_intent_hash_be_hex,
    });
    expect(v.claim_intent_hash_be_hex).to.equal(EXPECTED_CLAIM_INTENT_HASH);
    expect(v.public_signals[2]).to.equal(
      BigInt("0x" + EXPECTED_CLAIM_INTENT_HASH).toString()
    );
  });

  // 4. claim_nullifier means GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret).
  it("claim_nullifier is GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret)", () => {
    const globalNullifierBeHex = frBigIntToHex32(
      poseidonHash([TAG_NULLIFIER, TEST_SECRET])
    );
    expect(globalNullifierBeHex).to.equal(computeNullifierHash(TEST_SECRET));
    const v = buildPrivateClaimV1VerifierPublicInputs({
      claimRootBeHex: rootBeHex,
      claimNullifierBeHex: globalNullifierBeHex,
      claimIntentHashBeHex: builderResult.internal.claim_intent_hash_be_hex,
    });
    expect(v.public_signals[1]).to.equal(builderResult.input.claim_nullifier);
  });

  // ── snarkjs public.json normalizer (claim-side) ─────────────────────────────

  // 5. Normalizer round-trips the builder's decimal publicSignals to be_hex.
  it("normalizePrivateClaimV1PublicJson round-trips the builder publicSignals", () => {
    const n = normalizePrivateClaimV1PublicJson([
      ...builderResult.publicSignals,
    ]);
    expect(n.claim_root_be_hex).to.equal(rootBeHex);
    expect(n.claim_nullifier_be_hex).to.equal(
      computeNullifierHash(TEST_SECRET)
    );
    expect(n.claim_intent_hash_be_hex).to.equal(EXPECTED_CLAIM_INTENT_HASH);
  });

  // 6. Normalizer rejects malformed shapes and non-canonical values.
  it("normalizePrivateClaimV1PublicJson rejects malformed input", () => {
    const good = [...builderResult.publicSignals];
    expect(() => normalizePrivateClaimV1PublicJson("nope")).to.throw(
      /expected an array/i
    );
    expect(() => normalizePrivateClaimV1PublicJson(good.slice(0, 2))).to.throw(
      /length 3/i
    );
    expect(() => normalizePrivateClaimV1PublicJson([...good, "1"])).to.throw(
      /length 3/i
    );
    expect(() =>
      normalizePrivateClaimV1PublicJson([good[0], 42, good[2]])
    ).to.throw(/must be a string/i);
    expect(() =>
      normalizePrivateClaimV1PublicJson([good[0], "0x12", good[2]])
    ).to.throw();
    expect(() =>
      normalizePrivateClaimV1PublicJson([good[0], good[1], BN254_P_DECIMAL])
    ).to.throw(/canonical/i);
  });

  // ── Handler boundary candidate ──────────────────────────────────────────────

  // 7. The boundary's derived claim_intent_hash equals the builder's — the
  //    off-chain rehearsal of the future on-chain recompute-and-compare binds.
  it("boundary candidate derives the same claim_intent_hash as the builder", () => {
    const b = buildPrivateClaimV1HandlerBoundaryCandidate(baseBoundaryArgs());
    expect(b.claim_intent_hash_be_hex).to.equal(
      builderResult.internal.claim_intent_hash_be_hex
    );
    expect(b.claim_intent_hash_be_hex).to.equal(EXPECTED_CLAIM_INTENT_HASH);
    expect(b.public_signals).to.deep.equal(builderResult.publicSignals);
  });

  // 8. Changing the opaque commitment changes the derived claim_intent_hash:
  //    the commitment is bound, and the intent hash cannot be caller-pinned.
  it("changing claim_context_commitment changes the derived claim_intent_hash", () => {
    const base = buildPrivateClaimV1HandlerBoundaryCandidate(
      baseBoundaryArgs()
    );
    const altCommitment = frBigIntToHex32(
      hexToFrBigInt(builderResult.internal.claim_context_commitment_be_hex) + 1n
    );
    const alt = buildPrivateClaimV1HandlerBoundaryCandidate({
      ...baseBoundaryArgs(),
      claimContextCommitmentBeHex: altCommitment,
    });
    expect(alt.claim_intent_hash_be_hex).to.not.equal(
      base.claim_intent_hash_be_hex
    );
    expect(alt.public_signals[2]).to.not.equal(base.public_signals[2]);
  });

  // 9. Exact boundary key set: opaque commitment present exactly once; no
  //    chain_id (config-read on-chain); no settlement field; each key unique.
  it("boundary candidate has the exact locked key set (no chain_id, no settlement)", () => {
    const b = buildPrivateClaimV1HandlerBoundaryCandidate(baseBoundaryArgs());
    const keys = Object.keys(b);
    expect(keys.sort()).to.deep.equal(EXPECTED_BOUNDARY_KEYS);
    expect(keys).to.not.include("chain_id");
    expect(keys).to.not.include("chainId");
    expect(
      keys.filter((k) => k === "claim_context_commitment_be_hex")
    ).to.have.length(1);
  });

  // 10. Optional opaque proof bytes are carried untouched; nothing is parsed.
  it("boundary candidate carries optional opaque proof bytes untouched", () => {
    const proofBytes = new Uint8Array([1, 2, 3, 4]);
    const b = buildPrivateClaimV1HandlerBoundaryCandidate({
      ...baseBoundaryArgs(),
      proofBytes,
    });
    expect(Object.keys(b).sort()).to.deep.equal(
      [...EXPECTED_BOUNDARY_KEYS, "proof_bytes"].sort()
    );
    expect(b.proof_bytes).to.equal(proofBytes);
  });

  // 11. claim_context_commitment is an opaque ARGUMENT, never a public signal:
  //     it does not appear among the verifier public inputs or their values.
  it("claim_context_commitment is not a public signal in the boundary", () => {
    const b = buildPrivateClaimV1HandlerBoundaryCandidate(baseBoundaryArgs());
    const commitmentDecimal = BigInt(
      "0x" + b.claim_context_commitment_be_hex
    ).toString();
    expect(b.public_signals).to.have.length(3);
    expect(b.public_signals).to.not.include(commitmentDecimal);
  });

  // 12. A non-CLAIM_CIRCUIT_VERSION version is rejected (a different version
  //     is a different, separately-gated adapter surface).
  it("boundary candidate rejects circuit_version != CLAIM_CIRCUIT_VERSION", () => {
    expect(() =>
      buildPrivateClaimV1HandlerBoundaryCandidate({
        ...baseBoundaryArgs(),
        circuitVersion: CLAIM_CIRCUIT_VERSION + 1n,
      })
    ).to.throw(/circuitVersion must equal CLAIM_CIRCUIT_VERSION/i);
    const b = buildPrivateClaimV1HandlerBoundaryCandidate(baseBoundaryArgs());
    expect(b.circuit_version).to.equal(CLAIM_CIRCUIT_VERSION.toString());
  });

  // 13. Malformed / non-canonical hex inputs are rejected.
  it("boundary candidate rejects malformed or non-canonical inputs", () => {
    expect(() =>
      buildPrivateClaimV1HandlerBoundaryCandidate({
        ...baseBoundaryArgs(),
        claimRootBeHex: "zz".repeat(32),
      })
    ).to.throw(/64-char lowercase hex/i);
    expect(() =>
      buildPrivateClaimV1HandlerBoundaryCandidate({
        ...baseBoundaryArgs(),
        claimNullifierBeHex: BN254_FR_MODULUS_HEX,
      })
    ).to.throw(/canonical/i);
    expect(() =>
      buildPrivateClaimV1HandlerBoundaryCandidate({
        ...baseBoundaryArgs(),
        expirySlot: -1n,
      })
    ).to.throw(/canonical/i);
  });

  // ── Forbidden-field boundary scan ───────────────────────────────────────────

  // 14. Every forbidden field name is rejected, at top level and nested.
  it("assertPrivateClaimV1NoSettlementFields rejects every forbidden field", () => {
    for (const field of PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS) {
      expect(
        () => assertPrivateClaimV1NoSettlementFields({ [field]: "1" }, "top"),
        `top-level ${field}`
      ).to.throw(/forbidden PRIVATE_CLAIM_V1 field/i);
      expect(
        () =>
          assertPrivateClaimV1NoSettlementFields(
            { outer: { inner: { [field]: "1" } } },
            "nested"
          ),
        `nested ${field}`
      ).to.throw(/forbidden PRIVATE_CLAIM_V1 field/i);
      expect(
        () => assertPrivateClaimV1NoSettlementFields([{ [field]: "1" }]),
        `array-nested ${field}`
      ).to.throw(/forbidden PRIVATE_CLAIM_V1 field/i);
    }
  });

  // 15. camelCase variants are also caught (canonicalized key matching).
  it("forbidden-field scan catches camelCase variants", () => {
    for (const key of [
      "poolPdaLo",
      "poolPdaHi",
      "settlementAmount",
      "poolMutation",
      "withdrawSol",
      "recipientLo",
      "recipientHi",
      "relayerLo",
      "relayerHi",
    ]) {
      expect(
        () => assertPrivateClaimV1NoSettlementFields({ [key]: "1" }),
        key
      ).to.throw(/forbidden PRIVATE_CLAIM_V1 field/i);
    }
  });

  // 16. Underscore-suffix and case variants are also caught.
  it("forbidden-field scan catches suffix and case variants", () => {
    for (const key of [
      "pool_pda_lo",
      "pool_pda_hi",
      "withdraw_sol_v1",
      "fee_payer",
      "Recipient",
      "RELAYER",
    ]) {
      expect(
        () => assertPrivateClaimV1NoSettlementFields({ [key]: "1" }),
        key
      ).to.throw(/forbidden PRIVATE_CLAIM_V1 field/i);
    }
  });

  // 17. Clean PRIVATE_CLAIM_V1 objects pass: the real builder circom input,
  //     the verifier public inputs, and the boundary candidate.
  it("builder input, verifier public inputs, and boundary candidate pass the scan", () => {
    assertPrivateClaimV1NoSettlementFields(builderResult.input, "circomInput");
    assertPrivateClaimV1NoSettlementFields(
      builderResult.publicSignals,
      "publicSignals"
    );
    assertPrivateClaimV1NoSettlementFields(
      buildPrivateClaimV1VerifierPublicInputs({
        claimRootBeHex: rootBeHex,
        claimNullifierBeHex: computeNullifierHash(TEST_SECRET),
        claimIntentHashBeHex: builderResult.internal.claim_intent_hash_be_hex,
      }),
      "verifierPublicInputs"
    );
    assertPrivateClaimV1NoSettlementFields(
      buildPrivateClaimV1HandlerBoundaryCandidate(baseBoundaryArgs()),
      "boundaryCandidate"
    );
  });
});
