// Tests for lib/zk_prover/private_claim_vk_generator.ts and the committed
// Stage 5B integrated devnet-alpha representation.
//
// Transcription-shape tests ONLY. They do NOT perform cryptographic proof
// verification and do NOT assert that any VK is valid for any circuit. They
// pin the generator's gates (hash, readiness, claim-locked shape), the
// rendered module's IC mapping, and consistency between the committed
// module and the claim artifact manifest. Passing these tests does not
// approve, promote, or secure any verifying key.

import { expect } from "chai";
import * as crypto from "crypto";
import * as fs from "fs";
import {
  PRIVATE_CLAIM_V1_VK_IC_LENGTH,
  sha256HexOfVkBytes,
  assertExpectedPrivateClaimV1VkSha256,
  encodePrivateClaimV1VerificationKey,
  renderPrivateClaimV1RustVkModule,
  findForbiddenTokenInRenderedModule,
  EncodedPrivateClaimV1Vk,
} from "../lib/zk_prover/private_claim_vk_generator";
import {
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
  assertPrivateClaimV1NoSettlementFields,
} from "../lib/zk_prover/private_claim_interface";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../lib/zk_prover/public_inputs";
import { PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE } from "../lib/zk_prover/private_claim_vk_readiness";

const COMMITTED_MODULE_PATH =
  "programs/shielded_pool_anchor/src/zk_vk_private_claim_v1.rs";
const MANIFEST_PATH =
  "tests/fixtures/zk/private_claim_v1/artifact_manifest.json";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

// Minimal valid synthetic claim VK (same synthetic-point style as
// tests/zk_vk_parser_shape.ts; never a real key).
function syntheticClaimVk(overrides: Record<string, unknown> = {}): unknown {
  return {
    protocol: "groth16",
    curve: "bn128",
    nPublic: 3,
    vk_alpha_1: ["1", "2", "1"],
    vk_beta_2: [
      ["10", "20"],
      ["30", "40"],
      ["1", "0"],
    ],
    vk_gamma_2: [
      ["50", "60"],
      ["70", "80"],
      ["1", "0"],
    ],
    vk_delta_2: [
      ["90", "100"],
      ["110", "120"],
      ["1", "0"],
    ],
    IC: [
      ["1000", "1001", "1"],
      ["1002", "1003", "1"],
      ["1004", "1005", "1"],
      ["1006", "1007", "1"],
    ],
    ...overrides,
  };
}

function sha256Of(text: string): string {
  return crypto.createHash("sha256").update(Buffer.from(text)).digest("hex");
}

describe("zk_private_claim_vk_generator: hash-gated transcription gates — NOT cryptographic VK verification", function () {
  // ── Constants ──────────────────────────────────────────────────────────────

  describe("constants", function () {
    it("PRIVATE_CLAIM_V1_VK_IC_LENGTH is 4", function () {
      expect(PRIVATE_CLAIM_V1_VK_IC_LENGTH).to.equal(4);
    });

    it("IC length equals the locked public-input count + 1", function () {
      expect(PRIVATE_CLAIM_V1_VK_IC_LENGTH).to.equal(
        PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT + 1
      );
    });
  });

  // ── Hash gate ──────────────────────────────────────────────────────────────

  describe("hash gate", function () {
    const raw = Buffer.from(JSON.stringify(syntheticClaimVk()));

    it("accepts the correct sha256 and returns it lowercase", function () {
      const expected = sha256HexOfVkBytes(raw);
      expect(assertExpectedPrivateClaimV1VkSha256(raw, expected)).to.equal(
        expected
      );
      expect(expected).to.match(SHA256_HEX_RE);
    });

    it("accepts an uppercase expected hash (case-insensitive compare)", function () {
      const expected = sha256HexOfVkBytes(raw).toUpperCase();
      expect(assertExpectedPrivateClaimV1VkSha256(raw, expected)).to.equal(
        expected.toLowerCase()
      );
    });

    it("rejects a wrong source hash", function () {
      expect(() =>
        assertExpectedPrivateClaimV1VkSha256(raw, "ab".repeat(32))
      ).to.throw(/hash mismatch/);
    });

    it("rejects a malformed expected hash", function () {
      expect(() =>
        assertExpectedPrivateClaimV1VkSha256(raw, "not-a-hash")
      ).to.throw(/64 hex chars/);
    });
  });

  // ── Claim-pinned strict encoding ───────────────────────────────────────────

  describe("encodePrivateClaimV1VerificationKey", function () {
    it("accepts a minimal valid synthetic claim VK shape", function () {
      const encoded = encodePrivateClaimV1VerificationKey(syntheticClaimVk());
      expect(encoded.nrPubinputs).to.equal(4);
      expect(encoded.vkIc).to.have.length(4);
      expect(encoded.vkAlphaG1).to.have.length(64);
      expect(encoded.vkBetaG2).to.have.length(128);
      expect(encoded.vkGammeG2).to.have.length(128);
      expect(encoded.vkDeltaG2).to.have.length(128);
    });

    it("rejects a wrong protocol via the readiness gate", function () {
      expect(() =>
        encodePrivateClaimV1VerificationKey(
          syntheticClaimVk({ protocol: "plonk" })
        )
      ).to.throw(/NOT ready for review/);
    });

    it("rejects a non-BN254 curve via the readiness gate", function () {
      expect(() =>
        encodePrivateClaimV1VerificationKey(
          syntheticClaimVk({ curve: "bls12-381" })
        )
      ).to.throw(/NOT ready for review/);
    });

    it("rejects a BN254-alias curve spelling at the strict transcription layer", function () {
      // "bn254" passes the (canonicalizing) readiness gate but a real snarkjs
      // export always says "bn128" — transcription refuses anything else.
      expect(() =>
        encodePrivateClaimV1VerificationKey(
          syntheticClaimVk({ curve: "bn254" })
        )
      ).to.throw(/snarkjs export spelling "bn128"/);
    });

    it("rejects nPublic !== 3", function () {
      expect(() =>
        encodePrivateClaimV1VerificationKey(syntheticClaimVk({ nPublic: 4 }))
      ).to.throw(/NOT ready for review|nPublic/);
    });

    it("rejects a 3-entry IC (missing coefficient)", function () {
      const vk = syntheticClaimVk() as { IC: unknown[] };
      vk.IC = vk.IC.slice(0, 3);
      expect(() => encodePrivateClaimV1VerificationKey(vk)).to.throw(
        /NOT ready for review|IC/
      );
    });

    it("rejects a 5-entry IC (extra coefficient)", function () {
      const vk = syntheticClaimVk() as { IC: unknown[] };
      vk.IC = [...vk.IC, ["1008", "1009", "1"]];
      expect(() => encodePrivateClaimV1VerificationKey(vk)).to.throw(
        /NOT ready for review|IC/
      );
    });

    it("rejects claim_context_commitment surfacing in VK metadata", function () {
      expect(() =>
        encodePrivateClaimV1VerificationKey(
          syntheticClaimVk({ claim_context_commitment: "1" })
        )
      ).to.throw(/NOT ready for review/);
    });

    it("rejects settlement/withdraw fields in VK metadata", function () {
      expect(() =>
        encodePrivateClaimV1VerificationKey(
          syntheticClaimVk({ settlement_amount: "1" })
        )
      ).to.throw(/NOT ready for review/);
    });
  });

  // ── Rendered module ────────────────────────────────────────────────────────

  describe("renderPrivateClaimV1RustVkModule", function () {
    const encoded = encodePrivateClaimV1VerificationKey(syntheticClaimVk());
    const sourceHash = sha256Of("synthetic stage 4c test vk");

    it("renders exactly 4 IC entries with the locked index comments", function () {
      const rs = renderPrivateClaimV1RustVkModule(encoded, sourceHash);
      const icComments = rs.match(/\/\/ IC\[\d+\]: [^\n]+/g) ?? [];
      expect(icComments).to.deep.equal([
        "// IC[0]: constant term",
        "// IC[1]: claim_root",
        "// IC[2]: claim_nullifier",
        "// IC[3]: claim_intent_hash",
      ]);
      expect(icComments.slice(1).map((c) => c.split(": ")[1])).to.deep.equal([
        ...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
      ]);
    });

    it("renders nr_pubinputs = 4 and a 4-entry IC array type", function () {
      const rs = renderPrivateClaimV1RustVkModule(encoded, sourceHash);
      expect(rs).to.include("nr_pubinputs: 4,");
      expect(rs).to.include("static PRIVATE_CLAIM_V1_VK_IC: [[u8; 64]; 4]");
      expect(rs).to.not.include("IC[4]");
    });

    it("records the source VK sha256 in the header", function () {
      const rs = renderPrivateClaimV1RustVkModule(encoded, sourceHash);
      expect(rs).to.include(`// VK sha256: ${sourceHash}`);
    });

    it("keeps the crate's vk_gamme_g2 typo spelling", function () {
      const rs = renderPrivateClaimV1RustVkModule(encoded, sourceHash);
      expect(rs).to.include("vk_gamme_g2:");
      expect(rs).to.not.include("vk_gamma_g2:");
    });

    it("contains no forbidden public-input or settlement token", function () {
      const rs = renderPrivateClaimV1RustVkModule(encoded, sourceHash);
      expect(findForbiddenTokenInRenderedModule(rs)).to.equal(null);
    });

    it("rejects a malformed source hash", function () {
      expect(() => renderPrivateClaimV1RustVkModule(encoded, "beef")).to.throw(
        /64 lowercase hex/
      );
    });

    it("rejects an encoded VK with a truncated IC", function () {
      const bad: EncodedPrivateClaimV1Vk = {
        ...encoded,
        vkIc: encoded.vkIc.slice(0, 3),
      };
      expect(() => renderPrivateClaimV1RustVkModule(bad, sourceHash)).to.throw(
        /vkIc.length/
      );
    });

    it("rejects an encoded VK with a wrong nrPubinputs", function () {
      const bad: EncodedPrivateClaimV1Vk = { ...encoded, nrPubinputs: 5 };
      expect(() => renderPrivateClaimV1RustVkModule(bad, sourceHash)).to.throw(
        /nrPubinputs/
      );
    });
  });

  // ── Forbidden-token scanner ────────────────────────────────────────────────

  describe("findForbiddenTokenInRenderedModule", function () {
    it("returns null for clean module text", function () {
      expect(
        findForbiddenTokenInRenderedModule("// claim_root only\nlet x = 1;")
      ).to.equal(null);
    });

    it("detects settlement tokens in any case/underscore spelling", function () {
      expect(findForbiddenTokenInRenderedModule("poolPda")).to.not.equal(null);
      expect(findForbiddenTokenInRenderedModule("POOL_PDA")).to.not.equal(null);
      expect(findForbiddenTokenInRenderedModule("recipient x")).to.not.equal(
        null
      );
      expect(
        findForbiddenTokenInRenderedModule("claimContextCommitment")
      ).to.not.equal(null);
    });

    it('detects "fee" only as a whole word', function () {
      expect(findForbiddenTokenInRenderedModule("the fee value")).to.equal(
        "fee"
      );
      expect(findForbiddenTokenInRenderedModule("coffee")).to.equal(null);
    });
  });

  // ── Committed module + manifest consistency ────────────────────────────────

  describe("committed integrated representation", function () {
    const moduleText = fs.readFileSync(COMMITTED_MODULE_PATH, "utf8");
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));

    it("module header sha256 matches the manifest verification_key_hash_sha256", function () {
      const m = moduleText.match(/\/\/ VK sha256: ([0-9a-f]{64})/);
      expect(m, "module must record a VK sha256").to.not.equal(null);
      expect(m![1]).to.equal(manifest.verification_key_hash_sha256);
    });

    it("module has exactly 4 IC entries mapped to the locked order", function () {
      const icComments = moduleText.match(/\/\/ IC\[\d+\]: [^\n]+/g) ?? [];
      expect(icComments).to.deep.equal([
        "// IC[0]: constant term",
        "// IC[1]: claim_root",
        "// IC[2]: claim_nullifier",
        "// IC[3]: claim_intent_hash",
      ]);
    });

    it("module pins nr_pubinputs = 4 and contains no forbidden token", function () {
      expect(moduleText).to.include("nr_pubinputs: 4,");
      expect(moduleText).to.include(
        "static PRIVATE_CLAIM_V1_VK_IC: [[u8; 64]; 4]"
      );
      expect(findForbiddenTokenInRenderedModule(moduleText)).to.equal(null);
    });

    it("module states integrated devnet-alpha scope with the locked caveats", function () {
      expect(moduleText).to.include("devnet-alpha representation");
      expect(moduleText).to.include("INTEGRATED for devnet-alpha (Stage 5B)");
      expect(moduleText).to.include("NOT a production");
      expect(moduleText).to.include("not-audited");
      expect(moduleText).to.include("devnet-only");
    });

    it("manifest is integrated-devnet-alpha with the R1CS shape of record", function () {
      expect(manifest.status).to.equal("integrated-devnet-alpha");
      expect(manifest.audit_status).to.equal("not-audited");
      expect(manifest.deployment_scope).to.equal("devnet-only");
      expect(manifest.r1cs_shape).to.deep.equal(
        PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE
      );
    });

    it("manifest pins the locked public-input order and valid hashes", function () {
      expect(manifest.public_inputs_order).to.deep.equal([
        ...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
      ]);
      for (const field of [
        "ptau_hash_sha256",
        "circuit_source_hash_sha256",
        "r1cs_hash_sha256",
        "proving_key_hash_sha256",
        "verification_key_hash_sha256",
      ]) {
        expect(manifest[field], field).to.match(SHA256_HEX_RE);
      }
    });

    it("manifest contains no forbidden settlement/withdraw field", function () {
      expect(() =>
        assertPrivateClaimV1NoSettlementFields(manifest, "manifest")
      ).to.not.throw();
    });

    it("manifest circuit_source_hash_sha256 matches the committed circuit file", function () {
      const circuit = fs.readFileSync("circuits/PRIVATE_CLAIM_V1.circom");
      const hash = crypto.createHash("sha256").update(circuit).digest("hex");
      expect(manifest.circuit_source_hash_sha256).to.equal(hash);
    });
  });
});
