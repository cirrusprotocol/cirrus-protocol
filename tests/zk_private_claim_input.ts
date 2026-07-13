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
} from "../lib/zk_indexer/constants";
import {
  computeNoteCommitment,
  computeNullifierHash,
} from "../lib/zk_prover/witness";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../lib/zk_prover/public_inputs";
import {
  buildPrivateClaimV1CircomInput,
  BuildPrivateClaimV1InputArgs,
  PrivateClaimV1Membership,
} from "../lib/zk_prover/private_claim_input";

// ── Synthetic inputs ────────────────────────────────────────────────────────────
// Deterministic, clearly non-real placeholders. The action/context values are the
// SAME synthetic vectors locked in tests/zk_claim_intent_parity.ts and the Rust
// zk_hash::tests module, so the claim_intent_hash produced here must equal the
// committed parity constant below.
const SYN_PROGRAM_ID = "0a".repeat(32);
const SYN_CONFIG_PDA = "0b".repeat(32);
const SYN_SUBMITTER = "0c".repeat(32);

const SYN_CHAIN_ID = 7n;
const SYN_EXPIRY_SLOT = 123456n;

const SYN_CLAIM_DOMAIN_COMMITMENT = hexToFrBigInt("0d".repeat(32));
const SYN_VERIFIER_CONTEXT_COMMITMENT = hexToFrBigInt("0e".repeat(32));
const SYN_REQUEST_METADATA_COMMITMENT = hexToFrBigInt("0f".repeat(32));
const SYN_CLAIM_BLINDING = hexToFrBigInt("10".repeat(32));

// Deterministic synthetic note (fake test values, never a real secret).
const TEST_SECRET = 12345n;
const TEST_DENOMINATION = 1_000_000_000n;

// Locked parity vectors (identical to tests/zk_claim_intent_parity.ts and the Rust
// zk_hash::tests module). claim_intent_hash from the builder must reproduce this.
const EXPECTED_CLAIM_CONTEXT_COMMITMENT =
  "2fa9d6c12a84a4b52ffcb6995e4ad3667db3fc4b174f9fe0cfcb6b3ac4463000";
const EXPECTED_CLAIM_ACTION_CONTEXT_HASH =
  "15d13ffc9b1ac3429b850b7ae412a816d662fe7041be8a0283bb4f5cb1451b49";
const EXPECTED_CLAIM_INTENT_HASH =
  "25e916b8eb702fbe2d58836abf327df898e8e0b4cba1c8d96b18f32d26a4bbce";

const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

// Exact circom input key set (20 keys: 3 public + 17 private scalar/array keys).
// No pool_pda / recipient / relayer / fee / settlement / amount. Sorted.
const EXPECTED_INPUT_KEYS = [
  "chain_id",
  "circuit_version",
  "claim_blinding",
  "claim_domain_commitment",
  "claim_intent_hash",
  "claim_nullifier",
  "claim_root",
  "config_pda_hi",
  "config_pda_lo",
  "denomination",
  "expiry_slot",
  "path_elements",
  "path_indices",
  "program_id_hi",
  "program_id_lo",
  "request_metadata_commitment",
  "secret",
  "submitter_hi",
  "submitter_lo",
  "verifier_context_commitment",
];

// ── Fixtures built once ─────────────────────────────────────────────────────────

let membership: PrivateClaimV1Membership;
let baseArgs: BuildPrivateClaimV1InputArgs;

function makeArgs(
  overrides: Partial<BuildPrivateClaimV1InputArgs> = {}
): BuildPrivateClaimV1InputArgs {
  return {
    note: { secret: TEST_SECRET, denomination: TEST_DENOMINATION },
    membership,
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
    ...overrides,
  };
}

describe("zk_private_claim_input: PRIVATE_CLAIM_V1 circom input builder", function () {
  this.timeout(60_000);

  before(async () => {
    await initPoseidon();
    // Deterministic valid membership: insert the consumed note as the only leaf
    // (index 0) into an otherwise-empty depth-20 tree and export its proof.
    const commitment = computeNoteCommitment(TEST_SECRET, TEST_DENOMINATION);
    const tree = new IncrementalMerkleTree(TREE_DEPTH);
    tree.append(commitment, 0);
    const proof = tree.getProofByLeafIndex(0);
    membership = {
      rootBeHex: proof.root_be_hex,
      pathElementsBeHex: proof.path_elements_be_hex,
      pathIndices: proof.path_indices,
    };
    baseArgs = makeArgs();
  });

  // 1. Public input order is [claim_root, claim_nullifier, claim_intent_hash].
  it("publicSignals follow the locked order [claim_root, claim_nullifier, claim_intent_hash]", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    expect([...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER]).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
    expect(result.publicSignals).to.deep.equal([
      result.input.claim_root,
      result.input.claim_nullifier,
      result.input.claim_intent_hash,
    ]);
  });

  // 2. claim_nullifier equals GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret).
  it("claim_nullifier equals GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret)", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    const globalNullifierBeHex = frBigIntToHex32(
      poseidonHash([TAG_NULLIFIER, TEST_SECRET])
    );
    // Same value via the locked prover helper.
    expect(globalNullifierBeHex).to.equal(computeNullifierHash(TEST_SECRET));
    expect(result.input.claim_nullifier).to.equal(
      BigInt("0x" + globalNullifierBeHex).toString()
    );
  });

  // 3. claim_intent_hash matches the existing locked parity vector.
  it("claim_intent_hash matches the locked PRIVATE_CLAIM_V1 parity vector", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    expect(result.internal.claim_context_commitment_be_hex).to.equal(
      EXPECTED_CLAIM_CONTEXT_COMMITMENT
    );
    expect(result.internal.claim_action_context_hash_be_hex).to.equal(
      EXPECTED_CLAIM_ACTION_CONTEXT_HASH
    );
    expect(result.internal.claim_intent_hash_be_hex).to.equal(
      EXPECTED_CLAIM_INTENT_HASH
    );
    expect(result.input.claim_intent_hash).to.equal(
      BigInt("0x" + EXPECTED_CLAIM_INTENT_HASH).toString()
    );
  });

  // 4. claim_context_commitment is internal/private only: its preimages are private
  //    inputs, but it is never a public signal nor a circom input key.
  it("claim_context_commitment is internal only (not a public signal, not an input key)", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    const keys = Object.keys(result.input);
    expect(keys).to.not.include("claim_context_commitment");
    expect(result.publicSignals).to.not.include(
      BigInt("0x" + result.internal.claim_context_commitment_be_hex).toString()
    );
    // The preimages that derive it ARE present as private inputs.
    expect(keys).to.include.members([
      "claim_domain_commitment",
      "verifier_context_commitment",
      "request_metadata_commitment",
      "claim_blinding",
    ]);
    // And it is exposed as a derived/internal value for the handler (opaque arg).
    expect(result.internal.claim_context_commitment_be_hex).to.match(
      /^[0-9a-f]{64}$/
    );
  });

  // 5. Forbidden WITHDRAW/settlement fields are absent.
  it("forbidden settlement fields (pool_pda, recipient, relayer, fee, amount, settlement) are absent", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    const keys = Object.keys(result.input);
    const forbidden = [
      "pool_pda",
      "pool_pda_lo",
      "pool_pda_hi",
      "recipient",
      "recipient_lo",
      "recipient_hi",
      "relayer",
      "relayer_lo",
      "relayer_hi",
      "fee",
      "settlement",
      "amount",
      "pool_mutation",
    ];
    for (const f of forbidden) {
      expect(keys, `forbidden field ${f} must be absent`).to.not.include(f);
    }
    // Exact key set (sorted): 3 public + 17 private, no settlement fields.
    expect(keys.sort()).to.deep.equal(EXPECTED_INPUT_KEYS);
  });

  // 6. Output values are deterministic decimal strings suitable for snarkjs.
  it("all scalar and array-element values are strict decimal strings", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    const input = result.input;
    const scalars = [
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
      "secret",
      "denomination",
      "program_id_lo",
      "program_id_hi",
      "config_pda_lo",
      "config_pda_hi",
      "submitter_lo",
      "submitter_hi",
      "chain_id",
      "expiry_slot",
      "circuit_version",
      "claim_domain_commitment",
      "verifier_context_commitment",
      "request_metadata_commitment",
      "claim_blinding",
    ] as const;
    for (const k of scalars) {
      expect(input[k], k).to.match(DECIMAL_RE);
    }
    expect(input.path_elements).to.have.length(TREE_DEPTH);
    expect(input.path_indices).to.have.length(TREE_DEPTH);
    for (const v of input.path_elements) expect(v).to.match(DECIMAL_RE);
    for (const v of input.path_indices) expect(v).to.be.oneOf(["0", "1"]);
  });

  it("is deterministic: identical args produce an identical input", () => {
    const a = buildPrivateClaimV1CircomInput(makeArgs());
    const b = buildPrivateClaimV1CircomInput(makeArgs());
    expect(a.input).to.deep.equal(b.input);
    expect(a.publicSignals).to.deep.equal(b.publicSignals);
  });

  it("claim_root and claim_nullifier decimals round-trip to their hashes", () => {
    const result = buildPrivateClaimV1CircomInput(baseArgs);
    expect(result.input.claim_root).to.equal(
      BigInt("0x" + membership.rootBeHex).toString()
    );
    expect(result.input.claim_nullifier).to.equal(
      BigInt("0x" + computeNullifierHash(TEST_SECRET)).toString()
    );
  });

  // 7. Malformed / inconsistent membership is rejected.
  it("rejects membership whose path/root does not match the note leaf", () => {
    const tampered: PrivateClaimV1Membership = {
      rootBeHex: membership.rootBeHex,
      pathElementsBeHex: [
        "11".repeat(32),
        ...membership.pathElementsBeHex.slice(1),
      ],
      pathIndices: membership.pathIndices,
    };
    expect(() =>
      buildPrivateClaimV1CircomInput(makeArgs({ membership: tampered }))
    ).to.throw(/membership is inconsistent/i);
  });

  it("rejects a wrong note secret for the supplied membership", () => {
    expect(() =>
      buildPrivateClaimV1CircomInput(
        makeArgs({
          note: { secret: TEST_SECRET + 1n, denomination: TEST_DENOMINATION },
        })
      )
    ).to.throw(/membership is inconsistent/i);
  });

  it("rejects a path_elements length != TREE_DEPTH", () => {
    const bad: PrivateClaimV1Membership = {
      rootBeHex: membership.rootBeHex,
      pathElementsBeHex: membership.pathElementsBeHex.slice(0, TREE_DEPTH - 1),
      pathIndices: membership.pathIndices,
    };
    expect(() =>
      buildPrivateClaimV1CircomInput(makeArgs({ membership: bad }))
    ).to.throw(/pathElementsBeHex length/i);
  });

  it("rejects a non-boolean path index", () => {
    const bad: PrivateClaimV1Membership = {
      rootBeHex: membership.rootBeHex,
      pathElementsBeHex: membership.pathElementsBeHex,
      pathIndices: [2, ...membership.pathIndices.slice(1)],
    };
    expect(() =>
      buildPrivateClaimV1CircomInput(makeArgs({ membership: bad }))
    ).to.throw(/must be 0 or 1/i);
  });

  it("rejects a non-canonical secret", () => {
    const p = BigInt(
      "0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001"
    );
    expect(() =>
      buildPrivateClaimV1CircomInput(
        makeArgs({ note: { secret: p, denomination: TEST_DENOMINATION } })
      )
    ).to.throw(/canonical BN254 Fr/i);
  });
});
