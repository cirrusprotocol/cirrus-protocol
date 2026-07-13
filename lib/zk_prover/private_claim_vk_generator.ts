// PRIVATE_CLAIM_V1 Rust VK constants generator core (Stage 4C-full origin;
// Stage 5B renders the integrated devnet-alpha module).
//
// Transcription/encoding only. This module turns an ALREADY-EXPORTED snarkjs
// verification_key.json (never committed; kept outside the repo) into the
// text of the Rust constants module consumed by
// zk_verifier::verify_private_claim_v1_proof. It performs no cryptographic
// verification, runs no trusted setup, and approves/promotes nothing: the
// source ceremony remains a dev rehearsal (devnet-alpha only, not a
// production trusted setup). A structurally valid VK is not privacy; a valid
// proof is not privacy, claim truth, user entitlement, identity correctness,
// or safe metadata.
//
// Discipline (mirrors the WITHDRAW_SOL_V1 pattern without touching it):
//   - hash gate: the raw VK bytes must match an explicitly supplied sha256
//   - Stage 4B-lite gate: the parsed VK must pass the REAL readiness helper
//     (assertPrivateClaimV1VkReadyForReview) before transcription
//   - claim-pinned strict shape: groth16 / bn128 / nPublic = 3 / IC.length = 4
//   - byte encoding: reuses encodeSnarkjsG1Point / encodeSnarkjsG2Point from
//     vk_parser.ts (G1 x_BE||y_BE without y-negation; G2 c1||c0 imaginary
//     first; BN254 Fq membership; projective z checks) — no reimplementation
//   - output hygiene: the rendered module must not contain any forbidden
//     settlement/withdraw token or claim_context_commitment, enforced here
//
// IC index mapping (locked; snarkjs IC[i] corresponds to public.json[i-1]):
//   IC[0] = constant term
//   IC[1] = claim_root
//   IC[2] = claim_nullifier
//   IC[3] = claim_intent_hash
// The JSON alone cannot prove this order cryptographically; it is grounded in
// the snarkjs export convention plus the scratch proof round-trip recorded in
// the Stage 4C result document (public.json order vs. the locked builder
// order and the Stage 1B parity vector).

import * as crypto from "crypto";
import { encodeSnarkjsG1Point, encodeSnarkjsG2Point } from "./vk_parser";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT } from "./private_claim_interface";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "./public_inputs";
import { assertPrivateClaimV1VkReadyForReview } from "./private_claim_vk_readiness";

// ── Constants ─────────────────────────────────────────────────────────────────

// IC length = public_input_count + 1 (Groth16 constant term).
// Groth16Verifier::new enforces: vk_ic.len() == public_inputs.len() + 1.
export const PRIVATE_CLAIM_V1_VK_IC_LENGTH =
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT + 1;

/**
 * Tokens that must never appear in the rendered module, in any
 * case/spelling collapse: the Stage 4A settlement/withdraw surface plus
 * claim_context_commitment (internal/opaque, never a public input). "fee" is
 * matched as a whole word to avoid false positives inside unrelated words.
 */
const FORBIDDEN_OUTPUT_TOKENS = [
  "pool_pda",
  "poolpda",
  "recipient",
  "relayer",
  "settlement",
  "amount",
  "withdraw",
  "claim_context_commitment",
  "claimcontextcommitment",
] as const;

// ── Encoded shape ─────────────────────────────────────────────────────────────

// Field names mirror groth16_solana::groth16::Groth16Verifyingkey; vkGammeG2
// deliberately keeps the crate's typo spelling (same convention as vk_parser).
export interface EncodedPrivateClaimV1Vk {
  nrPubinputs: number; // = IC.length = nPublic + 1 = 4
  vkAlphaG1: number[]; // 64 bytes: x_BE || y_BE
  vkBetaG2: number[]; // 128 bytes: x.c1_BE || x.c0_BE || y.c1_BE || y.c0_BE
  vkGammeG2: number[]; // 128 bytes; intentional crate typo spelling
  vkDeltaG2: number[]; // 128 bytes
  vkIc: number[][]; // 4 entries of 64 bytes
}

// ── Hash gate ─────────────────────────────────────────────────────────────────

/** sha256 of the raw verification_key.json bytes, lowercase hex. */
export function sha256HexOfVkBytes(raw: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(raw).digest("hex");
}

/**
 * Enforce the explicit hash gate: the raw VK bytes must hash to exactly the
 * expected sha256 (64 hex chars, compared case-insensitively). Returns the
 * actual lowercase hash on success; throws on any mismatch or malformed
 * expectation. The expected hash must come from the operator who witnessed
 * the export — this function never derives trust from the file itself.
 */
export function assertExpectedPrivateClaimV1VkSha256(
  raw: Buffer | Uint8Array,
  expectedSha256: string
): string {
  if (!/^[0-9a-fA-F]{64}$/.test(expectedSha256)) {
    throw new Error(
      `expected sha256 must be 64 hex chars, got ${JSON.stringify(
        expectedSha256
      )}`
    );
  }
  const actual = sha256HexOfVkBytes(raw);
  if (actual !== expectedSha256.toLowerCase()) {
    throw new Error(
      `PRIVATE_CLAIM_V1 VK hash mismatch\n` +
        `  expected: ${expectedSha256.toLowerCase()}\n` +
        `  actual:   ${actual}`
    );
  }
  return actual;
}

// ── Claim-pinned strict encoding ──────────────────────────────────────────────

/**
 * Validate and encode a parsed PRIVATE_CLAIM_V1 verification key.
 *
 * Gate order:
 *   1. Stage 4B-lite structural readiness (the REAL helper; throws with the
 *      full failure list if the object may not even enter human review).
 *   2. Strict transcription shape, pinned to claim constants (never the
 *      withdraw ones): protocol "groth16", curve exactly "bn128" (the snarkjs
 *      export spelling; transcription sources are always real snarkjs
 *      exports), nPublic === 3, IC an array of length 4.
 *   3. Point encoding via the shared vk_parser byte discipline.
 */
export function encodePrivateClaimV1VerificationKey(
  vk: unknown
): EncodedPrivateClaimV1Vk {
  assertPrivateClaimV1VkReadyForReview(vk);

  const obj = vk as Record<string, unknown>;

  if (obj["protocol"] !== "groth16") {
    throw new Error(
      `vk.protocol: expected "groth16", got ${JSON.stringify(obj["protocol"])}`
    );
  }
  if (obj["curve"] !== "bn128") {
    throw new Error(
      `vk.curve: expected the snarkjs export spelling "bn128", got ` +
        `${JSON.stringify(obj["curve"])}`
    );
  }
  if (obj["nPublic"] !== PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT) {
    throw new Error(
      `vk.nPublic: expected ${PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT} ` +
        `(PRIVATE_CLAIM_V1 locked public-input count), got ` +
        `${JSON.stringify(obj["nPublic"])}`
    );
  }
  const ic = obj["IC"];
  if (!Array.isArray(ic) || ic.length !== PRIVATE_CLAIM_V1_VK_IC_LENGTH) {
    throw new Error(
      `vk.IC: expected array of length ${PRIVATE_CLAIM_V1_VK_IC_LENGTH} ` +
        `(nPublic + constant term), got ${
          Array.isArray(ic) ? ic.length : JSON.stringify(ic)
        }`
    );
  }

  const vkAlphaG1 = encodeSnarkjsG1Point(obj["vk_alpha_1"], "vk.vk_alpha_1");
  const vkBetaG2 = encodeSnarkjsG2Point(obj["vk_beta_2"], "vk.vk_beta_2");
  const vkGammeG2 = encodeSnarkjsG2Point(obj["vk_gamma_2"], "vk.vk_gamma_2");
  const vkDeltaG2 = encodeSnarkjsG2Point(obj["vk_delta_2"], "vk.vk_delta_2");
  const vkIc = ic.map((item: unknown, i: number) =>
    encodeSnarkjsG1Point(item, `vk.IC[${i}]`)
  );

  return {
    nrPubinputs: PRIVATE_CLAIM_V1_VK_IC_LENGTH,
    vkAlphaG1,
    vkBetaG2,
    vkGammeG2,
    vkDeltaG2,
    vkIc,
  };
}

// ── Rust module rendering ─────────────────────────────────────────────────────

function fmtBytes(bytes: number[], indent: string): string {
  // Multi-line Rust byte array literal, 16 bytes per line (withdraw generator
  // formatting convention).
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const chunk = bytes.slice(i, i + 16);
    lines.push(indent + "    " + chunk.map((b) => String(b)).join(", ") + ",");
  }
  return lines.join("\n");
}

function rustArrayLiteral(bytes: number[], indent: string): string {
  return `[\n${fmtBytes(bytes, indent)}\n${indent}]`;
}

function assertByteArray(
  bytes: number[],
  expectedLength: number,
  label: string
): void {
  if (bytes.length !== expectedLength) {
    throw new Error(
      `${label}: expected ${expectedLength} bytes, got ${bytes.length}`
    );
  }
}

/**
 * Scan rendered module text for forbidden tokens. Comparison collapses case
 * and underscores so snake/camel/case variants all collide; "fee" is checked
 * as a whole word separately.
 */
export function findForbiddenTokenInRenderedModule(
  moduleText: string
): string | null {
  const collapsed = moduleText.toLowerCase().replace(/_/g, "");
  for (const token of FORBIDDEN_OUTPUT_TOKENS) {
    if (collapsed.includes(token.toLowerCase().replace(/_/g, ""))) {
      return token;
    }
  }
  if (/\bfee\b/i.test(moduleText)) {
    return "fee";
  }
  return null;
}

/**
 * Render the devnet-alpha Rust constants module for a validated, encoded
 * PRIVATE_CLAIM_V1 VK. sourceVkSha256 must be the (already gate-checked)
 * lowercase sha256 of the raw verification_key.json. The rendered text is the
 * ONLY artifact this generator produces — the raw VK is never copied.
 */
export function renderPrivateClaimV1RustVkModule(
  vk: EncodedPrivateClaimV1Vk,
  sourceVkSha256: string
): string {
  if (!/^[0-9a-f]{64}$/.test(sourceVkSha256)) {
    throw new Error(
      `sourceVkSha256 must be 64 lowercase hex chars, got ` +
        `${JSON.stringify(sourceVkSha256)}`
    );
  }
  if (vk.nrPubinputs !== PRIVATE_CLAIM_V1_VK_IC_LENGTH) {
    throw new Error(
      `nrPubinputs: expected ${PRIVATE_CLAIM_V1_VK_IC_LENGTH}, got ${vk.nrPubinputs}`
    );
  }
  if (vk.vkIc.length !== PRIVATE_CLAIM_V1_VK_IC_LENGTH) {
    throw new Error(
      `vkIc.length: expected ${PRIVATE_CLAIM_V1_VK_IC_LENGTH}, got ${vk.vkIc.length}`
    );
  }
  assertByteArray(vk.vkAlphaG1, 64, "vkAlphaG1");
  assertByteArray(vk.vkBetaG2, 128, "vkBetaG2");
  assertByteArray(vk.vkGammeG2, 128, "vkGammeG2");
  assertByteArray(vk.vkDeltaG2, 128, "vkDeltaG2");
  vk.vkIc.forEach((entry, i) => assertByteArray(entry, 64, `vkIc[${i}]`));

  // IC[0] is the constant term; IC[i>=1] labels come from the locked order
  // constant, never retyped here.
  const icLabels = [
    "constant term",
    ...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
  ] as const;
  const icEntries = vk.vkIc
    .map(
      (icBytes, i) =>
        `    // IC[${i}]: ${icLabels[i]}\n` +
        `    ${rustArrayLiteral(icBytes, "    ")},`
    )
    .join("\n");

  const rs = `// AUTO-GENERATED by scripts/generate_rust_vk_private_claim_v1.ts.
//
// Circuit: PRIVATE_CLAIM_V1 — devnet-alpha representation (Stage 5B verifier
// integration).
// Source: verification_key.json (never committed; exported outside the repo;
// dev-only proving artifacts are retained OUTSIDE the repository per the
// Stage 5B retention policy).
// VK sha256: ${sourceVkSha256}
// Must match tests/fixtures/zk/private_claim_v1/artifact_manifest.json
// verification_key_hash_sha256.
//
// Status: INTEGRATED for devnet-alpha (Stage 5B): consumed by
// zk_verifier::verify_private_claim_v1_proof, which verifies Groth16 proofs
// over exactly [claim_root, claim_nullifier, claim_intent_hash]. The source
// key came from a single-machine dev-rehearsal ceremony — NOT a production
// trusted setup, not promotable, and not a mainnet key.
// A valid proof is not privacy, claim truth, entitlement, or identity.
//
// Deployment scope: devnet-only.
// Audit status:     not-audited.
// Do not use on mainnet or in any environment where real funds are at risk.
//
// Field name note: vk_gamme_g2 (two m's) is an intentional typo present in the
// groth16-solana 0.2.0 crate. It must be spelled exactly this way.
//
// Do not manually edit these values. Regenerate this file from a re-verified
// verification_key.json if the circuit, setup, or artifact manifest changes.
// nr_pubinputs = 4 = IC.length = nPublic(3) + constant_term(1).
// Public input order (locked): [claim_root, claim_nullifier, claim_intent_hash].
//
// VK rotation requires regeneration plus a program upgrade.
// Do not reuse this constant for other circuits; every circuit has its own VK.

use groth16_solana::groth16::Groth16Verifyingkey;

// Consumed by zk_verifier::verify_private_claim_v1_proof (Stage 5B). Never
// shared with or reused by any other circuit.
static PRIVATE_CLAIM_V1_VK_IC: [[u8; 64]; 4] = [
${icEntries}
];

pub(crate) static PRIVATE_CLAIM_V1_VK: Groth16Verifyingkey<'static> = Groth16Verifyingkey {
    nr_pubinputs: ${vk.nrPubinputs},
    vk_alpha_g1: ${rustArrayLiteral(vk.vkAlphaG1, "")},
    vk_beta_g2: ${rustArrayLiteral(vk.vkBetaG2, "")},
    vk_gamme_g2: ${rustArrayLiteral(vk.vkGammeG2, "")},
    vk_delta_g2: ${rustArrayLiteral(vk.vkDeltaG2, "")},
    vk_ic: &PRIVATE_CLAIM_V1_VK_IC,
};

#[cfg(test)]
mod tests {
    use super::*;

    // Mirrors PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT in
    // lib/zk_prover/private_claim_interface.ts (locked Stage 4A boundary).
    const PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT: usize = 3;

    #[test]
    fn vk_nr_pubinputs_is_four() {
        assert_eq!(PRIVATE_CLAIM_V1_VK.nr_pubinputs, 4);
    }

    #[test]
    fn vk_ic_length_is_four() {
        assert_eq!(PRIVATE_CLAIM_V1_VK.vk_ic.len(), 4);
    }

    #[test]
    fn vk_ic_length_is_public_input_count_plus_one() {
        assert_eq!(
            PRIVATE_CLAIM_V1_VK.vk_ic.len(),
            PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT + 1
        );
        assert_eq!(
            PRIVATE_CLAIM_V1_VK.nr_pubinputs as usize,
            PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT + 1
        );
    }
}
`;

  const forbidden = findForbiddenTokenInRenderedModule(rs);
  if (forbidden !== null) {
    throw new Error(
      `rendered PRIVATE_CLAIM_V1 VK module contains forbidden token ` +
        `${JSON.stringify(forbidden)} — refusing to emit`
    );
  }

  return rs;
}
