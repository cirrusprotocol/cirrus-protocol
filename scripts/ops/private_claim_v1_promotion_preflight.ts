#!/usr/bin/env ts-node
/**
 * scripts/ops/private_claim_v1_promotion_preflight.ts
 *
 * Read-only PRIVATE_CLAIM_V1 devnet promotion preflight checker
 * (HISTORICAL / POST-PROMOTION).
 *
 * The guarded manual devnet promotion run this preflight gated has since
 * completed and is recorded in
 * docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md. This script is retained as
 * the historical pre-promotion gate; it no longer asserts the pre-promotion
 * "not yet devnet-promoted" status. Its docs checks now verify the opposite
 * invariant — that the post-promotion status surfaces reference the result doc,
 * retain their devnet-only / manual / unaudited / not-mainnet-ready boundary
 * wording, and no longer carry the retired pre-promotion phrase — while the
 * registry, artifact/VK provenance, and read-only RPC checks (which are not
 * time-sensitive) still run unchanged. It prints PASS / WARN / FAIL / SKIP per
 * check and aggregates an overall verdict.
 *
 * THIS SCRIPT DOES NOT PROMOTE THE ADAPTER AND DOES NOT AUTHORIZE A LIVE SEND.
 * A passing preflight means preflight readiness only — it is not privacy, not
 * an audit, not entitlement, and not mainnet readiness. Completing the recorded
 * run did not change any of that: PRIVATE_CLAIM_V1 remains devnet-only, manual,
 * unaudited, and not mainnet-ready. Any *future* promotion step (e.g. a new
 * run) is still a separately authorized operator action.
 *
 * SECURITY / SCOPE:
 *   - Read-only. No transaction is built, signed, simulated, or sent. No
 *     airdrops. No program upgrade.
 *   - No signing keys are loaded or required; no wallet env var is read.
 *   - RPC is used only for account reads, and only when an explicit
 *     --rpc-url is provided. Without it the run is fully local/offline.
 *   - Does not require the retained external proving artifacts and never
 *     prints local artifact paths (plan step 2 re-verifies those artifacts
 *     fail-closed at execution time).
 *
 * Usage (from the repository root):
 *   npx ts-node --project tsconfig.json \
 *     scripts/ops/private_claim_v1_promotion_preflight.ts [options]
 *
 * Flags:
 *   --help            Print this usage and exit 0
 *   --rpc-url <url>   Enable OPTIONAL read-only devnet checks against this
 *                     RPC endpoint (refused if the URL looks like mainnet)
 *   --json            Output a JSON report instead of human-readable text
 *   --no-color        Disable ANSI colors in human output
 *
 * There is deliberately no transaction-authorization flag: nothing in this
 * script ever needs one.
 *
 * Exit codes:
 *   0  verdict READY, NEEDS_OPERATOR_DECISION, or LOCAL_ONLY (no FAILs)
 *   1  verdict BLOCKED (one or more FAILs), refused RPC URL, or bad usage
 */

import * as crypto from "crypto";
import * as fs from "fs";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  ADAPTER_REGISTRY,
  DOMAIN_TAG_REGISTRY,
  NEXT_AVAILABLE_DOMAIN_TAG,
} from "../../lib/zk_indexer/domain_tag_registry";
import { DOMAIN_CLAIM_INTENT_V1 } from "../../lib/zk_indexer/constants";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../../lib/zk_prover/public_inputs";
import { PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE } from "../../lib/zk_prover/private_claim_vk_readiness";
import { findForbiddenTokenInRenderedModule } from "../../lib/zk_prover/private_claim_vk_generator";
import { MAX_ROOTS } from "./devnet_doctor";

// ── Constants ─────────────────────────────────────────────────────────────────

// Source: docs/DEVNET_ALPHA_RUNBOOK.md, scripts/ops/devnet_doctor.ts
export const PROGRAM_ID_BASE58 = "E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq";

// Source: docs/releases/RELEASE_SNAPSHOT_v1_6_3.md ("Last Deployed In Slot").
// That snapshot build predates the private_claim handler and claim VK, so a
// deployed binary still at that slot always requires the separately authorized
// upgrade (plan step 1) before promotion.
export const RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT = 465568933;

// Source: docs/SECURITY_MODEL.md (chain_id is permanent for this deployment).
export const EXPECTED_CHAIN_ID = 1n;

export const VK_MODULE_PATH =
  "programs/shielded_pool_anchor/src/zk_vk_private_claim_v1.rs";
export const MANIFEST_PATH =
  "tests/fixtures/zk/private_claim_v1/artifact_manifest.json";
export const CIRCUIT_PATH = "circuits/PRIVATE_CLAIM_V1.circom";
export const IDL_PATH = "idl/shielded_pool_anchor.json";

// VerifierConfig account, current layout only — must match
// programs/shielded_pool_anchor/src/state.rs and scripts/ops/devnet_doctor.ts.
export const CONFIG_DISCRIMINATOR = Buffer.from([
  176, 103, 248, 36, 138, 167, 176, 220,
]);
export const CURRENT_CONFIG_LEN = 699;

export const BINARY_CONFIRMATION_NOTE =
  "deployed binary claim-handler/VK presence must be confirmed by the " +
  "separately authorized devnet upgrade procedure (docs/DEVNET_UPGRADE_RUNBOOK.md)";

// ── Check / verdict types ─────────────────────────────────────────────────────

export type PreflightStatus = "PASS" | "WARN" | "FAIL" | "SKIP";

export type PreflightVerdict =
  | "READY"
  | "BLOCKED"
  | "NEEDS_OPERATOR_DECISION"
  | "LOCAL_ONLY";

export interface PreflightCheck {
  section: "docs" | "registry" | "artifacts" | "rpc" | "operator";
  status: PreflightStatus;
  label: string;
  detail: string;
}

export const PREFLIGHT_DISCLAIMERS: readonly string[] = [
  "This preflight does not promote PRIVATE_CLAIM_V1 and does not authorize " +
    "any live send; every promotion step remains a separately authorized " +
    "operator action (docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md).",
  "A passing preflight means preflight readiness only — not privacy, not an " +
    "audit, not entitlement, and not mainnet readiness.",
  "The guarded manual devnet promotion run is complete " +
    "(docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md); PRIVATE_CLAIM_V1 " +
    "remains devnet-only, manual, unaudited, and not mainnet-ready. This " +
    "checker is retained as the historical pre-promotion gate and now also " +
    "verifies that the post-promotion status surfaces reference that result " +
    "doc and keep their boundary wording.",
];

export const VERDICT_EXPLANATIONS: Readonly<Record<PreflightVerdict, string>> =
  {
    READY:
      "every machine-checkable precondition passed; execution still requires " +
      "the separately authorized operator steps",
    BLOCKED:
      "one or more FAILed checks must be fixed before any promotion step",
    NEEDS_OPERATOR_DECISION:
      "machine-checkable preconditions passed; the remaining SKIPped items " +
      "need operator evidence or decisions",
    LOCAL_ONLY:
      "local static preflight only — read-only devnet checks were not " +
      "requested (pass --rpc-url to include them)",
  };

// ── CLI arguments ─────────────────────────────────────────────────────────────

export interface PreflightArgs {
  help: boolean;
  json: boolean;
  noColor: boolean;
  rpcUrl: string | null;
}

export function parseArgs(argv: string[]): PreflightArgs {
  const args: PreflightArgs = {
    help: false,
    json: false,
    noColor: false,
    rpcUrl: null,
  };
  let i = 0;
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--help") {
      args.help = true;
      i += 1;
    } else if (a === "--json") {
      args.json = true;
      i += 1;
    } else if (a === "--no-color") {
      args.noColor = true;
      i += 1;
    } else if (a === "--rpc-url") {
      const v = argv[i + 1];
      if (!v || v.startsWith("--")) {
        throw new Error("--rpc-url requires a URL value");
      }
      args.rpcUrl = v;
      i += 2;
    } else {
      throw new Error(
        `unknown argument: ${a} (this preflight is read-only and accepts ` +
          "no transaction-authorization flag)"
      );
    }
  }
  return args;
}

// ── Static docs preflight ─────────────────────────────────────────────────────

export const REQUIRED_DOC_FILES: readonly string[] = [
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md",
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT_TEMPLATE.md",
  // Post-promotion: the committed result doc must exist and record a PASS.
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md",
  "docs/adapters/PRIVATE_CLAIM_V1.md",
  "docs/adapters/CONFORMANCE_CHECKLIST.md",
  "docs/PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md",
];

// Also scanned: the adapter registry table (status wording lives there too).
export const REGISTRY_DOC_FILE = "docs/adapters/README.md";

// The completed promotion run's result doc. Post-promotion, the public status
// surfaces must reference it by name (see REQUIRED_PHRASES).
export const PROMOTION_RESULT_DOC =
  "PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md";

// The pre-promotion status phrase, now retired. It legitimately survives in the
// historical plan/template as process text, but must NOT reappear on the
// flipped public status surfaces (FLIPPED_STATUS_FILES) — a reappearance there
// means the post-promotion wording flip was reverted. Kept exported for the
// historical record and the regression check below.
export const RETIRED_STATUS_PHRASE =
  "not yet devnet-promoted as a live public adapter";

// The public status surfaces flipped by the promotion status change. Each must
// still reference the result doc and keep its boundary wording (REQUIRED_PHRASES
// above) and must no longer carry RETIRED_STATUS_PHRASE (checked separately).
export const FLIPPED_STATUS_FILES: readonly string[] = [
  "docs/adapters/PRIVATE_CLAIM_V1.md",
  "docs/adapters/README.md",
];

// Required status/process wording per file. Post-promotion, a missing phrase
// means a status surface stopped referencing the result doc or dropped its
// boundary wording (a reverted or half-applied flip) and fails the preflight.
export const REQUIRED_PHRASES: Readonly<Record<string, readonly string[]>> = {
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_PLAN.md": [
    PROMOTION_RESULT_DOC,
    "Stays manual, permanently",
  ],
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT_TEMPLATE.md": [
    "unfilled template, not a result",
    "NOT RUN",
  ],
  "docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md": [
    "Status: **PASS**",
    "remains a manual devnet adapter",
  ],
  "docs/adapters/PRIVATE_CLAIM_V1.md": [
    PROMOTION_RESULT_DOC,
    "completed a guarded manual devnet promotion run",
    "remains manual",
  ],
  "docs/adapters/CONFORMANCE_CHECKLIST.md": [
    "proof + root + global_nullifier + intent_hash = valid private action",
  ],
  "docs/PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md": ["**PASS**"],
  "docs/adapters/README.md": [
    PROMOTION_RESULT_DOC,
    "manual devnet promotion run",
  ],
};

// Overclaim wording that must never appear as an affirmative statement.
// "unaudited" / "not-audited" never match the audited pattern (word boundary),
// and "mainnet readiness" never matches "mainnet ready".
export const OVERCLAIM_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "anonymous claims", re: /anonymous claims?/i },
  { name: "mainnet ready", re: /mainnet[ -]ready\b/i },
  { name: "production ready", re: /production[ -]ready\b/i },
  { name: "audited (as a positive claim)", re: /\baudited\b/i },
  { name: "entitlement proof", re: /entitlement proofs?/i },
];

export interface OverclaimHit {
  file: string;
  line: number;
  token: string;
}

// A hit is exempt when it is plainly part of a forbidden-wording / disclaimer
// section: the token appears inside double quotes on its line (the wording
// rules quote every forbidden phrase), the line / previous line names the
// rule itself ("forbidden", "overclaim"), or the token is negated earlier in
// the same clause ("not mainnet ready", "never audited").
export function scanForOverclaims(file: string, text: string): OverclaimHit[] {
  const hits: OverclaimHit[] = [];
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const window = `${idx > 0 ? lines[idx - 1] : ""} ${line}`;
    for (const { name, re } of OVERCLAIM_PATTERNS) {
      const matchIdx = line.search(re);
      if (matchIdx === -1) continue;
      const quoted = new RegExp(`"[^"]*${re.source}[^"]*"`, "i").test(line);
      const ruleContext = /forbidden|overclaim/i.test(window);
      const clauseStart =
        Math.max(
          line.lastIndexOf(".", matchIdx),
          line.lastIndexOf(";", matchIdx),
          line.lastIndexOf(":", matchIdx)
        ) + 1;
      // Whitespace or hyphen after the negation word: "not audited" and
      // "not-audited" are both disclaimers, never affirmative overclaims.
      const negated = /\b(not|never|nor)(?:\s+|-)/i.test(
        line.slice(clauseStart, matchIdx)
      );
      if (quoted || ruleContext || negated) continue;
      hits.push({ file, line: idx + 1, token: name });
    }
  }
  return hits;
}

export function loadDocsFromRepo(): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const f of [...REQUIRED_DOC_FILES, REGISTRY_DOC_FILE]) {
    try {
      out[f] = fs.readFileSync(f, "utf8");
    } catch (_) {
      out[f] = null;
    }
  }
  return out;
}

export function evaluateDocsPreflight(
  files: Readonly<Record<string, string | null>>
): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  for (const f of [...REQUIRED_DOC_FILES, REGISTRY_DOC_FILE]) {
    const text = files[f] ?? null;
    if (text === null) {
      checks.push({
        section: "docs",
        status: "FAIL",
        label: `${f} exists`,
        detail: "file missing or unreadable",
      });
      continue;
    }
    checks.push({
      section: "docs",
      status: "PASS",
      label: `${f} exists`,
      detail: "",
    });
    for (const phrase of REQUIRED_PHRASES[f] ?? []) {
      if (text.includes(phrase)) {
        checks.push({
          section: "docs",
          status: "PASS",
          label: `${f} states "${phrase}"`,
          detail: "",
        });
      } else {
        checks.push({
          section: "docs",
          status: "FAIL",
          label: `${f} states "${phrase}"`,
          detail:
            "required status/process wording missing — the status boundary " +
            "may have drifted (premature wording flip?)",
        });
      }
    }
    const hits = scanForOverclaims(f, text);
    if (hits.length === 0) {
      checks.push({
        section: "docs",
        status: "PASS",
        label: `${f} contains no overclaim wording`,
        detail: "",
      });
    } else {
      for (const h of hits) {
        checks.push({
          section: "docs",
          status: "FAIL",
          label: `${h.file}:${h.line} overclaim wording ("${h.token}")`,
          detail:
            "forbidden outside quoted forbidden-wording / disclaimer sections",
        });
      }
    }
    // Post-promotion regression guard: the flipped public status surfaces must
    // no longer carry the retired pre-promotion phrase.
    if (FLIPPED_STATUS_FILES.includes(f)) {
      const label = `${f} retired the pre-promotion status phrase`;
      if (text.includes(RETIRED_STATUS_PHRASE)) {
        checks.push({
          section: "docs",
          status: "FAIL",
          label,
          detail:
            `"${RETIRED_STATUS_PHRASE}" resurfaced on a flipped status ` +
            "surface — the post-promotion wording flip was reverted?",
        });
      } else {
        checks.push({ section: "docs", status: "PASS", label, detail: "" });
      }
    }
  }
  return checks;
}

// ── Registry / spec preflight ─────────────────────────────────────────────────

export function evaluateRegistryChecks(): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const push = (status: PreflightStatus, label: string, detail = ""): void => {
    checks.push({ section: "registry", status, label, detail });
  };

  const entry = ADAPTER_REGISTRY.find(
    (a) => a.adapterId === "PRIVATE_CLAIM_V1"
  );
  if (!entry) {
    push(
      "FAIL",
      "ADAPTER_REGISTRY contains PRIVATE_CLAIM_V1",
      "adapter entry missing from lib/zk_indexer/domain_tag_registry.ts"
    );
    return checks;
  }
  push("PASS", "ADAPTER_REGISTRY contains PRIVATE_CLAIM_V1");

  if (entry.intentTag === DOMAIN_CLAIM_INTENT_V1) {
    push(
      "PASS",
      `intent tag is DOMAIN_CLAIM_INTENT_V1 (= ${DOMAIN_CLAIM_INTENT_V1})`
    );
  } else {
    push(
      "FAIL",
      "intent tag is DOMAIN_CLAIM_INTENT_V1",
      `registry intentTag = ${entry.intentTag}, expected ${DOMAIN_CLAIM_INTENT_V1}`
    );
  }

  const tagEntry = DOMAIN_TAG_REGISTRY.find((t) => t.value === entry.intentTag);
  if (tagEntry && tagEntry.owner === "PRIVATE_CLAIM_V1") {
    push("PASS", "intent tag is registered and owned by PRIVATE_CLAIM_V1");
  } else {
    push(
      "FAIL",
      "intent tag is registered and owned by PRIVATE_CLAIM_V1",
      tagEntry
        ? `registry owner is ${tagEntry.owner}`
        : "intent tag not present in DOMAIN_TAG_REGISTRY"
    );
  }

  const expectedInputs = ["claim_root", "claim_nullifier", "claim_intent_hash"];
  const registryInputs = [...entry.publicInputs];
  const lockedInputs = [...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER];
  if (
    JSON.stringify(registryInputs) === JSON.stringify(expectedInputs) &&
    JSON.stringify(lockedInputs) === JSON.stringify(expectedInputs)
  ) {
    push(
      "PASS",
      "public inputs are exactly [claim_root, claim_nullifier, claim_intent_hash]",
      "registry entry and lib/zk_prover/public_inputs.ts locked order agree"
    );
  } else {
    push(
      "FAIL",
      "public inputs are exactly [claim_root, claim_nullifier, claim_intent_hash]",
      `registry = [${registryInputs.join(", ")}], locked order = ` +
        `[${lockedInputs.join(", ")}]`
    );
  }

  if (entry.nullifierPolicy === "GLOBAL_V1") {
    push("PASS", "nullifier policy is GLOBAL_V1");
  } else {
    push(
      "FAIL",
      "nullifier policy is GLOBAL_V1",
      `registry nullifierPolicy = ${entry.nullifierPolicy}`
    );
  }

  if (entry.settlementEffect === "NONE") {
    push("PASS", "settlement effect is NONE");
  } else {
    push(
      "FAIL",
      "settlement effect is NONE",
      `registry settlementEffect = ${entry.settlementEffect}`
    );
  }

  if (NEXT_AVAILABLE_DOMAIN_TAG === 9n) {
    push("PASS", "NEXT_AVAILABLE_DOMAIN_TAG remains 9");
  } else {
    push(
      "FAIL",
      "NEXT_AVAILABLE_DOMAIN_TAG remains 9",
      `registry value = ${NEXT_AVAILABLE_DOMAIN_TAG} — a new tag allocation ` +
        "happened; re-review the promotion scope"
    );
  }

  return checks;
}

// ── Artifact / VK provenance preflight (committed evidence only) ──────────────

export interface ArtifactInputs {
  vkModuleText: string | null;
  manifestJson: unknown;
  circuitSha256: string | null;
  idlText: string | null;
}

export function loadArtifactInputsFromRepo(): ArtifactInputs {
  const readText = (p: string): string | null => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch (_) {
      return null;
    }
  };
  let manifestJson: unknown = null;
  const manifestText = readText(MANIFEST_PATH);
  if (manifestText !== null) {
    try {
      manifestJson = JSON.parse(manifestText);
    } catch (_) {
      manifestJson = null;
    }
  }
  let circuitSha256: string | null = null;
  try {
    circuitSha256 = crypto
      .createHash("sha256")
      .update(fs.readFileSync(CIRCUIT_PATH))
      .digest("hex");
  } catch (_) {
    circuitSha256 = null;
  }
  return {
    vkModuleText: readText(VK_MODULE_PATH),
    manifestJson,
    circuitSha256,
    idlText: readText(IDL_PATH),
  };
}

function sameShallowJson(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || a === null) return false;
  if (typeof b !== "object" || b === null) return false;
  const ka = Object.keys(a as Record<string, unknown>).sort();
  const kb = Object.keys(b as Record<string, unknown>).sort();
  if (JSON.stringify(ka) !== JSON.stringify(kb)) return false;
  for (const k of ka) {
    if (
      (a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]
    ) {
      return false;
    }
  }
  return true;
}

export function evaluateArtifactProvenance(
  inputs: ArtifactInputs
): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const push = (status: PreflightStatus, label: string, detail = ""): void => {
    checks.push({ section: "artifacts", status, label, detail });
  };

  const { vkModuleText, manifestJson, circuitSha256, idlText } = inputs;

  if (vkModuleText === null) {
    push("FAIL", `${VK_MODULE_PATH} exists`, "file missing or unreadable");
  } else {
    push("PASS", `${VK_MODULE_PATH} exists`);
  }

  const manifest =
    manifestJson !== null && typeof manifestJson === "object"
      ? (manifestJson as Record<string, unknown>)
      : null;
  if (manifest === null) {
    push(
      "FAIL",
      `${MANIFEST_PATH} exists and parses`,
      "file missing, unreadable, or not valid JSON"
    );
  } else {
    push("PASS", `${MANIFEST_PATH} exists and parses`);
    if (manifest.status === "integrated-devnet-alpha") {
      push("PASS", 'manifest status is "integrated-devnet-alpha"');
    } else {
      push(
        "FAIL",
        'manifest status is "integrated-devnet-alpha"',
        `status = ${String(manifest.status)}`
      );
    }
    if (
      manifest.audit_status === "not-audited" &&
      manifest.deployment_scope === "devnet-only"
    ) {
      push("PASS", "manifest keeps not-audited / devnet-only scope");
    } else {
      push(
        "FAIL",
        "manifest keeps not-audited / devnet-only scope",
        `audit_status = ${String(manifest.audit_status)}, ` +
          `deployment_scope = ${String(manifest.deployment_scope)}`
      );
    }
    const order = manifest.public_inputs_order;
    if (
      JSON.stringify(order) ===
      JSON.stringify([...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER])
    ) {
      push("PASS", "manifest pins the locked public-input order");
    } else {
      push(
        "FAIL",
        "manifest pins the locked public-input order",
        `manifest public_inputs_order = ${JSON.stringify(order)}`
      );
    }
    if (
      sameShallowJson(manifest.r1cs_shape, PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE)
    ) {
      push("PASS", "manifest R1CS shape matches the shape of record");
    } else {
      push(
        "FAIL",
        "manifest R1CS shape matches the shape of record",
        "manifest r1cs_shape differs from PRIVATE_CLAIM_V1_EXPECTED_R1CS_SHAPE"
      );
    }
  }

  if (vkModuleText !== null && manifest !== null) {
    const m = vkModuleText.match(/\/\/ VK sha256: ([0-9a-f]{64})/);
    const manifestVkHash = manifest.verification_key_hash_sha256;
    if (m !== null && m[1] === manifestVkHash) {
      push(
        "PASS",
        "VK module header sha256 matches the manifest VK hash",
        String(manifestVkHash)
      );
    } else {
      push(
        "FAIL",
        "VK module header sha256 matches the manifest VK hash",
        m === null
          ? "module records no VK sha256 header"
          : `module header = ${m[1]}, manifest = ${String(manifestVkHash)}`
      );
    }
  }

  if (vkModuleText !== null) {
    if (
      vkModuleText.includes("nr_pubinputs: 4,") &&
      vkModuleText.includes("static PRIVATE_CLAIM_V1_VK_IC: [[u8; 64]; 4]")
    ) {
      push("PASS", "VK module keeps the claim-locked shape (nPublic 3, IC 4)");
    } else {
      push(
        "FAIL",
        "VK module keeps the claim-locked shape (nPublic 3, IC 4)",
        "nr_pubinputs / IC array declaration drifted"
      );
    }
    const forbidden = findForbiddenTokenInRenderedModule(vkModuleText);
    if (forbidden === null) {
      push("PASS", "VK module contains no forbidden settlement token");
    } else {
      push(
        "FAIL",
        "VK module contains no forbidden settlement token",
        `found "${forbidden}"`
      );
    }
  }

  if (circuitSha256 === null) {
    push("FAIL", `${CIRCUIT_PATH} exists`, "file missing or unreadable");
  } else if (manifest !== null) {
    if (manifest.circuit_source_hash_sha256 === circuitSha256) {
      push("PASS", "committed circuit source hash matches the manifest");
    } else {
      push(
        "FAIL",
        "committed circuit source hash matches the manifest",
        `circuit sha256 = ${circuitSha256}, manifest = ` +
          `${String(manifest.circuit_source_hash_sha256)}`
      );
    }
  }

  if (idlText === null) {
    push("FAIL", `${IDL_PATH} exists`, "file missing or unreadable");
  } else {
    let hasClaim = false;
    try {
      const idl = JSON.parse(idlText) as { instructions?: { name?: string }[] };
      hasClaim =
        Array.isArray(idl.instructions) &&
        idl.instructions.some((ix) => ix && ix.name === "private_claim");
    } catch (_) {
      hasClaim = false;
    }
    if (hasClaim) {
      push("PASS", "IDL snapshot contains the private_claim instruction");
    } else {
      push(
        "FAIL",
        "IDL snapshot contains the private_claim instruction",
        "the committed IDL has no private_claim entry — source drift"
      );
    }
  }

  push(
    "SKIP",
    "retained external proving artifacts",
    "deliberately not required here; the Stage 5C harness and plan step 2 " +
      "re-verify them fail-closed at execution time"
  );

  return checks;
}

// ── Operator-evidence items (never machine-checkable here) ────────────────────

export function operatorEvidenceChecks(): PreflightCheck[] {
  const item = (label: string, detail: string): PreflightCheck => ({
    section: "operator",
    status: "SKIP",
    label,
    detail,
  });
  return [
    item(
      "CI green at the promoting commit",
      "run npm run lint, npm run test:zk-indexer, and the cargo test suite " +
        "at the promoting commit — not machine-checked here"
    ),
    item(
      "conformance checklist completed for PRIVATE_CLAIM_V1",
      "manual precondition (plan section 3); no committed filled checklist " +
        "instance exists to verify mechanically"
    ),
    item(
      "fresh Stage 5C rehearsal pass from the promoting source tree",
      "requires the retained external proving artifacts and a local " +
        "validator; run scripts/ops/private_claim_v1_stage5c_rehearsal.ts"
    ),
    item(
      "operator decisions recorded (plan section 4)",
      "simulate-only vs live send, note funding / value forfeiture, evidence " +
        "publication, no-event acceptability — recorded in writing before " +
        "any devnet transaction"
    ),
    item(
      "devnet program upgrade separately authorized",
      "plan step 1 per docs/DEVNET_UPGRADE_RUNBOOK.md; never performed by " +
        "this script"
    ),
  ];
}

// ── Optional read-only RPC preflight ──────────────────────────────────────────

export interface ParsedPromotionConfig {
  adminAuthority: string;
  rootSubmitterAuthority: string;
  chainId: bigint;
  paused: boolean;
  threshold: number;
  allowedRootsCount: number;
}

// Parses the current 699-byte VerifierConfig layout only (see
// scripts/ops/devnet_doctor.ts for the full multi-layout parser); any other
// layout returns null and is reported for devnet_doctor triage.
export function parsePromotionConfigAccount(
  data: Buffer
): ParsedPromotionConfig | null {
  if (data.length !== CURRENT_CONFIG_LEN) return null;
  if (!CONFIG_DISCRIMINATOR.every((b, i) => data[i] === b)) return null;
  const adminAuthority = new PublicKey(data.slice(8, 40)).toBase58();
  const rootSubmitterAuthority = new PublicKey(data.slice(72, 104)).toBase58();
  const chainId = data.readBigUInt64LE(104);
  const paused = data[112] !== 0;
  const threshold = data[113];
  const verifiersLen = data.readUInt32LE(114);
  const verifiersEnd = 118 + verifiersLen * 32;
  if (data.length < verifiersEnd + 4) return null;
  const allowedRootsCount = data.readUInt32LE(verifiersEnd);
  return {
    adminAuthority,
    rootSubmitterAuthority,
    chainId,
    paused,
    threshold,
    allowedRootsCount,
  };
}

export type DeployedBinaryRelation =
  | "snapshot-binary"
  | "after-snapshot"
  | "before-snapshot"
  | "unknown";

export function classifyDeployedBinary(
  lastDeploySlot: number | null
): DeployedBinaryRelation {
  if (lastDeploySlot === null) return "unknown";
  if (lastDeploySlot === RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT) {
    return "snapshot-binary";
  }
  return lastDeploySlot > RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT
    ? "after-snapshot"
    : "before-snapshot";
}

export interface RpcObservations {
  programExists: boolean;
  programExecutable: boolean | null;
  lastDeploySlot: number | null;
  configExists: boolean;
  config: ParsedPromotionConfig | null;
}

export function evaluateRpcChecks(obs: RpcObservations): PreflightCheck[] {
  const checks: PreflightCheck[] = [];
  const push = (status: PreflightStatus, label: string, detail = ""): void => {
    checks.push({ section: "rpc", status, label, detail });
  };

  if (!obs.programExists) {
    push(
      "FAIL",
      "program account exists on chain",
      `${PROGRAM_ID_BASE58} not found — nothing to promote against`
    );
    return checks;
  }
  push("PASS", "program account exists on chain", PROGRAM_ID_BASE58);

  if (obs.programExecutable === true) {
    push("PASS", "program account is executable");
  } else if (obs.programExecutable === false) {
    push("FAIL", "program account is executable", "account is not executable");
  } else {
    push("SKIP", "program account is executable", "not returned by the RPC");
  }

  const relation = classifyDeployedBinary(obs.lastDeploySlot);
  if (relation === "snapshot-binary") {
    push(
      "WARN",
      "deployed binary vs release snapshot",
      `last-deploy slot ${obs.lastDeploySlot} equals the v1.6.3 release ` +
        "snapshot — that build predates the private_claim handler/VK, so " +
        "the program upgrade (plan step 1) is required before promotion"
    );
  } else if (relation === "after-snapshot") {
    push(
      "SKIP",
      "deployed binary vs release snapshot",
      `last-deploy slot ${obs.lastDeploySlot} postdates the recorded release ` +
        `snapshot (${RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT}); ` +
        BINARY_CONFIRMATION_NOTE
    );
  } else if (relation === "before-snapshot") {
    push(
      "WARN",
      "deployed binary vs release snapshot",
      `last-deploy slot ${obs.lastDeploySlot} precedes the recorded release ` +
        `snapshot (${RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT}) — investigate the ` +
        `deployment history; ${BINARY_CONFIRMATION_NOTE}`
    );
  } else {
    push(
      "WARN",
      "deployed binary vs release snapshot",
      `last-deploy slot unavailable from this RPC; ${BINARY_CONFIRMATION_NOTE}`
    );
  }

  if (!obs.configExists) {
    push(
      "FAIL",
      "verifier config PDA exists",
      "config account not found — initialize before any promotion step"
    );
    return checks;
  }
  push("PASS", "verifier config PDA exists");

  if (obs.config === null) {
    push(
      "WARN",
      "verifier config uses the current layout",
      `account is not the current ${CURRENT_CONFIG_LEN}-byte VerifierConfig ` +
        "layout — run scripts/ops/devnet_doctor.ts for layout triage"
    );
    return checks;
  }
  push("PASS", "verifier config uses the current layout");

  if (obs.config.paused === false) {
    push("PASS", "config is not paused");
  } else {
    push(
      "FAIL",
      "config is not paused",
      "paused = true; the promotion plan requires paused = false at execution"
    );
  }

  if (obs.config.chainId === EXPECTED_CHAIN_ID) {
    push("PASS", `config chain_id = ${obs.config.chainId}`);
  } else {
    push(
      "FAIL",
      `config chain_id = ${EXPECTED_CHAIN_ID}`,
      `on-chain chain_id = ${obs.config.chainId} — claim_intent_hash binds ` +
        "chain_id from config; a mismatch invalidates every prepared proof"
    );
  }

  if (obs.config.allowedRootsCount === 0) {
    push(
      "WARN",
      "allowed_roots occupancy",
      "allowed_roots is empty — expected pre-promotion; the claim root is " +
        "submitted during execution (plan step 4)"
    );
  } else if (obs.config.allowedRootsCount >= MAX_ROOTS) {
    push(
      "WARN",
      "allowed_roots occupancy",
      `${obs.config.allowedRootsCount}/${MAX_ROOTS} — full; a stale root ` +
        "must be removed before the claim root can be submitted"
    );
  } else {
    push(
      "PASS",
      "allowed_roots occupancy",
      `${obs.config.allowedRootsCount}/${MAX_ROOTS} in use`
    );
  }

  const SYSTEM_PROGRAM = "11111111111111111111111111111111";
  if (obs.config.rootSubmitterAuthority === SYSTEM_PROGRAM) {
    push(
      "FAIL",
      "root_submitter_authority is set",
      "root submitter is the system program (all-zeros) — root submission " +
        "(plan step 4) would be impossible"
    );
  } else {
    push(
      "PASS",
      "root_submitter_authority is set",
      obs.config.rootSubmitterAuthority
    );
  }

  return checks;
}

export async function fetchRpcObservations(
  rpcUrl: string
): Promise<RpcObservations> {
  const conn = new Connection(rpcUrl, "confirmed");
  const programId = new PublicKey(PROGRAM_ID_BASE58);

  const info = await conn.getAccountInfo(programId);
  let programExecutable: boolean | null = null;
  let lastDeploySlot: number | null = null;
  if (info !== null) {
    programExecutable = info.executable;
    try {
      const parsedProg = await conn.getParsedAccountInfo(programId);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const progData = (parsedProg.value?.data as any)?.parsed?.info
        ?.programData;
      if (typeof progData === "string") {
        const pd = await conn.getParsedAccountInfo(new PublicKey(progData));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const slot = (pd.value?.data as any)?.parsed?.info?.slot;
        if (typeof slot === "number") lastDeploySlot = slot;
      }
    } catch (_) {
      // RPC node without jsonParsed support; reported as WARN by the checks
    }
  }

  const [cfgPda] = await PublicKey.findProgramAddress(
    [Buffer.from("verifier_config")],
    programId
  );
  const cfgInfo = await conn.getAccountInfo(cfgPda);

  return {
    programExists: info !== null,
    programExecutable,
    lastDeploySlot,
    configExists: cfgInfo !== null,
    config:
      cfgInfo !== null
        ? parsePromotionConfigAccount(
            Buffer.isBuffer(cfgInfo.data)
              ? cfgInfo.data
              : Buffer.from(cfgInfo.data)
          )
        : null,
  };
}

// ── Verdict aggregation and rendering ─────────────────────────────────────────

export function aggregateVerdict(input: {
  checks: readonly PreflightCheck[];
  rpcRequested: boolean;
}): PreflightVerdict {
  if (input.checks.some((c) => c.status === "FAIL")) return "BLOCKED";
  if (!input.rpcRequested) return "LOCAL_ONLY";
  if (input.checks.some((c) => c.status === "SKIP")) {
    return "NEEDS_OPERATOR_DECISION";
  }
  return "READY";
}

export interface PreflightReport {
  programId: string;
  rpcRequested: boolean;
  rpcUrl: string | null;
  checks: PreflightCheck[];
  verdict: PreflightVerdict;
}

export function buildReport(
  checks: PreflightCheck[],
  rpcRequested: boolean,
  rpcUrl: string | null
): PreflightReport {
  return {
    programId: PROGRAM_ID_BASE58,
    rpcRequested,
    rpcUrl,
    checks,
    verdict: aggregateVerdict({ checks, rpcRequested }),
  };
}

const SECTION_TITLES: Readonly<Record<PreflightCheck["section"], string>> = {
  docs: "Static repo / docs preflight",
  registry: "Registry / spec preflight",
  artifacts: "Artifact / VK provenance preflight (committed evidence)",
  rpc: "Read-only RPC / devnet preflight",
  operator: "Operator evidence (manual by design)",
};

export function renderHumanReport(
  report: PreflightReport,
  noColor: boolean
): string {
  const c = (code: string): string => (noColor ? "" : code);
  const reset = c("\x1b[0m");
  const bold = c("\x1b[1m");
  const dim = c("\x1b[2m");
  const statusCol: Record<PreflightStatus, string> = {
    PASS: c("\x1b[1;32m"),
    WARN: c("\x1b[1;33m"),
    FAIL: c("\x1b[1;31m"),
    SKIP: c("\x1b[2m"),
  };

  const lines: string[] = [];
  lines.push("");
  lines.push(
    `${bold}── PRIVATE_CLAIM_V1 devnet promotion preflight (read-only) ──${reset}`
  );
  lines.push(`${dim}   program id: ${report.programId}${reset}`);
  if (report.rpcRequested) {
    lines.push(`${dim}   rpc url:    ${report.rpcUrl}${reset}`);
  } else {
    lines.push(
      `${dim}   rpc:        not requested (local-only static preflight)${reset}`
    );
  }

  const order: PreflightCheck["section"][] = [
    "docs",
    "registry",
    "artifacts",
    "rpc",
    "operator",
  ];
  for (const section of order) {
    const sectionChecks = report.checks.filter((ck) => ck.section === section);
    if (sectionChecks.length === 0) continue;
    lines.push("");
    lines.push(`${bold}${SECTION_TITLES[section]}${reset}`);
    for (const ck of sectionChecks) {
      const col = statusCol[ck.status];
      lines.push(`${col}[${ck.status}]${reset}`.padEnd(18) + ` ${ck.label}`);
      if (ck.detail) lines.push(`       ${dim}${ck.detail}${reset}`);
    }
  }

  const counts = { PASS: 0, WARN: 0, FAIL: 0, SKIP: 0 };
  for (const ck of report.checks) counts[ck.status]++;

  lines.push("");
  lines.push("─".repeat(64));
  lines.push(
    `  ${counts.PASS} pass, ${counts.WARN} warn, ${counts.FAIL} fail, ` +
      `${counts.SKIP} skip`
  );
  lines.push(`  ${bold}Verdict: ${report.verdict}${reset}`);
  lines.push(`  ${dim}${VERDICT_EXPLANATIONS[report.verdict]}${reset}`);
  lines.push("─".repeat(64));
  for (const d of PREFLIGHT_DISCLAIMERS) {
    lines.push(`  ${dim}${d}${reset}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function renderJsonReport(report: PreflightReport): string {
  const counts = { PASS: 0, WARN: 0, FAIL: 0, SKIP: 0 };
  for (const ck of report.checks) counts[ck.status]++;
  return JSON.stringify(
    {
      programId: report.programId,
      rpcRequested: report.rpcRequested,
      rpcUrl: report.rpcUrl,
      counts,
      checks: report.checks,
      verdict: report.verdict,
      verdictExplanation: VERDICT_EXPLANATIONS[report.verdict],
      disclaimers: PREFLIGHT_DISCLAIMERS,
    },
    null,
    2
  );
}

// ── Main ──────────────────────────────────────────────────────────────────────

const USAGE = `
Usage (from the repository root):
  npx ts-node --project tsconfig.json \\
    scripts/ops/private_claim_v1_promotion_preflight.ts [options]

Flags:
  --help            Print this usage and exit 0
  --rpc-url <url>   Enable OPTIONAL read-only devnet checks against this RPC
                    endpoint (refused if the URL looks like mainnet)
  --json            Output a JSON report instead of human-readable text
  --no-color        Disable ANSI colors in human output

Read-only: no transaction is built, signed, simulated, or sent; no signing
keys are loaded; no airdrops. There is deliberately no
transaction-authorization flag. This script does not promote the adapter.

Exit codes:
  0  verdict READY, NEEDS_OPERATOR_DECISION, or LOCAL_ONLY (no FAILs)
  1  verdict BLOCKED (one or more FAILs), refused RPC URL, or bad usage
`.trim();

async function main(): Promise<void> {
  let args: PreflightArgs;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`FAIL: ${(e as Error).message}`);
    console.error("");
    console.error(USAGE);
    process.exit(1);
    return;
  }

  if (args.help) {
    console.log(USAGE);
    process.exit(0);
  }

  if (args.rpcUrl !== null && args.rpcUrl.includes("mainnet")) {
    console.error(
      "FAIL: --rpc-url looks like mainnet — this preflight is devnet-only " +
        "and refuses to run against mainnet"
    );
    process.exit(1);
  }

  const checks: PreflightCheck[] = [
    ...evaluateDocsPreflight(loadDocsFromRepo()),
    ...evaluateRegistryChecks(),
    ...evaluateArtifactProvenance(loadArtifactInputsFromRepo()),
  ];

  if (args.rpcUrl !== null) {
    if (!args.rpcUrl.includes("devnet") && !args.rpcUrl.includes("localhost")) {
      checks.push({
        section: "rpc",
        status: "WARN",
        label: "RPC endpoint looks like devnet",
        detail: `${args.rpcUrl} does not contain "devnet" — confirm the target`,
      });
    }
    try {
      checks.push(
        ...evaluateRpcChecks(await fetchRpcObservations(args.rpcUrl))
      );
    } catch (e) {
      checks.push({
        section: "rpc",
        status: "FAIL",
        label: "read-only RPC preflight",
        detail: `RPC error: ${(e as Error).message}`,
      });
    }
  }

  checks.push(...operatorEvidenceChecks());

  const report = buildReport(checks, args.rpcUrl !== null, args.rpcUrl);
  if (args.json) {
    console.log(renderJsonReport(report));
  } else {
    console.log(renderHumanReport(report, args.noColor));
  }
  process.exit(report.verdict === "BLOCKED" ? 1 : 0);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(
      "\x1b[1;31m[FATAL]\x1b[0m",
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  });
}
