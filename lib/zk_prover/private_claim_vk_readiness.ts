// PRIVATE_CLAIM_V1 verifying-key promotion READINESS checks (Stage 4B-lite).
//
// Structural readiness only. This module decides whether a VK-shaped object
// may be SUBMITTED FOR HUMAN REVIEW — nothing more. It performs no
// cryptographic verification, establishes no trusted-setup quality, and never
// approves, promotes, or secures a verifying key. A structurally valid VK is
// not privacy, not claim truth, not entitlement, and not identity correctness.
//
// Pure TypeScript: no snarkjs import, no filesystem access, no Anchor/program
// import, no dependency on any generated artifact. Callers pass an
// already-parsed JSON value (e.g. a scratch-only snarkjs verification key that
// never enters the repo). See
// docs/PRIVATE_CLAIM_V1_STAGE4B_VK_PROMOTION_READINESS.md.
//
// The expected shape mirrors the Stage 4A locked boundary and the Stage 3C
// scratch observation (groth16 / bn128 / nPublic = 3 / IC.length = 4):
//   public[0] = claim_root
//   public[1] = claim_nullifier
//   public[2] = claim_intent_hash
// claim_context_commitment is internal/opaque and must NEVER appear in VK
// metadata. WITHDRAW_SOL_V1 is frozen and is neither imported nor referenced.

import {
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
  assertPrivateClaimV1NoSettlementFields,
} from "./private_claim_interface";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "./public_inputs";

// ── Expected shapes of record ──────────────────────────────────────────────────

/**
 * R1CS shape of record for circuits/PRIVATE_CLAIM_V1.circom, measured in
 * Stage 2C and reproduced unchanged in Stages 3A and 3C. Any future compile
 * that would feed a VK export must reproduce these numbers exactly; drift is a
 * hard stop (a shape change is a different, separately-versioned adapter
 * decision, never a silent re-baseline).
 */
export const PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE = {
  public_inputs: 3,
  private_inputs: 55,
  constraints: 6744,
  wires: 6779,
  labels: 25262,
  curve: "bn-128",
} as const;

/**
 * Structural shape a PRIVATE_CLAIM_V1 verifying key must have before it may
 * even be considered for human review. icLength = nPublic + 1 (the Groth16
 * constant term). Curve names are compared after canonicalization (lowercase,
 * separators stripped), so "bn128", "bn-128", "BN254", and "alt_bn128" are all
 * BN254-compatible spellings.
 */
export const PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE = {
  protocol: "groth16",
  acceptedCurves: ["bn128", "bn254", "altbn128"],
  nPublic: PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
  icLength: PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT + 1,
  publicInputNames: [...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER],
} as const;

/**
 * Keys under which an IC-equivalent accumulation array may appear. Exactly ONE
 * of these must be present: zero means the object is not a usable VK shape,
 * and more than one is ambiguous metadata (which array would the on-chain
 * verifier trust?) — both are readiness failures.
 */
const IC_KEYS = ["IC", "ic", "gamma_abc", "gamma_abc_g1"] as const;

/**
 * Metadata keys under which public-input NAMES may be declared, if any.
 * snarkjs VKs carry none (zero present is fine); exactly one is validated
 * against the locked order; more than one is ambiguous metadata and fails.
 */
const PUBLIC_INPUT_NAME_KEYS = [
  "public_inputs_order",
  "publicInputsOrder",
  "public_inputs",
  "publicInputs",
  "public_input_names",
  "publicInputNames",
] as const;

/**
 * Mandatory caveat attached to every readiness result. Passing the structural
 * checks means exactly one thing: the object may be submitted for human
 * review. It does not make the VK secure, trusted, production-ready, or
 * promoted, and it implies nothing about privacy, claim truth, entitlement,
 * or identity correctness.
 */
export const PRIVATE_CLAIM_V1_VK_READINESS_CAVEAT =
  "Structural readiness only: these checks verify shape, not cryptography. " +
  "Passing does not make this verifying key secure, trusted, " +
  "production-ready, approved, or promoted, and does not imply privacy, " +
  "claim truth, user entitlement, identity correctness, or safe metadata. " +
  "Human review and explicit per-artifact approval remain required.";

// ── Report types ───────────────────────────────────────────────────────────────

export interface PrivateClaimV1VkReadinessCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface PrivateClaimV1VkReadinessReport {
  /** true only when every structural check passed. Never means "approved". */
  ready: boolean;
  checks: PrivateClaimV1VkReadinessCheck[];
  failures: string[];
  caveat: string;
}

// ── Internals ──────────────────────────────────────────────────────────────────

/** Lowercase and strip separators so bn128 / bn-128 / BN_128 collide. */
function canonicalizeCurveName(curve: string): string {
  return curve.toLowerCase().replace(/[-_\s]/g, "");
}

function canonicalizeKeyName(key: string): string {
  return key.toLowerCase().replace(/_/g, "");
}

/**
 * Recursively find any appearance of claim_context_commitment in VK metadata:
 * as an object key (any nesting, snake or camel case) or as a string value
 * (e.g. inside a public-input-names array). It is internal/opaque and must
 * never surface in a verifying key.
 */
function findClaimContextCommitmentLeak(
  node: unknown,
  path: string
): string | null {
  if (typeof node === "string") {
    return canonicalizeKeyName(node) === "claimcontextcommitment"
      ? `${path} contains the string "claim_context_commitment"`
      : null;
  }
  if (node === null || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      const leak = findClaimContextCommitmentLeak(node[i], `${path}[${i}]`);
      if (leak) return leak;
    }
    return null;
  }
  for (const key of Object.keys(node)) {
    if (canonicalizeKeyName(key).startsWith("claimcontextcommitment")) {
      return `${path}.${key} uses claim_context_commitment as a key`;
    }
    const leak = findClaimContextCommitmentLeak(
      (node as Record<string, unknown>)[key],
      `${path}.${key}`
    );
    if (leak) return leak;
  }
  return null;
}

// ── Readiness validation ───────────────────────────────────────────────────────

/**
 * Run the PRIVATE_CLAIM_V1 structural VK readiness checks over an
 * already-parsed JSON value and return a full report. Never throws for a
 * malformed input — malformation is itself a reported failure.
 *
 * Checks (structural only, no cryptographic meaning):
 *   1. plain-object shape (not null / array / scalar)
 *   2. protocol === "groth16"
 *   3. curve is a BN254/bn128-compatible spelling
 *   4. nPublic === 3 when the field exists (absent → noted; IC decides)
 *   5. exactly ONE IC-equivalent key (IC / ic / gamma_abc / gamma_abc_g1)
 *      present — zero or multiple fail — and it is an array of length 4
 *      (nPublic + 1)
 *   6. no forbidden settlement/withdraw field anywhere in the metadata
 *      (recursive, snake/camel/suffix/case variants — Stage 4A scanner)
 *   7. claim_context_commitment appears nowhere (key or string value)
 *   8. public-input NAME metadata: absent is fine; exactly one declaration
 *      must equal [claim_root, claim_nullifier, claim_intent_hash] exactly;
 *      multiple declarations are ambiguous and fail
 */
export function validatePrivateClaimV1VkShape(
  vk: unknown
): PrivateClaimV1VkReadinessReport {
  const checks: PrivateClaimV1VkReadinessCheck[] = [];
  const failures: string[] = [];
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
    if (!ok) failures.push(`${name}: ${detail}`);
  };
  const finish = (): PrivateClaimV1VkReadinessReport => ({
    ready: failures.length === 0,
    checks,
    failures,
    caveat: PRIVATE_CLAIM_V1_VK_READINESS_CAVEAT,
  });

  // 1. Shape.
  if (vk === null || typeof vk !== "object" || Array.isArray(vk)) {
    add(
      "object_shape",
      false,
      `expected a plain parsed-JSON VK object, got ${
        vk === null ? "null" : Array.isArray(vk) ? "array" : typeof vk
      }`
    );
    return finish();
  }
  add("object_shape", true, "plain object");
  const obj = vk as Record<string, unknown>;

  // 2. Protocol.
  const protocol = obj.protocol;
  add(
    "protocol",
    protocol === PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.protocol,
    protocol === PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.protocol
      ? `protocol = "groth16"`
      : `expected protocol "groth16", got ${JSON.stringify(protocol)}`
  );

  // 3. Curve.
  if (typeof obj.curve !== "string") {
    add("curve", false, `expected a curve string, got ${typeof obj.curve}`);
  } else {
    const canonical = canonicalizeCurveName(obj.curve);
    const accepted = (
      PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.acceptedCurves as readonly string[]
    ).includes(canonical);
    add(
      "curve",
      accepted,
      accepted
        ? `curve ${JSON.stringify(obj.curve)} is BN254/bn128-compatible`
        : `expected a BN254/bn128-compatible curve, got ${JSON.stringify(
            obj.curve
          )}`
    );
  }

  // 4. nPublic (authoritative only when present; IC length always decides).
  if ("nPublic" in obj) {
    add(
      "n_public",
      obj.nPublic === PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.nPublic,
      obj.nPublic === PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.nPublic
        ? "nPublic = 3"
        : `expected nPublic = 3, got ${JSON.stringify(obj.nPublic)}`
    );
  } else {
    add("n_public", true, "nPublic field absent; IC length is authoritative");
  }

  // 5. IC / gamma_abc length — exactly one IC-equivalent key must exist.
  const presentIcKeys = IC_KEYS.filter((k) => k in obj);
  if (presentIcKeys.length === 0) {
    add(
      "ic_length",
      false,
      `no IC-equivalent array found (looked for ${IC_KEYS.join(", ")})`
    );
  } else if (presentIcKeys.length > 1) {
    add(
      "ic_length",
      false,
      `ambiguous VK: multiple IC-equivalent keys present ` +
        `(${presentIcKeys.join(", ")}) — exactly one is required`
    );
  } else {
    const icKey = presentIcKeys[0];
    if (!Array.isArray(obj[icKey])) {
      add("ic_length", false, `${icKey} is not an array`);
    } else {
      const len = (obj[icKey] as unknown[]).length;
      add(
        "ic_length",
        len === PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.icLength,
        `${icKey}.length = ${len}, expected 4 (nPublic + 1 constant term)`
      );
    }
  }

  // 6. Forbidden settlement/withdraw fields anywhere in the metadata.
  try {
    assertPrivateClaimV1NoSettlementFields(obj, "vk");
    add(
      "no_settlement_fields",
      true,
      "no settlement/withdraw field in VK metadata"
    );
  } catch (e: unknown) {
    add(
      "no_settlement_fields",
      false,
      e instanceof Error ? e.message : String(e)
    );
  }

  // 7. claim_context_commitment must not surface anywhere.
  const leak = findClaimContextCommitmentLeak(obj, "vk");
  add(
    "no_claim_context_commitment",
    leak === null,
    leak === null
      ? "claim_context_commitment absent (internal/opaque, never a public input)"
      : `${leak} — claim_context_commitment is internal/opaque and must never ` +
          `appear in a verifying key or as a public input`
  );

  // 8. Declared public-input names: none is fine, one is validated, multiple
  //    declarations are ambiguous metadata and fail.
  const expectedNames = PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.publicInputNames;
  const presentNameKeys = PUBLIC_INPUT_NAME_KEYS.filter((k) => k in obj);
  if (presentNameKeys.length === 0) {
    add(
      "public_input_names",
      true,
      "no public-input-name metadata declared (snarkjs VKs carry none)"
    );
  } else if (presentNameKeys.length > 1) {
    add(
      "public_input_names",
      false,
      `ambiguous VK metadata: multiple public-input-name declarations ` +
        `(${presentNameKeys.join(", ")}) — at most one is allowed`
    );
  } else {
    const nameKey = presentNameKeys[0];
    const names = obj[nameKey];
    const exact =
      Array.isArray(names) &&
      names.length === expectedNames.length &&
      expectedNames.every((n, i) => names[i] === n);
    add(
      "public_input_names",
      exact,
      exact
        ? `${nameKey} = [claim_root, claim_nullifier, claim_intent_hash]`
        : `${nameKey} must be exactly ` +
            `["claim_root","claim_nullifier","claim_intent_hash"] (locked ` +
            `order, no extras), got ${JSON.stringify(names)}`
    );
  }

  return finish();
}

/**
 * Throw unless the VK-shaped object passes every structural readiness check.
 * Passing means the object may be submitted for HUMAN REVIEW — it does not
 * approve, promote, trust, or secure the key (see the caveat constant).
 */
export function assertPrivateClaimV1VkReadyForReview(vk: unknown): void {
  const report = validatePrivateClaimV1VkShape(vk);
  if (!report.ready) {
    throw new Error(
      `PRIVATE_CLAIM_V1 VK is NOT ready for review:\n` +
        report.failures.map((f) => `  - ${f}`).join("\n")
    );
  }
}

/**
 * Human-readable readiness summary. Always ends with the mandatory
 * structural-only caveat; never states approval or promotion.
 */
export function summarizePrivateClaimV1VkReadiness(vk: unknown): string {
  const report = validatePrivateClaimV1VkShape(vk);
  const lines: string[] = [];
  lines.push(
    report.ready
      ? "PRIVATE_CLAIM_V1 VK structural readiness: READY FOR HUMAN REVIEW"
      : "PRIVATE_CLAIM_V1 VK structural readiness: NOT READY"
  );
  for (const check of report.checks) {
    lines.push(
      `  [${check.ok ? " ok " : "FAIL"}] ${check.name} — ${check.detail}`
    );
  }
  if (!report.ready) {
    lines.push(`  failures: ${report.failures.length}`);
  }
  lines.push(`  caveat: ${report.caveat}`);
  return lines.join("\n");
}
