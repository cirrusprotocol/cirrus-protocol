#!/usr/bin/env ts-node
// Guarded PRIVATE_CLAIM_V1 devnet execution script (devnet-alpha only).
//
// Three explicit modes, in ascending order of danger:
//
//   plan (default, no mode flag)
//     Fully offline. No RPC, no proof generation, no signing, no send. Reads
//     the operator's out-of-repo claim-input file, derives the public claim
//     values (claim_root, claim_nullifier, claim_intent_hash) and the opaque
//     claim_context_commitment via the shared prover library, re-verifies the
//     retained proving artifacts fail-closed by hash (manifest / metadata /
//     zkey / wasm / Rust VK header), and derives the config + nullifier-marker
//     PDAs. It never generates a proof and never touches the network.
//
//   --simulate
//     plan + generate a fresh Groth16 proof from the retained external
//     artifacts inside an out-of-repo 0700 scratch dir (local snarkjs verify
//     plus a tampered-public-signal rejection), then run a read-only devnet
//     simulation: a root-present pre-check, one positive simulation, and the
//     three required negative simulations (wrong intent hash, expired slot,
//     wrong circuit version). Transactions are signed locally for simulation
//     only; nothing is broadcast or sent.
//
//   --send
//     --simulate's full internal rehearsal (positive must pass; every negative
//     must be rejected) plus a marker-absent pre-check, then a single guarded
//     live send behind an exact confirm phrase. After a confirmed send it
//     verifies the nullifier marker is consumed and that the result carries no
//     event / no settlement surface. A replay is attempted only when separately
//     and explicitly guarded (--attempt-replay-after-send + its own phrase).
//
// SECURITY / SCOPE:
//   - Devnet only. Mainnet RPC URLs are refused; --send accepts only the devnet
//     moniker or the canonical devnet URL. No mainnet, ever.
//   - No default send. --send requires an exact --confirm phrase; there is no
//     one-word confirm shortcut and no npm alias that sends.
//   - The claim-input file holds the note secret, claim blinding, and context
//     preimages. It is read into memory, handed to the prover, and NEVER
//     logged, printed, or written into the repository. Retained-artifact,
//     scratch, witness, and proof paths are likewise never printed.
//   - A structurally valid VK is not privacy; a valid proof is not privacy,
//     claim truth, entitlement, identity correctness, or safe metadata. The
//     retained artifacts come from a single-machine dev rehearsal — not a
//     production trusted setup. Devnet-alpha success is not mainnet readiness.
//
// The network- and proof-generation seams (connections and the proof provider)
// are dependency-injected so the whole guard sequence is testable without a
// validator, without a network, and without generating a real proof. Nothing
// here runs on import: the CLI entry point is behind a require.main guard.

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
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
import { BN254_FR_MODULUS_HEX } from "../../lib/zk_indexer/constants";
import {
  buildPrivateClaimV1CircomInput,
  PrivateClaimV1CircomInput,
} from "../../lib/zk_prover/private_claim_input";
import {
  assertPrivateClaimV1NoSettlementFields,
  normalizePrivateClaimV1PublicJson,
  PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT,
} from "../../lib/zk_prover/private_claim_interface";
import { encodeSnarkjsGroth16Proof } from "../../lib/zk_prover/proof_encoder";
import type { ZkProofJson } from "../../lib/zk_prover/fixture";

const BN254_FR_MODULUS = BigInt("0x" + BN254_FR_MODULUS_HEX);

// ── Constants ──────────────────────────────────────────────────────────────────

// Source: docs/DEVNET_ALPHA_RUNBOOK.md, scripts/ops/private_claim_v1_promotion_preflight.ts.
export const PROGRAM_ID_BASE58 = "E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq";

// private_claim discriminator, pinned here and cross-checked against the IDL by
// tests/ops_private_claim_v1_devnet.ts so the pure builder needs no fs read.
export const PRIVATE_CLAIM_DISCRIMINATOR = Buffer.from([
  117, 213, 23, 34, 170, 240, 18, 80,
]);

// Locked Borsh instruction-data length (see the IDL snapshot and the Stage 5C
// rehearsal): 8 disc | 64 proof_a | 128 proof_b | 64 proof_c | 32 claim_root |
// 32 claim_nullifier | 32 claim_intent_hash | 32 claim_context_commitment |
// 8 expiry_slot | 8 circuit_version.
export const PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN = 408;

export const SEND_CONFIRM_PHRASE = "SEND PRIVATE_CLAIM_V1 TO DEVNET";
export const REPLAY_CONFIRM_PHRASE = "REPLAY PRIVATE_CLAIM_V1 ON DEVNET";

export const DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT = 200_000;
export const MAX_PRIVATE_CLAIM_V1_CU_LIMIT = 1_400_000;
export const MIN_SEND_EXPIRY_BUFFER = 300;
export const PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION = 1n;

// Pinned to the retained metadata.json tool_versions (Stage 5B).
export const SNARKJS_VERSION = "0.7.6";

export const RETAINED_FILES = [
  "claim_final.zkey",
  "PRIVATE_CLAIM_V1_js/PRIVATE_CLAIM_V1.wasm",
  "PRIVATE_CLAIM_V1_js/generate_witness.js",
  "PRIVATE_CLAIM_V1_js/witness_calculator.js",
  "metadata.json",
];

const SEND_DEVNET_RPCS = new Set([
  "devnet",
  "d",
  "https://api.devnet.solana.com",
]);

const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
export const MANIFEST_PATH = path.join(
  PROJECT_ROOT,
  "tests",
  "fixtures",
  "zk",
  "private_claim_v1",
  "artifact_manifest.json"
);
export const RUST_VK_MODULE_PATH = path.join(
  PROJECT_ROOT,
  "programs",
  "shielded_pool_anchor",
  "src",
  "zk_vk_private_claim_v1.rs"
);

export const PRIVATE_CLAIM_V1_DEVNET_DISCLAIMERS: readonly string[] = [
  "PRIVATE_CLAIM_V1 is devnet-alpha only. A valid proof is not privacy, claim " +
    "truth, entitlement, identity correctness, or safe metadata.",
  "The retained artifacts come from a single-machine dev rehearsal, not a " +
    "production trusted setup. Devnet-alpha success is not mainnet readiness.",
  "A claim moves nothing: no pool debit/credit, no transfer, no settlement " +
    "surface. The only state change on success is consuming the nullifier.",
];

// ── Small helpers ────────────────────────────────────────────────────────────

function hex32(v: bigint): string {
  return v.toString(16).padStart(64, "0");
}

function hexToBytes32(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new Error(`hexToBytes32: expected 64-char lowercase hex, got ${hex}`);
  }
  return Buffer.from(hex, "hex");
}

function u64Le(v: bigint): Buffer {
  if (v < 0n || v >= 1n << 64n) {
    throw new Error(`u64Le: value out of range: ${v}`);
  }
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return b;
}

/**
 * Flip the low bit of a canonical Fr value, keeping the result canonical. Used
 * only to build the wrong-intent-hash negative variant.
 */
export function flipCanonicalFr(beHex: string): string {
  const v = BigInt("0x" + beHex);
  for (const mask of [1n, 2n, 4n]) {
    const flipped = v ^ mask;
    if (flipped < BN254_FR_MODULUS) return hex32(flipped);
  }
  throw new Error("flipCanonicalFr: could not produce a canonical variant");
}

function parsePubkey(value: string, label: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(
      `private_claim_v1_devnet: invalid public key for ${label}: ${JSON.stringify(
        value
      )}`
    );
  }
}

export function derivePrivateClaimV1ConfigPda(programId: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("verifier_config")],
    programId
  )[0];
}

export function derivePrivateClaimV1MarkerPda(
  programId: PublicKey,
  claimNullifierBeHex: string
): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from("nullifier"), hexToBytes32(claimNullifierBeHex)],
    programId
  )[0];
}

// ── Argument parsing ──────────────────────────────────────────────────────────

export interface PrivateClaimV1DevnetArgs {
  programId: string;
  submitter: string;
  claimInput: string;
  artifactsDir?: string;
  repoRoot?: string;
  json?: boolean;
  keepScratch?: boolean;
  // Modes
  simulate?: boolean;
  send?: boolean;
  // Simulate / send
  rpc?: string;
  computeUnitLimit?: number;
  expectedRoot?: string;
  submitterKeypair?: string;
  // Send only
  confirmPhrase?: string;
  attemptReplayAfterSend?: boolean;
  confirmReplayPhrase?: string;
}

const REQUIRED_VALUE_FLAGS: Array<[string, keyof PrivateClaimV1DevnetArgs]> = [
  ["--program-id", "programId"],
  ["--submitter", "submitter"],
  ["--claim-input", "claimInput"],
];

const OPTIONAL_VALUE_FLAGS: Array<[string, keyof PrivateClaimV1DevnetArgs]> = [
  ["--artifacts-dir", "artifactsDir"],
  ["--repo-root", "repoRoot"],
  ["--rpc", "rpc"],
  ["--expected-root", "expectedRoot"],
  ["--submitter-keypair", "submitterKeypair"],
  ["--confirm", "confirmPhrase"],
  ["--confirm-replay", "confirmReplayPhrase"],
];

const BOOLEAN_FLAGS: Array<[string, keyof PrivateClaimV1DevnetArgs]> = [
  ["--json", "json"],
  ["--keep-scratch", "keepScratch"],
  ["--simulate", "simulate"],
  ["--send", "send"],
  ["--attempt-replay-after-send", "attemptReplayAfterSend"],
];

function parseComputeUnitLimit(value: string): number {
  if (!/^[0-9]+$/.test(value)) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --compute-unit-limit must be a decimal integer, got ${JSON.stringify(
        value
      )}`
    );
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --compute-unit-limit must be >= 1, got ${value}`
    );
  }
  if (n > MAX_PRIVATE_CLAIM_V1_CU_LIMIT) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --compute-unit-limit must be <= ${MAX_PRIVATE_CLAIM_V1_CU_LIMIT}, got ${value}`
    );
  }
  return n;
}

function rejectMainnetRpc(rpc: string): void {
  if (rpc.toLowerCase().includes("mainnet")) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --rpc mainnet URLs are not allowed, got ${JSON.stringify(
        rpc
      )}`
    );
  }
}

function requireDevnetSendRpc(rpc: string): void {
  if (!SEND_DEVNET_RPCS.has(rpc)) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --send only allows devnet RPC ("devnet", "d", or "https://api.devnet.solana.com"), got ${JSON.stringify(
        rpc
      )}`
    );
  }
}

export function parsePrivateClaimV1DevnetArgs(
  argv: string[]
): PrivateClaimV1DevnetArgs {
  const out: Partial<PrivateClaimV1DevnetArgs> = {};

  const allValueFlags = new Map<string, keyof PrivateClaimV1DevnetArgs>([
    ...REQUIRED_VALUE_FLAGS,
    ...OPTIONAL_VALUE_FLAGS,
  ]);
  const boolFlags = new Map<string, keyof PrivateClaimV1DevnetArgs>(
    BOOLEAN_FLAGS
  );

  let rawComputeUnitLimit: string | undefined;

  let i = 0;
  while (i < argv.length) {
    const flag = argv[i];
    if (flag === "--help") {
      throw new Error(
        "--help: required (all modes): --program-id --submitter --claim-input; " +
          "optional: --artifacts-dir --repo-root --json --keep-scratch; " +
          "simulate: --simulate --rpc <devnet|d|https://api.devnet.solana.com> " +
          "--expected-root <64hex> --submitter-keypair <path> " +
          "--compute-unit-limit <n> (default 200000); " +
          "send: --send --rpc <devnet|d|https://api.devnet.solana.com> " +
          "--expected-root <64hex> --submitter-keypair <path> " +
          `--compute-unit-limit <n> --confirm "${SEND_CONFIRM_PHRASE}" ` +
          `[--attempt-replay-after-send --confirm-replay "${REPLAY_CONFIRM_PHRASE}"]`
      );
    }
    if (boolFlags.has(flag)) {
      (out as Record<string, unknown>)[boolFlags.get(flag)!] = true;
      i++;
      continue;
    }
    if (flag === "--compute-unit-limit") {
      if (i + 1 >= argv.length) {
        throw new Error(
          "parsePrivateClaimV1DevnetArgs: --compute-unit-limit requires a value"
        );
      }
      rawComputeUnitLimit = argv[i + 1];
      i += 2;
      continue;
    }
    if (allValueFlags.has(flag)) {
      const key = allValueFlags.get(flag)!;
      if (i + 1 >= argv.length) {
        throw new Error(
          `parsePrivateClaimV1DevnetArgs: ${flag} requires a value`
        );
      }
      (out as Record<string, unknown>)[key] = argv[i + 1];
      i += 2;
      continue;
    }
    throw new Error(`parsePrivateClaimV1DevnetArgs: unknown flag: ${flag}`);
  }

  if (rawComputeUnitLimit !== undefined) {
    out.computeUnitLimit = parseComputeUnitLimit(rawComputeUnitLimit);
  }

  for (const [flag, key] of REQUIRED_VALUE_FLAGS) {
    if (out[key] === undefined) {
      throw new Error(
        `parsePrivateClaimV1DevnetArgs: missing required argument ${flag}`
      );
    }
  }

  // Validate --expected-root format whenever provided (any mode).
  if (
    out.expectedRoot !== undefined &&
    !/^[0-9a-fA-F]{64}$/.test(out.expectedRoot)
  ) {
    throw new Error(
      `parsePrivateClaimV1DevnetArgs: --expected-root must be exactly 64 hex characters, got ${JSON.stringify(
        out.expectedRoot
      )}`
    );
  }

  if (out.simulate === true && out.send === true) {
    throw new Error(
      "Cannot specify both --simulate and --send: a live send includes a " +
        "mandatory internal simulation rehearsal; remove --simulate to proceed."
    );
  }

  if (out.simulate === true) {
    if (!out.rpc) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --simulate requires --rpc"
      );
    }
    rejectMainnetRpc(out.rpc);
    // This is a devnet-promotion script: restrict --simulate to the same devnet
    // allowlist as --send so custom-RPC output cannot become promotion evidence.
    requireDevnetSendRpc(out.rpc);
    if (!out.expectedRoot) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --simulate requires --expected-root <64-char hex>"
      );
    }
    if (!out.submitterKeypair) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --simulate requires --submitter-keypair"
      );
    }
    if (out.computeUnitLimit === undefined) {
      out.computeUnitLimit = DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT;
    }
    if (out.confirmPhrase !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --confirm requires --send"
      );
    }
    if (out.attemptReplayAfterSend) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --attempt-replay-after-send requires --send"
      );
    }
  } else if (out.send === true) {
    if (!out.rpc) {
      throw new Error("parsePrivateClaimV1DevnetArgs: --send requires --rpc");
    }
    requireDevnetSendRpc(out.rpc);
    if (!out.expectedRoot) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --send requires --expected-root <64-char hex>"
      );
    }
    if (!out.submitterKeypair) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --send requires --submitter-keypair"
      );
    }
    if (!out.confirmPhrase) {
      throw new Error(
        `parsePrivateClaimV1DevnetArgs: --send requires --confirm "${SEND_CONFIRM_PHRASE}"`
      );
    }
    if (out.confirmPhrase !== SEND_CONFIRM_PHRASE) {
      throw new Error(
        `parsePrivateClaimV1DevnetArgs: --confirm must be exactly "${SEND_CONFIRM_PHRASE}", got ${JSON.stringify(
          out.confirmPhrase
        )}`
      );
    }
    if (out.computeUnitLimit === undefined) {
      out.computeUnitLimit = DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT;
    }
    if (out.attemptReplayAfterSend) {
      if (!out.confirmReplayPhrase) {
        throw new Error(
          `parsePrivateClaimV1DevnetArgs: --attempt-replay-after-send requires --confirm-replay "${REPLAY_CONFIRM_PHRASE}"`
        );
      }
      if (out.confirmReplayPhrase !== REPLAY_CONFIRM_PHRASE) {
        throw new Error(
          `parsePrivateClaimV1DevnetArgs: --confirm-replay must be exactly "${REPLAY_CONFIRM_PHRASE}", got ${JSON.stringify(
            out.confirmReplayPhrase
          )}`
        );
      }
    } else if (out.confirmReplayPhrase !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --confirm-replay requires --attempt-replay-after-send"
      );
    }
  } else {
    // Plan / dry-run only — nothing that touches the network or signs.
    if (out.rpc !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --rpc requires --simulate or --send"
      );
    }
    if (out.computeUnitLimit !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --compute-unit-limit requires --simulate or --send"
      );
    }
    if (out.submitterKeypair !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --submitter-keypair requires --simulate or --send"
      );
    }
    if (out.confirmPhrase !== undefined) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --confirm requires --send"
      );
    }
    if (out.attemptReplayAfterSend) {
      throw new Error(
        "parsePrivateClaimV1DevnetArgs: --attempt-replay-after-send requires --send"
      );
    }
  }

  return out as PrivateClaimV1DevnetArgs;
}

// ── Claim-input file (SECRET) ───────────────────────────────────────────────────

// The operator's out-of-repo claim-input file. It carries the note secret, the
// claim blinding, and the context preimages: this object and the circom input
// derived from it must never be logged, printed, or written into the repo.
export interface ClaimInputFile {
  note: { secret: string; denomination: string };
  membership: {
    rootBeHex: string;
    pathElementsBeHex: string[];
    pathIndices: number[];
  };
  context: {
    claimDomainCommitment: string;
    verifierContextCommitment: string;
    requestMetadataCommitment: string;
    claimBlinding: string;
  };
  params: { chainId: string; expirySlot: string; circuitVersion?: string };
}

function parseFrScalarString(value: unknown, label: string): bigint {
  if (typeof value !== "string") {
    throw new Error(`${label}: expected a decimal or 0x-hex string`);
  }
  if (/^[0-9]+$/.test(value)) return BigInt(value);
  if (/^0x[0-9a-fA-F]+$/.test(value)) return BigInt(value);
  throw new Error(
    `${label}: expected a decimal or 0x-hex string, got ${JSON.stringify(
      value
    )}`
  );
}

function normalizeHex64(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label}: expected a 64-char hex string`);
  }
  const stripped = value.startsWith("0x") ? value.slice(2) : value;
  const lower = stripped.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(lower)) {
    throw new Error(
      `${label}: expected 64-char hex, got ${JSON.stringify(value)}`
    );
  }
  return lower;
}

function readObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label}: expected an object`);
  }
  return value as Record<string, unknown>;
}

// SECURITY: contains the note secret, claim blinding, and context preimages as
// bigints — never log, print, or persist to a tracked file.
export interface ParsedClaimInput {
  note: { secret: bigint; denomination: bigint };
  membership: {
    rootBeHex: string;
    pathElementsBeHex: string[];
    pathIndices: number[];
  };
  context: {
    claimDomainCommitment: bigint;
    verifierContextCommitment: bigint;
    requestMetadataCommitment: bigint;
    claimBlinding: bigint;
  };
  params: { chainId: bigint; expirySlot: bigint; circuitVersion: bigint };
}

/**
 * Read and shape-validate the claim-input file into the argument set the shared
 * circom-input builder expects. Deep field-element validation is left to the
 * builder. SECURITY: the returned object is secret material.
 */
export function readClaimInputFile(raw: unknown): ParsedClaimInput {
  const obj = readObject(raw, "claim-input");
  const note = readObject(obj.note, "claim-input.note");
  const membership = readObject(obj.membership, "claim-input.membership");
  const context = readObject(obj.context, "claim-input.context");
  const params = readObject(obj.params, "claim-input.params");

  if (!Array.isArray(membership.pathElementsBeHex)) {
    throw new Error(
      "claim-input.membership.pathElementsBeHex must be an array"
    );
  }
  if (!Array.isArray(membership.pathIndices)) {
    throw new Error("claim-input.membership.pathIndices must be an array");
  }
  for (const idx of membership.pathIndices) {
    if (idx !== 0 && idx !== 1) {
      throw new Error(
        "claim-input.membership.pathIndices entries must each be 0 or 1"
      );
    }
  }

  const circuitVersion =
    params.circuitVersion === undefined
      ? PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION
      : parseFrScalarString(
          params.circuitVersion,
          "claim-input.params.circuitVersion"
        );

  return {
    note: {
      secret: parseFrScalarString(note.secret, "claim-input.note.secret"),
      denomination: parseFrScalarString(
        note.denomination,
        "claim-input.note.denomination"
      ),
    },
    membership: {
      rootBeHex: normalizeHex64(
        membership.rootBeHex,
        "claim-input.membership.rootBeHex"
      ),
      pathElementsBeHex: membership.pathElementsBeHex.map((e, i) =>
        normalizeHex64(e, `claim-input.membership.pathElementsBeHex[${i}]`)
      ),
      pathIndices: membership.pathIndices as number[],
    },
    context: {
      claimDomainCommitment: parseFrScalarString(
        context.claimDomainCommitment,
        "claim-input.context.claimDomainCommitment"
      ),
      verifierContextCommitment: parseFrScalarString(
        context.verifierContextCommitment,
        "claim-input.context.verifierContextCommitment"
      ),
      requestMetadataCommitment: parseFrScalarString(
        context.requestMetadataCommitment,
        "claim-input.context.requestMetadataCommitment"
      ),
      claimBlinding: parseFrScalarString(
        context.claimBlinding,
        "claim-input.context.claimBlinding"
      ),
    },
    params: {
      chainId: parseFrScalarString(
        params.chainId,
        "claim-input.params.chainId"
      ),
      expirySlot: parseFrScalarString(
        params.expirySlot,
        "claim-input.params.expirySlot"
      ),
      circuitVersion,
    },
  };
}

// ── Pure derivation (no proof, no network) ──────────────────────────────────────

export interface PrivateClaimV1Derivation {
  programId: PublicKey;
  submitter: PublicKey;
  configPda: PublicKey;
  markerPda: PublicKey;
  claimRootBeHex: string;
  claimNullifierBeHex: string;
  claimIntentHashBeHex: string;
  claimContextCommitmentBeHex: string;
  publicSignals: [string, string, string];
  expirySlot: bigint;
  circuitVersion: bigint;
  chainId: bigint;
  // SECURITY: secret circom input. Never log, print, or persist to the repo.
  circomInput: PrivateClaimV1CircomInput;
}

export interface PrivateClaimV1DevnetDeps {
  readFileSync?: (p: string) => string;
  cwd?: () => string;
  sha256File?: (p: string) => string;
  existsSync?: (p: string) => boolean;
  listDir?: (dir: string) => string[];
  initPoseidon?: () => Promise<void>;
  createSimulateConnection?: (rpc: string) => PrivateClaimV1SimulateConnection;
  createSendConnection?: (rpc: string) => PrivateClaimV1SendConnection;
  proofProvider?: ClaimProofProvider;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

/**
 * Derive the public claim values and PDAs from the secret claim-input file.
 * Pure and offline: reuses the shared prover library (buildPrivateClaimV1CircomInput)
 * and generates no proof and opens no connection. Requires Poseidon init.
 */
export async function derivePrivateClaimV1(
  args: PrivateClaimV1DevnetArgs,
  deps: PrivateClaimV1DevnetDeps = {}
): Promise<PrivateClaimV1Derivation> {
  const rfSync =
    deps.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const baseDir = (deps.cwd ?? (() => process.cwd()))();
  const repoRoot = args.repoRoot ?? baseDir;

  // The claim-input file must live outside the repository — it holds secrets.
  const resolvedInput = path.resolve(baseDir, args.claimInput);
  const resolvedRepo = path.resolve(repoRoot);
  if (
    resolvedInput === resolvedRepo ||
    resolvedInput.startsWith(resolvedRepo + path.sep)
  ) {
    throw new Error(
      "private_claim_v1_devnet: the claim-input file must not be inside the " +
        "repository (it holds the note secret and claim blinding). Move it to " +
        "an out-of-repo location."
    );
  }

  let rawText: string;
  try {
    rawText = rfSync(args.claimInput);
  } catch (e) {
    throw new Error(
      `private_claim_v1_devnet: cannot read claim-input file: ${
        (e as Error).message
      }`
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (e) {
    throw new Error(
      `private_claim_v1_devnet: claim-input file is not valid JSON: ${
        (e as Error).message
      }`
    );
  }

  const input = readClaimInputFile(parsedJson);

  const programId = parsePubkey(args.programId, "program-id");
  const submitter = parsePubkey(args.submitter, "submitter");
  const configPda = derivePrivateClaimV1ConfigPda(programId);

  await (deps.initPoseidon ?? initPoseidon)();

  const build = buildPrivateClaimV1CircomInput({
    note: input.note,
    membership: input.membership,
    accounts: {
      programId: programId.toBase58(),
      configPda: configPda.toBase58(),
      submitter: submitter.toBase58(),
    },
    context: input.context,
    params: {
      chainId: input.params.chainId,
      expirySlot: input.params.expirySlot,
      circuitVersion: input.params.circuitVersion,
    },
  });

  const normalized = normalizePrivateClaimV1PublicJson(build.publicSignals);
  const claimRootBeHex = normalized.claim_root_be_hex;
  const claimNullifierBeHex = normalized.claim_nullifier_be_hex;
  const claimIntentHashBeHex = normalized.claim_intent_hash_be_hex;
  const claimContextCommitmentBeHex =
    build.internal.claim_context_commitment_be_hex;

  if (args.expectedRoot !== undefined) {
    const expected = args.expectedRoot.toLowerCase();
    if (expected !== claimRootBeHex) {
      throw new Error(
        `private_claim_v1_devnet: --expected-root mismatch: CLI says ${expected}, claim derives ${claimRootBeHex}`
      );
    }
  }

  const markerPda = derivePrivateClaimV1MarkerPda(
    programId,
    claimNullifierBeHex
  );

  return {
    programId,
    submitter,
    configPda,
    markerPda,
    claimRootBeHex,
    claimNullifierBeHex,
    claimIntentHashBeHex,
    claimContextCommitmentBeHex,
    publicSignals: build.publicSignals,
    expirySlot: input.params.expirySlot,
    circuitVersion: input.params.circuitVersion,
    chainId: input.params.chainId,
    circomInput: build.input,
  };
}

// ── Retained-artifact verification (fail-closed, hashes only) ───────────────────

export interface RetainedArtifactVerification {
  vkSha256: string;
  zkeyPath: string;
  wasmPath: string;
  generateWitnessPath: string;
  witnessCalculatorPath: string;
}

interface ArtifactDeps {
  readFileSync: (p: string) => string;
  sha256File: (p: string) => string;
  existsSync: (p: string) => boolean;
  listDir: (dir: string) => string[];
}

function defaultSha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

/** Recursively list a directory as forward-slash relative paths (mirrors Stage 5C). */
function defaultListDir(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name), prefix + e.name + "/");
      else out.push(prefix + e.name);
    }
  };
  walk(dir, "");
  return out;
}

/**
 * Re-verify the retained proving artifacts fail-closed by hash before any proof
 * generation: the committed manifest and Rust VK-module header must pin the same
 * VK sha256, the retained metadata must agree, and the zkey/wasm bytes must hash
 * to the pinned values. Does not run snarkjs and does not export the VK — the
 * exported-VK hash gate happens inside the proof provider once snarkjs exists.
 */
export function verifyRetainedArtifacts(
  artifactsDir: string,
  deps?: Partial<ArtifactDeps>
): RetainedArtifactVerification {
  const readFileSync =
    deps?.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const sha256File = deps?.sha256File ?? defaultSha256File;
  const existsSync = deps?.existsSync ?? ((p: string) => fs.existsSync(p));
  const listDir = deps?.listDir ?? defaultListDir;

  const assertEqual = (actual: string, expected: string, label: string) => {
    if (actual !== expected) {
      throw new Error(
        `verifyRetainedArtifacts: ${label} mismatch: expected ${expected}, got ${actual}`
      );
    }
  };

  const manifest = JSON.parse(readFileSync(MANIFEST_PATH)) as {
    circuit: string;
    status: string;
    proving_key_hash_sha256: string;
    verification_key_hash_sha256: string;
    public_inputs_order: string[];
  };
  assertEqual(manifest.circuit, "PRIVATE_CLAIM_V1", "manifest.circuit");
  assertEqual(manifest.status, "integrated-devnet-alpha", "manifest.status");
  assertEqual(
    JSON.stringify(manifest.public_inputs_order),
    JSON.stringify(["claim_root", "claim_nullifier", "claim_intent_hash"]),
    "manifest.public_inputs_order"
  );

  const rustModule = readFileSync(RUST_VK_MODULE_PATH);
  const headerMatch = rustModule.match(/VK sha256: ([0-9a-f]{64})/);
  if (!headerMatch) {
    throw new Error(
      "verifyRetainedArtifacts: zk_vk_private_claim_v1.rs VK sha256 header missing"
    );
  }
  assertEqual(
    headerMatch[1],
    manifest.verification_key_hash_sha256,
    "Rust VK module header VK hash == manifest VK hash"
  );

  for (const rel of RETAINED_FILES) {
    if (!existsSync(path.join(artifactsDir, rel))) {
      throw new Error(
        `verifyRetainedArtifacts: retained artifact missing (${rel})`
      );
    }
  }

  // Fail-closed on extra files: the retained directory must contain nothing
  // beyond the expected Stage 5B set (matches the Stage 5C retention discipline).
  const expectedSet = new Set<string>(RETAINED_FILES);
  const extra = listDir(artifactsDir).filter((rel) => !expectedSet.has(rel));
  if (extra.length > 0) {
    throw new Error(
      `verifyRetainedArtifacts: unexpected extra file(s) in the retained ` +
        `artifact directory: ${extra.sort().join(", ")}`
    );
  }

  const metadata = JSON.parse(
    readFileSync(path.join(artifactsDir, "metadata.json"))
  ) as {
    circuit: string;
    proving_key_hash_sha256: string;
    wasm_hash_sha256: string;
    verification_key_hash_sha256: string;
  };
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
  const witnessCalculatorPath = path.join(
    artifactsDir,
    "PRIVATE_CLAIM_V1_js",
    "witness_calculator.js"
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
    vkSha256: manifest.verification_key_hash_sha256,
    zkeyPath,
    wasmPath,
    generateWitnessPath,
    witnessCalculatorPath,
  };
}

export function defaultArtifactsDir(vkSha256: string): string {
  // Segments are joined at runtime; the combined path never appears as a source
  // literal, so no local artifact path is leaked into the repository.
  return path.join(
    os.homedir(),
    ".local",
    "share",
    "cirrus",
    "zk_artifacts",
    "private_claim_v1",
    "devnet-alpha",
    vkSha256
  );
}

/**
 * Resolve the retained-artifact directory, then verify it fail-closed. When
 * --artifacts-dir is omitted, the committed manifest's VK sha256 is read FIRST
 * and used to derive defaultArtifactsDir(vkSha256) — so the default location is
 * verified, never an empty path.
 */
export function resolveRetainedArtifacts(
  artifactsDirArg: string | undefined,
  deps?: Partial<ArtifactDeps>
): { artifactsDir: string; verification: RetainedArtifactVerification } {
  const readFileSync =
    deps?.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));
  let artifactsDir = artifactsDirArg;
  if (!artifactsDir) {
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH)) as {
      verification_key_hash_sha256?: unknown;
    };
    const vk = manifest.verification_key_hash_sha256;
    if (typeof vk !== "string" || !/^[0-9a-f]{64}$/.test(vk)) {
      throw new Error(
        "resolveRetainedArtifacts: manifest verification_key_hash_sha256 is missing or malformed"
      );
    }
    artifactsDir = defaultArtifactsDir(vk);
  }
  const verification = verifyRetainedArtifacts(artifactsDir, deps);
  return { artifactsDir, verification };
}

// ── Instruction builder (pure, locked layout) ───────────────────────────────────

export interface PrivateClaimV1InstructionParams {
  programId: PublicKey;
  submitter: PublicKey;
  configPda: PublicKey;
  proofA: Uint8Array;
  proofB: Uint8Array;
  proofC: Uint8Array;
  claimRootBeHex: string;
  claimNullifierBeHex: string;
  claimIntentHashBeHex: string;
  claimContextCommitmentBeHex: string;
  expirySlot: bigint;
  circuitVersion: bigint;
}

export function buildPrivateClaimV1Instruction(
  p: PrivateClaimV1InstructionParams
): { instruction: TransactionInstruction; markerPda: PublicKey } {
  if (p.proofA.length !== 64) {
    throw new Error(`buildPrivateClaimV1Instruction: proofA must be 64 bytes`);
  }
  if (p.proofB.length !== 128) {
    throw new Error(`buildPrivateClaimV1Instruction: proofB must be 128 bytes`);
  }
  if (p.proofC.length !== 64) {
    throw new Error(`buildPrivateClaimV1Instruction: proofC must be 64 bytes`);
  }

  const claimNullifier = hexToBytes32(p.claimNullifierBeHex);
  const data = Buffer.concat([
    PRIVATE_CLAIM_DISCRIMINATOR,
    Buffer.from(p.proofA),
    Buffer.from(p.proofB),
    Buffer.from(p.proofC),
    hexToBytes32(p.claimRootBeHex),
    claimNullifier,
    hexToBytes32(p.claimIntentHashBeHex),
    hexToBytes32(p.claimContextCommitmentBeHex),
    u64Le(p.expirySlot),
    u64Le(p.circuitVersion),
  ]);
  if (data.length !== PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN) {
    throw new Error(
      `buildPrivateClaimV1Instruction: data length ${data.length} !== ${PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN}`
    );
  }

  const markerPda = PublicKey.findProgramAddressSync(
    [Buffer.from("nullifier"), claimNullifier],
    p.programId
  )[0];

  const instruction = new TransactionInstruction({
    programId: p.programId,
    keys: [
      { pubkey: p.submitter, isSigner: true, isWritable: true },
      { pubkey: p.configPda, isSigner: false, isWritable: false },
      { pubkey: markerPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data,
  });
  return { instruction, markerPda };
}

// The three required negative variants. Each perturbs exactly one field that the
// on-chain deterministic pre-verifier checks BEFORE Groth16, so a correctly
// deployed program rejects every one of them regardless of proof validity.
export type NegativeVariantName =
  | "wrong_intent_hash"
  | "expired_slot"
  | "wrong_circuit_version";

export const NEGATIVE_VARIANT_EXPECTED_ERROR: Record<
  NegativeVariantName,
  string
> = {
  wrong_intent_hash: "ClaimIntentHashMismatch",
  expired_slot: "ClaimExpired",
  wrong_circuit_version: "InvalidCircuitVersion",
};

export function applyNegativeVariant(
  base: PrivateClaimV1InstructionParams,
  variant: NegativeVariantName
): PrivateClaimV1InstructionParams {
  switch (variant) {
    case "wrong_intent_hash":
      return {
        ...base,
        claimIntentHashBeHex: flipCanonicalFr(base.claimIntentHashBeHex),
      };
    case "expired_slot":
      return { ...base, expirySlot: 1n };
    case "wrong_circuit_version":
      return { ...base, circuitVersion: 2n };
    default:
      throw new Error(`applyNegativeVariant: unknown variant ${variant}`);
  }
}

// ── Simulation transaction builder ──────────────────────────────────────────────

export function buildPrivateClaimV1SimulationTransaction(input: {
  submitter: PublicKey;
  recentBlockhash: string;
  computeUnitLimit: number;
  claimInstruction: TransactionInstruction;
}): Transaction {
  if (!(input.submitter instanceof PublicKey)) {
    throw new Error(
      "buildPrivateClaimV1SimulationTransaction: submitter must be a PublicKey"
    );
  }
  if (
    typeof input.recentBlockhash !== "string" ||
    input.recentBlockhash.length === 0
  ) {
    throw new Error(
      "buildPrivateClaimV1SimulationTransaction: recentBlockhash must be a non-empty string"
    );
  }
  if (
    !Number.isSafeInteger(input.computeUnitLimit) ||
    input.computeUnitLimit < 1 ||
    input.computeUnitLimit > MAX_PRIVATE_CLAIM_V1_CU_LIMIT
  ) {
    throw new Error(
      `buildPrivateClaimV1SimulationTransaction: computeUnitLimit must be in [1, ${MAX_PRIVATE_CLAIM_V1_CU_LIMIT}], got ${input.computeUnitLimit}`
    );
  }
  if (!(input.claimInstruction instanceof TransactionInstruction)) {
    throw new Error(
      "buildPrivateClaimV1SimulationTransaction: claimInstruction must be a TransactionInstruction"
    );
  }

  const tx = new Transaction();
  tx.feePayer = input.submitter;
  tx.recentBlockhash = input.recentBlockhash;
  tx.add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: input.computeUnitLimit })
  );
  tx.add(input.claimInstruction);
  return tx;
}

// ── Proof provider (injectable seam) ────────────────────────────────────────────

// The one part of the flow that genuinely cannot run in a network-free,
// proof-free test: producing a verified Groth16 proof from the retained external
// artifacts. It is injected so tests supply synthetic proof material; the real
// provider mirrors the verified Stage 5C proof pipeline.
export interface ClaimProofRequest {
  artifactsDir: string;
  // SECURITY: secret circom input. The provider writes it only to the 0700
  // scratch input.json and deletes it; it is never returned or logged.
  circomInput: PrivateClaimV1CircomInput;
  expectedPublicSignals: [string, string, string];
  repoRoot: string;
  keepScratch: boolean;
}

export interface ClaimProofResult {
  proof: ZkProofJson;
  publicSignals: [string, string, string];
  vkSha256: string;
  localVerifyOk: boolean;
  tamperedRejected: boolean;
  scratchDeleted: boolean;
  repoScanClean: boolean;
}

export interface ClaimProofProvider {
  generate(req: ClaimProofRequest): Promise<ClaimProofResult>;
}

function runSubprocess(
  cmd: string,
  args: string[],
  options: { cwd?: string; allowFailure?: boolean } = {}
): { status: number } {
  const result = spawnSync(cmd, args, {
    cwd: options.cwd,
    encoding: "utf-8",
    stdio: "pipe",
  });
  if (result.error) {
    throw new Error(`${cmd}: ${result.error.message}`);
  }
  if (result.status !== 0 && !options.allowFailure) {
    // Deliberately omit stdout/stderr: subprocess output can echo the scratch
    // input.json path and other local paths we never print.
    throw new Error(
      `${cmd} ${args[0] ?? ""} exited with status ${result.status}`
    );
  }
  return { status: result.status ?? -1 };
}

/**
 * Fail if any proving/proof/witness artifact exists under the repo path.
 * Mirrors the Stage 5C rehearsal scan (exact-name json patterns so committed
 * fixtures are not matched); excludes the usual gitignored local dirs.
 */
function scanRepoForArtifacts(repoRoot: string): boolean {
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
    { cwd: repoRoot, encoding: "utf-8", stdio: "pipe" }
  );
  return (result.stdout ?? "").trim().length === 0;
}

/**
 * The real proof provider: verify retained artifacts, install a pinned snarkjs
 * in an out-of-repo 0700 scratch dir, hash-gate the exported VK, generate the
 * witness and proof, verify locally, reject a tampered public signal, scan the
 * repo for leaked artifacts, and delete the scratch dir. Not exercised by the
 * network-free tests (it needs the real artifacts + snarkjs); it faithfully
 * mirrors scripts/ops/private_claim_v1_stage5c_rehearsal.ts.
 */
export function createRetainedArtifactClaimProofProvider(): ClaimProofProvider {
  return {
    async generate(req: ClaimProofRequest): Promise<ClaimProofResult> {
      const retained = verifyRetainedArtifacts(req.artifactsDir);

      const scratch = fs.mkdtempSync(
        path.join(os.tmpdir(), "private_claim_v1_devnet-")
      );
      fs.chmodSync(scratch, 0o700);
      let scratchDeleted = false;
      try {
        const toolchain = path.join(scratch, "toolchain");
        fs.mkdirSync(toolchain);
        runSubprocess("npm", ["init", "-y"], { cwd: toolchain });
        runSubprocess(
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
        if (!fs.existsSync(snarkjsCli)) {
          throw new Error("snarkjs cli not found after install");
        }

        // Exported-VK hash gate (fail-closed).
        const vkJsonPath = path.join(scratch, "verification_key.json");
        runSubprocess("node", [
          snarkjsCli,
          "zkey",
          "export",
          "verificationkey",
          retained.zkeyPath,
          vkJsonPath,
        ]);
        fs.chmodSync(vkJsonPath, 0o600);
        if (defaultSha256File(vkJsonPath) !== retained.vkSha256) {
          throw new Error(
            "exported VK sha256 does not match the committed Stage 5B VK sha256"
          );
        }

        // Witness + proof from the retained artifacts, secrets confined to scratch.
        const inputJsonPath = path.join(scratch, "input.json");
        fs.writeFileSync(inputJsonPath, JSON.stringify(req.circomInput), {
          mode: 0o600,
        });
        const witnessPath = path.join(scratch, "witness.wtns");
        const proofJsonPath = path.join(scratch, "proof.json");
        const publicJsonPath = path.join(scratch, "public.json");
        runSubprocess("node", [
          retained.generateWitnessPath,
          retained.wasmPath,
          inputJsonPath,
          witnessPath,
        ]);
        fs.chmodSync(witnessPath, 0o600);
        runSubprocess("node", [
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

        // Local verify (positive) + tampered public-signal rejection.
        runSubprocess("node", [
          snarkjsCli,
          "groth16",
          "verify",
          vkJsonPath,
          publicJsonPath,
          proofJsonPath,
        ]);
        const localVerifyOk = true;

        const publicSignals = JSON.parse(
          fs.readFileSync(publicJsonPath, "utf8")
        ) as string[];
        const tampered = [...publicSignals];
        tampered[2] = (
          (BigInt(tampered[2]) + 1n) %
          BN254_FR_MODULUS
        ).toString();
        const tamperedPath = path.join(scratch, "public_tampered.json");
        fs.writeFileSync(tamperedPath, JSON.stringify(tampered), {
          mode: 0o600,
        });
        const tamperedVerify = runSubprocess(
          "node",
          [
            snarkjsCli,
            "groth16",
            "verify",
            vkJsonPath,
            tamperedPath,
            proofJsonPath,
          ],
          { allowFailure: true }
        );
        const tamperedRejected = tamperedVerify.status !== 0;

        const proof = JSON.parse(
          fs.readFileSync(proofJsonPath, "utf8")
        ) as ZkProofJson;

        if (!req.keepScratch) {
          fs.rmSync(scratch, { recursive: true, force: true });
          scratchDeleted = !fs.existsSync(scratch);
        }

        const repoScanClean = scanRepoForArtifacts(req.repoRoot);

        return {
          proof,
          publicSignals: publicSignals as [string, string, string],
          vkSha256: retained.vkSha256,
          localVerifyOk,
          tamperedRejected,
          scratchDeleted,
          repoScanClean,
        };
      } finally {
        if (!req.keepScratch && fs.existsSync(scratch)) {
          fs.rmSync(scratch, { recursive: true, force: true });
        }
      }
    },
  };
}

// ── Connection seams ────────────────────────────────────────────────────────────

export interface PrivateClaimV1SimulateConnection {
  getLatestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight?: number;
  }>;
  simulateTransaction(tx: Transaction): Promise<{
    value: { err: unknown; logs?: string[] | null; unitsConsumed?: number };
  }>;
  getConfigChainId(configPda: PublicKey): Promise<bigint | null>;
  getConfigAllowedRoots(configPda: PublicKey): Promise<string[]>;
}

export interface PrivateClaimV1SendConnection
  extends PrivateClaimV1SimulateConnection {
  getSlot(): Promise<number>;
  getNullifierMarkerExists(pubkey: PublicKey): Promise<boolean>;
  getNullifierMarkerUsed(pubkey: PublicKey): Promise<boolean | null>;
  sendRawTransaction(
    rawTransaction: Buffer,
    opts: { skipPreflight: boolean }
  ): Promise<string>;
  confirmTransaction(
    opts: {
      signature: string;
      blockhash: string;
      lastValidBlockHeight: number;
    },
    commitment: "confirmed"
  ): Promise<{ value: { err: unknown } }>;
  getTransactionLogs(signature: string): Promise<string[] | null>;
}

// VerifierConfig account layout (must match state.rs / withdraw_zk_devnet.ts):
// [0,8) disc; [8,40) admin; [40,72) attester; [72,104) root_submitter;
// [104,112) chain_id u64 LE; [112) paused; [113) threshold; [114,118) verifier
// vec len; verifier pubkeys; then allowed_roots vec len; then roots (32 each).
function parseConfigChainId(data: Buffer): bigint | null {
  if (data.length < 112) return null;
  return data.readBigUInt64LE(104);
}

function parseAllowedRootsFromConfigAccount(data: Buffer): string[] {
  try {
    let offset = 8 + 32 + 32 + 32 + 8 + 1 + 1; // 114
    if (data.length < offset + 4) return [];
    const vpLen = data.readUInt32LE(offset);
    offset += 4 + vpLen * 32;
    if (data.length < offset + 4) return [];
    const arLen = data.readUInt32LE(offset);
    offset += 4;
    if (data.length < offset + arLen * 32) return [];
    const roots: string[] = [];
    for (let i = 0; i < arLen; i++) {
      roots.push(data.subarray(offset, offset + 32).toString("hex"));
      offset += 32;
    }
    return roots;
  } catch {
    return [];
  }
}

function resolveDevnetRpcUrl(rpc: string): string {
  if (rpc === "devnet" || rpc === "d") return "https://api.devnet.solana.com";
  return rpc;
}

export function createPrivateClaimV1SimulateConnection(
  rpc: string
): PrivateClaimV1SimulateConnection {
  const connection = new Connection(resolveDevnetRpcUrl(rpc), "confirmed");
  return {
    async getLatestBlockhash() {
      return connection.getLatestBlockhash("confirmed");
    },
    async simulateTransaction(tx: Transaction) {
      return connection.simulateTransaction(tx);
    },
    async getConfigChainId(configPda: PublicKey) {
      const info = await connection.getAccountInfo(configPda, "confirmed");
      if (!info) return null;
      return parseConfigChainId(
        Buffer.isBuffer(info.data) ? info.data : Buffer.from(info.data)
      );
    },
    async getConfigAllowedRoots(configPda: PublicKey) {
      const info = await connection.getAccountInfo(configPda, "confirmed");
      if (!info) return [];
      return parseAllowedRootsFromConfigAccount(
        Buffer.isBuffer(info.data) ? info.data : Buffer.from(info.data)
      );
    },
  };
}

export function createPrivateClaimV1SendConnection(
  rpc: string
): PrivateClaimV1SendConnection {
  const connection = new Connection(resolveDevnetRpcUrl(rpc), "confirmed");
  const base = createPrivateClaimV1SimulateConnection(rpc);
  return {
    ...base,
    async getSlot() {
      return connection.getSlot("confirmed");
    },
    async getNullifierMarkerExists(pubkey: PublicKey) {
      const info = await connection.getAccountInfo(pubkey, "confirmed");
      return info !== null;
    },
    async getNullifierMarkerUsed(pubkey: PublicKey) {
      const info = await connection.getAccountInfo(pubkey, "confirmed");
      if (!info) return null;
      const data = Buffer.isBuffer(info.data)
        ? info.data
        : Buffer.from(info.data);
      if (data.length < 9) return null;
      return data[8] === 1;
    },
    async sendRawTransaction(
      rawTransaction: Buffer,
      opts: { skipPreflight: boolean }
    ) {
      return connection.sendRawTransaction(rawTransaction, opts);
    },
    async confirmTransaction(
      opts: {
        signature: string;
        blockhash: string;
        lastValidBlockHeight: number;
      },
      commitment: "confirmed"
    ) {
      return connection.confirmTransaction(opts, commitment);
    },
    async getTransactionLogs(signature: string) {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      return tx?.meta?.logMessages ?? null;
    },
  };
}

// ── Shared claim assembly ───────────────────────────────────────────────────────

interface AssembledClaim {
  derivation: PrivateClaimV1Derivation;
  proof: ClaimProofResult;
  baseParams: PrivateClaimV1InstructionParams;
  positive: { instruction: TransactionInstruction; markerPda: PublicKey };
}

/**
 * Generate the proof (injected), fail-closed on the local verify / tamper-reject
 * / repo-scan flags, cross-check the proof's public signals against the offline
 * derivation, encode the proof, and build the positive instruction. Shared by
 * simulate and send.
 */
async function assembleClaim(
  args: PrivateClaimV1DevnetArgs,
  derivation: PrivateClaimV1Derivation,
  deps: PrivateClaimV1DevnetDeps
): Promise<AssembledClaim> {
  const provider =
    deps.proofProvider ?? createRetainedArtifactClaimProofProvider();
  const baseDir = (deps.cwd ?? (() => process.cwd()))();
  const repoRoot = path.resolve(args.repoRoot ?? baseDir);

  const artifactDeps: Partial<ArtifactDeps> = {
    readFileSync: deps.readFileSync,
    sha256File: deps.sha256File,
    existsSync: deps.existsSync,
    listDir: deps.listDir,
  };
  const { artifactsDir, verification: retained } = resolveRetainedArtifacts(
    args.artifactsDir,
    artifactDeps
  );

  const proof = await provider.generate({
    artifactsDir,
    circomInput: derivation.circomInput,
    expectedPublicSignals: derivation.publicSignals,
    repoRoot,
    keepScratch: args.keepScratch === true,
  });

  if (!proof.localVerifyOk) {
    throw new Error(
      "private_claim_v1_devnet: local snarkjs verify did not pass — refusing to proceed"
    );
  }
  if (!proof.tamperedRejected) {
    throw new Error(
      "private_claim_v1_devnet: tampered public signal was NOT rejected — refusing to proceed"
    );
  }
  if (!args.keepScratch && !proof.scratchDeleted) {
    throw new Error(
      "private_claim_v1_devnet: scratch dir was not deleted — refusing to proceed"
    );
  }
  if (!proof.repoScanClean) {
    throw new Error(
      "private_claim_v1_devnet: generated artifacts found in the repo — refusing to proceed"
    );
  }
  if (
    proof.publicSignals.length !== PRIVATE_CLAIM_V1_PUBLIC_INPUT_COUNT ||
    JSON.stringify(proof.publicSignals) !==
      JSON.stringify(derivation.publicSignals)
  ) {
    throw new Error(
      "private_claim_v1_devnet: proof public signals do not match the offline-derived claim values"
    );
  }
  if (proof.vkSha256 !== retained.vkSha256) {
    throw new Error(
      "private_claim_v1_devnet: proof VK sha256 does not match the verified retained VK"
    );
  }

  const encoded = encodeSnarkjsGroth16Proof(proof.proof);
  const baseParams: PrivateClaimV1InstructionParams = {
    programId: derivation.programId,
    submitter: derivation.submitter,
    configPda: derivation.configPda,
    proofA: Uint8Array.from(encoded.proofA),
    proofB: Uint8Array.from(encoded.proofB),
    proofC: Uint8Array.from(encoded.proofC),
    claimRootBeHex: derivation.claimRootBeHex,
    claimNullifierBeHex: derivation.claimNullifierBeHex,
    claimIntentHashBeHex: derivation.claimIntentHashBeHex,
    claimContextCommitmentBeHex: derivation.claimContextCommitmentBeHex,
    expirySlot: derivation.expirySlot,
    circuitVersion: derivation.circuitVersion,
  };

  // A claim moves nothing — assert no settlement surface in what we submit.
  assertPrivateClaimV1NoSettlementFields(
    {
      claim_root: derivation.claimRootBeHex,
      claim_nullifier: derivation.claimNullifierBeHex,
      claim_intent_hash: derivation.claimIntentHashBeHex,
      claim_context_commitment: derivation.claimContextCommitmentBeHex,
      expiry_slot: derivation.expirySlot.toString(),
      circuit_version: derivation.circuitVersion.toString(),
    },
    "instructionArgs"
  );

  const positive = buildPrivateClaimV1Instruction(baseParams);
  return { derivation, proof, baseParams, positive };
}

// True if a specific on-chain error name is evidenced by the simulation/confirm
// logs or the raw error value (Anchor surfaces the name in "Error Code: <Name>").
function errorEvidenced(
  errorName: string,
  logs: string[] | null | undefined,
  err: unknown
): boolean {
  const inLogs = (logs ?? []).some((l) => l.includes(errorName));
  const inErr = err != null && JSON.stringify(err).includes(errorName);
  return inLogs || inErr;
}

function logsContainEvent(logs: string[] | null | undefined): boolean {
  return (logs ?? []).some((l) => l.startsWith("Program data:"));
}

interface NegativeSimulationOutcome {
  variant: NegativeVariantName;
  expectedError: string;
  rejected: boolean;
  matchedExpectedError: boolean;
  err: unknown;
}

// A negative variant "passes" only when it is rejected AND rejected for the
// expected on-chain reason. Every variant is signed by the submitter so the
// simulated transaction is the one the operator would actually submit.
async function runNegativeSimulations(
  connection: PrivateClaimV1SimulateConnection,
  base: PrivateClaimV1InstructionParams,
  signer: Keypair,
  blockhash: string,
  computeUnitLimit: number
): Promise<NegativeSimulationOutcome[]> {
  const variants: NegativeVariantName[] = [
    "wrong_intent_hash",
    "expired_slot",
    "wrong_circuit_version",
  ];
  const outcomes: NegativeSimulationOutcome[] = [];
  for (const variant of variants) {
    const { instruction } = buildPrivateClaimV1Instruction(
      applyNegativeVariant(base, variant)
    );
    const tx = buildPrivateClaimV1SimulationTransaction({
      submitter: base.submitter,
      recentBlockhash: blockhash,
      computeUnitLimit,
      claimInstruction: instruction,
    });
    tx.sign(signer);
    const sim = await connection.simulateTransaction(tx);
    const expectedError = NEGATIVE_VARIANT_EXPECTED_ERROR[variant];
    const rejected = sim.value.err != null;
    outcomes.push({
      variant,
      expectedError,
      rejected,
      matchedExpectedError:
        rejected &&
        errorEvidenced(expectedError, sim.value.logs, sim.value.err),
      err: sim.value.err,
    });
  }
  return outcomes;
}

// Sign + run the positive simulation. It passes only when there is no error AND
// no event is emitted (a PRIVATE_CLAIM_V1 claim must emit nothing).
async function runPositiveSimulation(
  connection: PrivateClaimV1SimulateConnection,
  positive: TransactionInstruction,
  submitter: PublicKey,
  signer: Keypair,
  blockhash: string,
  computeUnitLimit: number
): Promise<{
  ok: boolean;
  err: unknown;
  event: boolean;
  logs: string[];
  unitsConsumed?: number;
}> {
  const tx = buildPrivateClaimV1SimulationTransaction({
    submitter,
    recentBlockhash: blockhash,
    computeUnitLimit,
    claimInstruction: positive,
  });
  tx.sign(signer);
  const sim = await connection.simulateTransaction(tx);
  const logs = sim.value.logs ?? [];
  const event = logsContainEvent(logs);
  return {
    ok: sim.value.err == null && !event,
    err: sim.value.err,
    event,
    logs,
    unitsConsumed: sim.value.unitsConsumed,
  };
}

// Load the submitter keypair and require its pubkey to equal --submitter.
function loadSubmitterKeypairChecked(
  keypairPath: string,
  submitter: PublicKey,
  rfSync: (p: string) => string
): Keypair {
  let kp: Keypair;
  try {
    kp = Keypair.fromSecretKey(
      Uint8Array.from(JSON.parse(rfSync(keypairPath)))
    );
  } catch (e) {
    throw new Error(
      `private_claim_v1_devnet: failed to load submitter keypair: ${
        (e as Error).message
      }`
    );
  }
  if (kp.publicKey.toBase58() !== submitter.toBase58()) {
    throw new Error(
      `private_claim_v1_devnet: submitter-keypair pubkey ${kp.publicKey.toBase58()} does not match --submitter ${submitter.toBase58()}`
    );
  }
  return kp;
}

// Read + require the on-chain config chain_id and compare to the claim's. A
// missing/unparseable chain_id is fatal — null is never treated as acceptable.
async function assertConfigChainId(
  connection: PrivateClaimV1SimulateConnection,
  configPda: PublicKey,
  expected: bigint
): Promise<void> {
  let onchain: bigint | null;
  try {
    onchain = await connection.getConfigChainId(configPda);
  } catch (e) {
    throw new Error(
      `private_claim_v1_devnet: failed to read on-chain chain_id: ${
        (e as Error).message
      }`
    );
  }
  if (onchain === null) {
    throw new Error(
      "private_claim_v1_devnet: on-chain config chain_id could not be read or parsed — refusing to proceed"
    );
  }
  if (onchain !== expected) {
    throw new Error(
      `private_claim_v1_devnet: chain_id mismatch: claim uses ${expected}, on-chain config has ${onchain}`
    );
  }
}

// ── Printers (public values only; paths and secrets are never printed) ──────────

function printDisclaimers(stderr: (line: string) => void): void {
  for (const line of PRIVATE_CLAIM_V1_DEVNET_DISCLAIMERS) {
    stderr(`note: ${line}`);
  }
}

// ── Internal argument validation ────────────────────────────────────────────────
// Re-assert the security-critical invariants inside the exported run functions
// so a direct caller (bypassing parsePrivateClaimV1DevnetArgs) cannot skip the
// devnet allowlist, the confirm phrase, or the required inputs.

function assertSimulateArgs(args: PrivateClaimV1DevnetArgs): void {
  if (args.simulate !== true) {
    throw new Error("runPrivateClaimV1Simulate: args.simulate must be true");
  }
  if (!args.rpc) {
    throw new Error("runPrivateClaimV1Simulate: --rpc is required");
  }
  rejectMainnetRpc(args.rpc);
  requireDevnetSendRpc(args.rpc);
  if (!args.expectedRoot || !/^[0-9a-fA-F]{64}$/.test(args.expectedRoot)) {
    throw new Error(
      "runPrivateClaimV1Simulate: --expected-root <64-char hex> is required"
    );
  }
  if (!args.submitterKeypair) {
    throw new Error(
      "runPrivateClaimV1Simulate: --submitter-keypair is required"
    );
  }
}

function assertSendArgs(args: PrivateClaimV1DevnetArgs): void {
  if (args.send !== true) {
    throw new Error("runPrivateClaimV1Send: args.send must be true");
  }
  if (!args.rpc) {
    throw new Error("runPrivateClaimV1Send: --rpc is required");
  }
  rejectMainnetRpc(args.rpc);
  requireDevnetSendRpc(args.rpc);
  if (!args.expectedRoot || !/^[0-9a-fA-F]{64}$/.test(args.expectedRoot)) {
    throw new Error(
      "runPrivateClaimV1Send: --expected-root <64-char hex> is required"
    );
  }
  if (!args.submitterKeypair) {
    throw new Error("runPrivateClaimV1Send: --submitter-keypair is required");
  }
  if (args.confirmPhrase !== SEND_CONFIRM_PHRASE) {
    throw new Error(
      `runPrivateClaimV1Send: --confirm must be exactly "${SEND_CONFIRM_PHRASE}"`
    );
  }
  if (
    args.attemptReplayAfterSend === true &&
    args.confirmReplayPhrase !== REPLAY_CONFIRM_PHRASE
  ) {
    throw new Error(
      `runPrivateClaimV1Send: --attempt-replay-after-send requires --confirm-replay "${REPLAY_CONFIRM_PHRASE}"`
    );
  }
}

// ── Plan mode ───────────────────────────────────────────────────────────────────

export interface PrivateClaimV1PlanSummary {
  mode: "plan";
  programId: string;
  submitter: string;
  configPda: string;
  nullifierMarker: string;
  claimRoot: string;
  claimNullifier: string;
  claimIntentHash: string;
  claimContextCommitment: string;
  expirySlot: string;
  circuitVersion: string;
  chainId: string;
  vkSha256: string;
  instructionDataLength: number;
  keyCount: number;
}

export async function runPrivateClaimV1Plan(
  args: PrivateClaimV1DevnetArgs,
  deps: PrivateClaimV1DevnetDeps = {}
): Promise<{ code: number; summary?: PrivateClaimV1PlanSummary }> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  let derivation: PrivateClaimV1Derivation;
  let vkSha256: string;
  try {
    derivation = await derivePrivateClaimV1(args, deps);
    const { verification } = resolveRetainedArtifacts(args.artifactsDir, {
      readFileSync: deps.readFileSync,
      sha256File: deps.sha256File,
      existsSync: deps.existsSync,
      listDir: deps.listDir,
    });
    vkSha256 = verification.vkSha256;
  } catch (e) {
    stderr((e as Error).message);
    return { code: 1 };
  }

  const summary: PrivateClaimV1PlanSummary = {
    mode: "plan",
    programId: derivation.programId.toBase58(),
    submitter: derivation.submitter.toBase58(),
    configPda: derivation.configPda.toBase58(),
    nullifierMarker: derivation.markerPda.toBase58(),
    claimRoot: derivation.claimRootBeHex,
    claimNullifier: derivation.claimNullifierBeHex,
    claimIntentHash: derivation.claimIntentHashBeHex,
    claimContextCommitment: derivation.claimContextCommitmentBeHex,
    expirySlot: derivation.expirySlot.toString(),
    circuitVersion: derivation.circuitVersion.toString(),
    chainId: derivation.chainId.toString(),
    vkSha256,
    instructionDataLength: PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN,
    keyCount: 4,
  };

  if (args.json === true) {
    stdout(JSON.stringify(summary, null, 2));
  } else {
    stdout("=== PRIVATE_CLAIM_V1 devnet plan ===");
    stdout(
      "mode:                 plan — no proof, no RPC, no signing, no send"
    );
    stdout(`programId:            ${summary.programId}`);
    stdout(`submitter:            ${summary.submitter}`);
    stdout(`config PDA:           ${summary.configPda}`);
    stdout(`nullifier marker:     ${summary.nullifierMarker}`);
    stdout(`claim_root:           ${summary.claimRoot}`);
    stdout(`claim_nullifier:      ${summary.claimNullifier}`);
    stdout(`claim_intent_hash:    ${summary.claimIntentHash}`);
    stdout(`claim_context_commit: ${summary.claimContextCommitment}`);
    stdout(`expiry_slot:          ${summary.expirySlot}`);
    stdout(`circuit_version:      ${summary.circuitVersion}`);
    stdout(`chain_id:             ${summary.chainId}`);
    stdout(`retained VK sha256:   ${summary.vkSha256}`);
    stdout(`instruction data:     ${summary.instructionDataLength} bytes`);
    stdout(`key count:            ${summary.keyCount}`);
    stdout("retained artifacts:   verified fail-closed (hashes only)");
    printDisclaimers(stderr);
    stdout("====================================");
  }
  return { code: 0, summary };
}

// ── Simulate mode ───────────────────────────────────────────────────────────────

export async function runPrivateClaimV1Simulate(
  args: PrivateClaimV1DevnetArgs,
  deps: PrivateClaimV1DevnetDeps = {}
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const computeUnitLimit =
    args.computeUnitLimit ?? DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT;

  try {
    assertSimulateArgs(args);
  } catch (e) {
    stderr((e as Error).message);
    return 1;
  }

  const createConn =
    deps.createSimulateConnection ?? createPrivateClaimV1SimulateConnection;
  const connection = createConn(args.rpc!);
  const rfSync =
    deps.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));

  let derivation: PrivateClaimV1Derivation;
  let assembled: AssembledClaim;
  let signer: Keypair;
  try {
    derivation = await derivePrivateClaimV1(args, deps);
    assembled = await assembleClaim(args, derivation, deps);
    // Load + verify the submitter keypair so the simulated transaction is the
    // one the operator would actually submit (signed by --submitter).
    signer = loadSubmitterKeypairChecked(
      args.submitterKeypair!,
      derivation.submitter,
      rfSync
    );
    // chain_id must be readable AND match — null is fatal.
    await assertConfigChainId(
      connection,
      derivation.configPda,
      derivation.chainId
    );
  } catch (e) {
    stderr((e as Error).message);
    return 1;
  }

  // Root-present pre-check.
  let allowedRoots: string[];
  try {
    allowedRoots = await connection.getConfigAllowedRoots(derivation.configPda);
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to fetch allowed roots: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  if (!allowedRoots.includes(derivation.claimRootBeHex)) {
    stderr(
      `private_claim_v1_devnet: claim_root ${derivation.claimRootBeHex} is not in the config allowed_roots (${allowedRoots.length} entries)`
    );
    return 1;
  }

  const blockhash = await connection.getLatestBlockhash();

  // Positive simulation (signed; must pass with NO event emitted).
  const positive = await runPositiveSimulation(
    connection,
    assembled.positive.instruction,
    derivation.submitter,
    signer,
    blockhash.blockhash,
    computeUnitLimit
  );

  // Negative simulations: each must be rejected FOR THE EXPECTED REASON.
  const negatives = await runNegativeSimulations(
    connection,
    assembled.baseParams,
    signer,
    blockhash.blockhash,
    computeUnitLimit
  );
  const allNegativesRejected = negatives.every(
    (n) => n.rejected && n.matchedExpectedError
  );

  const rehearsalOk = positive.ok && allNegativesRejected;

  const summary = {
    mode: "simulate" as const,
    rpc: args.rpc,
    programId: derivation.programId.toBase58(),
    submitter: derivation.submitter.toBase58(),
    configPda: derivation.configPda.toBase58(),
    nullifierMarker: derivation.markerPda.toBase58(),
    claimRoot: derivation.claimRootBeHex,
    claimNullifier: derivation.claimNullifierBeHex,
    claimIntentHash: derivation.claimIntentHashBeHex,
    claimContextCommitment: derivation.claimContextCommitmentBeHex,
    expirySlot: derivation.expirySlot.toString(),
    circuitVersion: derivation.circuitVersion.toString(),
    chainId: derivation.chainId.toString(),
    vkSha256: assembled.proof.vkSha256,
    computeUnitLimit,
    rootPresent: true,
    positiveSimulationOk: positive.ok,
    positiveSimulationError: positive.err,
    positiveEventObserved: positive.event,
    positiveUnitsConsumed: positive.unitsConsumed,
    negatives: negatives.map((n) => ({
      variant: n.variant,
      expectedError: n.expectedError,
      rejected: n.rejected,
      matchedExpectedError: n.matchedExpectedError,
    })),
    allNegativesRejected,
    rehearsalOk,
    instructionDataLength: PRIVATE_CLAIM_V1_INSTRUCTION_DATA_LEN,
    keyCount: 4,
  };

  if (args.json === true) {
    stdout(JSON.stringify(summary, null, 2));
  } else {
    stdout("=== PRIVATE_CLAIM_V1 devnet simulation ===");
    stdout(
      "mode:                 devnet simulation — signed locally; no broadcast or send"
    );
    stdout(`rpc:                  ${args.rpc}`);
    stdout(`programId:            ${summary.programId}`);
    stdout(`submitter:            ${summary.submitter}`);
    stdout(`config PDA:           ${summary.configPda}`);
    stdout(`nullifier marker:     ${summary.nullifierMarker}`);
    stdout(`claim_root:           ${summary.claimRoot}`);
    stdout(`claim_nullifier:      ${summary.claimNullifier}`);
    stdout(`claim_intent_hash:    ${summary.claimIntentHash}`);
    stdout(`retained VK sha256:   ${summary.vkSha256}`);
    stdout(`computeUnitLimit:     ${summary.computeUnitLimit}`);
    stdout(`root present:         ${summary.rootPresent}`);
    stdout(
      `positive simulation:  ${summary.positiveSimulationOk ? "OK" : "FAILED"}`
    );
    if (summary.positiveSimulationError != null) {
      stdout(
        `  error:              ${JSON.stringify(
          summary.positiveSimulationError
        )}`
      );
    }
    if (summary.positiveEventObserved) {
      stdout("  event:              UNEXPECTED (a claim must emit no event)");
    }
    for (const n of summary.negatives) {
      const status = !n.rejected
        ? "UNEXPECTEDLY ACCEPTED"
        : n.matchedExpectedError
        ? "rejected"
        : "REJECTED FOR WRONG REASON";
      stdout(`negative ${n.variant}: ${status} (expect ${n.expectedError})`);
    }
    stdout(`rehearsal:            ${summary.rehearsalOk ? "PASS" : "FAIL"}`);
    stdout(
      "note:                 transactions signed locally for simulation only; nothing broadcast or sent"
    );
    printDisclaimers(stderr);
    stdout("==========================================");
  }

  return rehearsalOk ? 0 : 1;
}

// ── Send mode ───────────────────────────────────────────────────────────────────

export async function runPrivateClaimV1Send(
  args: PrivateClaimV1DevnetArgs,
  deps: PrivateClaimV1DevnetDeps = {}
): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const rfSync =
    deps.readFileSync ?? ((p: string) => fs.readFileSync(p, "utf8"));
  const computeUnitLimit =
    args.computeUnitLimit ?? DEFAULT_PRIVATE_CLAIM_V1_CU_LIMIT;

  // Guard 0: re-assert the send invariants even for a direct caller.
  try {
    assertSendArgs(args);
  } catch (e) {
    stderr((e as Error).message);
    return 1;
  }

  const createConn =
    deps.createSendConnection ?? createPrivateClaimV1SendConnection;
  const connection = createConn(args.rpc!);

  // Guard 1: derive + generate proof + assemble the positive instruction.
  let derivation: PrivateClaimV1Derivation;
  let assembled: AssembledClaim;
  let submitterKeypair: Keypair;
  try {
    derivation = await derivePrivateClaimV1(args, deps);
    assembled = await assembleClaim(args, derivation, deps);
    // Guard 2: load the submitter keypair; its pubkey must match --submitter.
    submitterKeypair = loadSubmitterKeypairChecked(
      args.submitterKeypair!,
      derivation.submitter,
      rfSync
    );
    // Guard 3: chain_id must be readable AND match — null is fatal.
    await assertConfigChainId(
      connection,
      derivation.configPda,
      derivation.chainId
    );
  } catch (e) {
    stderr((e as Error).message);
    return 1;
  }

  // Guard 4: expiry buffer.
  let currentSlot: number;
  try {
    currentSlot = await connection.getSlot();
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to get current slot: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  const expirySlot = Number(derivation.expirySlot);
  const slotsRemaining = expirySlot - currentSlot;
  if (slotsRemaining < MIN_SEND_EXPIRY_BUFFER) {
    stderr(
      `private_claim_v1_devnet: expiry buffer too low: ${slotsRemaining} slots remaining, ` +
        `need >= ${MIN_SEND_EXPIRY_BUFFER} (expiry_slot=${expirySlot}, current_slot=${currentSlot})`
    );
    return 1;
  }

  // Guard 5: root-present pre-check.
  let allowedRoots: string[];
  try {
    allowedRoots = await connection.getConfigAllowedRoots(derivation.configPda);
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to fetch allowed roots: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  if (!allowedRoots.includes(derivation.claimRootBeHex)) {
    stderr(
      `private_claim_v1_devnet: claim_root ${derivation.claimRootBeHex} is not in the config allowed_roots (${allowedRoots.length} entries)`
    );
    return 1;
  }

  // Guard 6: marker-absent pre-check.
  let markerExists: boolean;
  try {
    markerExists = await connection.getNullifierMarkerExists(
      derivation.markerPda
    );
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to check nullifier marker: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  if (markerExists) {
    stderr(
      `private_claim_v1_devnet: nullifier marker already exists at ${derivation.markerPda.toBase58()} — claim nullifier already consumed`
    );
    return 1;
  }

  // Guard 7: mandatory internal rehearsal — positive must pass, every negative
  // must be rejected. This is the same rehearsal --simulate performs.
  let simBlockhash: { blockhash: string; lastValidBlockHeight?: number };
  try {
    simBlockhash = await connection.getLatestBlockhash();
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to fetch blockhash for simulation: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  const positive = await runPositiveSimulation(
    connection,
    assembled.positive.instruction,
    derivation.submitter,
    submitterKeypair,
    simBlockhash.blockhash,
    computeUnitLimit
  );
  if (!positive.ok) {
    if (positive.event) {
      stderr(
        "private_claim_v1_devnet: pre-send simulation emitted an event ('Program data:') — a claim must emit none; refusing to send"
      );
    } else {
      stderr(
        `private_claim_v1_devnet: mandatory pre-send simulation failed: ${JSON.stringify(
          positive.err
        )}`
      );
    }
    return 1;
  }
  const negatives = await runNegativeSimulations(
    connection,
    assembled.baseParams,
    submitterKeypair,
    simBlockhash.blockhash,
    computeUnitLimit
  );
  // Each negative must be rejected AND rejected for the expected on-chain reason.
  const badNegatives = negatives.filter(
    (n) => !n.rejected || !n.matchedExpectedError
  );
  if (badNegatives.length > 0) {
    stderr(
      `private_claim_v1_devnet: negative simulation(s) did not fail as expected: ${badNegatives
        .map(
          (n) =>
            `${n.variant} (${
              !n.rejected ? "accepted" : "wrong reason"
            }; expected ${n.expectedError})`
        )
        .join(", ")} — refusing to send`
    );
    return 1;
  }

  // Pre-send summary (stderr, always).
  stderr("=== PRIVATE_CLAIM_V1 LIVE SEND ===");
  stderr(
    "mode:              LIVE SEND — this will permanently consume the claim nullifier"
  );
  stderr(`program:           ${derivation.programId.toBase58()}`);
  stderr(`rpc:               ${args.rpc}`);
  stderr(`submitter/payer:   ${derivation.submitter.toBase58()}`);
  stderr(`claim_root:        ${derivation.claimRootBeHex}`);
  stderr(`claim_nullifier:   ${derivation.claimNullifierBeHex}`);
  stderr(`claim_intent_hash: ${derivation.claimIntentHashBeHex}`);
  stderr(`nullifier marker:  ${derivation.markerPda.toBase58()}`);
  stderr(`current slot:      ${currentSlot}`);
  stderr(`expiry slot:       ${expirySlot}`);
  stderr(`slots remaining:   ${slotsRemaining}`);
  stderr(`compute limit:     ${computeUnitLimit}`);
  stderr("rehearsal:         positive OK; all negatives rejected");
  stderr(
    "WARNING:           A claim moves nothing, but the nullifier will be permanently consumed on devnet and cannot be reused."
  );
  stderr("==================================");

  // Fresh blockhash → sign → send → confirm.
  let sendBlockhash: { blockhash: string; lastValidBlockHeight: number };
  try {
    const bh = await connection.getLatestBlockhash();
    if (bh.lastValidBlockHeight === undefined) {
      throw new Error("missing lastValidBlockHeight");
    }
    sendBlockhash = {
      blockhash: bh.blockhash,
      lastValidBlockHeight: bh.lastValidBlockHeight,
    };
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: failed to fetch fresh blockhash for send: ${
        (e as Error).message
      }`
    );
    return 1;
  }

  const sendTx = buildPrivateClaimV1SimulationTransaction({
    submitter: derivation.submitter,
    recentBlockhash: sendBlockhash.blockhash,
    computeUnitLimit,
    claimInstruction: assembled.positive.instruction,
  });
  sendTx.sign(submitterKeypair);

  let signature: string;
  try {
    signature = await connection.sendRawTransaction(
      Buffer.from(sendTx.serialize()),
      { skipPreflight: true }
    );
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: sendRawTransaction failed: ${
        (e as Error).message
      }`
    );
    return 1;
  }
  stderr(`broadcast: ${signature}`);

  let confirmResult: { value: { err: unknown } };
  try {
    confirmResult = await connection.confirmTransaction(
      {
        signature,
        blockhash: sendBlockhash.blockhash,
        lastValidBlockHeight: sendBlockhash.lastValidBlockHeight,
      },
      "confirmed"
    );
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: confirmTransaction failed: ${
        (e as Error).message
      }`
    );
    stderr(`signature: ${signature}`);
    stderr(
      "WARNING: The transaction may have landed. Do not blindly retry; check the signature and nullifier marker first."
    );
    return 1;
  }
  if (confirmResult.value.err != null) {
    stderr(
      `private_claim_v1_devnet: transaction confirmed but failed on-chain: ${JSON.stringify(
        confirmResult.value.err
      )}`
    );
    stderr(`signature: ${signature}`);
    stderr(
      "WARNING: The transaction may have landed. Do not blindly retry; check the signature and nullifier marker first."
    );
    return 1;
  }

  // Post-send verification: marker consumed + no event / no settlement surface.
  let markerUsed: boolean | null = null;
  try {
    markerUsed = await connection.getNullifierMarkerUsed(derivation.markerPda);
  } catch (e) {
    stderr(
      `private_claim_v1_devnet: warning — could not read nullifier marker after send: ${
        (e as Error).message
      }`
    );
  }
  if (markerUsed !== true) {
    stderr(
      `private_claim_v1_devnet: send confirmed but nullifier marker is not marked used (${JSON.stringify(
        markerUsed
      )})`
    );
    return 1;
  }

  let eventObserved = false;
  let logsAvailable = false;
  try {
    const logs = await connection.getTransactionLogs(signature);
    if (logs !== null) {
      logsAvailable = true;
      eventObserved = logs.some((l) => l.startsWith("Program data:"));
    }
  } catch {
    // Non-fatal: log availability is best-effort.
  }
  if (logsAvailable && eventObserved) {
    stderr(
      "private_claim_v1_devnet: unexpected event ('Program data:') in the confirmed logs — a claim must emit no event"
    );
    return 1;
  }

  stderr(
    "private_claim_v1_devnet send: SUCCESS — claim nullifier consumed on devnet"
  );
  stderr(`nullifier marker: ${derivation.markerPda.toBase58()} (used=true)`);
  stderr(
    logsAvailable
      ? "verified: no event emitted; no settlement surface (a claim moves nothing)"
      : "verified: no settlement surface (a claim moves nothing); logs unavailable for event check"
  );

  // Replay — only behind the separate explicit guard. It "passes" ONLY when the
  // replay transaction is confirmed FAILED with NullifierAlreadyUsed evidence.
  // An ambiguous transport/confirm failure, an unexpected success, or a failure
  // for a different reason all count as NOT-verified and return nonzero.
  let replay:
    | { attempted: false }
    | { attempted: true; ok: boolean; detail: string; signature: string } = {
    attempted: false,
  };
  if (args.attemptReplayAfterSend === true) {
    stderr("=== PRIVATE_CLAIM_V1 REPLAY ATTEMPT (explicitly guarded) ===");
    let replaySig = "";
    let replayConfirm: { value: { err: unknown } } | undefined;
    let transportError: string | undefined;
    try {
      const bh = await connection.getLatestBlockhash();
      const replayTx = buildPrivateClaimV1SimulationTransaction({
        submitter: derivation.submitter,
        recentBlockhash: bh.blockhash,
        computeUnitLimit,
        claimInstruction: assembled.positive.instruction,
      });
      replayTx.sign(submitterKeypair);
      replaySig = await connection.sendRawTransaction(
        Buffer.from(replayTx.serialize()),
        { skipPreflight: true }
      );
      replayConfirm = await connection.confirmTransaction(
        {
          signature: replaySig,
          blockhash: bh.blockhash,
          lastValidBlockHeight: bh.lastValidBlockHeight ?? 0,
        },
        "confirmed"
      );
    } catch (e) {
      transportError = (e as Error).message;
    }

    if (transportError !== undefined || replayConfirm === undefined) {
      // Could not OBSERVE a confirmed on-chain rejection — do not call it a pass.
      replay = {
        attempted: true,
        ok: false,
        detail: `ambiguous replay transport/confirm failure: ${
          transportError ?? "no confirmation returned"
        }`,
        signature: replaySig,
      };
      stderr(
        `replay AMBIGUOUS — could not confirm an on-chain rejection (${
          transportError ?? "no confirmation"
        }). Verify the nullifier marker manually.`
      );
    } else if (replayConfirm.value.err == null) {
      replay = {
        attempted: true,
        ok: false,
        detail: "replay unexpectedly succeeded",
        signature: replaySig,
      };
      stderr(
        `replay UNEXPECTEDLY SUCCEEDED (signature ${replaySig}) — the nullifier should have blocked it`
      );
    } else {
      // Confirmed failed — require explicit NullifierAlreadyUsed evidence.
      let replayLogs: string[] | null = null;
      try {
        replayLogs = await connection.getTransactionLogs(replaySig);
      } catch {
        // best-effort; err-value evidence may still be present
      }
      const evidenced = errorEvidenced(
        "NullifierAlreadyUsed",
        replayLogs,
        replayConfirm.value.err
      );
      if (evidenced) {
        replay = {
          attempted: true,
          ok: true,
          detail: "NullifierAlreadyUsed",
          signature: replaySig,
        };
        stderr(
          `replay correctly rejected on-chain with NullifierAlreadyUsed (signature ${replaySig})`
        );
      } else {
        replay = {
          attempted: true,
          ok: false,
          detail: `replay failed without NullifierAlreadyUsed evidence: ${JSON.stringify(
            replayConfirm.value.err
          )}`,
          signature: replaySig,
        };
        stderr(
          `replay failed WITHOUT NullifierAlreadyUsed evidence (signature ${replaySig}): ${JSON.stringify(
            replayConfirm.value.err
          )} — treating as not verified`
        );
      }
    }
    stderr("============================================================");
  }

  if (args.json === true) {
    stdout(
      JSON.stringify(
        {
          mode: "send",
          signature,
          programId: derivation.programId.toBase58(),
          submitter: derivation.submitter.toBase58(),
          claimRoot: derivation.claimRootBeHex,
          claimNullifier: derivation.claimNullifierBeHex,
          claimIntentHash: derivation.claimIntentHashBeHex,
          nullifierMarker: derivation.markerPda.toBase58(),
          markerUsed: true,
          eventObserved: logsAvailable ? eventObserved : null,
          currentSlot,
          expirySlot,
          slotsRemaining,
          computeUnitLimit,
          vkSha256: assembled.proof.vkSha256,
          replay,
        },
        null,
        2
      )
    );
  }

  if (replay.attempted && !replay.ok) return 1;
  return 0;
}

// ── CLI runner ────────────────────────────────────────────────────────────────

export async function runPrivateClaimV1DevnetCli(
  argv: string[],
  deps: PrivateClaimV1DevnetDeps = {}
): Promise<number> {
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  let args: PrivateClaimV1DevnetArgs;
  try {
    args = parsePrivateClaimV1DevnetArgs(argv);
  } catch (e) {
    stderr((e as Error).message);
    return 1;
  }

  if (args.send === true) return runPrivateClaimV1Send(args, deps);
  if (args.simulate === true) return runPrivateClaimV1Simulate(args, deps);
  return (await runPrivateClaimV1Plan(args, deps)).code;
}

// ── Main ───────────────────────────────────────────────────────────────────────

export async function main(argv?: string[]): Promise<void> {
  const code = await runPrivateClaimV1DevnetCli(argv ?? process.argv.slice(2));
  if (code !== 0) {
    process.exit(code);
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error((e as Error).message);
    process.exit(1);
  });
}
