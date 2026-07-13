#!/usr/bin/env ts-node
// PRIVATE_CLAIM_V1 Stage 5C — end-to-end claim rehearsal from retained
// external artifacts.
//
// Generates a FRESH Groth16 proof using the Stage 5B dev-rehearsal proving
// artifacts retained OUTSIDE the repository (final zkey + witness-generation
// wasm under an operator-local directory,
// <retained-private-claim-v1-artifact-dir>, whose final path segment is the VK
// sha256; the segments are joined at runtime and the combined path never
// appears as a source literal), verifies it against the committed Stage 5B
// verifying key,
// then drives a real `private_claim` transaction against a locally spawned
// solana-test-validator loaded with the prebuilt program artifact. No proof
// or public-input constants are embedded anywhere; everything is derived per
// run from fresh synthetic dev-only inputs.
//
// The rehearsal proves, per run:
//   1. the retained external artifacts are sufficient to generate a proof;
//   2. the generated proof verifies against the committed Stage 5B VK
//      (the VK exported from the retained zkey must hash to the committed
//      VK sha256 before any transaction is sent);
//   3. a real `private_claim` instruction succeeds;
//   4. the nullifier marker is consumed only after verifier success;
//   5. replay fails with NullifierAlreadyUsed;
//   6. tampered proof / public-input / context cases fail without consuming
//      a nullifier;
//   7. a claim still moves nothing: no pool debit/credit, no transfer, no
//      note-tree mutation, no event.
//
// SECURITY NOTES:
//   - All inputs are synthetic dev-only values generated fresh per run. The
//     note secret, claim blinding, and context preimages are random Fr
//     elements that exist only in process memory and in the scratch
//     input.json (0600, deleted at the end). They are never logged.
//   - The scratch directory is created outside the repo with mkdtemp and is
//     deleted (and verified absent) before the script exits.
//   - Nothing is written into the repository. A post-run scan fails the
//     rehearsal if any proving/proof artifact appears under a repo path.
//   - A valid proof is not privacy, claim truth, entitlement, identity
//     correctness, or safe metadata. The retained artifacts come from a
//     single-machine dev rehearsal — not a production trusted setup.
//     Devnet-alpha only.
//
// Usage:
//   npx ts-node --project tsconfig.json \
//     scripts/ops/private_claim_v1_stage5c_rehearsal.ts
//   Optional flags:
//     --artifacts-dir <path>  retained artifact dir (default: derived at
//                             runtime from the manifest VK hash under an
//                             operator-local data directory)
//     --so <path>             program artifact (default:
//                             target/deploy/shielded_pool_anchor.so)
//     --rpc-port <port>       local validator RPC port (default 8999)
//     --faucet-port <port>    local validator faucet port (default 9911)
//     --keep-scratch          keep the scratch dir for debugging (it still
//                             contains witness/proof material — delete it
//                             yourself afterwards)

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn, spawnSync, ChildProcess } from "child_process";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

import { initPoseidon } from "../../lib/zk_indexer/poseidon";
import {
  TREE_DEPTH,
  BN254_FR_MODULUS_HEX,
} from "../../lib/zk_indexer/constants";
import { IncrementalMerkleTree } from "../../lib/zk_indexer/incremental_tree";
import { computeNoteCommitment } from "../../lib/zk_prover/witness";
import { buildPrivateClaimV1CircomInput } from "../../lib/zk_prover/private_claim_input";
import {
  assertPrivateClaimV1NoSettlementFields,
  normalizePrivateClaimV1PublicJson,
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
} from "../../lib/zk_prover/private_claim_interface";
import { encodeSnarkjsGroth16Proof } from "../../lib/zk_prover/proof_encoder";
import type { ZkProofJson } from "../../lib/zk_prover/fixture";

const BN254_FR_MODULUS = BigInt("0x" + BN254_FR_MODULUS_HEX);

// ── Repo paths ─────────────────────────────────────────────────────────────────

const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const IDL_PATH = path.join(PROJECT_ROOT, "idl", "shielded_pool_anchor.json");
const MANIFEST_PATH = path.join(
  PROJECT_ROOT,
  "tests",
  "fixtures",
  "zk",
  "private_claim_v1",
  "artifact_manifest.json"
);
const RUST_VK_MODULE_PATH = path.join(
  PROJECT_ROOT,
  "programs",
  "shielded_pool_anchor",
  "src",
  "zk_vk_private_claim_v1.rs"
);
const DEFAULT_SO_PATH = path.join(
  PROJECT_ROOT,
  "target",
  "deploy",
  "shielded_pool_anchor.so"
);

// Pinned to the retained metadata.json tool_versions (Stage 5B).
const SNARKJS_VERSION = "0.7.6";

// Synthetic dev-only action parameters (mirrors the Stage 5B test context).
const CHAIN_ID = 1n;
const CLAIM_EXPIRY_SLOT = 500_000n;
const CLAIM_CIRCUIT_VERSION_ARG = 1n;
const NOTE_DENOMINATION = 1_000_000_000n;

const RETAINED_FILES = [
  "claim_final.zkey",
  "PRIVATE_CLAIM_V1_js/PRIVATE_CLAIM_V1.wasm",
  "PRIVATE_CLAIM_V1_js/generate_witness.js",
  "PRIVATE_CLAIM_V1_js/witness_calculator.js",
  "metadata.json",
];

// ── Small helpers ──────────────────────────────────────────────────────────────

function log(msg: string): void {
  console.log(msg);
}

function fail(msg: string): never {
  throw new Error(msg);
}

function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

function run(
  cmd: string,
  args: string[],
  options: { cwd?: string; allowFailure?: boolean } = {}
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd ?? PROJECT_ROOT,
    encoding: "utf-8",
    stdio: "pipe",
  });
  if (result.error) {
    fail(`${cmd}: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    fail(
      `${cmd} ${args.join(" ")} exited with status ${result.status}\n` +
        `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    );
  }
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Fresh random canonical Fr element (31 random bytes < 2^248 < p). */
function randomFr(): bigint {
  return BigInt("0x" + crypto.randomBytes(31).toString("hex"));
}

function hex32(v: bigint): string {
  return v.toString(16).padStart(64, "0");
}

function hexToBytes32(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) fail(`hexToBytes32: bad hex ${hex}`);
  return Buffer.from(hex, "hex");
}

/**
 * Flip the low bit of a canonical Fr value, keeping the result canonical
 * (falls back to the next bit in the astronomically unlikely edge case).
 */
function flipCanonicalFr(beHex: string): string {
  const v = BigInt("0x" + beHex);
  for (const mask of [1n, 2n, 4n]) {
    const flipped = v ^ mask;
    if (flipped < BN254_FR_MODULUS) return hex32(flipped);
  }
  return fail("flipCanonicalFr: could not produce a canonical variant");
}

function u64Le(v: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    fail(
      `Assertion failed [${label}]:\n  expected: ${String(
        expected
      )}\n  actual:   ${String(actual)}`
    );
  }
}

// ── IDL loading ────────────────────────────────────────────────────────────────

interface IdlInstruction {
  name: string;
  discriminator: number[];
}

interface Idl {
  address: string;
  instructions: IdlInstruction[];
}

function loadIdl(): Idl {
  return JSON.parse(fs.readFileSync(IDL_PATH, "utf8")) as Idl;
}

function discriminator(idl: Idl, name: string): Buffer {
  const ix = idl.instructions.find((i) => i.name === name);
  if (!ix) fail(`IDL: instruction ${name} not found`);
  return Buffer.from(ix.discriminator);
}

// ── Retained artifact verification ─────────────────────────────────────────────

interface RetainedMetadata {
  circuit: string;
  proving_key_hash_sha256: string;
  wasm_hash_sha256: string;
  verification_key_hash_sha256: string;
}

interface Manifest {
  circuit: string;
  status: string;
  proving_key_hash_sha256: string;
  verification_key_hash_sha256: string;
  public_inputs_order: string[];
}

function verifyRetainedArtifacts(artifactsDir: string): {
  zkeyPath: string;
  wasmPath: string;
  generateWitnessPath: string;
  vkHash: string;
} {
  const manifest = JSON.parse(
    fs.readFileSync(MANIFEST_PATH, "utf8")
  ) as Manifest;
  assertEqual(manifest.circuit, "PRIVATE_CLAIM_V1", "manifest.circuit");
  assertEqual(manifest.status, "integrated-devnet-alpha", "manifest.status");
  assertEqual(
    JSON.stringify(manifest.public_inputs_order),
    JSON.stringify(["claim_root", "claim_nullifier", "claim_intent_hash"]),
    "manifest.public_inputs_order"
  );

  // The committed Rust VK module header must pin the same VK sha256.
  const rustModule = fs.readFileSync(RUST_VK_MODULE_PATH, "utf8");
  const headerMatch = rustModule.match(/VK sha256: ([0-9a-f]{64})/);
  if (!headerMatch) fail("zk_vk_private_claim_v1.rs: VK sha256 header missing");
  assertEqual(
    headerMatch[1],
    manifest.verification_key_hash_sha256,
    "manifest VK hash == Rust module header VK hash"
  );

  for (const rel of RETAINED_FILES) {
    const p = path.join(artifactsDir, rel);
    if (!fs.existsSync(p)) fail(`retained artifact missing: ${p}`);
  }
  const metadata = JSON.parse(
    fs.readFileSync(path.join(artifactsDir, "metadata.json"), "utf8")
  ) as RetainedMetadata;
  assertEqual(metadata.circuit, "PRIVATE_CLAIM_V1", "metadata.circuit");
  assertEqual(
    metadata.verification_key_hash_sha256,
    manifest.verification_key_hash_sha256,
    "metadata VK hash == manifest VK hash"
  );

  const zkeyPath = path.join(artifactsDir, "claim_final.zkey");
  const wasmPath = path.join(
    artifactsDir,
    "PRIVATE_CLAIM_V1_js",
    "PRIVATE_CLAIM_V1.wasm"
  );
  const generateWitnessPath = path.join(
    artifactsDir,
    "PRIVATE_CLAIM_V1_js",
    "generate_witness.js"
  );

  assertEqual(
    sha256File(zkeyPath),
    metadata.proving_key_hash_sha256,
    "claim_final.zkey sha256 == metadata proving_key_hash_sha256"
  );
  assertEqual(
    sha256File(zkeyPath),
    manifest.proving_key_hash_sha256,
    "claim_final.zkey sha256 == manifest proving_key_hash_sha256"
  );
  assertEqual(
    sha256File(wasmPath),
    metadata.wasm_hash_sha256,
    "PRIVATE_CLAIM_V1.wasm sha256 == metadata wasm_hash_sha256"
  );

  return {
    zkeyPath,
    wasmPath,
    generateWitnessPath,
    vkHash: manifest.verification_key_hash_sha256,
  };
}

// ── Local validator ────────────────────────────────────────────────────────────

async function startLocalValidator(args: {
  ledgerDir: string;
  rpcPort: number;
  faucetPort: number;
  programId: string;
  soPath: string;
}): Promise<{ child: ChildProcess; connection: Connection }> {
  const child = spawn(
    "solana-test-validator",
    [
      "--reset",
      "--quiet",
      "--ledger",
      args.ledgerDir,
      "--bind-address",
      "127.0.0.1",
      "--rpc-port",
      String(args.rpcPort),
      "--faucet-port",
      String(args.faucetPort),
      "--bpf-program",
      args.programId,
      args.soPath,
    ],
    { stdio: "ignore" }
  );

  const url = `http://127.0.0.1:${args.rpcPort}`;
  const connection = new Connection(url, "confirmed");
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) {
      fail(`solana-test-validator exited early with code ${child.exitCode}`);
    }
    try {
      await connection.getVersion();
      break;
    } catch {
      if (Date.now() > deadline) {
        child.kill("SIGKILL");
        fail("solana-test-validator did not become healthy within 90s");
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  // Let the validator advance past slot 1 so the ClaimExpired case is valid.
  for (;;) {
    const slot = await connection.getSlot("confirmed");
    if (slot > 2) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  return { child, connection };
}

async function airdrop(
  connection: Connection,
  to: PublicKey,
  lamports: number
): Promise<void> {
  const sig = await connection.requestAirdrop(to, lamports);
  const bh = await connection.getLatestBlockhash();
  await connection.confirmTransaction({ signature: sig, ...bh }, "confirmed");
}

interface TxResult {
  signature: string;
  err: unknown;
  logs: string[];
  computeUnitsConsumed?: number;
}

/**
 * Sign and send a transaction with skipPreflight so failure paths execute
 * ON-CHAIN (exercising real rollback), then fetch its confirmed metadata.
 */
async function sendAndFetch(
  connection: Connection,
  ixs: TransactionInstruction[],
  payer: Keypair
): Promise<TxResult> {
  const bh = await connection.getLatestBlockhash();
  const tx = new Transaction({
    feePayer: payer.publicKey,
    blockhash: bh.blockhash,
    lastValidBlockHeight: bh.lastValidBlockHeight,
  }).add(...ixs);
  tx.sign(payer);
  const signature = await connection.sendRawTransaction(tx.serialize(), {
    skipPreflight: true,
  });
  await connection.confirmTransaction({ signature, ...bh }, "confirmed");
  const fetched = await connection.getTransaction(signature, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 0,
  });
  if (!fetched || !fetched.meta) fail(`transaction ${signature} not found`);
  return {
    signature,
    err: fetched.meta.err,
    logs: fetched.meta.logMessages ?? [],
    computeUnitsConsumed: fetched.meta.computeUnitsConsumed,
  };
}

function assertTxSucceeded(res: TxResult, label: string): void {
  if (res.err !== null) {
    fail(
      `${label}: expected success, got err ${JSON.stringify(
        res.err
      )}\nlogs:\n${res.logs.join("\n")}`
    );
  }
}

function assertTxFailsWith(
  res: TxResult,
  errorCode: string,
  label: string
): void {
  if (res.err === null) {
    fail(`${label}: expected ${errorCode}, but the transaction succeeded`);
  }
  const needle = `Error Code: ${errorCode}`;
  if (!res.logs.some((l) => l.includes(needle))) {
    fail(`${label}: expected "${needle}" in logs:\n${res.logs.join("\n")}`);
  }
}

// ── private_claim instruction assembly ─────────────────────────────────────────

interface ClaimArgs {
  proofA: Buffer;
  proofB: Buffer;
  proofC: Buffer;
  claimRoot: Buffer;
  claimNullifier: Buffer;
  claimIntentHash: Buffer;
  claimContextCommitment: Buffer;
  expirySlot: bigint;
  circuitVersion: bigint;
}

function buildPrivateClaimInstruction(args: {
  idl: Idl;
  programId: PublicKey;
  configPda: PublicKey;
  submitter: PublicKey;
  claim: ClaimArgs;
}): { instruction: TransactionInstruction; markerPda: PublicKey } {
  const c = args.claim;
  // Borsh layout (locked Stage 4A/5A boundary — see the IDL snapshot):
  //   8 disc | 64 proof_a | 128 proof_b | 64 proof_c | 32 claim_root |
  //   32 claim_nullifier | 32 claim_intent_hash |
  //   32 claim_context_commitment | 8 expiry_slot | 8 circuit_version
  const data = Buffer.concat([
    discriminator(args.idl, "private_claim"),
    c.proofA,
    c.proofB,
    c.proofC,
    c.claimRoot,
    c.claimNullifier,
    c.claimIntentHash,
    c.claimContextCommitment,
    u64Le(c.expirySlot),
    u64Le(c.circuitVersion),
  ]);
  if (data.length !== 8 + 64 + 128 + 64 + 32 * 4 + 16) {
    fail(`private_claim data length ${data.length} unexpected`);
  }
  const [markerPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("nullifier"), c.claimNullifier],
    args.programId
  );
  const instruction = new TransactionInstruction({
    programId: args.programId,
    keys: [
      { pubkey: args.submitter, isSigner: true, isWritable: true },
      { pubkey: args.configPda, isSigner: false, isWritable: false },
      { pubkey: markerPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { instruction, markerPda };
}

// ── Repo artifact scan ─────────────────────────────────────────────────────────

/**
 * Fail if any proving/proof/witness artifact exists under a repo path.
 * Excludes node_modules, target, .git, and the pre-existing gitignored local
 * dirs (test-ledger, .anchor, .venv). Exact-name patterns are used for the
 * json families so the committed WITHDRAW_SOL_V1 public_test_vector.json
 * fixture (allowed, unmodified) does not match.
 */
function assertNoRepoArtifacts(): void {
  const result = spawnSync(
    "find",
    [
      ".",
      "(",
      ...[
        "*.ptau",
        "*.zkey",
        "*.r1cs",
        "*.wasm",
        "*.sym",
        "*.wtns",
        "proof.json",
        "public.json",
        "input.json",
        "witness.json",
        "verification_key.json",
      ].flatMap((n, i) => (i === 0 ? ["-name", n] : ["-o", "-name", n])),
      ")",
      "-not",
      "-path",
      "./node_modules/*",
      "-not",
      "-path",
      "./target/*",
      "-not",
      "-path",
      "./.git/*",
      "-not",
      "-path",
      "./test-ledger/*",
      "-not",
      "-path",
      "./.anchor/*",
      "-not",
      "-path",
      "./.venv/*",
      "-print",
    ],
    { cwd: PROJECT_ROOT, encoding: "utf-8", stdio: "pipe" }
  );
  const found = (result.stdout ?? "").trim();
  if (found.length > 0) {
    fail(`generated artifacts found in repo:\n${found}`);
  }
}

// ── Main ───────────────────────────────────────────────────────────────────────

interface AccountSnapshot {
  lamports: number;
  dataB64: string;
}

async function snapshotAccount(
  connection: Connection,
  address: PublicKey,
  label: string
): Promise<AccountSnapshot> {
  const info = await connection.getAccountInfo(address, "confirmed");
  if (!info) fail(`${label}: account not found for snapshot`);
  return {
    lamports: info.lamports,
    dataB64: Buffer.from(info.data).toString("base64"),
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const keepScratch = argv.includes("--keep-scratch");
  const rpcPort = Number(flag("--rpc-port") ?? "8999");
  const faucetPort = Number(flag("--faucet-port") ?? "9911");
  const soPath = flag("--so") ?? DEFAULT_SO_PATH;

  log("=== PRIVATE_CLAIM_V1 Stage 5C end-to-end claim rehearsal ===");
  log("");

  // ── [1] Retained artifact verification (fail-closed) ────────────────────────
  const manifest = JSON.parse(
    fs.readFileSync(MANIFEST_PATH, "utf8")
  ) as Manifest;
  const artifactsDir =
    flag("--artifacts-dir") ??
    path.join(
      os.homedir(),
      ".local",
      "share",
      "cirrus",
      "zk_artifacts",
      "private_claim_v1",
      "devnet-alpha",
      manifest.verification_key_hash_sha256
    );
  log(`[1/10] Verifying retained artifacts: ${artifactsDir}`);
  const retained = verifyRetainedArtifacts(artifactsDir);
  const retainedHashesBefore = RETAINED_FILES.map((rel) =>
    sha256File(path.join(artifactsDir, rel))
  );
  log(`    zkey / wasm / VK hashes match manifest, metadata, Rust header`);

  if (!fs.existsSync(soPath)) {
    fail(`program artifact not found: ${soPath} — run \`anchor build\` first`);
  }

  // ── [2] Scratch dir + snarkjs toolchain (outside the repo) ──────────────────
  const scratch = fs.mkdtempSync(
    path.join(os.tmpdir(), "private_claim_v1_stage5c-")
  );
  fs.chmodSync(scratch, 0o700);
  log(`[2/10] Scratch dir: ${scratch}`);

  const toolchain = path.join(scratch, "toolchain");
  fs.mkdirSync(toolchain);
  run("npm", ["init", "-y"], { cwd: toolchain });
  run(
    "npm",
    [
      "install",
      "--no-save",
      "--no-audit",
      "--no-fund",
      "--loglevel=error",
      `snarkjs@${SNARKJS_VERSION}`,
    ],
    { cwd: toolchain }
  );
  const snarkjsCli = path.join(
    toolchain,
    "node_modules",
    "snarkjs",
    "build",
    "cli.cjs"
  );
  if (!fs.existsSync(snarkjsCli)) fail("snarkjs cli not found after install");
  log(`    snarkjs@${SNARKJS_VERSION} installed under scratch`);

  let validator: ChildProcess | undefined;
  try {
    // ── [3] VK export from the retained zkey must equal the committed VK ──────
    log("[3/10] Exporting VK from retained zkey and hash-gating it");
    const vkJsonPath = path.join(scratch, "verification_key.json");
    run("node", [
      snarkjsCli,
      "zkey",
      "export",
      "verificationkey",
      retained.zkeyPath,
      vkJsonPath,
    ]);
    fs.chmodSync(vkJsonPath, 0o600);
    assertEqual(
      sha256File(vkJsonPath),
      retained.vkHash,
      "exported VK sha256 == committed Stage 5B VK sha256"
    );
    log(`    VK sha256 ${retained.vkHash} ✓ (matches committed constants)`);

    // ── [4] Fresh synthetic input via the existing builder ────────────────────
    log("[4/10] Building fresh synthetic dev-only input (secrets stay local)");
    await initPoseidon();

    const idl = loadIdl();
    const programId = new PublicKey(idl.address);
    const [configPda] = PublicKey.findProgramAddressSync(
      [Buffer.from("verifier_config")],
      programId
    );
    const [poolStatePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("pool_state")],
      programId
    );
    const [noteTreePda] = PublicKey.findProgramAddressSync(
      [Buffer.from("note_tree")],
      programId
    );

    const admin = Keypair.generate();
    const submitter = Keypair.generate();
    const wrongSubmitter = Keypair.generate();

    // Fresh synthetic note + context material, generated per run, never
    // logged, never persisted outside the scratch input.json.
    const noteSecret = randomFr();
    const context = {
      claimDomainCommitment: randomFr(),
      verifierContextCommitment: randomFr(),
      requestMetadataCommitment: randomFr(),
      claimBlinding: randomFr(),
    };

    const tree = new IncrementalMerkleTree(TREE_DEPTH);
    tree.append(computeNoteCommitment(noteSecret, NOTE_DENOMINATION));
    const membershipProof = tree.getProofByLeafIndex(0);

    const build = buildPrivateClaimV1CircomInput({
      note: { secret: noteSecret, denomination: NOTE_DENOMINATION },
      membership: {
        rootBeHex: membershipProof.root_be_hex,
        pathElementsBeHex: membershipProof.path_elements_be_hex,
        pathIndices: membershipProof.path_indices,
      },
      accounts: {
        programId: programId.toBase58(),
        configPda: configPda.toBase58(),
        submitter: submitter.publicKey.toBase58(),
      },
      context,
      params: {
        chainId: CHAIN_ID,
        expirySlot: CLAIM_EXPIRY_SLOT,
        circuitVersion: CLAIM_CIRCUIT_VERSION_ARG,
      },
    });

    const inputJsonPath = path.join(scratch, "input.json");
    fs.writeFileSync(inputJsonPath, JSON.stringify(build.input), {
      mode: 0o600,
    });

    const claimRootHex = membershipProof.root_be_hex;
    const claimNullifierHex = hex32(BigInt(build.input.claim_nullifier));
    const claimIntentHashHex = build.internal.claim_intent_hash_be_hex;
    const claimContextCommitmentHex =
      build.internal.claim_context_commitment_be_hex;
    log(`    claim_root:        ${claimRootHex}`);
    log(`    claim_nullifier:   ${claimNullifierHex}`);
    log(`    claim_intent_hash: ${claimIntentHashHex}`);

    // ── [5] Witness + proof from the RETAINED external artifacts ──────────────
    log("[5/10] Generating witness and proof from retained artifacts");
    const witnessPath = path.join(scratch, "witness.wtns");
    const proofJsonPath = path.join(scratch, "proof.json");
    const publicJsonPath = path.join(scratch, "public.json");
    run("node", [
      retained.generateWitnessPath,
      retained.wasmPath,
      inputJsonPath,
      witnessPath,
    ]);
    fs.chmodSync(witnessPath, 0o600);
    run("node", [
      snarkjsCli,
      "groth16",
      "prove",
      retained.zkeyPath,
      witnessPath,
      proofJsonPath,
      publicJsonPath,
    ]);
    fs.chmodSync(proofJsonPath, 0o600);
    fs.chmodSync(publicJsonPath, 0o600);
    log("    witness + proof generated");

    // ── [6] Local snarkjs verify (positive + tampered negative) ───────────────
    log("[6/10] Verifying proof locally against the exported VK");
    run("node", [
      snarkjsCli,
      "groth16",
      "verify",
      vkJsonPath,
      publicJsonPath,
      proofJsonPath,
    ]);
    const publicSignals = JSON.parse(
      fs.readFileSync(publicJsonPath, "utf8")
    ) as string[];
    const tamperedSignals = [...publicSignals];
    tamperedSignals[2] = (
      (BigInt(tamperedSignals[2]) + 1n) %
      BN254_FR_MODULUS
    ).toString();
    const tamperedPublicPath = path.join(scratch, "public_tampered.json");
    fs.writeFileSync(tamperedPublicPath, JSON.stringify(tamperedSignals), {
      mode: 0o600,
    });
    const tamperedVerify = run(
      "node",
      [
        snarkjsCli,
        "groth16",
        "verify",
        vkJsonPath,
        tamperedPublicPath,
        proofJsonPath,
      ],
      { allowFailure: true }
    );
    if (tamperedVerify.status === 0) {
      fail("tampered public signal unexpectedly verified");
    }
    log("    snarkjs verify OK; tampered public signal rejected");

    // ── [7] Public-input binding assertions ───────────────────────────────────
    log("[7/10] Asserting the locked public-input binding");
    assertEqual(
      publicSignals.length,
      PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
      "public.json length == 3 (no public[3])"
    );
    assertEqual(
      JSON.stringify(publicSignals),
      JSON.stringify(build.publicSignals),
      "snarkjs public signals == builder public signals"
    );
    const normalized = normalizePrivateClaimV1PublicJson(publicSignals);
    assertEqual(
      normalized.claim_root_be_hex,
      claimRootHex,
      "public[0] == claim_root"
    );
    assertEqual(
      normalized.claim_nullifier_be_hex,
      claimNullifierHex,
      "public[1] == claim_nullifier"
    );
    assertEqual(
      normalized.claim_intent_hash_be_hex,
      claimIntentHashHex,
      "public[2] == claim_intent_hash"
    );
    if (
      publicSignals.includes(
        BigInt("0x" + claimContextCommitmentHex).toString()
      )
    ) {
      fail("claim_context_commitment must NOT be a Groth16 public input");
    }
    if (publicSignals.includes(CHAIN_ID.toString())) {
      fail("chain_id must NOT be a Groth16 public input");
    }
    log("    order [claim_root, claim_nullifier, claim_intent_hash] ✓");
    log("    claim_context_commitment / chain_id not public ✓");

    // ── [8] Encode + assemble the instruction args ─────────────────────────────
    const proofJson = JSON.parse(
      fs.readFileSync(proofJsonPath, "utf8")
    ) as ZkProofJson;
    const encoded = encodeSnarkjsGroth16Proof(proofJson);
    const baseClaim: ClaimArgs = {
      proofA: Buffer.from(encoded.proofA),
      proofB: Buffer.from(encoded.proofB),
      proofC: Buffer.from(encoded.proofC),
      claimRoot: hexToBytes32(claimRootHex),
      claimNullifier: hexToBytes32(claimNullifierHex),
      claimIntentHash: hexToBytes32(claimIntentHashHex),
      claimContextCommitment: hexToBytes32(claimContextCommitmentHex),
      expirySlot: CLAIM_EXPIRY_SLOT,
      circuitVersion: CLAIM_CIRCUIT_VERSION_ARG,
    };
    // No settlement surface anywhere in what we are about to submit.
    assertPrivateClaimV1NoSettlementFields(
      {
        claim_root: claimRootHex,
        claim_nullifier: claimNullifierHex,
        claim_intent_hash: claimIntentHashHex,
        claim_context_commitment: claimContextCommitmentHex,
        expiry_slot: CLAIM_EXPIRY_SLOT.toString(),
        circuit_version: CLAIM_CIRCUIT_VERSION_ARG.toString(),
      },
      "instructionArgs"
    );

    // ── [9] Local validator rehearsal ──────────────────────────────────────────
    log("[8/10] Starting local validator and configuring the program");
    const ledgerDir = path.join(scratch, "ledger");
    const started = await startLocalValidator({
      ledgerDir,
      rpcPort,
      faucetPort,
      programId: programId.toBase58(),
      soPath,
    });
    validator = started.child;
    const connection = started.connection;

    await airdrop(connection, admin.publicKey, 100_000_000_000);
    await airdrop(connection, submitter.publicKey, 100_000_000_000);
    await airdrop(connection, wrongSubmitter.publicKey, 100_000_000_000);

    // initialize_pool
    assertTxSucceeded(
      await sendAndFetch(
        connection,
        [
          new TransactionInstruction({
            programId,
            keys: [
              { pubkey: admin.publicKey, isSigner: true, isWritable: true },
              { pubkey: poolStatePda, isSigner: false, isWritable: true },
              {
                pubkey: SystemProgram.programId,
                isSigner: false,
                isWritable: false,
              },
            ],
            data: discriminator(idl, "initialize_pool"),
          }),
        ],
        admin
      ),
      "initialize_pool"
    );

    // initialize_config (admin as attester + single verifier, chain_id bound)
    assertTxSucceeded(
      await sendAndFetch(
        connection,
        [
          new TransactionInstruction({
            programId,
            keys: [
              { pubkey: admin.publicKey, isSigner: true, isWritable: true },
              { pubkey: configPda, isSigner: false, isWritable: true },
              {
                pubkey: SystemProgram.programId,
                isSigner: false,
                isWritable: false,
              },
            ],
            data: Buffer.concat([
              discriminator(idl, "initialize_config"),
              admin.publicKey.toBuffer(),
              Buffer.from([1, 0, 0, 0]),
              admin.publicKey.toBuffer(),
              Buffer.from([1]),
              u64Le(CHAIN_ID),
            ]),
          }),
        ],
        admin
      ),
      "initialize_config"
    );

    // add_allowed_root: the fresh proof's root and a wrong-but-allowed sibling
    // (registered so the root tamper case reaches the verifier, not the
    // allowlist check).
    const wrongAllowedRootHex = flipCanonicalFr(claimRootHex);
    for (const rootHex of [claimRootHex, wrongAllowedRootHex]) {
      assertTxSucceeded(
        await sendAndFetch(
          connection,
          [
            new TransactionInstruction({
              programId,
              keys: [
                { pubkey: admin.publicKey, isSigner: true, isWritable: false },
                { pubkey: configPda, isSigner: false, isWritable: true },
              ],
              data: Buffer.concat([
                discriminator(idl, "add_allowed_root"),
                hexToBytes32(rootHex),
              ]),
            }),
          ],
          admin
        ),
        `add_allowed_root(${rootHex.slice(0, 8)}…)`
      );
    }

    // init_note_tree — so the no-note-tree-mutation assertion is meaningful.
    assertTxSucceeded(
      await sendAndFetch(
        connection,
        [
          new TransactionInstruction({
            programId,
            keys: [
              { pubkey: admin.publicKey, isSigner: true, isWritable: true },
              { pubkey: configPda, isSigner: false, isWritable: false },
              { pubkey: noteTreePda, isSigner: false, isWritable: true },
              {
                pubkey: SystemProgram.programId,
                isSigner: false,
                isWritable: false,
              },
            ],
            data: discriminator(idl, "init_note_tree"),
          }),
        ],
        admin
      ),
      "init_note_tree"
    );

    // Fund the pool so the no-pool-mutation assertion is meaningful.
    await airdrop(connection, poolStatePda, 2_000_000_000);

    const poolBefore = await snapshotAccount(connection, poolStatePda, "pool");
    const noteTreeBefore = await snapshotAccount(
      connection,
      noteTreePda,
      "note_tree"
    );
    const configBefore = await snapshotAccount(connection, configPda, "config");

    const claimIx = (
      claim: ClaimArgs,
      who: Keypair
    ): {
      ixs: TransactionInstruction[];
      markerPda: PublicKey;
      payer: Keypair;
    } => {
      const { instruction, markerPda } = buildPrivateClaimInstruction({
        idl,
        programId,
        configPda,
        submitter: who.publicKey,
        claim,
      });
      return {
        ixs: [
          ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
          instruction,
        ],
        markerPda,
        payer: who,
      };
    };

    const assertMarkerAbsent = async (
      markerPda: PublicKey,
      label: string
    ): Promise<void> => {
      const info = await connection.getAccountInfo(markerPda, "confirmed");
      if (info !== null) {
        fail(`${label}: nullifier marker must NOT exist, but it does`);
      }
    };

    const realMarkerPda = buildPrivateClaimInstruction({
      idl,
      programId,
      configPda,
      submitter: submitter.publicKey,
      claim: baseClaim,
    }).markerPda;

    // ── Negative matrix (before the success claim; markers must not persist) ──
    log("[9/10] Negative matrix (on-chain failures, no nullifier consumed)");
    const negativeResults: Record<string, string> = {};
    const negative = async (
      name: string,
      claim: ClaimArgs,
      who: Keypair,
      expectedError: string,
      extraMarkers: PublicKey[] = []
    ): Promise<void> => {
      const { ixs, markerPda, payer } = claimIx(claim, who);
      const res = await sendAndFetch(connection, ixs, payer);
      assertTxFailsWith(res, expectedError, name);
      await assertMarkerAbsent(markerPda, name);
      for (const m of extraMarkers) await assertMarkerAbsent(m, name);
      negativeResults[name] = expectedError;
      log(`    ${name}: ${expectedError} ✓ (no marker persisted)`);
    };

    await negative(
      "tampered_proof",
      {
        ...baseClaim,
        proofA: Buffer.from(
          [...baseClaim.proofA].map((b, i) => (i === 0 ? b ^ 0xff : b))
        ),
      },
      submitter,
      "InvalidProof"
    );
    await negative(
      "wrong_allowed_root",
      { ...baseClaim, claimRoot: hexToBytes32(wrongAllowedRootHex) },
      submitter,
      "InvalidProof"
    );
    const tamperedNullifierHex = flipCanonicalFr(claimNullifierHex);
    await negative(
      "tampered_nullifier",
      { ...baseClaim, claimNullifier: hexToBytes32(tamperedNullifierHex) },
      submitter,
      "InvalidProof",
      [realMarkerPda]
    );
    await negative(
      "tampered_intent_hash",
      {
        ...baseClaim,
        claimIntentHash: hexToBytes32(flipCanonicalFr(claimIntentHashHex)),
      },
      submitter,
      "ClaimIntentHashMismatch"
    );
    await negative(
      "tampered_context_commitment",
      {
        ...baseClaim,
        claimContextCommitment: hexToBytes32(
          flipCanonicalFr(claimContextCommitmentHex)
        ),
      },
      submitter,
      "ClaimIntentHashMismatch"
    );
    await negative(
      "wrong_submitter",
      baseClaim,
      wrongSubmitter,
      "ClaimIntentHashMismatch",
      [realMarkerPda]
    );
    const currentSlot = await connection.getSlot("confirmed");
    if (currentSlot <= 1) fail("validator slot too low for expiry case");
    await negative(
      "expired_slot",
      { ...baseClaim, expirySlot: 1n },
      submitter,
      "ClaimExpired"
    );
    await negative(
      "wrong_circuit_version",
      { ...baseClaim, circuitVersion: 2n },
      submitter,
      "InvalidCircuitVersion"
    );
    await negative(
      "unknown_root",
      { ...baseClaim, claimRoot: hexToBytes32(hex32(randomFr())) },
      submitter,
      "UnknownMerkleRoot"
    );

    // ── Success + replay ──────────────────────────────────────────────────────
    log("[10/10] Success path, replay, and no-movement assertions");
    const success = claimIx(baseClaim, submitter);
    const successRes = await sendAndFetch(
      connection,
      success.ixs,
      success.payer
    );
    assertTxSucceeded(successRes, "private_claim success");
    const cu = successRes.computeUnitsConsumed ?? -1;
    if (cu <= 0 || cu >= 1_400_000) {
      fail(`success CU ${cu} outside (0, 1_400_000)`);
    }
    if (successRes.logs.some((l) => l.startsWith("Program data:"))) {
      fail("private_claim must not emit an event, but Program data: found");
    }
    const marker = await connection.getAccountInfo(
      success.markerPda,
      "confirmed"
    );
    if (!marker) fail("nullifier marker missing after success");
    if (!marker.owner.equals(programId)) {
      fail("nullifier marker not owned by the program");
    }
    if (marker.data.length < 9 || marker.data[8] !== 1) {
      fail("nullifier marker used flag is not true after success");
    }
    log(`    private_claim succeeded (CU ${cu}); marker used=true; no event`);

    // Replay: sendAndFetch fetches a fresh latest blockhash, so this is a
    // distinct transaction. Guard against signature aliasing anyway — if the
    // blockhash had not advanced, the replay would alias the success tx.
    const replay = claimIx(baseClaim, submitter);
    const replayRes = await sendAndFetch(connection, replay.ixs, replay.payer);
    if (replayRes.signature === successRes.signature) {
      fail("replay aliased the success transaction (same signature)");
    }
    assertTxFailsWith(replayRes, "NullifierAlreadyUsed", "replay");
    const markerAfterReplay = await connection.getAccountInfo(
      success.markerPda,
      "confirmed"
    );
    if (
      !markerAfterReplay ||
      markerAfterReplay.data.length < 9 ||
      markerAfterReplay.data[8] !== 1
    ) {
      fail("nullifier marker must remain used after the rejected replay");
    }
    log("    replay rejected with NullifierAlreadyUsed; marker still used");

    // A claim moves nothing: pool, note tree, and config are byte-identical.
    const poolAfter = await snapshotAccount(connection, poolStatePda, "pool");
    const noteTreeAfter = await snapshotAccount(
      connection,
      noteTreePda,
      "note_tree"
    );
    const configAfter = await snapshotAccount(connection, configPda, "config");
    assertEqual(poolAfter.lamports, poolBefore.lamports, "pool lamports");
    assertEqual(poolAfter.dataB64, poolBefore.dataB64, "pool data");
    assertEqual(
      noteTreeAfter.lamports,
      noteTreeBefore.lamports,
      "note tree lamports"
    );
    assertEqual(
      noteTreeAfter.dataB64,
      noteTreeBefore.dataB64,
      "note tree data"
    );
    assertEqual(configAfter.dataB64, configBefore.dataB64, "config data");
    log("    pool / note tree / config unchanged — a claim moves nothing");

    // ── Teardown, retention re-check, repo scan ───────────────────────────────
    validator.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        validator?.kill("SIGKILL");
        resolve();
      }, 10_000);
      validator?.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
    validator = undefined;

    if (!keepScratch) {
      fs.rmSync(scratch, { recursive: true, force: true });
      if (fs.existsSync(scratch)) fail("scratch dir still exists");
    }

    // The retained directory must be untouched: same files, same hashes.
    const retainedEntries: string[] = [];
    const walk = (dir: string, prefix: string): void => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory())
          walk(path.join(dir, e.name), prefix + e.name + "/");
        else retainedEntries.push(prefix + e.name);
      }
    };
    walk(artifactsDir, "");
    assertEqual(
      JSON.stringify(retainedEntries.sort()),
      JSON.stringify([...RETAINED_FILES].sort()),
      "retained dir contains exactly the expected files"
    );
    const retainedHashesAfter = RETAINED_FILES.map((rel) =>
      sha256File(path.join(artifactsDir, rel))
    );
    assertEqual(
      JSON.stringify(retainedHashesAfter),
      JSON.stringify(retainedHashesBefore),
      "retained artifact hashes unchanged"
    );

    assertNoRepoArtifacts();

    const summary = {
      stage: "PRIVATE_CLAIM_V1_STAGE5C",
      status: "PASS",
      rehearsal_target: "solana-test-validator (local, script-spawned)",
      artifacts_dir: artifactsDir,
      vk_sha256: retained.vkHash,
      public_inputs_order: [
        "claim_root",
        "claim_nullifier",
        "claim_intent_hash",
      ],
      success: {
        signature: successRes.signature,
        compute_units: cu,
        nullifier_marker_used: true,
        event_emitted: false,
      },
      replay: "NullifierAlreadyUsed",
      negative_matrix: negativeResults,
      no_movement: {
        pool_unchanged: true,
        note_tree_unchanged: true,
        config_unchanged: true,
      },
      scratch_deleted: !keepScratch,
      retained_dir_unchanged: true,
      repo_artifact_scan: "clean",
    };
    log("");
    log(JSON.stringify(summary, null, 2));
    log("");
    log("STAGE5C_REHEARSAL_PASS");
  } finally {
    if (validator) validator.kill("SIGKILL");
    if (!keepScratch && fs.existsSync(scratch)) {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
}

main()
  .then(() => {
    // The web3.js Connection holds a websocket handle that would otherwise
    // keep the process alive (reconnect loop) after the validator is gone.
    process.exit(0);
  })
  .catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("\n[FAIL]", msg);
    process.exit(1);
  });
