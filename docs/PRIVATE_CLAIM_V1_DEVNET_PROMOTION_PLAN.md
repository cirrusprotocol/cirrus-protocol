# PRIVATE_CLAIM_V1 — Devnet Promotion Plan

> Devnet-alpha only. Unaudited. This is the **plan** that guided the promotion,
> not a promotion in itself. **The plan has since been executed:**
> `PRIVATE_CLAIM_V1` has completed a guarded manual devnet promotion run,
> recorded in
> [`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md).
> It remains devnet-only, manual, unaudited, and not mainnet-ready. Executing
> any step below is a separately authorized operator action; nothing in this
> plan sends a transaction, upgrades a program, or moves funds by itself. As
> everywhere: a valid claim proof is not privacy, claim truth, entitlement,
> identity correctness, or safe metadata; devnet-alpha success is not mainnet
> readiness.

---

## 1. Current status and non-goals

Status at plan-writing time (see
[`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md)):

- source-integrated (artifact manifest status `integrated-devnet-alpha`);
- deterministic validator-free suites wired into `test:zk-indexer`;
- Stage 5C end-to-end rehearsed against a local validator
  ([`PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md`](PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md));
- not yet devnet-promoted at that point — the then-deployed devnet binary
  predated the `private_claim` handler and claim VK.

**Since executed.** This plan has since been carried out: `PRIVATE_CLAIM_V1`
has completed a guarded manual devnet promotion run, recorded in
[`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md).
It remains devnet-only, manual, unaudited, and not mainnet-ready — not
automated or permissionless public operation. The sections below are retained
as the historical plan of record.

**Non-goals of this plan.** It does not authorize execution, does not change
code, circuits, VKs, generated artifacts, package scripts, or deployment
files, does not upgrade the trusted-setup quality of the retained proving
artifacts, does not add an event to the claim path, and does not create any
mainnet, audit, privacy, or entitlement claim.

---

## 2. Promotion definition

`PRIVATE_CLAIM_V1` becomes **devnet-promoted as a live public adapter** when
all of the following are true:

1. The deployed devnet program (id `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq`,
   unchanged) runs a binary built from the promoting commit that includes the
   `private_claim` handler and the committed claim VK — via the separately
   authorized upgrade procedure in
   [`DEVNET_UPGRADE_RUNBOOK.md`](DEVNET_UPGRADE_RUNBOOK.md).
2. At least one real `private_claim` transaction has been executed on devnet
   against that deployment and meets every success criterion in section 6
   (simulate-first; live send only under its own authorization, section 4).
3. A promotion result document (section 9) is committed, recording the
   evidence and the operator decisions actually taken.
4. Status wording is flipped **only after** 1–3: the registry row in
   [`adapters/README.md`](adapters/README.md) and the `status` field in
   [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md) change from
   "not yet devnet-promoted as a live public adapter" to the allowed wording
   in section 9. (Done: the flip used the more conservative bounded status
   "completed a guarded manual devnet promotion run", not a "live public
   adapter" claim.)

**What promotion does not change:** the adapter remains devnet-alpha,
unaudited, single-operator, built on non-promotable trusted-setup material;
the no-event policy stays as declared; `promotion_status` (mainnet:
never-promotable artifacts) is unaffected; no privacy or entitlement property
is created.

---

## 3. Preconditions (all must hold before any devnet action)

- [ ] **CI green** on the promoting commit: `npm run lint`,
      `npm run test:zk-indexer` (including the six deterministic
      `PRIVATE_CLAIM_V1` suites), and the parity gate.
- [ ] **Conformance checklist complete** for `PRIVATE_CLAIM_V1`
      ([`adapters/CONFORMANCE_CHECKLIST.md`](adapters/CONFORMANCE_CHECKLIST.md)),
      every item checked against the promoting commit.
- [ ] **Deterministic suites passing** at the promoting commit (not merely a
      historical run).
- [ ] **Stage 5C rehearsal result retained** and re-runnable: the committed
      result doc plus a fresh `STAGE5C_REHEARSAL_PASS` from the promoting
      source tree.
- [ ] **Artifact provenance known**: retained external artifact hashes ==
      artifact metadata == `tests/fixtures/zk/private_claim_v1/artifact_manifest.json`
      == the VK sha256 in the committed
      `zk_vk_private_claim_v1.rs` header
      (`46f18d5b5ea49439adaeee709b7d7040b47cfe60eb5990a0703603cff6b020c8`),
      re-verified fail-closed at execution time.
- [ ] **Binary provenance known**: the devnet upgrade (precondition for
      execution) uses a binary built from the promoting commit; program id
      unchanged; upgrade separately authorized and recorded.
- [ ] **No overclaim** anywhere in docs: nothing states or implies the
      adapter is already devnet-promoted, private, audited, or
      entitlement-bearing (section 9 wording rules).
- [ ] **Operator decisions recorded** (section 4) in writing before the first
      devnet transaction.

---

## 4. Required operator decisions

| # | Decision | Options and default |
|---|---|---|
| 1 | **Simulate-only vs live send** | Default: simulate-only. A live send is a second, separate authorization; it is never implied by authorizing the simulation. |
| 2 | **Note funding** | A claim consumes the note's global nullifier, so claiming with a value-backed note **permanently forfeits its withdrawable value** (sacrificial note). Decide: minimal-denomination sacrificial note (default) vs a larger value-backed note. The forfeiture must be acknowledged in the decision record. |
| 3 | **Evidence publication** | Whether and where to publish the result: committed result doc (default, section 9), and which fields it may contain — transaction signature, slot, marker PDA address, account-state checks are safe; secrets, witness data, and proof/public-input blobs are never committed. |
| 4 | **No-event policy acceptability** | Claims emit no event, so event-based indexers will not see devnet claims; consumption is observable only via marker accounts and transaction history. Decide: accept this observability model for devnet, or defer promotion. (Adding an event is an adapter-versioning change, not a tweak — see [`ADAPTER_MODEL.md`](ADAPTER_MODEL.md).) |

---

## 5. Execution outline

Ordered; each step gates the next. No step below is run by CI, an npm
script, or any default command path — see section 8.

1. **Program upgrade (separately authorized).** Deploy the promoting-commit
   binary to devnet per [`DEVNET_UPGRADE_RUNBOOK.md`](DEVNET_UPGRADE_RUNBOOK.md);
   verify program id unchanged and the IDL snapshot matches.
2. **Artifact check (fail-closed).** Re-verify the retained external proving
   artifacts exactly as the Stage 5C harness does: file permissions, zkey and
   wasm sha256 vs metadata vs manifest, and a fresh VK export from the
   retained zkey hashing to the committed VK sha256. Any mismatch stops the
   promotion.
3. **Fresh note / secret handling.** Generate a fresh random note secret and
   claim blinding client-side (never logged, never committed, never reused);
   deposit the chosen-denomination note on devnet via `deposit_note`. The
   secret exists only in operator custody.
4. **Root / `claim_root` setup.** Compute the post-deposit root with the
   indexer, submit it via the authorized root submitter, and confirm
   `claim_root` is present in the on-chain allowed-roots set before proving.
5. **Proof generation (off-chain).** Build the input with
   `buildPrivateClaimV1CircomInput` against the real devnet accounts
   (program id, config PDA, submitter, on-chain `chain_id`, chosen
   `expiry_slot`, `circuit_version = 1`); generate the witness and proof from
   the retained artifacts; `snarkjs groth16 verify` must pass and a tampered
   public signal must fail locally before anything touches devnet.
6. **Simulate.** Simulate the full `private_claim` transaction (no send).
   Expected: success, compute units within the budget observed in Stage 5C
   (~112k CU), and the exact public-input triple. A simulation failure stops
   the promotion (section 7).
7. **Optional live send.** Only under the live-send authorization from
   section 4: send with an explicit compute-unit limit, record the signature
   and slot.
8. **Nullifier consumption verification.** Confirm the marker PDA
   (`seeds = [b"nullifier", claim_nullifier]`) exists, is program-owned, and
   `used = true`; then attempt a replay of the same claim and confirm it
   fails with `NullifierAlreadyUsed` leaving the marker unchanged. (The
   replay attempt is itself a send — live mode only.)
9. **Post-run evidence collection.** Record signatures, slots, marker PDA
   address, and byte-level checks that pool, note-tree, and config accounts
   changed only as expected (no lamport movement, no tree mutation); confirm
   the success logs contain no event; delete all local scratch material and
   re-run the repo artifact scan, exactly as in Stage 5C.

---

## 6. Success criteria (all must hold)

- [ ] The fresh proof is **accepted on devnet** by the deployed verifier.
- [ ] Public inputs are exactly
      `[claim_root, claim_nullifier, claim_intent_hash]` in locked order,
      `nPublic = 3`, with no settlement field present.
- [ ] The **global nullifier is consumed exactly once**: the marker PDA is
      created by the success transaction, program-owned, `used = true`.
- [ ] **Replay is rejected** with `NullifierAlreadyUsed`; the marker is
      unchanged.
- [ ] **Tamper / mismatch cases are rejected**: the full on-chain negative
      matrix is already proven by Stage 5C; on devnet, at minimum the
      simulated wrong-intent-hash, expired-slot, and wrong-circuit-version
      cases must fail with their expected errors without consuming any
      nullifier.
- [ ] **No SOL settlement effect**: pool lamports and data unchanged; no
      recipient, relayer, or fee exists anywhere in the transaction.
- [ ] **No raw witness/secret leakage**: no secret, blinding, Merkle path,
      or nullifier preimage in logs, in the result doc, or in any committed
      file; scratch deleted; repo artifact scan clean.
- [ ] **No event emitted**, consistent with the declared no-event policy.

---

## 7. Failure and rollback handling

- **Simulation fails.** Stop; nothing on-chain was consumed and no marker
  exists. Classify the failure (artifact drift, missing root, intent-hash
  input mismatch, binary/IDL drift), fix, and restart from the
  preconditions. Do not proceed to a live send after any simulation failure.
- **Live send fails.** The failing transaction reverts atomically — Stage 5C
  proved every failure path persists no marker. Record the signature, error
  code, and slot; verify on-chain that no marker PDA exists for the
  nullifier; diagnose before any retry, and never blind-retry an expired
  `expiry_slot` by simply re-signing.
- **Nullifier state ambiguous** (RPC timeout, unknown confirmation): treat
  the note as **possibly consumed**. Query the marker PDA until the
  transaction is finalized or provably dropped. If the marker exists, the
  note is permanently consumed — never regenerate a proof from the same
  secret expecting to reuse it.
- **Evidence retention.** Failed attempts are recorded, not hidden: keep
  failing signatures, error codes, slots, and account snapshots for the
  result doc. Witness material is never retained. After any failure, status
  wording stays exactly "not yet devnet-promoted as a live public adapter."

---

## 8. CI vs manual boundary

**Stays in `test:zk-indexer` (CI, deterministic, validator-free):**
`tests/zk_claim_intent_parity.ts`, `tests/zk_private_claim_input.ts`,
`tests/zk_private_claim_interface.ts`,
`tests/zk_private_claim_handler_shape.ts`,
`tests/zk_private_claim_vk_readiness.ts`,
`tests/zk_private_claim_vk_generator.ts`.

**Stays manual, permanently:**

- the Stage 5C rehearsal
  (`scripts/ops/private_claim_v1_stage5c_rehearsal.ts`) — needs retained
  external proving artifacts, a spawned local validator, and a prebuilt
  program artifact;
- **every step of this promotion plan** — needs devnet network access,
  funded operator keys, the authorized upgrade and root-submission paths,
  and (optionally) live sends.

No npm script or CI job will be added that performs any promotion step, and
no default command path may send a transaction.

---

## 9. Promotion output

**Result doc:** `docs/PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`, committed
only after execution. Future results MUST be produced by copying and filling
[`PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT_TEMPLATE.md`](PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT_TEMPLATE.md)
(fillable evidence sections, redaction and reviewer checklists, and the
wording rules below), not written free-form.

The result doc contains **no** secrets, witness values, proof bytes, or
real local artifact paths; public-input values are recorded only once they
are already public on-chain.

**Allowed wording after success (and only after):**

- "devnet-promoted as a live public adapter"
- "one live devnet claim completed end-to-end"
- registry `status` mirroring `WITHDRAW_SOL_V1`'s form: "deployed devnet;
  one live devnet claim completed end-to-end"

Every allowed phrase must still carry the standing caveats: devnet-alpha
only, unaudited, non-promotable trusted setup, a valid claim is not privacy /
claim truth / entitlement / identity correctness / safe metadata.

**Forbidden before success:** "devnet-promoted", "live on devnet", "deployed
on devnet", or any equivalent applied to `PRIVATE_CLAIM_V1`.

**Forbidden always** (before and after): "anonymous claims", "private
claims" as an unqualified property, "production ready", "audited",
"entitlement", "mainnet ready".
