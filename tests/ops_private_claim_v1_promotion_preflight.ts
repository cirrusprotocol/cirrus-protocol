// Deterministic tests for scripts/ops/private_claim_v1_promotion_preflight.ts.
//
// Validator-free and network-free: the RPC-mode checks are exercised through
// pure evaluators over synthetic observations, never a live connection. These
// tests prove the preflight is read-only, that the static checks pass against
// the current repository, and that missing evidence / drifted wording fails
// closed. Passing them does not promote PRIVATE_CLAIM_V1 and creates no
// devnet readiness claim.

import { expect } from "chai";
import * as fs from "fs";
import { PublicKey } from "@solana/web3.js";
import {
  parseArgs,
  scanForOverclaims,
  evaluateDocsPreflight,
  loadDocsFromRepo,
  evaluateRegistryChecks,
  evaluateArtifactProvenance,
  loadArtifactInputsFromRepo,
  operatorEvidenceChecks,
  parsePromotionConfigAccount,
  classifyDeployedBinary,
  evaluateRpcChecks,
  aggregateVerdict,
  buildReport,
  renderHumanReport,
  renderJsonReport,
  REQUIRED_DOC_FILES,
  REGISTRY_DOC_FILE,
  PROMOTION_RESULT_DOC,
  RETIRED_STATUS_PHRASE,
  FLIPPED_STATUS_FILES,
  CONFIG_DISCRIMINATOR,
  CURRENT_CONFIG_LEN,
  RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT,
  BINARY_CONFIRMATION_NOTE,
  PREFLIGHT_DISCLAIMERS,
  PROGRAM_ID_BASE58,
  PreflightCheck,
  RpcObservations,
} from "../scripts/ops/private_claim_v1_promotion_preflight";

const SCRIPT_PATH = "scripts/ops/private_claim_v1_promotion_preflight.ts";

const ADAPTER_SPEC = "docs/adapters/PRIVATE_CLAIM_V1.md";

function statuses(checks: readonly PreflightCheck[]): string[] {
  return checks.map((c) => c.status);
}

function failsOf(checks: readonly PreflightCheck[]): PreflightCheck[] {
  return checks.filter((c) => c.status === "FAIL");
}

// Synthetic current-layout (699-byte) VerifierConfig account buffer. Field
// offsets mirror parsePromotionConfigAccount / scripts/ops/devnet_doctor.ts.
function syntheticConfigBuffer(
  overrides: {
    disc?: Buffer;
    length?: number;
    rootSubmitter?: Buffer;
    chainId?: bigint;
    paused?: boolean;
    threshold?: number;
    verifierCount?: number;
    rootsCount?: number;
  } = {}
): Buffer {
  const buf = Buffer.alloc(overrides.length ?? CURRENT_CONFIG_LEN);
  (overrides.disc ?? CONFIG_DISCRIMINATOR).copy(buf, 0);
  buf.fill(7, 8, 40); // admin_authority
  buf.fill(9, 40, 72); // attester_pubkey
  (overrides.rootSubmitter ?? Buffer.alloc(32, 11)).copy(buf, 72);
  if (buf.length >= 118) {
    buf.writeBigUInt64LE(overrides.chainId ?? 1n, 104);
    buf[112] = overrides.paused ? 1 : 0;
    buf[113] = overrides.threshold ?? 1;
    const verifierCount = overrides.verifierCount ?? 1;
    buf.writeUInt32LE(verifierCount, 114);
    const verifiersEnd = 118 + verifierCount * 32;
    if (buf.length >= verifiersEnd + 4) {
      buf.fill(13, 118, verifiersEnd);
      buf.writeUInt32LE(overrides.rootsCount ?? 2, verifiersEnd);
    }
  }
  return buf;
}

function healthyObservations(
  overrides: Partial<RpcObservations> = {}
): RpcObservations {
  return {
    programExists: true,
    programExecutable: true,
    lastDeploySlot: RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT + 100,
    configExists: true,
    config: parsePromotionConfigAccount(syntheticConfigBuffer()),
    ...overrides,
  };
}

describe("ops_private_claim_v1_promotion_preflight", () => {
  // ── Module import guard ──────────────────────────────────────────────────

  describe("module import guard", () => {
    it("importing the module does not execute the CLI", () => {
      // The import at the top of this file already succeeded without exiting
      // the process or printing a report; the exported API is intact.
      expect(parseArgs).to.be.a("function");
      expect(aggregateVerdict).to.be.a("function");
    });

    it("the CLI entry point is behind a require.main guard", () => {
      const src = fs.readFileSync(SCRIPT_PATH, "utf8");
      expect(src).to.include("require.main === module");
    });
  });

  // ── parseArgs ────────────────────────────────────────────────────────────

  describe("parseArgs", () => {
    it("defaults to local-only mode with no flags", () => {
      expect(parseArgs([])).to.deep.equal({
        help: false,
        json: false,
        noColor: false,
        rpcUrl: null,
      });
    });

    it("accepts --help", () => {
      expect(parseArgs(["--help"]).help).to.be.true;
    });

    it("accepts --json and --no-color", () => {
      const args = parseArgs(["--json", "--no-color"]);
      expect(args.json).to.be.true;
      expect(args.noColor).to.be.true;
    });

    it("accepts --rpc-url with a value", () => {
      expect(
        parseArgs(["--rpc-url", "https://api.devnet.solana.com"]).rpcUrl
      ).to.equal("https://api.devnet.solana.com");
    });

    it("rejects --rpc-url without a value", () => {
      expect(() => parseArgs(["--rpc-url"])).to.throw(/requires a URL value/);
      expect(() => parseArgs(["--rpc-url", "--json"])).to.throw(
        /requires a URL value/
      );
    });

    it("rejects unknown arguments", () => {
      expect(() => parseArgs(["--send"])).to.throw(/unknown argument/);
      expect(() => parseArgs(["extra"])).to.throw(/unknown argument/);
    });

    it("rejects the transaction-authorization flag used by send scripts", () => {
      expect(() => parseArgs(["--yes"])).to.throw(/unknown argument/);
    });
  });

  // ── Read-only source scan ────────────────────────────────────────────────

  describe("static scan — read-only safety", () => {
    const src = fs.readFileSync(SCRIPT_PATH, "utf8");

    it('does not call ".rpc("', () => {
      expect(src).to.not.include(".rpc(");
    });

    it("does not call sendAndConfirmTransaction", () => {
      expect(src).to.not.include("sendAndConfirmTransaction");
    });

    it("does not call sendTransaction or sendRawTransaction", () => {
      expect(src).to.not.include("sendTransaction");
      expect(src).to.not.include("sendRawTransaction");
    });

    it("does not request airdrops", () => {
      expect(src).to.not.include("requestAirdrop");
    });

    it("does not generate or load signing keys", () => {
      expect(src).to.not.include("Keypair.generate");
      expect(src).to.not.include("Keypair");
    });

    it("does not read a wallet env var", () => {
      expect(src).to.not.include("ANCHOR_WALLET");
    });

    it("handles no transaction-authorization flag", () => {
      expect(src).to.not.include('"--yes"');
      expect(src).to.not.include("--yes");
    });
  });

  // ── Static docs preflight (current repo) ─────────────────────────────────

  describe("static docs preflight against the current repo", () => {
    const files = loadDocsFromRepo();

    it("every required doc file is present", () => {
      for (const f of [...REQUIRED_DOC_FILES, REGISTRY_DOC_FILE]) {
        expect(files[f], `${f} should be readable`).to.be.a("string");
      }
    });

    it("all docs checks pass (no FAIL, no WARN)", () => {
      const checks = evaluateDocsPreflight(files);
      expect(checks.length).to.be.greaterThan(0);
      expect(failsOf(checks), JSON.stringify(failsOf(checks))).to.deep.equal(
        []
      );
      expect(statuses(checks)).to.not.include("WARN");
    });
  });

  // ── Docs preflight failure modes ─────────────────────────────────────────

  describe("docs preflight failure modes", () => {
    it("a missing required doc file fails", () => {
      const files = loadDocsFromRepo();
      files[ADAPTER_SPEC] = null;
      const fails = failsOf(evaluateDocsPreflight(files));
      expect(fails.some((c) => c.label === `${ADAPTER_SPEC} exists`)).to.be
        .true;
    });

    it("dropping the result-doc reference from a status surface fails", () => {
      const files = loadDocsFromRepo();
      files[ADAPTER_SPEC] = (files[ADAPTER_SPEC] as string)
        .split(PROMOTION_RESULT_DOC)
        .join("SOME_OTHER_DOC.md");
      const fails = failsOf(evaluateDocsPreflight(files));
      expect(
        fails.some(
          (c) =>
            c.label.includes(ADAPTER_SPEC) &&
            c.label.includes(PROMOTION_RESULT_DOC)
        )
      ).to.be.true;
    });

    it("re-introducing the retired pre-promotion phrase on a flipped surface fails", () => {
      expect(FLIPPED_STATUS_FILES).to.include(ADAPTER_SPEC);
      const files = loadDocsFromRepo();
      files[ADAPTER_SPEC] =
        (files[ADAPTER_SPEC] as string) +
        `\n\n(reverted note: ${RETIRED_STATUS_PHRASE}.)\n`;
      const fails = failsOf(evaluateDocsPreflight(files));
      expect(
        fails.some(
          (c) =>
            c.label.includes(ADAPTER_SPEC) &&
            c.label.includes("retired the pre-promotion status phrase")
        )
      ).to.be.true;
    });

    it("affirmative overclaim wording fails", () => {
      const files = loadDocsFromRepo();
      files[ADAPTER_SPEC] =
        (files[ADAPTER_SPEC] as string) +
        "\nThis adapter provides anonymous claims on devnet.\n";
      const fails = failsOf(evaluateDocsPreflight(files));
      expect(
        fails.some(
          (c) =>
            c.label.includes("overclaim wording") &&
            c.label.includes("anonymous claims")
        )
      ).to.be.true;
    });
  });

  // ── Overclaim scanner ────────────────────────────────────────────────────

  describe("scanForOverclaims", () => {
    it("flags affirmative overclaim wording", () => {
      expect(
        scanForOverclaims("f", "We ship anonymous claims.")
      ).to.have.length(1);
      expect(
        scanForOverclaims("f", "The system is mainnet ready.")
      ).to.have.length(1);
      expect(scanForOverclaims("f", "The adapter is audited.")).to.have.length(
        1
      );
      expect(
        scanForOverclaims("f", "It issues an entitlement proof.")
      ).to.have.length(1);
    });

    it("exempts quoted forbidden-wording lists", () => {
      expect(
        scanForOverclaims(
          "f",
          '**Forbidden always:** "anonymous claims", "audited", "mainnet ready".'
        )
      ).to.deep.equal([]);
    });

    it("exempts rule context on the same or previous line", () => {
      expect(
        scanForOverclaims(
          "f",
          "- [ ] **No overclaim** anywhere in docs: nothing states or implies the\n" +
            "      adapter is already devnet-promoted, private, audited, or"
        )
      ).to.deep.equal([]);
    });

    it("exempts negated disclaimer wording in the same clause", () => {
      expect(
        scanForOverclaims("f", "This is not mainnet ready.")
      ).to.deep.equal([]);
      expect(
        scanForOverclaims("f", "The circuit was never audited.")
      ).to.deep.equal([]);
    });

    it('never matches "unaudited", "not-audited", or "mainnet readiness"', () => {
      expect(
        scanForOverclaims(
          "f",
          "Devnet-alpha only. Unaudited. audit_status: not-audited.\n" +
            "Devnet-alpha success is not mainnet readiness."
        )
      ).to.deep.equal([]);
    });

    it("reports the file and 1-indexed line of a hit", () => {
      const hits = scanForOverclaims(
        "doc.md",
        "clean line\nanonymous claims\n"
      );
      expect(hits).to.have.length(1);
      expect(hits[0].file).to.equal("doc.md");
      expect(hits[0].line).to.equal(2);
    });
  });

  // ── Registry / spec preflight ────────────────────────────────────────────

  describe("registry / spec preflight", () => {
    const checks = evaluateRegistryChecks();

    it("every registry check passes against the current registry", () => {
      expect(checks.length).to.be.greaterThan(0);
      for (const c of checks) {
        expect(c.status, `${c.label}: ${c.detail}`).to.equal("PASS");
      }
    });

    it("covers adapter id, intent tag, inputs, policies, and tag allocation", () => {
      const labels = checks.map((c) => c.label).join("\n");
      expect(labels).to.include("ADAPTER_REGISTRY contains PRIVATE_CLAIM_V1");
      expect(labels).to.include("DOMAIN_CLAIM_INTENT_V1");
      expect(labels).to.include(
        "[claim_root, claim_nullifier, claim_intent_hash]"
      );
      expect(labels).to.include("GLOBAL_V1");
      expect(labels).to.include("settlement effect is NONE");
      expect(labels).to.include("NEXT_AVAILABLE_DOMAIN_TAG remains 9");
    });
  });

  // ── Artifact / VK provenance preflight ───────────────────────────────────

  describe("artifact / VK provenance preflight", () => {
    const inputs = loadArtifactInputsFromRepo();

    it("all committed-evidence checks pass against the current repo", () => {
      const checks = evaluateArtifactProvenance(inputs);
      expect(failsOf(checks), JSON.stringify(failsOf(checks))).to.deep.equal(
        []
      );
    });

    it("retained external artifacts are SKIPped, never required", () => {
      const checks = evaluateArtifactProvenance(inputs);
      const skips = checks.filter((c) => c.status === "SKIP");
      expect(skips).to.have.length(1);
      expect(skips[0].label).to.include("retained external proving artifacts");
    });

    it("a missing VK module fails", () => {
      const checks = evaluateArtifactProvenance({
        ...inputs,
        vkModuleText: null,
      });
      expect(failsOf(checks).some((c) => c.label.includes("exists"))).to.be
        .true;
    });

    it("a drifted manifest status fails", () => {
      const manifest = JSON.parse(
        JSON.stringify(inputs.manifestJson)
      ) as Record<string, unknown>;
      manifest.status = "candidate";
      const checks = evaluateArtifactProvenance({
        ...inputs,
        manifestJson: manifest,
      });
      expect(
        failsOf(checks).some((c) => c.label.includes("integrated-devnet-alpha"))
      ).to.be.true;
    });

    it("a VK module / manifest hash mismatch fails", () => {
      const tampered = (inputs.vkModuleText as string).replace(
        /\/\/ VK sha256: [0-9a-f]{64}/,
        `// VK sha256: ${"ab".repeat(32)}`
      );
      const checks = evaluateArtifactProvenance({
        ...inputs,
        vkModuleText: tampered,
      });
      expect(
        failsOf(checks).some((c) =>
          c.label.includes("matches the manifest VK hash")
        )
      ).to.be.true;
    });

    it("a circuit source hash mismatch fails", () => {
      const checks = evaluateArtifactProvenance({
        ...inputs,
        circuitSha256: "cd".repeat(32),
      });
      expect(
        failsOf(checks).some((c) =>
          c.label.includes("circuit source hash matches")
        )
      ).to.be.true;
    });

    it("an IDL without the private_claim instruction fails", () => {
      const checks = evaluateArtifactProvenance({
        ...inputs,
        idlText: JSON.stringify({ instructions: [{ name: "withdraw_zk" }] }),
      });
      expect(failsOf(checks).some((c) => c.label.includes("private_claim"))).to
        .be.true;
    });
  });

  // ── Operator evidence items ──────────────────────────────────────────────

  describe("operator evidence items", () => {
    const checks = operatorEvidenceChecks();

    it("every operator item is SKIP (manual by design)", () => {
      expect(checks.length).to.be.greaterThan(0);
      for (const c of checks) expect(c.status).to.equal("SKIP");
    });

    it("no operator item leaks a local artifact path", () => {
      const text = JSON.stringify(checks);
      expect(text).to.not.include(".local/share");
      expect(text).to.not.include("/home/");
      expect(text).to.not.include("~/");
    });
  });

  // ── parsePromotionConfigAccount ──────────────────────────────────────────

  describe("parsePromotionConfigAccount", () => {
    it("parses a synthetic valid current-layout config", () => {
      const parsed = parsePromotionConfigAccount(
        syntheticConfigBuffer({ chainId: 1n, paused: false, rootsCount: 3 })
      );
      expect(parsed).to.not.be.null;
      expect(parsed!.chainId).to.equal(1n);
      expect(parsed!.paused).to.be.false;
      expect(parsed!.threshold).to.equal(1);
      expect(parsed!.allowedRootsCount).to.equal(3);
      expect(parsed!.rootSubmitterAuthority).to.equal(
        new PublicKey(Buffer.alloc(32, 11)).toBase58()
      );
      expect(parsed!.adminAuthority).to.equal(
        new PublicKey(Buffer.alloc(32, 7)).toBase58()
      );
    });

    it("parses the paused flag", () => {
      const parsed = parsePromotionConfigAccount(
        syntheticConfigBuffer({ paused: true })
      );
      expect(parsed!.paused).to.be.true;
    });

    it("rejects a wrong account length", () => {
      expect(
        parsePromotionConfigAccount(syntheticConfigBuffer({ length: 667 }))
      ).to.be.null;
      expect(parsePromotionConfigAccount(Buffer.alloc(0))).to.be.null;
    });

    it("rejects a wrong discriminator", () => {
      expect(
        parsePromotionConfigAccount(
          syntheticConfigBuffer({ disc: Buffer.alloc(8, 1) })
        )
      ).to.be.null;
    });
  });

  // ── classifyDeployedBinary ───────────────────────────────────────────────

  describe("classifyDeployedBinary", () => {
    it("the release-snapshot slot is snapshot-binary", () => {
      expect(
        classifyDeployedBinary(RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT)
      ).to.equal("snapshot-binary");
    });

    it("a newer slot is after-snapshot", () => {
      expect(
        classifyDeployedBinary(RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT + 1)
      ).to.equal("after-snapshot");
    });

    it("an older slot is before-snapshot", () => {
      expect(
        classifyDeployedBinary(RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT - 1)
      ).to.equal("before-snapshot");
    });

    it("null is unknown", () => {
      expect(classifyDeployedBinary(null)).to.equal("unknown");
    });
  });

  // ── evaluateRpcChecks (mocked observations, no network) ──────────────────

  describe("evaluateRpcChecks with mocked observations", () => {
    it("healthy post-upgrade state has no FAIL and defers binary confirmation", () => {
      const checks = evaluateRpcChecks(healthyObservations());
      expect(failsOf(checks)).to.deep.equal([]);
      const deferred = checks.find((c) =>
        c.detail.includes(BINARY_CONFIRMATION_NOTE)
      );
      expect(deferred).to.not.be.undefined;
      expect(deferred!.status).to.equal("SKIP");
    });

    it("the snapshot-era binary warns that the upgrade is still required", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          lastDeploySlot: RELEASE_SNAPSHOT_LAST_DEPLOY_SLOT,
        })
      );
      expect(failsOf(checks)).to.deep.equal([]);
      const warn = checks.find(
        (c) =>
          c.status === "WARN" &&
          c.label === "deployed binary vs release snapshot"
      );
      expect(warn).to.not.be.undefined;
      expect(warn!.detail).to.include("predates the private_claim handler");
    });

    it("an unknown deploy slot warns and defers binary confirmation", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({ lastDeploySlot: null })
      );
      const warn = checks.find(
        (c) =>
          c.status === "WARN" &&
          c.label === "deployed binary vs release snapshot"
      );
      expect(warn).to.not.be.undefined;
      expect(warn!.detail).to.include(BINARY_CONFIRMATION_NOTE);
    });

    it("a missing program account fails", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({ programExists: false })
      );
      expect(failsOf(checks)).to.have.length(1);
      expect(failsOf(checks)[0].detail).to.include(PROGRAM_ID_BASE58);
    });

    it("a missing config PDA fails", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({ configExists: false, config: null })
      );
      expect(
        failsOf(checks).some((c) => c.label === "verifier config PDA exists")
      ).to.be.true;
    });

    it("an unparseable config layout warns and points at devnet_doctor", () => {
      const checks = evaluateRpcChecks(healthyObservations({ config: null }));
      expect(failsOf(checks)).to.deep.equal([]);
      const warn = checks.find(
        (c) => c.status === "WARN" && c.detail.includes("devnet_doctor")
      );
      expect(warn).to.not.be.undefined;
    });

    it("a paused config fails", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          config: parsePromotionConfigAccount(
            syntheticConfigBuffer({ paused: true })
          ),
        })
      );
      expect(failsOf(checks).some((c) => c.label === "config is not paused")).to
        .be.true;
    });

    it("a wrong chain_id fails", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          config: parsePromotionConfigAccount(
            syntheticConfigBuffer({ chainId: 2n })
          ),
        })
      );
      expect(failsOf(checks).some((c) => c.label.includes("chain_id"))).to.be
        .true;
    });

    it("empty allowed_roots warns (root submission is an execution step)", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          config: parsePromotionConfigAccount(
            syntheticConfigBuffer({ rootsCount: 0 })
          ),
        })
      );
      expect(failsOf(checks)).to.deep.equal([]);
      expect(
        checks.some(
          (c) => c.status === "WARN" && c.label === "allowed_roots occupancy"
        )
      ).to.be.true;
    });

    it("full allowed_roots warns", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          config: parsePromotionConfigAccount(
            syntheticConfigBuffer({ rootsCount: 10 })
          ),
        })
      );
      expect(
        checks.some(
          (c) =>
            c.status === "WARN" &&
            c.label === "allowed_roots occupancy" &&
            c.detail.includes("full")
        )
      ).to.be.true;
    });

    it("an all-zeros root submitter fails", () => {
      const checks = evaluateRpcChecks(
        healthyObservations({
          config: parsePromotionConfigAccount(
            syntheticConfigBuffer({ rootSubmitter: Buffer.alloc(32, 0) })
          ),
        })
      );
      expect(
        failsOf(checks).some(
          (c) => c.label === "root_submitter_authority is set"
        )
      ).to.be.true;
    });
  });

  // ── Verdict aggregation ──────────────────────────────────────────────────

  describe("aggregateVerdict", () => {
    const check = (status: PreflightCheck["status"]): PreflightCheck => ({
      section: "docs",
      status,
      label: "x",
      detail: "",
    });

    it("any FAIL is BLOCKED regardless of mode", () => {
      expect(
        aggregateVerdict({
          checks: [check("PASS"), check("FAIL")],
          rpcRequested: false,
        })
      ).to.equal("BLOCKED");
      expect(
        aggregateVerdict({
          checks: [check("FAIL"), check("SKIP")],
          rpcRequested: true,
        })
      ).to.equal("BLOCKED");
    });

    it("no RPC requested and no FAIL is LOCAL_ONLY", () => {
      expect(
        aggregateVerdict({
          checks: [check("PASS"), check("SKIP"), check("WARN")],
          rpcRequested: false,
        })
      ).to.equal("LOCAL_ONLY");
    });

    it("RPC requested with SKIPs and no FAIL is NEEDS_OPERATOR_DECISION", () => {
      expect(
        aggregateVerdict({
          checks: [check("PASS"), check("SKIP")],
          rpcRequested: true,
        })
      ).to.equal("NEEDS_OPERATOR_DECISION");
    });

    it("RPC requested with no FAIL and no SKIP is READY", () => {
      expect(
        aggregateVerdict({
          checks: [check("PASS"), check("WARN")],
          rpcRequested: true,
        })
      ).to.equal("READY");
    });
  });

  // ── Full local pipeline and rendering ────────────────────────────────────

  describe("full local pipeline and rendering", () => {
    const checks: PreflightCheck[] = [
      ...evaluateDocsPreflight(loadDocsFromRepo()),
      ...evaluateRegistryChecks(),
      ...evaluateArtifactProvenance(loadArtifactInputsFromRepo()),
      ...operatorEvidenceChecks(),
    ];
    const report = buildReport(checks, false, null);

    it("the current repo yields LOCAL_ONLY with zero FAILs", () => {
      expect(failsOf(report.checks)).to.deep.equal([]);
      expect(report.verdict).to.equal("LOCAL_ONLY");
      expect(report.programId).to.equal(PROGRAM_ID_BASE58);
    });

    it("human output includes the verdict and every disclaimer", () => {
      const text = renderHumanReport(report, true);
      expect(text).to.include("Verdict: LOCAL_ONLY");
      for (const d of PREFLIGHT_DISCLAIMERS) {
        expect(text).to.include(d);
      }
      expect(text).to.include(PROMOTION_RESULT_DOC);
    });

    it("human output never contains a real local artifact path", () => {
      const text = renderHumanReport(report, true);
      expect(text).to.not.include(".local/share");
      expect(text).to.not.include("/home/");
    });

    it("JSON output round-trips with counts, checks, and disclaimers", () => {
      const parsed = JSON.parse(renderJsonReport(report));
      expect(parsed.verdict).to.equal("LOCAL_ONLY");
      expect(parsed.programId).to.equal(PROGRAM_ID_BASE58);
      expect(parsed.counts.FAIL).to.equal(0);
      expect(parsed.checks).to.have.length(report.checks.length);
      expect(parsed.disclaimers).to.deep.equal([...PREFLIGHT_DISCLAIMERS]);
    });

    it("disclaimers state no-promotion and no-readiness explicitly", () => {
      const joined = PREFLIGHT_DISCLAIMERS.join(" ");
      expect(joined).to.include("does not promote");
      expect(joined).to.include("does not authorize");
      expect(joined).to.include("not privacy");
      expect(joined).to.include("not mainnet readiness");
      // Post-promotion: disclaimers point at the completed run's result doc and
      // restate the standing boundary rather than the retired pre-promotion phrase.
      expect(joined).to.include(PROMOTION_RESULT_DOC);
      expect(joined).to.include("not mainnet-ready");
      expect(joined).to.not.include(RETIRED_STATUS_PHRASE);
    });
  });
});
