// PRIVATE_CLAIM_V1 Stage 5A scaffold — IDL boundary shape tests.
//
// Validates the committed IDL snapshot (idl/shielded_pool_anchor.json) against
// the locked Stage 4A/5A handler boundary: the private_claim instruction's
// exact argument order and types, its exact account set (no pool, recipient,
// relayer, token, or settlement account), the shared nullifier-marker PDA
// seeds, the appended claim error codes, absence of every forbidden
// settlement/withdraw field name, and an unchanged withdraw_zk entry (frozen
// reference adapter).
//
// Pure JSON checks — no validator, no Anchor provider, no proving artifacts.

import { expect } from "chai";
import * as fs from "fs";
import * as path from "path";
import { PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS } from "../lib/zk_prover/private_claim_interface";
import { PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER } from "../lib/zk_prover/public_inputs";

const IDL_PATH = path.join(__dirname, "..", "idl", "shielded_pool_anchor.json");

interface IdlInstructionAccount {
  name: string;
  writable?: boolean;
  signer?: boolean;
  pda?: { seeds: { kind: string; value?: number[]; path?: string }[] };
  address?: string;
}

interface IdlInstruction {
  name: string;
  discriminator: number[];
  accounts: IdlInstructionAccount[];
  args: { name: string; type: unknown }[];
}

function loadIdl(): {
  instructions: IdlInstruction[];
  errors: { code: number; name: string; msg: string }[];
} {
  return JSON.parse(fs.readFileSync(IDL_PATH, "utf8"));
}

function getInstruction(name: string): IdlInstruction {
  const idl = loadIdl();
  const found = idl.instructions.filter((i) => i.name === name);
  expect(found.length, `exactly one ${name} instruction`).to.equal(1);
  return found[0];
}

function canonicalizeName(name: string): string {
  return name.toLowerCase().replace(/_/g, "");
}

describe("PRIVATE_CLAIM_V1 Stage 5A — private_claim IDL boundary", () => {
  it("private_claim instruction exists with the expected discriminator", () => {
    const ix = getInstruction("private_claim");
    // SHA256("global:private_claim")[0..8]
    expect(ix.discriminator).to.deep.equal([
      117, 213, 23, 34, 170, 240, 18, 80,
    ]);
  });

  it("argument names and order are exactly the locked Stage 4A boundary", () => {
    const ix = getInstruction("private_claim");
    expect(ix.args.map((a) => a.name)).to.deep.equal([
      "proof_a",
      "proof_b",
      "proof_c",
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
      "claim_context_commitment",
      "expiry_slot",
      "circuit_version",
    ]);
  });

  it("argument types follow the withdraw_zk proof-byte conventions", () => {
    const ix = getInstruction("private_claim");
    const types = new Map(ix.args.map((a) => [a.name, JSON.stringify(a.type)]));
    expect(types.get("proof_a")).to.equal('{"array":["u8",64]}');
    expect(types.get("proof_b")).to.equal('{"array":["u8",128]}');
    expect(types.get("proof_c")).to.equal('{"array":["u8",64]}');
    for (const field of [
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
      "claim_context_commitment",
    ]) {
      expect(types.get(field), field).to.equal('{"array":["u8",32]}');
    }
    expect(types.get("expiry_slot")).to.equal('"u64"');
    expect(types.get("circuit_version")).to.equal('"u64"');
  });

  it("all three locked public inputs appear as args, in the locked relative order", () => {
    const ix = getInstruction("private_claim");
    const argNames = ix.args.map((a) => a.name);
    const positions = PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER.map((name) =>
      argNames.indexOf(name)
    );
    expect(PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER).to.deep.equal([
      "claim_root",
      "claim_nullifier",
      "claim_intent_hash",
    ]);
    for (const p of positions) expect(p).to.be.greaterThan(-1);
    expect([...positions].sort((a, b) => a - b)).to.deep.equal(positions);
  });

  it("chain_id is not a caller argument", () => {
    const ix = getInstruction("private_claim");
    const canonical = ix.args.map((a) => canonicalizeName(a.name));
    expect(canonical).to.not.include("chainid");
  });

  it("account set is exactly submitter, config, nullifier_marker, system_program", () => {
    const ix = getInstruction("private_claim");
    expect(ix.accounts.map((a) => a.name)).to.deep.equal([
      "submitter",
      "config",
      "nullifier_marker",
      "system_program",
    ]);
  });

  it("account mutability/signers match the scaffold design", () => {
    const ix = getInstruction("private_claim");
    const byName = new Map(ix.accounts.map((a) => [a.name, a]));
    expect(byName.get("submitter")?.signer).to.equal(true);
    expect(byName.get("submitter")?.writable).to.equal(true);
    expect(byName.get("config")?.writable ?? false).to.equal(false);
    expect(byName.get("config")?.signer ?? false).to.equal(false);
    expect(byName.get("nullifier_marker")?.writable).to.equal(true);
    expect(byName.get("system_program")?.writable ?? false).to.equal(false);
  });

  it('nullifier_marker uses the shared [b"nullifier", claim_nullifier] keyspace', () => {
    const ix = getInstruction("private_claim");
    const marker = ix.accounts.find((a) => a.name === "nullifier_marker");
    expect(marker?.pda?.seeds.length).to.equal(2);
    const [constSeed, argSeed] = marker!.pda!.seeds;
    expect(constSeed.kind).to.equal("const");
    expect(Buffer.from(constSeed.value!).toString("utf8")).to.equal(
      "nullifier"
    );
    expect(argSeed.kind).to.equal("arg");
    expect(argSeed.path).to.equal("claim_nullifier");
  });

  it('config uses the existing [b"verifier_config"] PDA', () => {
    const ix = getInstruction("private_claim");
    const config = ix.accounts.find((a) => a.name === "config");
    expect(config?.pda?.seeds.length).to.equal(1);
    expect(Buffer.from(config!.pda!.seeds[0].value!).toString("utf8")).to.equal(
      "verifier_config"
    );
  });

  it("no argument or account name matches any forbidden settlement/withdraw field", () => {
    const ix = getInstruction("private_claim");
    const names = [
      ...ix.args.map((a) => a.name),
      ...ix.accounts.map((a) => a.name),
    ];
    const forbiddenCanonical =
      PRIVATE_CLAIM_V1_FORBIDDEN_FIELDS.map(canonicalizeName);
    for (const name of names) {
      const canonical = canonicalizeName(name);
      for (const forbidden of forbiddenCanonical) {
        expect(
          canonical.startsWith(forbidden),
          `IDL name "${name}" must not match forbidden field "${forbidden}"`
        ).to.equal(false);
      }
    }
  });

  it("no pool account is present in the claim context", () => {
    const ix = getInstruction("private_claim");
    for (const account of ix.accounts) {
      expect(canonicalizeName(account.name).includes("pool")).to.equal(false);
    }
  });

  it("claim errors are appended with stable codes, including the fail-closed gate", () => {
    const idl = loadIdl();
    const byName = new Map(idl.errors.map((e) => [e.name, e]));
    expect(byName.get("ClaimExpired")?.code).to.equal(6040);
    expect(byName.get("NonCanonicalClaimIntentHash")?.code).to.equal(6041);
    expect(byName.get("NonCanonicalClaimContextCommitment")?.code).to.equal(
      6042
    );
    expect(byName.get("ClaimIntentHashMismatch")?.code).to.equal(6043);
    expect(byName.get("ClaimVerifierUnavailable")?.code).to.equal(6044);
    expect(byName.get("ClaimVerifierUnavailable")?.msg).to.include(
      "fails closed"
    );
    // Pre-existing error codes remain untouched by the append.
    expect(byName.get("Paused")?.code).to.equal(6000);
    expect(byName.get("NonCanonicalNullifierHash")?.code).to.equal(6039);
  });

  it("withdraw_zk (frozen reference adapter) is unchanged in the IDL", () => {
    const ix = getInstruction("withdraw_zk");
    expect(ix.discriminator).to.deep.equal([
      200, 157, 37, 54, 60, 106, 129, 204,
    ]);
    expect(ix.args.map((a) => a.name)).to.deep.equal([
      "proof_a",
      "proof_b",
      "proof_c",
      "root",
      "nullifier_hash",
      "denomination",
      "fee",
      "expiry_slot",
      "circuit_version",
    ]);
    expect(ix.accounts.map((a) => a.name)).to.deep.equal([
      "relayer",
      "pool_state",
      "config",
      "nullifier_marker",
      "recipient",
      "system_program",
    ]);
  });
});
