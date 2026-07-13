// PRIVATE_CLAIM_V1 integration boundary interface (Stage 4A, source-level).
//
// Locks the PRIVATE_CLAIM_V1 verifier/handler interface BEFORE any on-chain
// implementation exists. Everything here is off-chain, pure, and deterministic:
// this module does NOT implement a handler, does NOT import Anchor program
// code, does NOT load or verify proofs, and does NOT depend on any proving or
// verifying artifact. See docs/PRIVATE_CLAIM_V1_STAGE4A_INTEGRATION_BOUNDARY.md.
//
// PRIVATE_CLAIM_V1 is an additive second adapter; WITHDRAW_SOL_V1 is a frozen
// reference adapter and is neither imported nor modified by this file. A claim
// moves nothing: there is no pool_pda, recipient, relayer, fee, settlement,
// amount transfer, or pool mutation anywhere in this interface, and
// assertPrivateClaimV1NoSettlementFields enforces that absence.
//
// Locked verifier public-input order (part of the adapter id):
//   public[0] = claim_root
//   public[1] = claim_nullifier      (= GLOBAL_NULLIFIER_V1 = Poseidon(TAG_NULLIFIER, secret))
//   public[2] = claim_intent_hash    (= Poseidon(DOMAIN_CLAIM_INTENT_V1,
//                                        claim_action_context_hash, claim_context_commitment))
//
// claim_context_commitment placement (locked in Stages 1B–3C):
//   - derived INSIDE the circuit from the private context preimages + blinding
//   - NOT a circuit public signal, NOT a circom input key in the builder
//   - a candidate OPAQUE handler instruction argument, folded on-chain into the
//     recomputed claim_intent_hash (recompute-and-compare)
//   - NOT a secret (it is published once used), and NOT claim truth, identity,
//     entitlement, or privacy
//
// Requires initPoseidon() from lib/zk_indexer/poseidon.ts before any function
// that recomputes a hash (buildPrivateClaimV1HandlerBoundaryCandidate).

import {
  CLAIM_CIRCUIT_VERSION,
  BN254_FR_MODULUS_HEX,
} from "../zk_indexer/constants";
import { computeClaimIntentHash } from "./witness";
import {
  PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
  decimalStringToHex32BE,
} from "./public_inputs";

const BN254_FR_MODULUS = BigInt("0x" + BN254_FR_MODULUS_HEX);

// ── Locked shape constants ─────────────────────────────────────────────────────

/**
 * Locked public-input count for the PRIVATE_CLAIM_V1 verifier (nPublic = 3,
 * verifying-key IC.length = 4). Mirrors the planned on-chain constant
 * PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT. Changing this defines a different
 * adapter and invalidates all claim proofs and verifying keys.
 */
export const PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT = 3;

/**
 * Field names that must NEVER appear in any PRIVATE_CLAIM_V1 input, output,
 * event, or handler-argument candidate. A claim moves nothing: no settlement,
 * no value transfer, no pool mutation, and no withdraw coupling.
 *
 * Matching (see assertPrivateClaimV1NoSettlementFields): keys and forbidden
 * names are canonicalized by lowercasing and stripping underscores before a
 * prefix comparison, so snake_case, camelCase, case, and suffix variants are
 * all caught (pool_pda_lo, poolPdaLo, settlementAmount, withdrawSol,
 * recipientLo, fee_payer, Recipient, withdraw_sol_v1, …). The scan is
 * deliberately conservative: a false positive fails loudly at development
 * time, a false negative would leak a settlement surface into the adapter.
 */
export const PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS = [
  "pool_pda",
  "poolPda",
  "recipient",
  "recipient_lo",
  "recipient_hi",
  "relayer",
  "relayer_lo",
  "relayer_hi",
  "fee",
  "settlement",
  "settlement_amount",
  "amount",
  "pool_mutation",
  "withdraw",
  "withdraw_sol",
] as const;

// ── Validation helpers (mirror lib/zk_prover/private_claim_input.ts) ───────────

function assertHex64(value: string, label: string): void {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(
      `${label}: expected 64-char lowercase hex, got ${JSON.stringify(value)}`
    );
  }
}

function assertCanonicalFrHex(value: string, label: string): void {
  assertHex64(value, label);
  if (BigInt("0x" + value) >= BN254_FR_MODULUS) {
    throw new Error(
      `${label}: not a canonical BN254 Fr element (value must be < p)`
    );
  }
}

function assertCanonicalFrBigInt(value: bigint, label: string): void {
  if (value < 0n || value >= BN254_FR_MODULUS) {
    throw new Error(
      `${label}: not a canonical BN254 Fr element (value must be in [0, p-1])`
    );
  }
}

function assertLockedOrder(): void {
  const order = PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER;
  if (
    order.length !== PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT ||
    order[0] !== "claim_root" ||
    order[1] !== "claim_nullifier" ||
    order[2] !== "claim_intent_hash"
  ) {
    throw new Error(
      `PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER drifted: ${JSON.stringify(order)}`
    );
  }
}

// ── Forbidden-field boundary scan ──────────────────────────────────────────────

/** Lowercase and strip underscores, so snake_case and camelCase collide. */
function canonicalizeKey(key: string): string {
  return key.toLowerCase().replace(/_/g, "");
}

function isForbiddenKey(key: string): boolean {
  const normalized = canonicalizeKey(key);
  for (const forbidden of PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS) {
    if (normalized.startsWith(canonicalizeKey(forbidden))) {
      return true;
    }
  }
  return false;
}

/**
 * Recursively assert that no forbidden settlement/withdraw field name appears
 * anywhere in `value` (own enumerable keys, nested objects, and array
 * elements). Throws with the offending key path on the first violation.
 *
 * Typed arrays (e.g. opaque proof bytes) are treated as leaves; their numeric
 * indices are not scanned.
 */
export function assertPrivateClaimV1NoSettlementFields(
  value: unknown,
  label = "value"
): void {
  const seen = new WeakSet<object>();

  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== "object") return;
    if (ArrayBuffer.isView(node)) return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], `${path}[${i}]`);
      }
      return;
    }

    for (const key of Object.keys(node)) {
      if (isForbiddenKey(key)) {
        throw new Error(
          `${path}: forbidden PRIVATE_CLAIM_V1 field ${JSON.stringify(
            key
          )} — ` +
            `a claim has no settlement, value transfer, pool mutation, or ` +
            `withdraw coupling`
        );
      }
      walk((node as Record<string, unknown>)[key], `${path}.${key}`);
    }
  };

  walk(value, label);
}

// ── Verifier public inputs ─────────────────────────────────────────────────────

/**
 * The three PRIVATE_CLAIM_V1 verifier public inputs in the locked order, in
 * both encodings used by the repo: 64-char lowercase big-endian hex (on-chain /
 * vector convention) and the snarkjs-shaped decimal-string triple.
 */
export interface PrivateClaimV1VerifierPublicInputs {
  public_inputs_order: ["claim_root", "claim_nullifier", "claim_intent_hash"];
  claim_root_be_hex: string;
  claim_nullifier_be_hex: string;
  claim_intent_hash_be_hex: string;
  /** Decimal strings in the locked order, as snarkjs public.json would emit. */
  public_signals: [string, string, string];
}

/**
 * Build the locked-order verifier public-input vector from the three values.
 * Each input must be canonical BN254 Fr as 64-char lowercase big-endian hex.
 * Deterministic; performs no hashing.
 */
export function buildPrivateClaimV1VerifierPublicInputs(args: {
  claimRootBeHex: string;
  claimNullifierBeHex: string;
  claimIntentHashBeHex: string;
}): PrivateClaimV1VerifierPublicInputs {
  assertLockedOrder();
  assertCanonicalFrHex(args.claimRootBeHex, "claimRootBeHex");
  assertCanonicalFrHex(args.claimNullifierBeHex, "claimNullifierBeHex");
  assertCanonicalFrHex(args.claimIntentHashBeHex, "claimIntentHashBeHex");

  const hexToDec = (h: string): string => BigInt("0x" + h).toString();

  const result: PrivateClaimV1VerifierPublicInputs = {
    public_inputs_order: ["claim_root", "claim_nullifier", "claim_intent_hash"],
    claim_root_be_hex: args.claimRootBeHex,
    claim_nullifier_be_hex: args.claimNullifierBeHex,
    claim_intent_hash_be_hex: args.claimIntentHashBeHex,
    public_signals: [
      hexToDec(args.claimRootBeHex),
      hexToDec(args.claimNullifierBeHex),
      hexToDec(args.claimIntentHashBeHex),
    ],
  };
  assertPrivateClaimV1NoSettlementFields(result, "verifierPublicInputs");
  return result;
}

/**
 * Normalize a snarkjs public.json value for PRIVATE_CLAIM_V1 (array of exactly
 * 3 strict decimal strings in the locked order) to named 64-char lowercase
 * big-endian hex fields. The claim-side sibling of normalizeSnarkjsPublicJson
 * in public_inputs.ts (which remains WITHDRAW_SOL_V1-only and unchanged).
 *
 * This does NOT verify cryptographic proof validity — order, format, and
 * canonicity only.
 */
export function normalizePrivateClaimV1PublicJson(publicJson: unknown): {
  claim_root_be_hex: string;
  claim_nullifier_be_hex: string;
  claim_intent_hash_be_hex: string;
} {
  if (!Array.isArray(publicJson)) {
    throw new Error(
      `normalizePrivateClaimV1PublicJson: expected an array, got ${JSON.stringify(
        publicJson
      )}`
    );
  }
  if (publicJson.length !== PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT) {
    throw new Error(
      `normalizePrivateClaimV1PublicJson: expected array length ` +
        `${PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT}, got ${publicJson.length}`
    );
  }
  const names = ["claim_root", "claim_nullifier", "claim_intent_hash"] as const;
  const hex: string[] = [];
  for (let i = 0; i < PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT; i++) {
    if (typeof publicJson[i] !== "string") {
      throw new Error(
        `normalizePrivateClaimV1PublicJson: element [${i}] (${names[i]}) must ` +
          `be a string, got ${JSON.stringify(publicJson[i])}`
      );
    }
    const h = decimalStringToHex32BE(publicJson[i] as string);
    assertCanonicalFrHex(h, `normalizePrivateClaimV1PublicJson: ${names[i]}`);
    hex.push(h);
  }
  return {
    claim_root_be_hex: hex[0],
    claim_nullifier_be_hex: hex[1],
    claim_intent_hash_be_hex: hex[2],
  };
}

// ── Candidate handler boundary (documented interface, NOT an implementation) ──

/**
 * CANDIDATE argument set for the future private_claim handler. This is an
 * interface lock, not an implemented instruction: no handler, IDL, account
 * context, or on-chain code exists for it yet, and this type does not
 * authorize building one (Implementation Plan Stages 4–5 remain gated).
 *
 * Included:
 *   - the three public inputs in the locked order
 *   - claim_context_commitment as an OPAQUE commitment argument (the handler
 *     folds it into the recomputed claim_intent_hash; it is not a secret and
 *     it is not claim truth, identity, entitlement, or privacy)
 *   - expiry_slot and circuit_version (action-context fields the handler needs
 *     to recompute claim_action_context_hash)
 *   - optional opaque Groth16 proof bytes (encoding is deferred to the
 *     verifier stage; this module never parses or verifies them)
 *
 * Deliberately ABSENT:
 *   - chain_id: read from config on-chain, never a caller argument
 *   - program_id / config_pda / submitter: taken from the real accounts
 *     on-chain, never caller-supplied scalars
 *   - recipient, relayer, fee, settlement amount, pool_pda, pool mutation:
 *     a claim moves nothing (enforced by the forbidden-field scan)
 */
export interface PrivateClaimV1HandlerBoundaryCandidate {
  claim_root_be_hex: string;
  claim_nullifier_be_hex: string;
  /** Recomputed by this builder from the action-context hash + commitment. */
  claim_intent_hash_be_hex: string;
  /** Opaque commitment argument. Public once used; never raw metadata. */
  claim_context_commitment_be_hex: string;
  expiry_slot: string; // strict decimal string
  circuit_version: string; // strict decimal string, must equal "1"
  /** Locked-order decimal triple for the verifier. */
  public_signals: [string, string, string];
  /** Opaque proof bytes; optional here, encoding deferred to a later stage. */
  proof_bytes?: Uint8Array;
}

/**
 * Assemble the candidate handler-argument set, rehearsing OFF-CHAIN the exact
 * binding the future handler must perform ON-CHAIN:
 *
 *   claim_intent_hash = Poseidon(DOMAIN_CLAIM_INTENT_V1,
 *                          claim_action_context_hash,      // recomputed on-chain
 *                          claim_context_commitment)       // opaque argument
 *
 * The returned claim_intent_hash is always DERIVED here (never caller-supplied),
 * so a caller cannot assemble a boundary whose intent hash disagrees with its
 * commitment. Reuses computeClaimIntentHash from witness.ts — no hash formula
 * is reimplemented.
 *
 * Requires initPoseidon() to have been called before use.
 */
export function buildPrivateClaimV1HandlerBoundaryCandidate(args: {
  claimRootBeHex: string;
  claimNullifierBeHex: string;
  claimActionContextHashBeHex: string;
  claimContextCommitmentBeHex: string;
  expirySlot: bigint;
  circuitVersion?: bigint;
  proofBytes?: Uint8Array;
}): PrivateClaimV1HandlerBoundaryCandidate {
  const circuitVersion = args.circuitVersion ?? CLAIM_CIRCUIT_VERSION;

  assertCanonicalFrHex(args.claimRootBeHex, "claimRootBeHex");
  assertCanonicalFrHex(args.claimNullifierBeHex, "claimNullifierBeHex");
  assertCanonicalFrHex(
    args.claimActionContextHashBeHex,
    "claimActionContextHashBeHex"
  );
  assertCanonicalFrHex(
    args.claimContextCommitmentBeHex,
    "claimContextCommitmentBeHex"
  );
  assertCanonicalFrBigInt(args.expirySlot, "expirySlot");
  if (circuitVersion !== CLAIM_CIRCUIT_VERSION) {
    throw new Error(
      `buildPrivateClaimV1HandlerBoundaryCandidate: circuitVersion must equal ` +
        `CLAIM_CIRCUIT_VERSION (${CLAIM_CIRCUIT_VERSION}), got ${circuitVersion} — ` +
        `a different version is a different, separately-gated adapter surface`
    );
  }

  // The handler-side binding, rehearsed off-chain: fold the opaque commitment
  // into the intent hash and publish only the derived value.
  const claimIntentHashBeHex = computeClaimIntentHash(
    args.claimActionContextHashBeHex,
    args.claimContextCommitmentBeHex
  );

  const publicInputs = buildPrivateClaimV1VerifierPublicInputs({
    claimRootBeHex: args.claimRootBeHex,
    claimNullifierBeHex: args.claimNullifierBeHex,
    claimIntentHashBeHex,
  });

  const candidate: PrivateClaimV1HandlerBoundaryCandidate = {
    claim_root_be_hex: args.claimRootBeHex,
    claim_nullifier_be_hex: args.claimNullifierBeHex,
    claim_intent_hash_be_hex: claimIntentHashBeHex,
    claim_context_commitment_be_hex: args.claimContextCommitmentBeHex,
    expiry_slot: args.expirySlot.toString(),
    circuit_version: circuitVersion.toString(),
    public_signals: publicInputs.public_signals,
  };
  if (args.proofBytes !== undefined) {
    candidate.proof_bytes = args.proofBytes;
  }

  assertPrivateClaimV1NoSettlementFields(candidate, "handlerBoundaryCandidate");
  return candidate;
}
