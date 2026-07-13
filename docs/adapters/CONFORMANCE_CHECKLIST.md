# Adapter Conformance Checklist

> Devnet-alpha only. Unaudited. This checklist is process documentation, not an
> on-chain mechanism. Completing it makes an adapter *conformant with the Cirrus
> adapter model*; it is not an audit, a privacy guarantee, or a promotion
> decision.

---

## Purpose

Every new adapter (adapter #3 and later) MUST complete this checklist before it
merges as source-integrated, and again before any devnet exposure. It is the
operational counterpart of [`../ADAPTER_MODEL.md`](../ADAPTER_MODEL.md) (the
generic adapter shape and required tests) and of the adapter registry in
[`docs/adapters/README.md`](README.md) (what exists today). `WITHDRAW_SOL_V1`
and `PRIVATE_CLAIM_V1` are the worked examples throughout.

Every adapter instantiates the same core invariant:

```text
proof + root + global_nullifier + intent_hash = valid private action
```

---

## Checklist

### 1. Adapter id

- [ ] Stable, versioned adapter id declared (e.g. `WITHDRAW_SOL_V1`),
      immutable once artifacts exist. Any change to circuit, public-input
      order, or intent-hash schema is a **new** adapter id, never an in-place
      edit.
- [ ] Adapter entry added to `ADAPTER_REGISTRY` in
      [`lib/zk_indexer/domain_tag_registry.ts`](../../lib/zk_indexer/domain_tag_registry.ts)
      (intent tag, owned tags, nullifier policy, settlement effect,
      public-input labels).
- [ ] Registry row added to the table in [`README.md`](README.md).

### 2. Domain tag allocation

- [ ] New Poseidon domain tags allocated starting at
      `NEXT_AVAILABLE_DOMAIN_TAG`, registered in **both** code registries in
      the same change: the TypeScript registry above and the Rust mirror
      (`programs/shielded_pool_anchor/src/domain_tags.rs`).
- [ ] No tag reused, renumbered, or shared between adapters. Tag values are
      hash-frozen on allocation.
- [ ] `NEXT_AVAILABLE_DOMAIN_TAG` bumped to max(registry) + 1 in both
      registries.
- [ ] Registry-driven uniqueness tests pass unmodified
      (`tests/zk_domain_tag_registry.ts` and the Rust `domain_tags::tests`
      module) — a collision must fail CI, not a hand-maintained list.

### 3. Public input order

- [ ] Public inputs are exactly the invariant triple
      `[root, global_nullifier, intent_hash]` in adapter-role naming, locked
      order, `nPublic = 3` (VK `IC.length = 4`).
- [ ] The locked order is exported as a constant in
      `lib/zk_prover/public_inputs.ts` and cross-checked against the adapter
      registry entry by test.
- [ ] The order is documented as part of the adapter id (changing it is a new
      adapter).

### 4. Nullifier policy

- [ ] Policy declared explicitly (expected: `GLOBAL_V1` — the shared
      protocol-wide keyspace, `Poseidon(TAG_NULLIFIER, secret)`, marker seeds
      `[b"nullifier", nullifier]`). A non-global policy requires a documented
      reason and a candidate-set analysis.
- [ ] Marker write timing documented: the marker is consumed only after all
      deterministic checks **and** proof verification succeed; every failure
      path reverts without consuming a note.

### 5. Settlement effect

- [ ] Effect declared explicitly (`SOL_TRANSFER`, `NONE`, …): exactly what
      moves on success, and what is intentionally absent (pool debit/credit,
      recipient, relayer, fee).
- [ ] If the effect is `NONE`, value-forfeiture consequences of consuming a
      value-backed note are documented (see `PRIVATE_CLAIM_V1`'s sacrificial
      note section).

### 6. Intent hash construction

- [ ] Adapter-specific, domain-separated intent-hash schema documented
      (position-0 tag owned by this adapter), including every bound field.
- [ ] Recomputed on-chain from real accounts and instruction parameters —
      never trusted from the transaction. A mismatch fails before the
      verifier can succeed.
- [ ] Binds at minimum: deployment identity (program id + config), the acting
      parties, `chain_id` (read from config), `expiry_slot`, and
      `circuit_version`.

### 7. Event / log policy

- [ ] Policy declared explicitly: either emit the global nullifier-consumed
      event (default expectation) or document a no-event policy and its
      observability consequences (as `PRIVATE_CLAIM_V1` does).
- [ ] No event, log, or committed file contains witness data (secret, Merkle
      path, nullifier preimage) or raw action metadata that the adapter
      commits to only in opaque form.

### 8. Privacy surface notes

- [ ] `metadata_profile` recorded in the adapter spec per
      [`../PRIVACY_SURFACE_MODEL.md`](../PRIVACY_SURFACE_MODEL.md): what the
      action exposes at action time (parties, amounts, rarity, linkability,
      submitter metadata, candidate set, timing).
- [ ] No overclaim: a valid proof is well-formedness and uniqueness — the
      docs must not present it as privacy, entitlement, or identity
      correctness, and must not claim devnet/mainnet readiness the adapter
      does not have.

### 9. Circuit literal review

- [ ] Circom sources inline their tag values as literals; each literal
      carries a `must match lib/zk_indexer/constants.ts` comment and is
      **hand-verified against the domain tag registry during circuit
      review** (no automated check reaches into circuit source).
- [ ] Cross-language hash parity tests exist so that a wrong in-circuit tag
      is caught end-to-end (different public inputs → verification failure).

### 10. TS/Rust parity requirements

- [ ] Every new hash construction (intent hash, any inner hashes, any new
      commitment) has locked synthetic parity vectors pinned in **both**
      languages: a TypeScript suite (like `tests/zk_claim_intent_parity.ts`)
      and the Rust `zk_hash`-style tests, asserting identical outputs.
- [ ] Parity vectors are deterministic and clearly synthetic (never real
      secrets), and the same vectors are shared across the TS suite, the
      Rust tests, and any input-builder tests.

### 11. Runner wiring requirements

- [ ] Every deterministic, validator-free adapter test suite is wired into
      `test:zk-indexer` in `package.json` in the same PR that adds it. A
      suite qualifies only if it needs no network, wallet, validator,
      external secrets, or non-committed artifacts.
- [ ] The full runner passes after wiring (`npm run test:zk-indexer`).

### 12. CI vs manual rehearsal boundary

- [ ] Anything that needs a spawned validator, retained external proving
      artifacts, a prebuilt program binary, devnet access, or live sends is a
      **manual script** under `scripts/ops/`, never wired into a default
      runner or CI.
- [ ] Each manual rehearsal documents its usage, its external prerequisites,
      and *why* it is manual (reference:
      `scripts/ops/private_claim_v1_stage5c_rehearsal.ts` and the Stage 5C
      result doc).

### 13. Adapter spec document

- [ ] `docs/adapters/<ADAPTER_ID>.md` exists and fills in every common field
      from [`README.md`](README.md): status, circuit, circuit_version,
      domain_tags, public_inputs, nullifier_policy, root_policy,
      verifying_key (with sha256 provenance), settlement_effect,
      event_policy, metadata_profile, replay_boundary, promotion_status.
- [ ] Status wording states exactly what has and has not happened
      (source-integrated vs rehearsed vs deployed vs promoted), and the
      standard devnet-alpha / unaudited disclaimers are present.

---

## Non-goals

- This checklist does not authorize devnet or mainnet exposure; promotion is
  a separately authorized operator step.
- It does not replace circuit review, VK transcription review, or
  human-approval records (see the `PRIVATE_CLAIM_V1_STAGE4C_*` documents for
  the reference process).
- It adds no on-chain mechanism: conformance is enforced by tests where
  possible and by review everywhere else.
