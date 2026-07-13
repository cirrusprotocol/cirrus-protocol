// Registry-driven uniqueness and identity tests for the domain tag / adapter id
// registry (lib/zk_indexer/domain_tag_registry.ts).
//
// These tests replace hand-maintained "disjoint from 1..5"-style tag lists:
// adapter #3 registers its tags in DOMAIN_TAG_REGISTRY and collisions fail here
// without anyone updating a hardcoded array. No hashing is performed — this file
// checks tag identity only, not hash outputs (hash parity is pinned by
// tests/zk_tx_hash_parity.ts and tests/zk_claim_intent_parity.ts).

import { expect } from "chai";
import {
  DOMAIN_TAG_REGISTRY,
  ADAPTER_REGISTRY,
  NEXT_AVAILABLE_DOMAIN_TAG,
} from "../lib/zk_indexer/domain_tag_registry";
import * as zkConstants from "../lib/zk_indexer/constants";
import {
  WITHDRAW_SOL_V1_PUBLIC_INPUTS_ORDER,
  PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
} from "../lib/zk_prover/public_inputs";

describe("zk_domain_tag_registry: domain tag / adapter id registry", function () {
  // ── Tag uniqueness (the invariant this registry exists for) ─────────────────

  // 1. Every registered tag value is unique across all adapters and shared tags.
  it("all registered domain tag values are pairwise unique", () => {
    for (let i = 0; i < DOMAIN_TAG_REGISTRY.length; i++) {
      for (let j = i + 1; j < DOMAIN_TAG_REGISTRY.length; j++) {
        expect(
          DOMAIN_TAG_REGISTRY[i].value,
          `domain tag collision: ${DOMAIN_TAG_REGISTRY[i].name} and ` +
            `${DOMAIN_TAG_REGISTRY[j].name} both = ${DOMAIN_TAG_REGISTRY[i].value}`
        ).to.not.equal(DOMAIN_TAG_REGISTRY[j].value);
      }
    }
  });

  // 2. Registered names are unique too (a duplicated name would hide an entry).
  it("all registered domain tag names are unique", () => {
    const names = DOMAIN_TAG_REGISTRY.map((e) => e.name);
    expect(new Set(names).size).to.equal(names.length);
  });

  // ── Frozen values ────────────────────────────────────────────────────────────

  // 3. Exact name→value pins. These values are hash-frozen; renumbering any of
  //    them changes hash outputs and must fail loudly.
  it("registry pins the exact hash-frozen tag values", () => {
    const expected: ReadonlyArray<readonly [string, bigint]> = [
      ["TAG_NULLIFIER", 1n],
      ["TAG_LEAF", 2n],
      ["TAG_NODE", 3n],
      ["TAG_TX", 4n],
      ["TAG_TX_INNER", 5n],
      ["DOMAIN_CLAIM_ACTION_V1", 6n],
      ["DOMAIN_CLAIM_CONTEXT_V1", 7n],
      ["DOMAIN_CLAIM_INTENT_V1", 8n],
    ];
    expect(DOMAIN_TAG_REGISTRY.length).to.equal(expected.length);
    for (let i = 0; i < expected.length; i++) {
      expect(DOMAIN_TAG_REGISTRY[i].name).to.equal(expected[i][0]);
      expect(
        DOMAIN_TAG_REGISTRY[i].value,
        `${expected[i][0]} renumbered — hash-frozen value`
      ).to.equal(expected[i][1]);
    }
  });

  // 4. Every registry entry mirrors the constant of the same name exported from
  //    lib/zk_indexer/constants.ts (the value source used by witness/indexer code).
  it("every registry entry matches its source constant in constants.ts", () => {
    for (const entry of DOMAIN_TAG_REGISTRY) {
      const source = (zkConstants as Record<string, unknown>)[entry.name];
      expect(source, `${entry.name} not exported from constants.ts`).to.be.a(
        "bigint"
      );
      expect(source).to.equal(entry.value);
    }
  });

  // ── Adapter-level identity ───────────────────────────────────────────────────

  // 5. Each adapter's intent tag is registered and owned by that adapter, and
  //    intent tags are pairwise distinct across adapters.
  it("adapter intent tags are registered, adapter-owned, and distinct", () => {
    const intentTags = ADAPTER_REGISTRY.map((a) => a.intentTag);
    expect(new Set(intentTags).size).to.equal(ADAPTER_REGISTRY.length);
    for (const adapter of ADAPTER_REGISTRY) {
      const entry = DOMAIN_TAG_REGISTRY.find(
        (e) => e.value === adapter.intentTag
      );
      expect(entry, `${adapter.adapterId} intent tag not registered`).to.not.be
        .undefined;
      expect(entry!.owner).to.equal(adapter.adapterId);
    }
  });

  // 6. Adapter tag ownership is consistent: every ownedTags name resolves to a
  //    registry entry owned by that adapter, and every adapter-owned registry
  //    entry is claimed by exactly one adapter.
  it("adapter tag ownership is consistent with the registry", () => {
    const claimed = new Map<string, string>();
    for (const adapter of ADAPTER_REGISTRY) {
      for (const name of adapter.ownedTags) {
        const entry = DOMAIN_TAG_REGISTRY.find((e) => e.name === name);
        expect(entry, `${adapter.adapterId} owns unregistered tag ${name}`).to
          .not.be.undefined;
        expect(entry!.owner).to.equal(adapter.adapterId);
        expect(
          claimed.has(name),
          `${name} claimed by both ${claimed.get(name)} and ${
            adapter.adapterId
          }`
        ).to.be.false;
        claimed.set(name, adapter.adapterId);
      }
    }
    const adapterOwned = DOMAIN_TAG_REGISTRY.filter(
      (e) => e.owner !== "SHARED"
    );
    expect(claimed.size).to.equal(adapterOwned.length);
  });

  // 7. Registry public-input labels match the locked orders in
  //    lib/zk_prover/public_inputs.ts (labels only; order locking itself is
  //    owned by that module and its tests).
  it("adapter publicInputs match the locked public-input orders", () => {
    const byId = new Map(ADAPTER_REGISTRY.map((a) => [a.adapterId, a]));
    expect([...byId.get("WITHDRAW_SOL_V1")!.publicInputs]).to.deep.equal([
      ...WITHDRAW_SOL_V1_PUBLIC_INPUTS_ORDER,
    ]);
    expect([...byId.get("PRIVATE_CLAIM_V1")!.publicInputs]).to.deep.equal([
      ...PRIVATE_CLAIM_V1_PUBLIC_INPUTS_ORDER,
    ]);
  });

  // ── Allocation rule ──────────────────────────────────────────────────────────

  // 8. The published next-available tag is exactly max(registry) + 1, so a new
  //    adapter allocating NEXT_AVAILABLE_DOMAIN_TAG can never collide.
  it("NEXT_AVAILABLE_DOMAIN_TAG is max(registry values) + 1", () => {
    const max = DOMAIN_TAG_REGISTRY.reduce(
      (m, e) => (e.value > m ? e.value : m),
      0n
    );
    expect(NEXT_AVAILABLE_DOMAIN_TAG).to.equal(max + 1n);
  });
});
