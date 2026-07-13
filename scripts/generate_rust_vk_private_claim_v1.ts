#!/usr/bin/env ts-node
// Generates programs/shielded_pool_anchor/src/zk_vk_private_claim_v1.rs from a
// snarkjs verification_key.json that lives outside the repository.
//
// Usage:
//   npx ts-node --project tsconfig.json scripts/generate_rust_vk_private_claim_v1.ts \
//     <vk-path> <expected-sha256> <output-rs-path>
//
// The script:
//   1. Reads and SHA-256-hashes the input VK JSON file.
//   2. Fails hard if the hash does not match <expected-sha256>.
//   3. Requires the parsed VK to pass the REAL Stage 4B-lite readiness helper
//      (assertPrivateClaimV1VkReadyForReview) before transcription.
//   4. Enforces the PRIVATE_CLAIM_V1 locked shape (groth16 / bn128 /
//      nPublic = 3 / IC.length = 4) and encodes points with the shared
//      vk_parser.ts byte discipline.
//   5. Writes a self-contained candidate .rs constants module — nothing else.
//
// The raw verification_key.json is never copied into the repository. Since
// Stage 5B the emitted module is consumed by
// zk_verifier::verify_private_claim_v1_proof (devnet-alpha only); the source
// ceremony remains a dev rehearsal — not a promotion and not a production
// trusted setup.
//
// PRIVATE_CLAIM_V1 only. The WITHDRAW_SOL_V1 generator
// (scripts/generate_rust_vk.ts) is frozen and is not reused or modified.

import * as fs from "fs";
import * as path from "path";
import {
  assertExpectedPrivateClaimV1VkSha256,
  encodePrivateClaimV1VerificationKey,
  renderPrivateClaimV1RustVkModule,
} from "../lib/zk_prover/private_claim_vk_generator";

// ── CLI args ──────────────────────────────────────────────────────────────────

const [, , vkPath, expectedSha256, outputPath] = process.argv;

if (!vkPath || !expectedSha256 || !outputPath) {
  process.stderr.write(
    "Usage: generate_rust_vk_private_claim_v1.ts <vk-path> <expected-sha256> <output-rs-path>\n"
  );
  process.exit(1);
}

// ── Read + hash gate ──────────────────────────────────────────────────────────

let vkRaw: Buffer;
try {
  vkRaw = fs.readFileSync(vkPath);
} catch (e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`ERROR: cannot read VK file ${vkPath}: ${msg}\n`);
  process.exit(1);
}

let actualSha256: string;
try {
  actualSha256 = assertExpectedPrivateClaimV1VkSha256(vkRaw, expectedSha256);
} catch (e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}

process.stdout.write(`VK_HASH_MATCH: ${actualSha256}\n`);

// ── Parse, gate, encode, render ───────────────────────────────────────────────

let rs: string;
try {
  const parsed: unknown = JSON.parse(vkRaw.toString("utf8"));
  const encoded = encodePrivateClaimV1VerificationKey(parsed);
  rs = renderPrivateClaimV1RustVkModule(encoded, actualSha256);
  process.stdout.write(
    `SHAPE: nr_pubinputs=${encoded.nrPubinputs} vk_ic.length=${encoded.vkIc.length} ` +
      `alpha_g1.len=${encoded.vkAlphaG1.length} beta_g2.len=${encoded.vkBetaG2.length} ` +
      `gamme_g2.len=${encoded.vkGammeG2.length} delta_g2.len=${encoded.vkDeltaG2.length}\n`
  );
} catch (e: unknown) {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`ERROR: ${msg}\n`);
  process.exit(1);
}

// ── Write output ──────────────────────────────────────────────────────────────

const outputDir = path.dirname(outputPath);
if (!fs.existsSync(outputDir)) {
  process.stderr.write(
    `ERROR: output directory does not exist: ${outputDir}\n`
  );
  process.exit(1);
}

fs.writeFileSync(outputPath, rs, "utf8");
process.stdout.write(`WRITTEN: ${outputPath} (${rs.length} bytes)\n`);
process.stdout.write(
  "NOTE: devnet-alpha module (Stage 5B integrated) — dev-rehearsal ceremony; " +
    "not a production trusted setup; not promotable to mainnet.\n"
);
