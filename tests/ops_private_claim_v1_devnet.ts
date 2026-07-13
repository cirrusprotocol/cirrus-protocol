// Network-free, validator-free, proof-free tests for the guarded
// PRIVATE_CLAIM_V1 devnet execution script.
//
// No real RPC call is made and no real Groth16 proof is generated: the network
// (simulate/send connections) and the proof-generation pipeline are injected as
// fakes, following the dependency-injection conventions of
// tests/ops_withdraw_zk_devnet.ts. The claim public values ARE derived for real
// (Poseidon over a synthetic in-memory note) so the instruction layout and the
// guard logic are exercised against genuine field elements.

import * as fs from "fs";
import * as path from "path";
import { expect } from "chai";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

import { initPoseidon } from "../lib/zk_indexer/poseidon";
import { TREE_DEPTH } from "../lib/zk_indexer/constants";
import { IncrementalMerkleTree } from "../lib/zk_indexer/incremental_tree";
import { computeNoteCommitment } from "../lib/zk_prover/witness";

import {
  parsePrivateClaimV1DevnetArgs,
  derivePrivateClaimV1,
  verifyRetainedArtifacts,
  resolveRetainedArtifacts,
  defaultArtifactsDir,
  buildPrivateClaimV1Instruction,
  buildPrivateClaimV1SimulationTransaction,
  applyNegativeVariant,
  runPrivateClaimV1DevnetCli,
  runPrivateClaimV1Plan,
  runPrivateClaimV1Simulate,
  runPrivateClaimV1Send,
  PrivateClaimV1DevnetArgs,
  PrivateClaimV1DevnetDeps,
  PrivateClaimV1Derivation,
  PrivateClaimV1SimulateConnection,
  PrivateClaimV1SendConnection,
  PrivateClaimV1InstructionParams,
  ClaimProofProvider,
  ClaimProofResult,
  NEGATIVE_VARIANT_EXPECTED_ERROR,
  PRIVATE_CLAIM_DISCRIMINATOR,
  PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN,
  PROGRAM_ID_BASE58,
  SEND_CONFIRM_PHRASE,
  REPLAY_CONFIRM_PHRASE,
  DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT,
  MAX_PRIVATE_CLAIM_V1_CU_LIMIT,
  MIN_SEND_EXPIRY_BUFFER,
  MANIFEST_PATH,
  RUST_VK_MODULE_PATH,
  RETAINED_FILES,
} from "../scripts/ops/private_claim_v1_devnet";

// ── Fixed constants ─────────────────────────────────────────────────────────────

const PROGRAM_ID = PROGRAM_ID_BASE58;
const FAKE_REPO = "/tmp/fake-claim-repo";
const CLAIM_INPUT_PATH = "/tmp/outside-claim/claim_input.json";
const KEYPAIR_PATH = "/tmp/outside-claim/submitter.json";
const ARTIFACTS_DIR = "/tmp/outside-claim/artifacts";
const METADATA_PATH = path.join(ARTIFACTS_DIR, "metadata.json");

// Arbitrary but self-consistent artifact hashes (the real committed values are
// not needed — the manifest/metadata/Rust-header are all injected).
const VK_SHA = "a".repeat(64);
const PK_SHA = "b".repeat(64);
const WASM_SHA = "c".repeat(64);

// Submitter is the send keypair's pubkey so derivation, keypair match, and the
// intent-hash binding are all consistent across plan/simulate/send.
const SEND_KEYPAIR = Keypair.fromSeed(new Uint8Array(32).fill(7));
const SUBMITTER = SEND_KEYPAIR.publicKey.toBase58();

// Synthetic snarkjs proof shape (encodes cleanly; not cryptographically valid).
const VALID_PROOF = {
  pi_a: ["1", "2", "1"],
  pi_b: [
    ["10", "20"],
    ["30", "40"],
    ["1", "0"],
  ],
  pi_c: ["100", "200", "1"],
  protocol: "groth16",
  curve: "bn128",
};

// Valid base58 32-byte strings — the send/replay path serializes the signed
// transaction, which decodes the recent blockhash.
const FAKE_BLOCKHASHES = [
  "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N",
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  new PublicKey(new Uint8Array(32).fill(5)).toBase58(),
];
const SEND_SIG = "claimSig" + "1".repeat(80);
const REPLAY_SIG = "replaySig" + "2".repeat(80);

// Instruction-data offsets (locked layout, cross-checked by the layout tests).
const OFF_INTENT = 328;
const OFF_INTENT_END = 360;
const OFF_EXPIRY = 392;
const OFF_CIRCUIT = 400;
const SIM_CURRENT_SLOT = 100n; // used only to classify the expired-slot variant

// ── Synthetic claim material (built once) ────────────────────────────────────────

let claimInputObj: Record<string, unknown>;
let derived: PrivateClaimV1Derivation;
let correctIntentHex: string;
let correctRootHex: string;

before(async () => {
  await initPoseidon();
  // Deterministic, Fr-safe scalar source: sha256 of a counter truncated to 31
  // bytes (< 2^248 < the BN254 Fr modulus), so every run derives the same
  // synthetic note. Keeps the suite deterministic — no randomness — while
  // producing valid, distinct field elements per call.
  let frCounter = 0;
  const rand = (): string =>
    "0x" +
    require("crypto")
      .createHash("sha256")
      .update(`private_claim_v1_devnet:${frCounter++}`)
      .digest("hex")
      .slice(0, 62);
  const secret = BigInt(rand());
  const denomination = 1_000_000_000n;
  const tree = new IncrementalMerkleTree(TREE_DEPTH);
  tree.append(computeNoteCommitment(secret, denomination));
  const mp = tree.getProofByLeafIndex(0);

  claimInputObj = {
    note: { secret: secret.toString(), denomination: denomination.toString() },
    membership: {
      rootBeHex: mp.root_be_hex,
      pathElementsBeHex: mp.path_elements_be_hex,
      pathIndices: mp.path_indices,
    },
    context: {
      claimDomainCommitment: rand(),
      verifierContextCommitment: rand(),
      requestMetadataCommitment: rand(),
      claimBlinding: rand(),
    },
    params: { chainId: "1", expirySlot: "500000", circuitVersion: "1" },
  };

  // Derive once (via the same injected readFileSync) to capture the true public
  // values the fakes must agree with.
  derived = await derivePrivateClaimV1(baseArgs(), {
    readFileSync: makeReadFileSync({
      [CLAIM_INPUT_PATH]: JSON.stringify(claimInputObj),
    }),
    cwd: () => FAKE_REPO,
  });
  correctIntentHex = derived.claimIntentHashBeHex;
  correctRootHex = derived.claimRootBeHex;
});

// ── Arg / dep builders ───────────────────────────────────────────────────────────

function baseArgs(
  overrides: Partial<PrivateClaimV1DevnetArgs> = {}
): PrivateClaimV1DevnetArgs {
  return {
    programId: PROGRAM_ID,
    submitter: SUBMITTER,
    claimInput: CLAIM_INPUT_PATH,
    artifactsDir: ARTIFACTS_DIR,
    ...overrides,
  };
}

function makeReadFileSync(map: Record<string, string>): (p: string) => string {
  return (p: string) => {
    if (p in map) return map[p];
    throw new Error(`fake readFileSync: unexpected path ${JSON.stringify(p)}`);
  };
}

function manifestJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    circuit: "PRIVATE_CLAIM_V1",
    status: "integrated-devnet-alpha",
    proving_key_hash_sha256: PK_SHA,
    verification_key_hash_sha256: VK_SHA,
    public_inputs_order: ["claim_root", "claim_nullifier", "claim_intent_hash"],
    ...over,
  });
}

function metadataJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    circuit: "PRIVATE_CLAIM_V1",
    proving_key_hash_sha256: PK_SHA,
    wasm_hash_sha256: WASM_SHA,
    verification_key_hash_sha256: VK_SHA,
    ...over,
  });
}

function fakeSha256(p: string): string {
  if (p.endsWith("claim_final.zkey")) return PK_SHA;
  if (p.endsWith("PRIVATE_CLAIM_V1.wasm")) return WASM_SHA;
  throw new Error(`fake sha256File: unexpected path ${JSON.stringify(p)}`);
}

function fakeProvider(
  over: Partial<ClaimProofResult> = {}
): ClaimProofProvider {
  return {
    async generate(req) {
      return {
        proof: VALID_PROOF as ClaimProofResult["proof"],
        publicSignals: req.expectedPublicSignals,
        vkSha256: VK_SHA,
        localVerifyOk: true,
        tamperedRejected: true,
        scratchDeleted: true,
        repoScanClean: true,
        ...over,
      };
    },
  };
}

function classifyClaim(
  data: Buffer
): "positive" | "wrong_intent_hash" | "expired_slot" | "wrong_circuit_version" {
  const circuit = data.readBigUInt64LE(OFF_CIRCUIT);
  const expiry = data.readBigUInt64LE(OFF_EXPIRY);
  const intentHex = data.subarray(OFF_INTENT, OFF_INTENT_END).toString("hex");
  if (circuit !== 1n) return "wrong_circuit_version";
  if (expiry <= SIM_CURRENT_SLOT) return "expired_slot";
  if (intentHex !== correctIntentHex) return "wrong_intent_hash";
  return "positive";
}

type VariantName =
  | "wrong_intent_hash"
  | "expired_slot"
  | "wrong_circuit_version";

interface ConnOpts {
  allowedRoots?: string[];
  chainId?: bigint | null;
  positiveErr?: unknown;
  positiveEvent?: boolean; // positive sim emits a "Program data:" event line
  acceptVariant?: VariantName; // this negative simulates OK (unexpectedly)
  wrongReasonVariant?: VariantName; // this negative rejects, but with a different error
  getSlotResult?: number;
  markerExists?: boolean;
  markerUsedAfterSend?: boolean | null;
  logs?: string[] | null;
  confirmErr?: unknown;
  replayConfirmErr?: unknown;
  throwSend?: boolean;
  replayThrows?: boolean; // only the replay (2nd) send throws
}

interface ConnCalls {
  getLatestBlockhash: number;
  simulate: number;
  getSlot: number;
  markerExists: number;
  markerUsed: number;
  confirm: number;
  sends: Array<{ raw: Buffer; opts: { skipPreflight: boolean } }>;
  simTxs: Transaction[];
  chainIdReads: number;
  allowedRootsReads: number;
  logsReads: number;
}

function newCalls(): ConnCalls {
  return {
    getLatestBlockhash: 0,
    simulate: 0,
    getSlot: 0,
    markerExists: 0,
    markerUsed: 0,
    confirm: 0,
    sends: [],
    simTxs: [],
    chainIdReads: 0,
    allowedRootsReads: 0,
    logsReads: 0,
  };
}

function simCore(
  opts: ConnOpts,
  calls: ConnCalls
): PrivateClaimV1SimulateConnection {
  return {
    async getLatestBlockhash() {
      calls.getLatestBlockhash++;
      const bh =
        FAKE_BLOCKHASHES[
          Math.min(calls.getLatestBlockhash - 1, FAKE_BLOCKHASHES.length - 1)
        ];
      return {
        blockhash: bh,
        lastValidBlockHeight: 100 + calls.getLatestBlockhash,
      };
    },
    async simulateTransaction(tx: Transaction) {
      calls.simulate++;
      calls.simTxs.push(tx);
      const data = Buffer.from(tx.instructions[1].data);
      const kind = classifyClaim(data);
      if (kind === "positive") {
        return {
          value: {
            err: opts.positiveErr ?? null,
            logs: opts.positiveEvent
              ? ["Program log: ok", "Program data: AAAA"]
              : ["Program log: ok"],
            unitsConsumed: 120_000,
          },
        };
      }
      if (opts.acceptVariant === kind) {
        return {
          value: {
            err: null,
            logs: ["Program log: accepted"],
            unitsConsumed: 120_000,
          },
        };
      }
      if (opts.wrongReasonVariant === kind) {
        // Rejected, but the logs/err evidence a DIFFERENT error than expected.
        return {
          value: {
            err: { InstructionError: [1, { Custom: 6001 }] },
            logs: ["Program log: Error Code: SomeOtherError"],
            unitsConsumed: 60_000,
          },
        };
      }
      return {
        value: {
          err: { InstructionError: [1, { Custom: 6000 }] },
          logs: [
            `Program log: Error Code: ${NEGATIVE_VARIANT_EXPECTED_ERROR[kind]}`,
          ],
          unitsConsumed: 60_000,
        },
      };
    },
    async getConfigChainId() {
      calls.chainIdReads++;
      return opts.chainId === undefined ? 1n : opts.chainId;
    },
    async getConfigAllowedRoots() {
      calls.allowedRootsReads++;
      return opts.allowedRoots ?? [correctRootHex];
    },
  };
}

function makeSimConn(opts: ConnOpts = {}): {
  conn: PrivateClaimV1SimulateConnection;
  calls: ConnCalls;
} {
  const calls = newCalls();
  return { conn: simCore(opts, calls), calls };
}

function makeSendConn(opts: ConnOpts = {}): {
  conn: PrivateClaimV1SendConnection;
  calls: ConnCalls;
} {
  const calls = newCalls();
  const base = simCore(opts, calls);
  const conn: PrivateClaimV1SendConnection = {
    ...base,
    async getSlot() {
      calls.getSlot++;
      return opts.getSlotResult ?? 500000 - MIN_SEND_EXPIRY_BUFFER;
    },
    async getNullifierMarkerExists() {
      calls.markerExists++;
      return opts.markerExists ?? false;
    },
    async getNullifierMarkerUsed() {
      calls.markerUsed++;
      return opts.markerUsedAfterSend === undefined
        ? true
        : opts.markerUsedAfterSend;
    },
    async sendRawTransaction(raw: Buffer, o: { skipPreflight: boolean }) {
      calls.sends.push({ raw: Buffer.from(raw), opts: o });
      if (opts.throwSend) throw new Error("sendRawTransaction failed");
      if (opts.replayThrows && calls.sends.length === 2) {
        throw new Error("replay sendRawTransaction failed");
      }
      return calls.sends.length === 1 ? SEND_SIG : REPLAY_SIG;
    },
    async confirmTransaction() {
      calls.confirm++;
      if (calls.confirm === 1)
        return { value: { err: opts.confirmErr ?? null } };
      return {
        value: {
          err:
            opts.replayConfirmErr === undefined
              ? { InstructionError: [1, "NullifierAlreadyUsed"] }
              : opts.replayConfirmErr,
        },
      };
    },
    async getTransactionLogs() {
      calls.logsReads++;
      return opts.logs === undefined ? ["Program log: ok"] : opts.logs;
    },
  };
  return { conn, calls };
}

interface MakeDepsResult {
  deps: PrivateClaimV1DevnetDeps;
  out: string[];
  err: string[];
  simCalls: ConnCalls;
  sendCalls: ConnCalls;
}

function makeDeps(
  opts: {
    connOpts?: ConnOpts;
    proofOverride?: Partial<ClaimProofResult>;
    proofProvider?: ClaimProofProvider;
    filesOverride?: Record<string, string>;
    rustModule?: string;
    sha256File?: (p: string) => string;
    existsSync?: (p: string) => boolean;
    listDir?: (dir: string) => string[];
    manifestOver?: Record<string, unknown>;
    metadataOver?: Record<string, unknown>;
  } = {}
): MakeDepsResult {
  const out: string[] = [];
  const err: string[] = [];
  const map: Record<string, string> = {
    [CLAIM_INPUT_PATH]: JSON.stringify(claimInputObj),
    [KEYPAIR_PATH]: JSON.stringify(Array.from(SEND_KEYPAIR.secretKey)),
    [MANIFEST_PATH]: manifestJson(opts.manifestOver),
    [RUST_VK_MODULE_PATH]: opts.rustModule ?? `// VK sha256: ${VK_SHA}\n`,
    [METADATA_PATH]: metadataJson(opts.metadataOver),
    ...(opts.filesOverride ?? {}),
  };
  const sim = makeSimConn(opts.connOpts);
  const send = makeSendConn(opts.connOpts);
  const deps: PrivateClaimV1DevnetDeps = {
    readFileSync: makeReadFileSync(map),
    cwd: () => FAKE_REPO,
    sha256File: opts.sha256File ?? fakeSha256,
    existsSync: opts.existsSync ?? (() => true),
    listDir: opts.listDir ?? (() => [...RETAINED_FILES]),
    proofProvider: opts.proofProvider ?? fakeProvider(opts.proofOverride),
    createSimulateConnection: () => sim.conn,
    createSendConnection: () => send.conn,
    stdout: (l) => out.push(l),
    stderr: (l) => err.push(l),
  };
  return { deps, out, err, simCalls: sim.calls, sendCalls: send.calls };
}

// argv builders (depend on the derived root, so they are functions)
function planArgv(extra: string[] = []): string[] {
  return [
    "--program-id",
    PROGRAM_ID,
    "--submitter",
    SUBMITTER,
    "--claim-input",
    CLAIM_INPUT_PATH,
    "--artifacts-dir",
    ARTIFACTS_DIR,
    ...extra,
  ];
}
function simArgv(extra: string[] = []): string[] {
  return planArgv([
    "--simulate",
    "--rpc",
    "https://api.devnet.solana.com",
    "--expected-root",
    correctRootHex,
    "--submitter-keypair",
    KEYPAIR_PATH,
    ...extra,
  ]);
}
function sendArgv(extra: string[] = []): string[] {
  return planArgv([
    "--send",
    "--rpc",
    "https://api.devnet.solana.com",
    "--expected-root",
    correctRootHex,
    "--submitter-keypair",
    KEYPAIR_PATH,
    "--confirm",
    SEND_CONFIRM_PHRASE,
    ...extra,
  ]);
}

// Static source scan — loaded once.
const OPS_SCRIPT_SRC = fs.readFileSync(
  path.join(__dirname, "../scripts/ops/private_claim_v1_devnet.ts"),
  "utf8"
);

// ── Argument parsing ─────────────────────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: parse args", function () {
  const REQ = [
    "--program-id",
    PROGRAM_ID,
    "--submitter",
    SUBMITTER,
    "--claim-input",
    CLAIM_INPUT_PATH,
  ];

  it("parses required args (plan mode)", () => {
    const a = parsePrivateClaimV1DevnetArgs(REQ);
    expect(a.programId).to.equal(PROGRAM_ID);
    expect(a.submitter).to.equal(SUBMITTER);
    expect(a.claimInput).to.equal(CLAIM_INPUT_PATH);
    expect(a.simulate).to.be.undefined;
    expect(a.send).to.be.undefined;
  });

  it("rejects missing --program-id", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        "--submitter",
        SUBMITTER,
        "--claim-input",
        CLAIM_INPUT_PATH,
      ])
    ).to.throw(/--program-id/);
  });
  it("rejects missing --claim-input", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        "--program-id",
        PROGRAM_ID,
        "--submitter",
        SUBMITTER,
      ])
    ).to.throw(/--claim-input/);
  });
  it("rejects unknown flag", () => {
    expect(() => parsePrivateClaimV1DevnetArgs([...REQ, "--nope"])).to.throw(
      /unknown flag/
    );
  });

  it("rejects both --simulate and --send", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
      ])
    ).to.throw(/--simulate.*--send/);
  });

  it("--simulate requires --rpc", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([...REQ, "--simulate"])
    ).to.throw(/--rpc/);
  });
  it("--simulate requires --expected-root", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "https://api.devnet.solana.com",
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/--expected-root/);
  });
  it("--simulate requires --submitter-keypair", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "https://api.devnet.solana.com",
        "--expected-root",
        "0".repeat(64),
      ])
    ).to.throw(/--submitter-keypair/);
  });
  it("--simulate defaults compute-unit-limit to 200000", () => {
    const a = parsePrivateClaimV1DevnetArgs([
      ...REQ,
      "--simulate",
      "--rpc",
      "https://api.devnet.solana.com",
      "--expected-root",
      "0".repeat(64),
      "--submitter-keypair",
      KEYPAIR_PATH,
    ]);
    expect(a.computeUnitLimit).to.equal(DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT);
  });
  it("--simulate rejects a custom (non-allowlisted) rpc (devnet-promotion evidence)", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "https://my-rpc.example.com",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/devnet/i);
  });
  it("--simulate rejects mainnet rpc", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "https://api.mainnet-beta.solana.com",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/mainnet/);
  });

  it("--send accepts the devnet moniker", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
      ])
    ).to.not.throw();
  });
  it("--send accepts the canonical devnet URL", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "https://api.devnet.solana.com",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
      ])
    ).to.not.throw();
  });
  it("--send rejects a custom (non-allowlisted) rpc", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "https://my-rpc.example.com",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
      ])
    ).to.throw(/devnet/i);
  });
  it("--send rejects mainnet rpc", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "https://api.mainnet-beta.solana.com",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
      ])
    ).to.throw(/devnet|mainnet/i);
  });
  it("--send requires --confirm", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/--confirm/);
  });
  it("--send rejects an inexact confirm phrase", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        "send private_claim_v1 to devnet",
      ])
    ).to.throw(/--confirm must be exactly/);
  });
  it("--send accepts the exact confirm phrase", () => {
    const a = parsePrivateClaimV1DevnetArgs([
      ...REQ,
      "--send",
      "--rpc",
      "devnet",
      "--expected-root",
      "0".repeat(64),
      "--submitter-keypair",
      KEYPAIR_PATH,
      "--confirm",
      SEND_CONFIRM_PHRASE,
    ]);
    expect(a.confirmPhrase).to.equal(SEND_CONFIRM_PHRASE);
  });

  it("plan mode rejects --rpc", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([...REQ, "--rpc", "devnet"])
    ).to.throw(/--rpc/);
  });
  it("plan mode rejects --confirm", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([...REQ, "--confirm", SEND_CONFIRM_PHRASE])
    ).to.throw(/--confirm/);
  });
  it("plan mode rejects --submitter-keypair", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/--submitter-keypair/);
  });
  it("rejects --attempt-replay-after-send without --send", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([...REQ, "--attempt-replay-after-send"])
    ).to.throw(/--attempt-replay-after-send requires --send/);
  });
  it("--attempt-replay-after-send requires the replay confirm phrase", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
        "--attempt-replay-after-send",
      ])
    ).to.throw(/--confirm-replay/);
  });
  it("--attempt-replay-after-send rejects an inexact replay phrase", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--send",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--confirm",
        SEND_CONFIRM_PHRASE,
        "--attempt-replay-after-send",
        "--confirm-replay",
        "nope",
      ])
    ).to.throw(/--confirm-replay must be exactly/);
  });
  it("rejects a malformed --expected-root", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "devnet",
        "--expected-root",
        "xyz",
        "--submitter-keypair",
        KEYPAIR_PATH,
      ])
    ).to.throw(/--expected-root/);
  });
  it("rejects compute-unit-limit above the max", () => {
    expect(() =>
      parsePrivateClaimV1DevnetArgs([
        ...REQ,
        "--simulate",
        "--rpc",
        "devnet",
        "--expected-root",
        "0".repeat(64),
        "--submitter-keypair",
        KEYPAIR_PATH,
        "--compute-unit-limit",
        String(MAX_PRIVATE_CLAIM_V1_CU_LIMIT + 1),
      ])
    ).to.throw(/compute-unit-limit/);
  });
});

// ── Derivation + claim-input guards ──────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: derivation", function () {
  it("derives 3 public signals and canonical hex values", () => {
    expect(derived.publicSignals).to.have.length(3);
    expect(/^[0-9a-f]{64}$/.test(derived.claimRootBeHex)).to.be.true;
    expect(/^[0-9a-f]{64}$/.test(derived.claimNullifierBeHex)).to.be.true;
    expect(/^[0-9a-f]{64}$/.test(derived.claimIntentHashBeHex)).to.be.true;
    expect(/^[0-9a-f]{64}$/.test(derived.claimContextCommitmentBeHex)).to.be
      .true;
  });

  it("claim_root equals the membership root", () => {
    expect(derived.claimRootBeHex).to.equal(
      (claimInputObj.membership as any).rootBeHex
    );
  });

  it("derives config and nullifier-marker PDAs", () => {
    expect(derived.configPda.toBase58().length).to.be.greaterThan(30);
    expect(derived.markerPda.toBase58().length).to.be.greaterThan(30);
  });

  it("rejects --expected-root that does not match the derived claim_root", async () => {
    let threw: unknown;
    try {
      await derivePrivateClaimV1(baseArgs({ expectedRoot: "0".repeat(64) }), {
        readFileSync: makeReadFileSync({
          [CLAIM_INPUT_PATH]: JSON.stringify(claimInputObj),
        }),
        cwd: () => FAKE_REPO,
      });
    } catch (e) {
      threw = e;
    }
    expect((threw as Error).message).to.match(/expected-root mismatch/);
  });

  it("rejects a claim-input file located inside the repo", async () => {
    const inRepo = path.join(FAKE_REPO, "secret_note.json");
    let threw: unknown;
    try {
      await derivePrivateClaimV1(baseArgs({ claimInput: inRepo }), {
        readFileSync: makeReadFileSync({
          [inRepo]: JSON.stringify(claimInputObj),
        }),
        cwd: () => FAKE_REPO,
      });
    } catch (e) {
      threw = e;
    }
    expect((threw as Error).message).to.match(
      /must not be inside the repository/
    );
  });
});

// ── Retained-artifact verification (fail-closed) ─────────────────────────────────

describe("ops_private_claim_v1_devnet: verifyRetainedArtifacts fail-closed", function () {
  function artifactDeps(
    over: {
      rustModule?: string;
      manifestOver?: Record<string, unknown>;
      metadataOver?: Record<string, unknown>;
      sha256File?: (p: string) => string;
      existsSync?: (p: string) => boolean;
      listDir?: (dir: string) => string[];
    } = {}
  ) {
    // metadata.json is served by suffix so both an explicit --artifacts-dir and
    // the manifest-derived default dir resolve to the same content.
    const manifest = manifestJson(over.manifestOver);
    const rust = over.rustModule ?? `// VK sha256: ${VK_SHA}\n`;
    const metadata = metadataJson(over.metadataOver);
    return {
      readFileSync: (p: string) => {
        if (p === MANIFEST_PATH) return manifest;
        if (p === RUST_VK_MODULE_PATH) return rust;
        if (p.endsWith("metadata.json")) return metadata;
        throw new Error(
          `fake readFileSync: unexpected path ${JSON.stringify(p)}`
        );
      },
      sha256File: over.sha256File ?? fakeSha256,
      existsSync: over.existsSync ?? (() => true),
      listDir: over.listDir ?? (() => [...RETAINED_FILES]),
    };
  }

  it("passes and returns the pinned VK sha256 on consistent inputs", () => {
    const r = verifyRetainedArtifacts(ARTIFACTS_DIR, artifactDeps());
    expect(r.vkSha256).to.equal(VK_SHA);
  });

  it("fails when the Rust VK header disagrees with the manifest", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({ rustModule: `// VK sha256: ${"d".repeat(64)}\n` })
      )
    ).to.throw(/VK module header/);
  });

  it("fails when the Rust VK header is missing", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({ rustModule: "// no header here\n" })
      )
    ).to.throw(/header missing/);
  });

  it("fails when metadata VK hash disagrees with the manifest", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({
          metadataOver: { verification_key_hash_sha256: "d".repeat(64) },
        })
      )
    ).to.throw(/metadata VK hash/);
  });

  it("fails when the zkey hash does not match the pinned proving-key hash", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({
          sha256File: (p) =>
            p.endsWith("claim_final.zkey") ? "e".repeat(64) : WASM_SHA,
        })
      )
    ).to.throw(/claim_final\.zkey sha256/);
  });

  it("fails when a retained file is missing", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({
          existsSync: (p) => !p.endsWith("PRIVATE_CLAIM_V1.wasm"),
        })
      )
    ).to.throw(/retained artifact missing/);
  });

  it("fails when the manifest status is not integrated-devnet-alpha", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({ manifestOver: { status: "placeholder" } })
      )
    ).to.throw(/manifest.status/);
  });

  it("fails when the retained dir contains extra files beyond the Stage 5B set", () => {
    expect(() =>
      verifyRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps({
          listDir: () => [...RETAINED_FILES, "leaked_secret.txt"],
        })
      )
    ).to.throw(/unexpected extra file/);
  });

  describe("resolveRetainedArtifacts", function () {
    it("derives the default dir from the manifest VK hash when --artifacts-dir is omitted", () => {
      const { artifactsDir, verification } = resolveRetainedArtifacts(
        undefined,
        artifactDeps()
      );
      expect(artifactsDir).to.equal(defaultArtifactsDir(VK_SHA));
      expect(verification.vkSha256).to.equal(VK_SHA);
    });

    it("uses the explicit dir when --artifacts-dir is provided", () => {
      const { artifactsDir } = resolveRetainedArtifacts(
        ARTIFACTS_DIR,
        artifactDeps()
      );
      expect(artifactsDir).to.equal(ARTIFACTS_DIR);
    });

    it("fails when the manifest VK hash is malformed and no dir is given", () => {
      expect(() =>
        resolveRetainedArtifacts(
          undefined,
          artifactDeps({
            manifestOver: { verification_key_hash_sha256: "xyz" },
          })
        )
      ).to.throw(/missing or malformed/);
    });
  });
});

// ── Instruction builder + negative variants ──────────────────────────────────────

describe("ops_private_claim_v1_devnet: instruction layout", function () {
  function baseParams(): PrivateClaimV1InstructionParams {
    return {
      programId: derived.programId,
      submitter: derived.submitter,
      configPda: derived.configPda,
      proofA: new Uint8Array(64).fill(1),
      proofB: new Uint8Array(128).fill(2),
      proofC: new Uint8Array(64).fill(3),
      claimRootBeHex: derived.claimRootBeHex,
      claimNullifierBeHex: derived.claimNullifierBeHex,
      claimIntentHashBeHex: derived.claimIntentHashBeHex,
      claimContextCommitmentBeHex: derived.claimContextCommitmentBeHex,
      expirySlot: derived.expirySlot,
      circuitVersion: derived.circuitVersion,
    };
  }

  it("builds a 408-byte instruction with the private_claim discriminator", () => {
    const { instruction } = buildPrivateClaimV1Instruction(baseParams());
    expect(instruction.data.length).to.equal(
      PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN
    );
    expect(instruction.data.subarray(0, 8).equals(PRIVATE_CLAIM_DISCRIMINATOR))
      .to.be.true;
  });

  it("has exactly 4 account keys in the locked order", () => {
    const { instruction } = buildPrivateClaimV1Instruction(baseParams());
    expect(instruction.keys).to.have.length(4);
    expect(instruction.keys[0].isSigner).to.be.true;
    expect(instruction.keys[0].isWritable).to.be.true; // submitter
    expect(instruction.keys[1].isWritable).to.be.false; // config
    expect(instruction.keys[2].isWritable).to.be.true; // marker
    expect(instruction.keys[3].pubkey.toBase58()).to.equal(
      "11111111111111111111111111111111"
    );
  });

  it("marker PDA matches the derivation", () => {
    const { markerPda } = buildPrivateClaimV1Instruction(baseParams());
    expect(markerPda.toBase58()).to.equal(derived.markerPda.toBase58());
  });

  it("rejects a proof_a of the wrong length", () => {
    expect(() =>
      buildPrivateClaimV1Instruction({
        ...baseParams(),
        proofA: new Uint8Array(63),
      })
    ).to.throw(/proofA must be 64/);
  });

  it("wrong_intent_hash variant changes only the intent-hash region", () => {
    const p = baseParams();
    const base = buildPrivateClaimV1Instruction(p).instruction.data;
    const v = buildPrivateClaimV1Instruction(
      applyNegativeVariant(p, "wrong_intent_hash")
    ).instruction.data;
    expect(
      v
        .subarray(OFF_INTENT, OFF_INTENT_END)
        .equals(base.subarray(OFF_INTENT, OFF_INTENT_END))
    ).to.be.false;
    expect(v.subarray(0, OFF_INTENT).equals(base.subarray(0, OFF_INTENT))).to.be
      .true;
    expect(v.subarray(OFF_INTENT_END).equals(base.subarray(OFF_INTENT_END))).to
      .be.true;
  });

  it("expired_slot variant sets expiry_slot to 1, leaving circuit_version", () => {
    const v = buildPrivateClaimV1Instruction(
      applyNegativeVariant(baseParams(), "expired_slot")
    ).instruction.data;
    expect(v.readBigUInt64LE(OFF_EXPIRY)).to.equal(1n);
    expect(v.readBigUInt64LE(OFF_CIRCUIT)).to.equal(1n);
  });

  it("wrong_circuit_version variant sets circuit_version to 2, leaving expiry", () => {
    const v = buildPrivateClaimV1Instruction(
      applyNegativeVariant(baseParams(), "wrong_circuit_version")
    ).instruction.data;
    expect(v.readBigUInt64LE(OFF_CIRCUIT)).to.equal(2n);
    expect(v.readBigUInt64LE(OFF_EXPIRY)).to.equal(500000n);
  });

  it("negative-variant expected errors match the on-chain error names", () => {
    expect(NEGATIVE_VARIANT_EXPECTED_ERROR.wrong_intent_hash).to.equal(
      "ClaimIntentHashMismatch"
    );
    expect(NEGATIVE_VARIANT_EXPECTED_ERROR.expired_slot).to.equal(
      "ClaimExpired"
    );
    expect(NEGATIVE_VARIANT_EXPECTED_ERROR.wrong_circuit_version).to.equal(
      "InvalidCircuitVersion"
    );
  });
});

describe("ops_private_claim_v1_devnet: simulation transaction builder", function () {
  function fakeIx(): TransactionInstruction {
    return new TransactionInstruction({
      programId: new PublicKey(PROGRAM_ID),
      keys: [],
      data: Buffer.alloc(PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN),
    });
  }
  it("puts ComputeBudget setComputeUnitLimit first, claim second", () => {
    const tx = buildPrivateClaimV1SimulationTransaction({
      submitter: derived.submitter,
      recentBlockhash: FAKE_BLOCKHASHES[0],
      computeUnitLimit: 200_000,
      claimInstruction: fakeIx(),
    });
    expect(tx.instructions).to.have.length(2);
    expect(tx.instructions[0].programId.toBase58()).to.equal(
      ComputeBudgetProgram.programId.toBase58()
    );
    const decoded = ComputeBudgetInstruction.decodeSetComputeUnitLimit(
      tx.instructions[0]
    );
    expect(decoded.units).to.equal(200_000);
    expect(tx.feePayer?.toBase58()).to.equal(SUBMITTER);
  });
  it("rejects a compute unit limit above the max", () => {
    expect(() =>
      buildPrivateClaimV1SimulationTransaction({
        submitter: derived.submitter,
        recentBlockhash: FAKE_BLOCKHASHES[0],
        computeUnitLimit: MAX_PRIVATE_CLAIM_V1_CU_LIMIT + 1,
        claimInstruction: fakeIx(),
      })
    ).to.throw(/computeUnitLimit/);
  });
  it("has no signatures before signing", () => {
    const tx = buildPrivateClaimV1SimulationTransaction({
      submitter: derived.submitter,
      recentBlockhash: FAKE_BLOCKHASHES[0],
      computeUnitLimit: 200_000,
      claimInstruction: fakeIx(),
    });
    expect(tx.signatures).to.deep.equal([]);
  });
});

// ── Plan mode ───────────────────────────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: plan mode", function () {
  it("returns 0 and prints derived public values", async () => {
    const { deps, out } = makeDeps();
    const code = await runPrivateClaimV1DevnetCli(planArgv(), deps);
    expect(code).to.equal(0);
    const text = out.join("\n");
    expect(text).to.include("PRIVATE_CLAIM_V1 devnet plan");
    expect(text).to.include(derived.claimRootBeHex);
    expect(text).to.include(derived.claimNullifierBeHex);
    expect(text).to.include(derived.claimIntentHashBeHex);
  });

  it("makes no network call and generates no proof", async () => {
    const throwingProvider: ClaimProofProvider = {
      async generate() {
        throw new Error("proof provider must not be called in plan mode");
      },
    };
    const throwingConn = () => {
      throw new Error("connection must not be created in plan mode");
    };
    const { deps } = makeDeps({ proofProvider: throwingProvider });
    deps.createSimulateConnection = throwingConn as any;
    deps.createSendConnection = throwingConn as any;
    const code = await runPrivateClaimV1DevnetCli(planArgv(), deps);
    expect(code).to.equal(0);
  });

  it("does not leak the claim-input path or the artifacts dir", async () => {
    const { deps, out, err } = makeDeps();
    await runPrivateClaimV1DevnetCli(planArgv(), deps);
    const all = out.join("\n") + "\n" + err.join("\n");
    expect(all).to.not.include(CLAIM_INPUT_PATH);
    expect(all).to.not.include(ARTIFACTS_DIR);
  });

  it("--json emits a parseable plan object", async () => {
    const { deps, out } = makeDeps();
    await runPrivateClaimV1DevnetCli(planArgv(["--json"]), deps);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.mode).to.equal("plan");
    expect(parsed.instructionDataLength).to.equal(
      PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN
    );
    expect(parsed.keyCount).to.equal(4);
    expect(parsed.claimRoot).to.equal(derived.claimRootBeHex);
  });

  it("fails closed (code 1) when artifact verification fails", async () => {
    const { deps, err } = makeDeps({
      rustModule: `// VK sha256: ${"d".repeat(64)}\n`,
    });
    const code = await runPrivateClaimV1DevnetCli(planArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/VK module header/);
  });

  it("runPrivateClaimV1Plan returns a summary object", async () => {
    const { deps } = makeDeps();
    const res = await runPrivateClaimV1Plan(baseArgs(), deps);
    expect(res.code).to.equal(0);
    expect(res.summary?.claimNullifier).to.equal(derived.claimNullifierBeHex);
  });
});

// ── Simulate mode ────────────────────────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: simulate mode", function () {
  it("returns 0 when positive passes and every negative is rejected", async () => {
    const { deps, out, simCalls } = makeDeps();
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(0);
    // 1 positive + 3 negative simulations
    expect(simCalls.simulate).to.equal(4);
    expect(out.join("\n")).to.include("rehearsal:            PASS");
  });

  it("never sends: the simulate connection exposes no send path", async () => {
    const { deps, sendCalls } = makeDeps();
    await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(sendCalls.sends).to.have.length(0);
  });

  it("does a root-present pre-check and blocks when the root is absent", async () => {
    const { deps, err } = makeDeps({
      connOpts: { allowedRoots: ["dead" + "0".repeat(60)] },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/not in the config allowed_roots/);
  });

  it("blocks on a chain_id mismatch against the deployed config", async () => {
    const { deps, err } = makeDeps({ connOpts: { chainId: 2n } });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/chain_id mismatch/);
  });

  it("returns 1 when the positive simulation fails", async () => {
    const { deps } = makeDeps({
      connOpts: { positiveErr: { InstructionError: [1, "InvalidProof"] } },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
  });

  it("returns 1 when a negative variant is unexpectedly accepted", async () => {
    const { deps, out } = makeDeps({
      connOpts: { acceptVariant: "expired_slot" },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(out.join("\n")).to.match(/UNEXPECTEDLY ACCEPTED/);
  });

  it("fails closed when the injected proof's local verify did not pass", async () => {
    const { deps, err } = makeDeps({ proofOverride: { localVerifyOk: false } });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/local snarkjs verify/);
  });

  it("fails closed when the tampered public signal was not rejected", async () => {
    const { deps, err } = makeDeps({
      proofOverride: { tamperedRejected: false },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/tampered public signal/);
  });

  it("fails closed when the repo artifact scan is not clean", async () => {
    const { deps, err } = makeDeps({ proofOverride: { repoScanClean: false } });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/artifacts found in the repo/);
  });

  it("--json emits a simulate object with rehearsalOk true", async () => {
    const { deps, out } = makeDeps();
    await runPrivateClaimV1DevnetCli(simArgv(["--json"]), deps);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.mode).to.equal("simulate");
    expect(parsed.rehearsalOk).to.equal(true);
    expect(parsed.negatives).to.have.length(3);
  });

  it("loads and signs with --submitter-keypair (sim txs carry the submitter signature)", async () => {
    const { deps, simCalls } = makeDeps();
    await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(simCalls.simTxs.length).to.equal(4);
    for (const tx of simCalls.simTxs) {
      const sig = tx.signatures.find(
        (s) => s.publicKey.toBase58() === SUBMITTER
      );
      expect(sig, "submitter signature present").to.not.be.undefined;
      expect(sig!.signature, "signature bytes present").to.not.be.null;
    }
  });

  it("blocks when --submitter-keypair pubkey does not match --submitter", async () => {
    const other = Keypair.fromSeed(new Uint8Array(32).fill(9));
    const { deps, err } = makeDeps({
      filesOverride: {
        [KEYPAIR_PATH]: JSON.stringify(Array.from(other.secretKey)),
      },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/does not match --submitter/);
  });

  it("returns 1 when a negative is rejected for the WRONG reason", async () => {
    const { deps, out } = makeDeps({
      connOpts: { wrongReasonVariant: "expired_slot" },
    });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(out.join("\n")).to.match(/REJECTED FOR WRONG REASON/);
  });

  it("returns 1 when the positive simulation emits an event (Program data:)", async () => {
    const { deps, out } = makeDeps({ connOpts: { positiveEvent: true } });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(out.join("\n")).to.match(/event:.*UNEXPECTED|rehearsal:.*FAIL/);
  });

  it("fails when on-chain config chain_id cannot be read (null)", async () => {
    const { deps, err } = makeDeps({ connOpts: { chainId: null } });
    const code = await runPrivateClaimV1DevnetCli(simArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/could not be read or parsed/);
  });

  it("rejects a direct call whose args bypass the parser (custom rpc)", async () => {
    const { deps } = makeDeps();
    const code = await runPrivateClaimV1Simulate(
      baseArgs({
        simulate: true,
        rpc: "https://sneaky-rpc.example.com",
        expectedRoot: correctRootHex,
        submitterKeypair: KEYPAIR_PATH,
      }),
      deps
    );
    expect(code).to.equal(1);
  });
});

// ── Send mode ────────────────────────────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: send mode", function () {
  it("happy path returns 0 and reports SUCCESS", async () => {
    const { deps, err } = makeDeps();
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(0);
    expect(err.join("\n")).to.include("SUCCESS");
  });

  it("sends with skipPreflight true, feePayer=submitter, 4-key claim ix", async () => {
    const { deps, sendCalls } = makeDeps();
    await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(sendCalls.sends).to.have.length(1);
    expect(sendCalls.sends[0].opts.skipPreflight).to.equal(true);
    const tx = Transaction.from(sendCalls.sends[0].raw);
    expect(tx.feePayer?.toBase58()).to.equal(SUBMITTER);
    expect(tx.instructions).to.have.length(2);
    expect(tx.instructions[1].data.length).to.equal(
      PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN
    );
    expect(tx.instructions[1].keys).to.have.length(4);
  });

  it("runs the mandatory internal rehearsal (1 positive + 3 negatives) before sending", async () => {
    const { deps, sendCalls } = makeDeps();
    await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(sendCalls.simulate).to.equal(4);
    expect(sendCalls.sends).to.have.length(1);
  });

  it("blocks the send when the positive rehearsal simulation fails", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { positiveErr: { InstructionError: [1, "InvalidProof"] } },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/mandatory pre-send simulation failed/);
  });

  it("blocks the send when a negative simulation is unexpectedly accepted", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { acceptVariant: "wrong_circuit_version" },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/did not fail as expected/);
  });

  it("blocks the send when a negative is rejected for the WRONG reason", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { wrongReasonVariant: "wrong_intent_hash" },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/did not fail as expected|wrong reason/);
  });

  it("blocks the send when the positive rehearsal emits an event", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { positiveEvent: true },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/emitted an event/);
  });

  it("blocks the send when on-chain chain_id cannot be read (null)", async () => {
    const { deps, err, sendCalls } = makeDeps({ connOpts: { chainId: null } });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/could not be read or parsed/);
  });

  it("blocks the send when the nullifier marker already exists", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { markerExists: true },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/already consumed|already exists/);
  });

  it("blocks the send when the expiry buffer is too small", async () => {
    const { deps, err, sendCalls } = makeDeps({
      connOpts: { getSlotResult: 500000 - (MIN_SEND_EXPIRY_BUFFER - 1) },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/expiry buffer too low/);
  });

  it("blocks the send when the root is not present on-chain", async () => {
    const { deps, sendCalls } = makeDeps({ connOpts: { allowedRoots: [] } });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
  });

  it("blocks the send when the keypair pubkey does not match --submitter", async () => {
    const other = Keypair.fromSeed(new Uint8Array(32).fill(9));
    const { deps, err, sendCalls } = makeDeps({
      filesOverride: {
        [KEYPAIR_PATH]: JSON.stringify(Array.from(other.secretKey)),
      },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(sendCalls.sends).to.have.length(0);
    expect(err.join("\n")).to.match(/does not match --submitter/);
  });

  it("returns 1 when the transaction confirms with an on-chain error", async () => {
    const { deps, err } = makeDeps({
      connOpts: { confirmErr: { InstructionError: [0, "SomeError"] } },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.include(SEND_SIG);
    expect(err.join("\n")).to.match(/Do not blindly retry/);
  });

  it("returns 1 when the nullifier marker is not marked used after send", async () => {
    const { deps, err } = makeDeps({
      connOpts: { markerUsedAfterSend: false },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/not marked used/);
  });

  it("returns 1 when the confirmed logs contain an event (Program data:)", async () => {
    const { deps, err } = makeDeps({
      connOpts: { logs: ["Program log: x", "Program data: AAAA"] },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/unexpected event/);
  });

  it("verifies no-event/no-settlement and marker=used on the happy path", async () => {
    const { deps, err } = makeDeps();
    await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    const text = err.join("\n");
    expect(text).to.match(/no event emitted/);
    expect(text).to.match(/used=true/);
  });

  it("does not attempt a replay unless explicitly guarded", async () => {
    const { deps, sendCalls } = makeDeps();
    await runPrivateClaimV1DevnetCli(sendArgv(), deps);
    expect(sendCalls.sends).to.have.length(1); // send only, no replay send
    expect(sendCalls.confirm).to.equal(1);
  });

  const REPLAY_FLAGS = [
    "--attempt-replay-after-send",
    "--confirm-replay",
    REPLAY_CONFIRM_PHRASE,
  ];

  it("guarded replay passes (code 0) only with NullifierAlreadyUsed evidence", async () => {
    const { deps, err, sendCalls } = makeDeps();
    const code = await runPrivateClaimV1DevnetCli(sendArgv(REPLAY_FLAGS), deps);
    expect(code).to.equal(0);
    expect(sendCalls.sends).to.have.length(2); // original + replay
    expect(err.join("\n")).to.match(
      /replay correctly rejected on-chain with NullifierAlreadyUsed/
    );
  });

  it("returns 1 when a guarded replay unexpectedly succeeds", async () => {
    const { deps, err } = makeDeps({ connOpts: { replayConfirmErr: null } });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(REPLAY_FLAGS), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/UNEXPECTEDLY SUCCEEDED/);
  });

  it("returns 1 when a guarded replay fails WITHOUT NullifierAlreadyUsed evidence", async () => {
    const { deps, err } = makeDeps({
      connOpts: {
        replayConfirmErr: { InstructionError: [1, { Custom: 1 }] },
        logs: ["Program log: ok"], // no NullifierAlreadyUsed anywhere
      },
    });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(REPLAY_FLAGS), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/WITHOUT NullifierAlreadyUsed evidence/);
  });

  it("returns 1 when the guarded replay transport/confirm throws (ambiguous)", async () => {
    const { deps, err } = makeDeps({ connOpts: { replayThrows: true } });
    const code = await runPrivateClaimV1DevnetCli(sendArgv(REPLAY_FLAGS), deps);
    expect(code).to.equal(1);
    expect(err.join("\n")).to.match(/AMBIGUOUS/);
  });

  it("rejects a direct call missing the exact confirm phrase (parser bypass)", async () => {
    const { deps } = makeDeps();
    const code = await runPrivateClaimV1Send(
      baseArgs({
        send: true,
        rpc: "https://api.devnet.solana.com",
        expectedRoot: correctRootHex,
        submitterKeypair: KEYPAIR_PATH,
        confirmPhrase: "not the phrase",
      }),
      deps
    );
    expect(code).to.equal(1);
  });

  it("rejects a direct call with a non-devnet rpc (parser bypass)", async () => {
    const { deps } = makeDeps();
    const code = await runPrivateClaimV1Send(
      baseArgs({
        send: true,
        rpc: "https://sneaky-rpc.example.com",
        expectedRoot: correctRootHex,
        submitterKeypair: KEYPAIR_PATH,
        confirmPhrase: SEND_CONFIRM_PHRASE,
      }),
      deps
    );
    expect(code).to.equal(1);
  });

  it("--json emits a send object with the signature and marker used", async () => {
    const { deps, out } = makeDeps();
    await runPrivateClaimV1DevnetCli(sendArgv(["--json"]), deps);
    const parsed = JSON.parse(out.join("\n"));
    expect(parsed.mode).to.equal("send");
    expect(parsed.signature).to.equal(SEND_SIG);
    expect(parsed.markerUsed).to.equal(true);
  });
});

// ── Static safety scans + wiring ─────────────────────────────────────────────────

describe("ops_private_claim_v1_devnet: static safety scans", function () {
  it("the CLI entry point is behind a require.main guard", () => {
    expect(OPS_SCRIPT_SRC).to.include("require.main === module");
  });

  it("source contains no one-word --yes confirm shortcut", () => {
    expect(OPS_SCRIPT_SRC).to.not.include("--yes");
  });

  it("source does not call Keypair.generate()", () => {
    expect(OPS_SCRIPT_SRC).to.not.include("Keypair.generate(");
  });

  it("source leaks no local artifact path", () => {
    expect(OPS_SCRIPT_SRC).to.not.include(".local/share");
    expect(OPS_SCRIPT_SRC).to.not.include("/home/");
    expect(OPS_SCRIPT_SRC).to.not.include("~/");
  });

  it("source rejects mainnet and allowlists devnet for send", () => {
    expect(OPS_SCRIPT_SRC).to.include("mainnet");
    expect(OPS_SCRIPT_SRC).to.include("https://api.devnet.solana.com");
  });

  it("source pins the exact send confirm phrase and has no default send", () => {
    expect(OPS_SCRIPT_SRC).to.include(SEND_CONFIRM_PHRASE);
    // send is gated on an explicit flag; there is no auto-send code path
    expect(OPS_SCRIPT_SRC).to.include("args.send === true");
  });

  it("the pinned discriminator matches the committed IDL", () => {
    const idl = JSON.parse(
      fs.readFileSync(
        path.join(__dirname, "../idl/shielded_pool_anchor.json"),
        "utf8"
      )
    );
    const ix = idl.instructions.find(
      (i: { name: string }) => i.name === "private_claim"
    );
    expect(Buffer.from(ix.discriminator).equals(PRIVATE_CLAIM_DISCRIMINATOR)).to
      .be.true;
    expect(idl.address).to.equal(PROGRAM_ID_BASE58);
  });

  it("package.json wires the test and defines no sending alias", () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../package.json"), "utf8")
    );
    expect(pkg.scripts["test:zk-indexer"]).to.include(
      "tests/ops_private_claim_v1_devnet.ts"
    );
    for (const [name, value] of Object.entries(
      pkg.scripts as Record<string, string>
    )) {
      if (name === "test:zk-indexer") continue;
      expect(value, `script ${name}`).to.not.include("private_claim_v1_devnet");
      expect(value, `script ${name}`).to.not.include("--send");
      expect(value, `script ${name}`).to.not.include(SEND_CONFIRM_PHRASE);
    }
  });
});
