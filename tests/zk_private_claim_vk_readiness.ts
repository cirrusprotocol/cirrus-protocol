import { expect } from "chai";
import {
  PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE,
  PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE,
  PRIVATE_CLAIM_V1_VK_READINESS_CAVEAT,
  validatePrivateClaimV1VkShape,
  assertPrivateClaimV1VkReadyForReview,
  summarizePrivateClaimV1VkReadiness,
} from "../lib/zk_prover/private_claim_vk_readiness";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT } from "../lib/zk_prover/private_claim_interface";

// ── Synthetic mock VK objects only ──────────────────────────────────────────────
// These are inline, clearly-fake, structurally snarkjs-like objects. No real
// verification key, fixture file, or generated artifact is used or created.
// The point strings are meaningless placeholders, not curve points.

const FAKE_G1 = ["1", "2", "1"];
const FAKE_G2 = [
  ["1", "0"],
  ["0", "1"],
  ["1", "0"],
];

function mockVk(
  overrides: Record<string, unknown> = {},
  remove: string[] = []
): Record<string, unknown> {
  const vk: Record<string, unknown> = {
    protocol: "groth16",
    curve: "bn128",
    nPublic: 3,
    vk_alpha_1: FAKE_G1,
    vk_beta_2: FAKE_G2,
    vk_gamma_2: FAKE_G2,
    vk_delta_2: FAKE_G2,
    IC: [FAKE_G1, FAKE_G1, FAKE_G1, FAKE_G1],
    ...overrides,
  };
  for (const key of remove) delete vk[key];
  return vk;
}

function failuresOf(vk: unknown): string[] {
  return validatePrivateClaimV1VkShape(vk).failures;
}

describe("zk_private_claim_vk_readiness: PRIVATE_CLAIM_V1 Stage 4B-lite VK readiness", function () {
  this.timeout(60_000);

  // ── Expected shapes of record ───────────────────────────────────────────────

  // 1. The exported shape constants pin the Stage 2C/3A/3C baseline.
  it("expected R1CS and VK shape constants pin the locked baseline", () => {
    expect(PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE).to.deep.equal({
      public_inputs: 3,
      private_inputs: 55,
      constraints: 6744,
      wires: 6779,
      labels: 25262,
      curve: "bn-128",
    });
    expect(PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.protocol).to.equal("groth16");
    expect(PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.nPublic).to.equal(
      PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT
    );
    expect(PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.icLength).to.equal(4);
    expect(PRIVATE_CLAIM_V1_EXPECTED_VK_SHAPE.publicInputNames).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
  });

  // ── Acceptance ─────────────────────────────────────────────────────────────

  // 2. A minimal correct snarkjs-like VK shape is ready for human review.
  it("accepts a minimal correct snarkjs-like VK shape", () => {
    const report = validatePrivateClaimV1VkShape(mockVk());
    expect(report.failures).to.deep.equal([]);
    expect(report.ready).to.equal(true);
    expect(report.caveat).to.equal(PRIVATE_CLAIM_V1_VK_READINESS_CAVEAT);
    expect(() => assertPrivateClaimV1VkReadyForReview(mockVk())).to.not.throw();
  });

  // 3. BN254/bn128-compatible curve spellings are accepted.
  it("accepts bn-128 / BN254 / alt_bn128 curve spellings", () => {
    for (const curve of ["bn-128", "BN254", "alt_bn128", "bn128"]) {
      const report = validatePrivateClaimV1VkShape(mockVk({ curve }));
      expect(report.ready, `curve ${curve}`).to.equal(true);
    }
  });

  // 4. A gamma_abc_g1-style VK (arkworks-like naming) is accepted.
  it("accepts gamma_abc_g1 as the IC-equivalent key", () => {
    const vk = mockVk({ gamma_abc_g1: [FAKE_G1, FAKE_G1, FAKE_G1, FAKE_G1] }, [
      "IC",
    ]);
    expect(validatePrivateClaimV1VkShape(vk).ready).to.equal(true);
  });

  // 5. nPublic absent is tolerated: the IC length is authoritative.
  it("tolerates an absent nPublic field (IC length authoritative)", () => {
    const report = validatePrivateClaimV1VkShape(mockVk({}, ["nPublic"]));
    expect(report.ready).to.equal(true);
    const nPublicCheck = report.checks.find((c) => c.name === "n_public");
    expect(nPublicCheck?.ok).to.equal(true);
    expect(nPublicCheck?.detail).to.match(/absent/i);
  });

  // ── Structural rejections ──────────────────────────────────────────────────

  // 6. Wrong protocol is rejected.
  it("rejects a non-groth16 protocol", () => {
    expect(failuresOf(mockVk({ protocol: "plonk" }))).to.have.length(1);
    expect(failuresOf(mockVk({ protocol: "plonk" }))[0]).to.match(/protocol/i);
    expect(() =>
      assertPrivateClaimV1VkReadyForReview(mockVk({ protocol: "plonk" }))
    ).to.throw(/NOT ready for review/i);
  });

  // 7. Wrong curve is rejected.
  it("rejects a non-BN254 curve", () => {
    for (const curve of ["bls12-381", "bls12_377", "", 42]) {
      const failures = failuresOf(mockVk({ curve }));
      expect(
        failures.some((f) => f.startsWith("curve")),
        String(curve)
      ).to.equal(true);
    }
  });

  // 8. Wrong nPublic is rejected when present.
  it("rejects nPublic != 3", () => {
    for (const nPublic of [2, 4, "3", null]) {
      const failures = failuresOf(mockVk({ nPublic }));
      expect(
        failures.some((f) => f.startsWith("n_public")),
        String(nPublic)
      ).to.equal(true);
    }
  });

  // 9. Wrong or missing IC length is rejected.
  it("rejects IC length != 4, missing IC, and non-array IC", () => {
    expect(failuresOf(mockVk({ IC: [FAKE_G1, FAKE_G1, FAKE_G1] }))[0]).to.match(
      /ic_length/i
    );
    expect(
      failuresOf(
        mockVk({ IC: [FAKE_G1, FAKE_G1, FAKE_G1, FAKE_G1, FAKE_G1] })
      )[0]
    ).to.match(/ic_length/i);
    expect(failuresOf(mockVk({}, ["IC"]))[0]).to.match(
      /no IC-equivalent array/i
    );
    expect(failuresOf(mockVk({ IC: "not-an-array" }))[0]).to.match(
      /not an array/i
    );
  });

  // 10. Multiple IC-equivalent keys are ambiguous and rejected.
  it("rejects a VK with multiple IC-equivalent keys as ambiguous", () => {
    const vk = mockVk({
      gamma_abc_g1: [FAKE_G1, FAKE_G1, FAKE_G1, FAKE_G1],
    }); // both IC and gamma_abc_g1 present
    const failures = failuresOf(vk);
    expect(failures).to.have.length(1);
    expect(failures[0]).to.match(/ambiguous/i);
    expect(failures[0]).to.match(/IC, gamma_abc_g1/);
  });

  // ── claim_context_commitment leaks ─────────────────────────────────────────

  // 11. claim_context_commitment as a declared public-input name is rejected.
  it("rejects claim_context_commitment as a public input name", () => {
    const vk = mockVk({
      public_inputs_order: [
        "claim_root",
        "claim_nullifier",
        "claim_intent_hash",
        "claim_context_commitment",
      ],
    });
    const failures = failuresOf(vk);
    expect(
      failures.some((f) => f.startsWith("no_claim_context_commitment"))
    ).to.equal(true);
    expect(failures.some((f) => f.startsWith("public_input_names"))).to.equal(
      true
    );
  });

  // 12. claim_context_commitment as a metadata key is rejected, at any depth.
  it("rejects claim_context_commitment as a metadata key (top-level and nested)", () => {
    expect(
      failuresOf(mockVk({ claim_context_commitment: "0x01" }))[0]
    ).to.match(/no_claim_context_commitment/i);
    expect(
      failuresOf(mockVk({ meta: { claimContextCommitment: "0x01" } }))[0]
    ).to.match(/no_claim_context_commitment/i);
  });

  // ── Public-input-name metadata ─────────────────────────────────────────────

  // 13. A single correct name declaration is accepted; drift is rejected.
  it("validates declared public-input names against the locked order", () => {
    const good = mockVk({
      public_inputs_order: [
        "claim_root",
        "claim_nullifier",
        "claim_intent_hash",
      ],
    });
    expect(validatePrivateClaimV1VkShape(good).ready).to.equal(true);

    const reordered = mockVk({
      public_inputs_order: [
        "claim_nullifier",
        "claim_root",
        "claim_intent_hash",
      ],
    });
    expect(failuresOf(reordered)[0]).to.match(/public_input_names/i);

    const extra = mockVk({
      publicInputNames: [
        "claim_root",
        "claim_nullifier",
        "claim_intent_hash",
        "extra_signal",
      ],
    });
    expect(failuresOf(extra)[0]).to.match(/public_input_names/i);
  });

  // 14. Multiple public-input-name declarations are ambiguous and rejected.
  it("rejects multiple public-input-name declarations as ambiguous", () => {
    const vk = mockVk({
      public_inputs_order: [
        "claim_root",
        "claim_nullifier",
        "claim_intent_hash",
      ],
      publicInputNames: ["claim_root", "claim_nullifier", "claim_intent_hash"],
    });
    const failures = failuresOf(vk);
    expect(failures).to.have.length(1);
    expect(failures[0]).to.match(/ambiguous/i);
    expect(failures[0]).to.match(/public_inputs_order, publicInputNames/);
  });

  // ── Forbidden settlement/withdraw metadata ─────────────────────────────────

  // 15. snake_case settlement/withdraw metadata keys are rejected.
  it("rejects snake_case settlement/withdraw metadata fields", () => {
    for (const key of [
      "pool_pda",
      "recipient",
      "relayer",
      "fee",
      "settlement",
      "settlement_amount",
      "amount",
      "pool_mutation",
      "withdraw",
      "withdraw_sol",
    ]) {
      const failures = failuresOf(mockVk({ [key]: "1" }));
      expect(
        failures.some((f) => f.startsWith("no_settlement_fields")),
        key
      ).to.equal(true);
    }
  });

  // 16. camelCase variants are rejected, including nested placements.
  it("rejects camelCase settlement/withdraw metadata variants", () => {
    for (const key of [
      "poolPda",
      "poolPdaLo",
      "settlementAmount",
      "poolMutation",
      "withdrawSol",
      "recipientLo",
      "relayerHi",
    ]) {
      const topLevel = failuresOf(mockVk({ [key]: "1" }));
      expect(
        topLevel.some((f) => f.startsWith("no_settlement_fields")),
        `top-level ${key}`
      ).to.equal(true);
      const nested = failuresOf(mockVk({ meta: { inner: { [key]: "1" } } }));
      expect(
        nested.some((f) => f.startsWith("no_settlement_fields")),
        `nested ${key}`
      ).to.equal(true);
    }
  });

  // ── Malformed inputs ───────────────────────────────────────────────────────

  // 17. null / array / scalar inputs report as not ready without throwing.
  it("reports malformed inputs (null, array, string, number) as not ready", () => {
    for (const bad of [null, [], "vk", 42, undefined]) {
      const report = validatePrivateClaimV1VkShape(bad);
      expect(report.ready, String(bad)).to.equal(false);
      expect(report.failures[0], String(bad)).to.match(/object_shape/i);
      expect(
        () => assertPrivateClaimV1VkReadyForReview(bad),
        String(bad)
      ).to.throw(/NOT ready for review/i);
    }
  });

  // ── Summary and caveat discipline ──────────────────────────────────────────

  // 18. The summary reports readiness for HUMAN REVIEW only, with the caveat.
  it("summary reports human-review readiness and always carries the caveat", () => {
    const good = summarizePrivateClaimV1VkReadiness(mockVk());
    expect(good).to.include("READY FOR HUMAN REVIEW");
    expect(good).to.include("Structural readiness only");
    expect(good).to.include("Human review and explicit per-artifact approval");

    const bad = summarizePrivateClaimV1VkReadiness(mockVk({ nPublic: 4 }));
    expect(bad).to.include("NOT READY");
    expect(bad).to.include("Structural readiness only");
    // The caveat must never promise security or promotion.
    expect(PRIVATE_CLAIM_V1_VK_READINESS_CAVEAT).to.match(
      /does not make this verifying key secure/i
    );
  });
});
