// PRIVATE_CLAIM_V1 circom input builder (source-level, deterministic).
//
// Produces the positive snarkjs-compatible input JSON for the
// circuits/PRIVATE_CLAIM_V1.circom circuit. This module does NOT generate or
// verify Groth16 proofs, does NOT compile the circuit, and does NOT produce or
// touch any .zkey / .wtns / .r1cs / .wasm / .ptau / proof / verifying-key
// artifact. It only assembles input values.
//
// PRIVATE_CLAIM_V1 is an additive second adapter. WITHDRAW_SOL_V1 is a frozen
// reference adapter and is neither imported nor modified by this file: a claim
// moves nothing. There is no pool_pda, recipient, relayer, fee, settlement,
// amount transfer, or pool mutation here, and none of those fields appear in the
// produced circom input.
//
// Public inputs (locked order — matches PRIVATE_CLAIM_V1.md §"Public inputs" and
// PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER):
//   public[0] = claim_root
//   public[1] = claim_nullifier      (= GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret))
//   public[2] = claim_intent_hash    (PRIVATE_CLAIM_V1 domain-separated intent hash)
//
// claim_context_commitment is INTERNAL to the circuit: it is derived inside the
// circuit from the private claim-context preimages + claim_blinding and folded
// into claim_intent_hash. It is therefore NOT a public signal and NOT a circom
// input. The builder still returns its computed value under `internal` because a
// later handler stage mirrors it as an opaque instruction argument; it is an
// opaque/public commitment, not a secret.
//
// SECURITY: the returned `input` object contains `secret`, `claim_blinding`, and
// the claim-context preimage commitments as decimal strings. Callers must never
// log, print, persist to a tracked file, emit, or transmit this object. The
// caller is responsible for secure handling and disposal.
//
// Requires initPoseidon() from lib/zk_indexer/poseidon.ts to be called before use.

import {
  poseidonHash,
  hexToFrBigInt,
  frBigIntToHex32,
} from "../zk_indexer/poseidon";
import {
  TAG_NODE,
  TREE_DEPTH,
  CLAIM_CIRCUIT_VERSION,
  BN254_FR_MODULUS_HEX,
} from "../zk_indexer/constants";
import {
  splitPubkey,
  computeNoteCommitment,
  computeNullifierHash,
  computeClaimContextCommitment,
  computeClaimActionContextHash,
  computeClaimIntentHash,
} from "./witness";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "./public_inputs";

const BN254_FR_MODULUS = BigInt("0x" + BN254_FR_MODULUS_HEX);

// ── Validation helpers (mirror lib/zk_prover/witness.ts discipline) ─────────────

function assertCanonicalFr(value: bigint, label: string): void {
  if (value < 0n || value >= BN254_FR_MODULUS) {
    throw new Error(
      `${label}: not a canonical BN254 Fr element (value must be in [0, p-1])`
    );
  }
}

function assertHex64(value: string, label: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(
      `${label}: expected 64-char lowercase hex, got ${JSON.stringify(value)}`
    );
  }
}

// ── Input types ────────────────────────────────────────────────────────────────

/**
 * Merkle membership for the consumed note at `claim_root`.
 *
 * The path convention matches lib/zk_indexer/incremental_tree.ts and the circuit
 * MerkleProofVerifier: path_indices[i] = 0 means the current node is the LEFT
 * child at level i (sibling on the right), 1 means the RIGHT child.
 */
export interface PrivateClaimV1Membership {
  rootBeHex: string; // claim_root, 64-char lowercase hex
  pathElementsBeHex: string[]; // length TREE_DEPTH, sibling hashes
  pathIndices: number[]; // length TREE_DEPTH, each 0 or 1
}

/** The note opening being consumed. secret MUST NOT be logged or persisted. */
export interface PrivateClaimV1Note {
  secret: bigint;
  denomination: bigint;
}

/**
 * Public action-context accounts. pool_pda is intentionally absent: a claim has
 * no settlement and no pool mutation. Accepts base58 Solana pubkeys or 64-char hex.
 */
export interface PrivateClaimV1Accounts {
  programId: string;
  configPda: string;
  submitter: string;
}

/**
 * Private claim-context preimages + blinding. Each is committed (never raw) and
 * folded into the INTERNAL claim_context_commitment. claimBlinding MUST NOT be
 * logged or persisted.
 */
export interface PrivateClaimV1Context {
  claimDomainCommitment: bigint;
  verifierContextCommitment: bigint;
  requestMetadataCommitment: bigint;
  claimBlinding: bigint;
}

/** Action parameters. chainId is read from config on-chain, not an arbitrary arg. */
export interface PrivateClaimV1Params {
  chainId: bigint;
  expirySlot: bigint;
  circuitVersion?: bigint; // defaults to CLAIM_CIRCUIT_VERSION
}

export interface BuildPrivateClaimV1InputArgs {
  note: PrivateClaimV1Note;
  membership: PrivateClaimV1Membership;
  accounts: PrivateClaimV1Accounts;
  context: PrivateClaimV1Context;
  params: PrivateClaimV1Params;
}

// ── Output types ─────────────────────────────────────────────────────────────

/**
 * snarkjs-compatible circom input for PRIVATE_CLAIM_V1(20).
 *
 * All scalar values are strict non-negative decimal strings (no hex, no "0x",
 * no floats, no signs). Array values use the same format. Keys match the circuit
 * signal names exactly (58 total: 3 public + 55 private).
 *
 * Deliberately ABSENT (a claim moves nothing): pool_pda_lo/hi, recipient_lo/hi,
 * relayer_lo/hi, fee, and any settlement / amount / pool-mutation field. Also
 * absent: claim_context_commitment (it is internal/derived, never a circom input).
 *
 * SECURITY: contains `secret`, `claim_blinding`, and the context preimages. Do
 * not log, persist casually, or commit an object of this type.
 */
export interface PrivateClaimV1CircomInput {
  // Public (locked order: claim_root, claim_nullifier, claim_intent_hash)
  claim_root: string;
  claim_nullifier: string;
  claim_intent_hash: string;

  // Private: note
  secret: string;
  denomination: string;

  // Private: Merkle proof
  path_elements: string[];
  path_indices: string[];

  // Private: action-context pubkey halves (NO pool_pda)
  program_id_lo: string;
  program_id_hi: string;
  config_pda_lo: string;
  config_pda_hi: string;
  submitter_lo: string;
  submitter_hi: string;

  // Private: action parameters
  chain_id: string;
  expiry_slot: string;
  circuit_version: string;

  // Private: claim-context preimages + blinding (folded into the INTERNAL
  // claim_context_commitment; never output as a public signal)
  claim_domain_commitment: string;
  verifier_context_commitment: string;
  request_metadata_commitment: string;
  claim_blinding: string;
}

export interface PrivateClaimV1BuildResult {
  /** snarkjs circom input (decimal strings). SECURITY: contains secret + blinding. */
  input: PrivateClaimV1CircomInput;
  /** Public signals in the locked order [claim_root, claim_nullifier, claim_intent_hash]. */
  publicSignals: [string, string, string];
  /**
   * Internal/derived big-endian hex values. claim_context_commitment is INTERNAL
   * to the circuit (folded into claim_intent_hash) and is NOT a public signal nor
   * a circom input — it is exposed here only for the handler stage (opaque arg)
   * and for parity checks.
   */
  internal: {
    note_leaf_be_hex: string;
    claim_action_context_hash_be_hex: string;
    claim_context_commitment_be_hex: string;
    claim_intent_hash_be_hex: string;
  };
}

// ── Merkle recompute (membership consistency) ──────────────────────────────────

/**
 * Fold a leaf up its sibling path and return the resulting root as 64-char
 * lowercase BE hex. Mirrors the circuit MerkleProofVerifier left/right selection:
 *   path_indices[i] = 0 → left = node, right = sibling
 *   path_indices[i] = 1 → left = sibling, right = node
 * Each level hashes Poseidon(TAG_NODE, left, right).
 */
function recomputeMerkleRoot(
  leafBeHex: string,
  pathElementsBeHex: string[],
  pathIndices: number[]
): string {
  let node = hexToFrBigInt(leafBeHex);
  for (let i = 0; i < pathElementsBeHex.length; i++) {
    const sibling = hexToFrBigInt(pathElementsBeHex[i]);
    const left = pathIndices[i] === 0 ? node : sibling;
    const right = pathIndices[i] === 0 ? sibling : node;
    node = poseidonHash([TAG_NODE, left, right]);
  }
  return frBigIntToHex32(node);
}

// ── Builder ────────────────────────────────────────────────────────────────────

/**
 * Build the positive PRIVATE_CLAIM_V1 circom input deterministically.
 *
 * Requires initPoseidon() to have been called before use.
 *
 * Validation (in order), each throwing a descriptive error:
 *   1. secret, denomination, the four claim-context inputs, chain_id, expiry_slot,
 *      and circuit_version are canonical BN254 Fr elements.
 *   2. membership.pathElementsBeHex and membership.pathIndices each have length
 *      TREE_DEPTH; every path index is exactly 0 or 1; rootBeHex and every path
 *      element are 64-char lowercase hex.
 *   3. The note leaf recomputed from secret + denomination, folded up the supplied
 *      path, reproduces membership.rootBeHex — otherwise the membership is rejected.
 *
 * Then computes claim_nullifier (= GLOBAL_NULLIFIER_V1), the INTERNAL
 * claim_context_commitment and claim_action_context_hash, and the public
 * claim_intent_hash, and emits everything as decimal strings.
 */
export function buildPrivateClaimV1CircomInput(
  args: BuildPrivateClaimV1InputArgs
): PrivateClaimV1BuildResult {
  const { note, membership, accounts, context, params } = args;
  const circuitVersion = params.circuitVersion ?? CLAIM_CIRCUIT_VERSION;

  // 1. Canonical-field-element checks.
  assertCanonicalFr(note.secret, "note.secret");
  assertCanonicalFr(note.denomination, "note.denomination");
  assertCanonicalFr(
    context.claimDomainCommitment,
    "context.claimDomainCommitment"
  );
  assertCanonicalFr(
    context.verifierContextCommitment,
    "context.verifierContextCommitment"
  );
  assertCanonicalFr(
    context.requestMetadataCommitment,
    "context.requestMetadataCommitment"
  );
  assertCanonicalFr(context.claimBlinding, "context.claimBlinding");
  assertCanonicalFr(params.chainId, "params.chainId");
  assertCanonicalFr(params.expirySlot, "params.expirySlot");
  assertCanonicalFr(circuitVersion, "params.circuitVersion");

  // 2. Membership shape checks.
  if (membership.pathElementsBeHex.length !== TREE_DEPTH) {
    throw new Error(
      `buildPrivateClaimV1CircomInput: membership.pathElementsBeHex length ` +
        `${membership.pathElementsBeHex.length} !== TREE_DEPTH ${TREE_DEPTH}`
    );
  }
  if (membership.pathIndices.length !== TREE_DEPTH) {
    throw new Error(
      `buildPrivateClaimV1CircomInput: membership.pathIndices length ` +
        `${membership.pathIndices.length} !== TREE_DEPTH ${TREE_DEPTH}`
    );
  }
  assertHex64(membership.rootBeHex, "membership.rootBeHex");
  for (let i = 0; i < membership.pathElementsBeHex.length; i++) {
    assertHex64(
      membership.pathElementsBeHex[i],
      `membership.pathElementsBeHex[${i}]`
    );
  }
  for (let i = 0; i < membership.pathIndices.length; i++) {
    const v = membership.pathIndices[i];
    if (v !== 0 && v !== 1) {
      throw new Error(
        `buildPrivateClaimV1CircomInput: membership.pathIndices[${i}] must be 0 or 1, got ${v}`
      );
    }
  }

  // 3. Membership consistency: note leaf folded up the path must equal claim_root.
  const noteLeafBeHex = computeNoteCommitment(note.secret, note.denomination);
  const recomputedRoot = recomputeMerkleRoot(
    noteLeafBeHex,
    membership.pathElementsBeHex,
    membership.pathIndices
  );
  if (recomputedRoot !== membership.rootBeHex) {
    throw new Error(
      "buildPrivateClaimV1CircomInput: membership is inconsistent — the note leaf " +
        "recomputed from secret and denomination, folded up the supplied path, does " +
        "not reproduce membership.rootBeHex. Verify the note, path, and root match."
    );
  }

  // Derived hashes.
  const claimNullifierBeHex = computeNullifierHash(note.secret);
  const claimContextCommitmentBeHex = computeClaimContextCommitment(
    context.claimDomainCommitment,
    context.verifierContextCommitment,
    context.requestMetadataCommitment,
    context.claimBlinding
  );
  const claimActionContextHashBeHex = computeClaimActionContextHash(
    accounts.programId,
    accounts.configPda,
    accounts.submitter,
    params.chainId,
    params.expirySlot,
    circuitVersion
  );
  const claimIntentHashBeHex = computeClaimIntentHash(
    claimActionContextHashBeHex,
    claimContextCommitmentBeHex
  );

  // Pubkey halves (NO pool_pda).
  const pid = splitPubkey(accounts.programId);
  const cfg = splitPubkey(accounts.configPda);
  const sub = splitPubkey(accounts.submitter);

  const hexToDec = (h: string): string => BigInt("0x" + h).toString();

  const input: PrivateClaimV1CircomInput = {
    claim_root: hexToDec(membership.rootBeHex),
    claim_nullifier: hexToDec(claimNullifierBeHex),
    claim_intent_hash: hexToDec(claimIntentHashBeHex),

    secret: note.secret.toString(),
    denomination: note.denomination.toString(),

    path_elements: membership.pathElementsBeHex.map(hexToDec),
    path_indices: membership.pathIndices.map((v) => v.toString()),

    program_id_lo: pid.lo.toString(),
    program_id_hi: pid.hi.toString(),
    config_pda_lo: cfg.lo.toString(),
    config_pda_hi: cfg.hi.toString(),
    submitter_lo: sub.lo.toString(),
    submitter_hi: sub.hi.toString(),

    chain_id: params.chainId.toString(),
    expiry_slot: params.expirySlot.toString(),
    circuit_version: circuitVersion.toString(),

    claim_domain_commitment: context.claimDomainCommitment.toString(),
    verifier_context_commitment: context.verifierContextCommitment.toString(),
    request_metadata_commitment: context.requestMetadataCommitment.toString(),
    claim_blinding: context.claimBlinding.toString(),
  };

  // Public signals in the locked order. Asserted against the shared constant so a
  // drift in PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER is caught here too.
  const order = PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER;
  if (
    order[0] !== "claim_root" ||
    order[1] !== "claim_nullifier" ||
    order[2] !== "claim_intent_hash"
  ) {
    throw new Error(
      `buildPrivateClaimV1CircomInput: PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER drifted: ${JSON.stringify(
        order
      )}`
    );
  }
  const publicSignals: [string, string, string] = [
    input.claim_root,
    input.claim_nullifier,
    input.claim_intent_hash,
  ];

  return {
    input,
    publicSignals,
    internal: {
      note_leaf_be_hex: noteLeafBeHex,
      claim_action_context_hash_be_hex: claimActionContextHashBeHex,
      claim_context_commitment_be_hex: claimContextCommitmentBeHex,
      claim_intent_hash_be_hex: claimIntentHashBeHex,
    },
  };
}
