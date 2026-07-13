# PRIVATE_CLAIM_V1 — design (M2)

> Devnet-alpha only. Unaudited. This is the **historical M2 design document**, not an
> implementation record and not a guarantee. The adapter has since been implemented;
> current status and the implemented spec (which supersedes this sketch where they
> differ, e.g. the event policy) live in
> [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md). Nothing here moves
> funds. It makes no claim of full anonymity, production readiness, or any legal,
> compliance, regulatory, identity, or entitlement guarantee.

---

## Status and scope

- **Status:** M2 design proposal, retained as the historical design record. The adapter
  has since been implemented; see
  [`adapters/PRIVATE_CLAIM_V1.md`](adapters/PRIVATE_CLAIM_V1.md) for the current
  Stage 5D status.
- **Scope:** define `PRIVATE_CLAIM_V1` — an adapter that **proves and consumes a private
  claim** and does nothing else — within the existing adapter model and existing
  on-chain mechanisms.
- **Frozen reference:** `WITHDRAW_SOL_V1` is treated as frozen. This document does not
  rewrite, migrate, rename, or refactor it, and adds no behavior to it.
- **Foundation:** builds on [`ADAPTER_MODEL.md`](ADAPTER_MODEL.md),
  [`DELAYED_ADAPTER_BINDING.md`](DELAYED_ADAPTER_BINDING.md),
  [`PRIVACY_SURFACE_MODEL.md`](PRIVACY_SURFACE_MODEL.md),
  [`PRIVACY_DIAGNOSTIC_MODEL.md`](PRIVACY_DIAGNOSTIC_MODEL.md), and
  [`HIDDEN_EXIT_COMMITMENT.md`](HIDDEN_EXIT_COMMITMENT.md).

### The invariant

`PRIVATE_CLAIM_V1` is one instance of the existing Cirrus invariant:

```text
proof + root + global_nullifier + intent_hash = valid private action
```

with the adapter-specific role mapping:

```text
proof + claim_root + claim_nullifier + claim_intent_hash = valid private claim
```

Per **Interpretation A** from the architecture review, the `claim_*` names are
**adapter-specific role names, not new on-chain domains**:

```text
claim_root        = a root accepted by the EXISTING root / allowed-roots mechanism
claim_nullifier   = global_nullifier under GLOBAL_NULLIFIER_V1 (the existing nullifier domain)
claim_intent_hash = intent_hash for PRIVATE_CLAIM_V1 (a new, domain-separated schema)
```

---

## Intentionally minimal design

`PRIVATE_CLAIM_V1` is deliberately the smallest adapter that still proves the concept.
It does exactly two things:

1. **Proves** the prover holds a valid private note that is a member of an accepted root.
2. **Consumes** that note's global nullifier and binds the action to a `claim_intent_hash`.

That is all. There is **no settlement and no value movement of any kind**. The on-chain
effect of a successful claim is: the global nullifier is marked consumed and a claim
event is emitted. Off-chain systems may interpret that event; the chain itself only
records that a private claim occurred and was bound to a specific claim intent.

This minimalism is the point: it exercises the full adapter contract (circuit → verifying
key → verify function → instruction → nullifier → intent hash → event) while adding the
least possible new on-chain surface, and it reuses every shared mechanism so the adapter
is genuinely additive.

`PRIVATE_CLAIM_V1` is not a claim credential system. It does not issue, store, validate,
revoke, or route credentials, and it defines no schema for what a claim "means". It only
proves possession of a private note and consumes it under a bound claim intent.
Interpreting that consumption is an off-chain concern for a later milestone.

---

## Non-goals

`PRIVATE_CLAIM_V1` does **not** perform, and V1 explicitly excludes:

- payments
- x402 settlement
- lending
- swaps
- yield
- SOL transfers
- SPL token transfers
- external API settlement
- compliance verification
- legal attestation
- identity verification
- generic credential routing

It also does **not** introduce:

- a separate claim tree
- a separate claim root domain
- separate allowed-roots governance
- a separate nullifier namespace
- new persistent on-chain state
- a generic adapter router / dispatcher / registry
- hidden exit commitments
- any change to `WITHDRAW_SOL_V1`

And it does **not** claim full anonymity, production readiness, or any legal, compliance,
regulatory, identity, or entitlement guarantee. A valid claim proof attests that an
action is well-formed and unique; it does not make the action private.

---

## Relationships to the M1 foundation

### Relationship to `ADAPTER_MODEL.md`
`PRIVATE_CLAIM_V1` is a direct instantiation of the generic adapter fields:

| Adapter field | `PRIVATE_CLAIM_V1` |
|---|---|
| adapter id | `PRIVATE_CLAIM_V1` (versioned, immutable once artifacts exist) |
| root domain | the **existing** shared note-tree root domain (reused, not new) |
| note family | the **existing** generic note family (reused, not new) |
| intent hash | `claim_intent_hash` — a new, domain-separated schema (this doc) |
| global nullifier | `claim_nullifier` = the **existing** global nullifier (`GLOBAL_NULLIFIER_V1`) |
| public inputs | `[claim_root, claim_nullifier, claim_intent_hash]`, conceptually 3 |
| private witness | note opening + Merkle path + claim context (see below) |
| event policy | global nullifier event + a claim-specific event, no raw metadata |

It is **candidate-set compatible** with `WITHDRAW_SOL_V1` by design: same note family,
same root domain, same global nullifier domain.

### Relationship to `DELAYED_ADAPTER_BINDING.md`
`PRIVATE_CLAIM_V1` preserves delayed adapter binding:

```text
deposit-time:  note_family + root_domain   (generic note, no adapter id, no claim data)
action-time:   adapter_id + claim_intent_hash
```

A deposited note does **not** encode that it will later be used for a claim. The claim
adapter and the claim context are bound only at action time. The generic note commitment
must not embed `adapter_id` or any claim metadata — see "Claim note semantics".

### Relationship to `PRIVACY_SURFACE_MODEL.md`
A claim is a Cirrus action and inherits the action-time surfaces enumerated there:
root, nullifier, intent-hash, event, account-list, timing, candidate-set, adapter-specific,
and the **claim metadata** surface. `PRIVATE_CLAIM_V1` is governed by
`proof privacy is not action privacy`: the proof hides the note opening; the action still
reveals its observable context. See "Privacy and metadata risks".

### Relationship to `PRIVACY_DIAGNOSTIC_MODEL.md`
Diagnostics for `PRIVATE_CLAIM_V1` **report surfaces; they do not certify privacy**. Any
topic without data is reported `UNKNOWN`, never `pass`/`acceptable`/`private`. See
"Diagnostic surface".

### Relationship to `HIDDEN_EXIT_COMMITMENT.md`
Hidden exit commitment is **excluded** from `PRIVATE_CLAIM_V1`. It is a future, optional
pattern that would introduce a distinguishable note family (candidate-set fragmentation)
and a commit→reveal lifecycle orthogonal to proving the basic claim. V1 must remain the
smallest adapter that exercises the contract.

### Relationship to `WITHDRAW_SOL_V1`
`WITHDRAW_SOL_V1` is the frozen reference. `PRIVATE_CLAIM_V1` mirrors its **shape** — a
3-element public-input vector, on-chain recomputation of the intent hash, shared nullifier
consumption — but is a **separate adapter id** with its own circuit, verifying key, verify
function, instruction, and events. The mapping parallel is:

```text
WITHDRAW_SOL_V1:   nullifier_hash = global_nullifier ;  tx_hash         = intent_hash
PRIVATE_CLAIM_V1:  claim_nullifier = global_nullifier ;  claim_intent_hash = intent_hash
```

`PRIVATE_CLAIM_V1` must not edit the withdraw circuit, its verifying key, its public-input
order, its handler, or its events. The shared mechanisms (note tree, allowed roots,
nullifier namespace, config `paused`/`chain_id`) are **reused read-only**, not modified.

---

## Shared-domain decision

Per Interpretation A, `PRIVATE_CLAIM_V1` reuses existing domains:

- **Root domain:** `claim_root` must be a root currently accepted by the existing
  allowed-roots mechanism (the same windowed set, same root-submitter governance). No new
  tree, no new root domain, no new governance.
- **Nullifier domain:** `claim_nullifier` is the existing global nullifier
  (`GLOBAL_NULLIFIER_V1`), consumed through the existing shared nullifier marker keyspace.
  A note is consumable **once protocol-wide**, across withdraw and claim alike.
- **Note family:** the existing generic note family, unchanged.

**Consequences (intended):**
- Claims and withdrawals draw from the **same candidate set** (best available for a
  private claim in this system).
- A note used as a claim is thereby unavailable for withdrawal, and vice versa — a single
  global consumption. This is deliberate double-spend protection across adapters, and must
  be documented to users as a known behavior. For a value-backed generic note this also
  forfeits its deposited lamports (they stay in the pool, unwithdrawable through that note);
  see "Value forfeiture (known consequence)" under "Claim note semantics".

**Rejected for V1:** any separate claim tree / claim root domain / claim nullifier
namespace / new persistent state. These would fragment the candidate set and touch the
frozen on-chain layout. They are out of scope.

This reuse is a deliberate minimal M2 decision, not a commitment to a final claim-note
architecture. A later milestone may revisit whether claims warrant a dedicated note family
or domain, weighing candidate-set and value-semantics tradeoffs against the fragmentation
costs described in [`PRIVACY_SURFACE_MODEL.md`](PRIVACY_SURFACE_MODEL.md).

---

## Claim note semantics

V1 reuses the generic note family **unchanged**:

```text
note_leaf = Poseidon(TAG_LEAF, secret, denomination)   // existing, generic, adapter-agnostic
```

- A "claim" consumes such a note by proving its membership at `claim_root` and deriving
  its global nullifier. There is no new "claim note" type.
- The generic note carries a `denomination` (one of the existing buckets). In a claim this
  denomination has **no settlement meaning** — no value is moved. It remains part of the
  leaf preimage, so per-bucket candidate-set structure still applies (a metadata surface,
  not a value transfer). Whether `claim_intent_hash` binds `denomination` at all is an
  open question (see below); V1 leans toward **not** attaching value semantics.
- The note must contain **no claim metadata** and **no adapter id**. All claim-specific
  context lives in the action-time `claim_intent_hash`, never in the deposited leaf. This
  is what preserves delayed binding and candidate-set sharing.
- **Value forfeiture (known consequence).** Because consumption is global and single-use,
  using a value-backed generic note as a claim forfeits the ability to withdraw that
  note's deposited lamports. The deposited value remains in the pool and becomes
  unwithdrawable through that note. V1 does not move, refund, or settle that value. This
  consequence must be surfaced to users before any implementation is used. Whether claims
  should instead require zero-value notes, dedicated claim notes, or explicit sacrificial
  claim notes is an open question.

---

## Claim root role

`claim_root` is not a new field — it is the role the existing `root` public input plays for
this adapter:

- The proof is anchored to a Merkle root in the existing note tree.
- The on-chain handler enforces the existing checks: the root must be present in the
  allowed-roots set, must be a canonical field element, and the protocol must not be paused.
- No new root storage, no new root-submission path. `claim_root` selection has the same
  freshness/edge considerations as any action (see `ROOT_FRESHNESS` diagnostics).

---

## Claim nullifier policy

`claim_nullifier = global_nullifier` under the existing domain:

```text
claim_nullifier = Poseidon(TAG_NULLIFIER, secret)        // GLOBAL_NULLIFIER_V1
```

- Consumed through the existing shared nullifier marker keyspace (keyed by the nullifier
  bytes). No separate claim nullifier namespace.
- **Single global consumption:** a given note's nullifier can be consumed once, by exactly
  one adapter. A second consumption — by claim or by withdraw — must fail.
- Domain separation by Poseidon tag means a claim nullifier cannot be forged from an
  unrelated preimage, and the nullifier value reveals nothing about which adapter will
  consume it until the adapter-specific event is emitted.

---

## Public inputs

Conceptually mirror the existing simple 3-element shape, in a **locked order**:

```text
[ claim_root, claim_nullifier, claim_intent_hash ]      // conceptually nPublic = 3
```

- The order is part of the `PRIVATE_CLAIM_V1` adapter id. Changing it would invalidate all
  claim proofs and verifying keys and would define a different adapter.
- `PRIVATE_CLAIM_V1` gets its **own** verifying key and verify function with its own public
  input count; it does not reuse the withdraw verifying key. The circuit is not specified
  or implemented here.

---

## Private witness

Everything the prover knows but the chain does not. Used only to produce the proof and to
let the circuit derive the public inputs. **Never logged, persisted to a tracked file,
embedded in an event, or transmitted.**

- the note opening: `secret`, `denomination`
- the Merkle membership path: sibling elements and path indices
- the public-action-context pubkey halves (program id, pool/config PDAs, submitter), used
  to derive the action-context portion of `claim_intent_hash`
- the **private claim context** and its blinding (see schema below) — including any raw
  claim identifiers, which exist at most as off-chain inputs to commitments and **never**
  appear on-chain
- action parameters: `chain_id`, `expiry_slot`, `circuit_version`

This document contains no secret, blinding, Merkle path, nullifier preimage, or raw claim
identifier value.

---

## Claim intent hash schema

`claim_intent_hash` is a **conceptual, versioned, domain-separated** commitment. It binds
the **adapter id** and the **exact public claim action context**, and folds in an **opaque
commitment** to the private claim context. It must not expose raw private claim metadata.

> The domain-separation constants were locked in Stage 1B to `DOMAIN_CLAIM_ACTION_V1 = 6`,
> `DOMAIN_CLAIM_CONTEXT_V1 = 7`, `DOMAIN_CLAIM_INTENT_V1 = 8` — pairwise distinct and
> disjoint from every existing tag (`TAG_NULLIFIER=1`, `TAG_LEAF=2`, `TAG_NODE=3`,
> `TAG_TX=4`, `TAG_TX_INNER=5`) and from any `WITHDRAW_SOL_V1` value, and pinned by
> cross-language parity tests (`tests/zk_claim_intent_parity.ts` and the Rust
> `zk_hash::tests` module).

```text
claim_intent_hash = Poseidon(
    DOMAIN_CLAIM_INTENT_V1,        // versioned tag that ENCODES the adapter id (domain separation)
    claim_action_context_hash,     // recomputed on-chain from public action context
    claim_context_commitment       // opaque, hiding commitment to the private claim context
)

claim_action_context_hash = Poseidon(
    DOMAIN_CLAIM_ACTION_V1,
    program_id, config_pda, submitter,   // pubkeys split LE lo/hi, as in WITHDRAW_SOL_V1
                                         // (pool_pda intentionally NOT bound — see below)
    chain_id,         // read from config on-chain — NOT an instruction argument
    expiry_slot,
    circuit_version
)

claim_context_commitment = Poseidon(
    DOMAIN_CLAIM_CONTEXT_V1,
    claim_domain_commitment,       // committed, NOT raw
    verifier_context_commitment,   // committed, NOT raw
    request_metadata_commitment,   // committed, NOT raw
    claim_blinding                 // private
)
```

**No `pool_pda` binding (V1).** Unlike `WITHDRAW_SOL_V1`, `claim_action_context_hash` does
**not** bind `pool_pda`. `PRIVATE_CLAIM_V1` has no settlement, no pool mutation, no recipient,
and no relayer, so the pool account plays no role in a claim; `program_id` + `config_pda`
already scope the action to this deployment and config. Dropping `pool_pda` keeps the claim
account context minimal (no pool account at all) and the action-context preimage smaller.
This resolves the prior `pool_pda` open question and was locked in Stage 1B.

### Binding and recomputation discipline (mirrors `WITHDRAW_SOL_V1`)

- `claim_action_context_hash` is **recomputed on-chain** from the real accounts and
  parameters. A substituted submitter/account/chain_id/expiry/version yields a mismatch
  and the claim fails with an invalid-proof error.
- `claim_context_commitment` is supplied to the handler as a **single opaque field-element
  instruction argument** (a hiding commitment, not raw metadata). The handler folds it into
  the recomputed `claim_intent_hash` and compares to the proof's public input. This keeps
  the public-input vector at three elements while still binding the private context.
- `DOMAIN_CLAIM_INTENT_V1` encodes the adapter id, so a `WITHDRAW_SOL_V1` proof cannot be
  replayed as a claim and vice versa.

### Privacy rules for the schema (mandatory)

The following must **never** appear on-chain, in events, in logs, or in any committed file —
they exist at most as off-chain inputs to the commitments above and otherwise stay in the
private witness:

- raw user id, email, resource id, receipt id, API route, issuer metadata
- claim secret, claim blinding
- Merkle path
- raw claim domain (committed, not raw, by default)
- raw verifier context (committed, not raw, by default)
- raw request metadata (committed, not raw, by default)

`claim_context_commitment` conceals its preimage only to the extent the preimage carries
sufficient unpredictable entropy, primarily from `claim_blinding`. A commitment is not by
itself a hiding guarantee. It is also a stable per-claim value once published. See the
low-entropy and linkability risks below.

---

## Event policy

On a successful claim the handler emits:

- the existing **global nullifier-consumed event** (so the shared double-spend ledger stays
  observable across adapters), and
- a **claim-specific event** containing only public/opaque fields:
  `claim_nullifier`, `claim_intent_hash`, `claim_context_commitment` (opaque),
  `circuit_version`, `submitter`, `slot`.

Rules:
- Events MUST NOT contain any private witness value (no secret, blinding, Merkle path, or
  nullifier preimage).
- Events MUST NOT contain raw claim metadata (no user id, email, resource id, receipt id,
  API route, issuer metadata, or raw claim domain/verifier/request context).
- The claim-specific event necessarily discloses that the action was a claim (adapter type)
  and publishes the opaque commitment and action-time context. That is an action-time
  metadata surface, documented as such — not a leak of the proof.

For `PRIVATE_CLAIM_V1`, the transaction submitter plays the submission-metadata role that a
relayer plays in withdrawal-style actions. V1 does not introduce relayer economics, but
submitter, fee-payer, retry, timing, and RPC route metadata remain diagnostic surfaces.

---

## Diagnostic surface

Per [`PRIVACY_DIAGNOSTIC_MODEL.md`](PRIVACY_DIAGNOSTIC_MODEL.md), diagnostics for a claim
**report surfaces and never certify privacy**; missing data is `UNKNOWN`, never a pass.
Relevant topics:

| Topic | Observation for a claim |
|---|---|
| `CANDIDATE_SET` | Plausible note set at `claim_root`; per-bucket structure still applies. |
| `ROOT_FRESHNESS` | Which accepted root was chosen; thin/edge selection weakens the set. |
| `TIMING_LINKABILITY` | Deposit→claim timing and clustering. `UNKNOWN` if deposit time absent. |
| `PARAMETER_FINGERPRINT` | Uncommon parameter combinations that stand out. |
| `ADAPTER_FREQUENCY` | Claims are rare early on; each claim is distinguishable. Conservative. |
| `EVENT_METADATA` | Fields the claim event will publish (incl. adapter type, opaque commitment). |
| `SNAPSHOT_HYGIENE` | Snapshot leaf count and selected leaf position. |
| `CLAIM_METADATA` | Existence of a claim and its opaque commitment only — never raw identifiers. `UNKNOWN` when not assessable. |
| `INFRASTRUCTURE_METADATA` | RPC/submission/network observation — out of scope for on-chain/snapshot diagnostics → `UNKNOWN`. |

A clean diagnostic report is not a privacy statement. Operator/tester judgment is required.

---

## Security invariants

A claim is valid only if all of the following hold (mirroring the withdraw discipline, minus
all settlement checks):

1. **Adapter domain separation:** `DOMAIN_CLAIM_INTENT_V1` binds the adapter id; a proof from
   another adapter cannot satisfy the claim verify function, and a claim proof cannot satisfy
   another adapter's.
2. **Intent binding:** the on-chain-recomputed `claim_action_context_hash` plus the supplied
   opaque `claim_context_commitment` reproduce the public `claim_intent_hash`; any mismatch
   fails with an invalid-proof error.
3. **Membership:** the note commitment is a member of `claim_root`, and `claim_root` is in the
   existing allowed-roots set.
4. **Canonical field elements:** `claim_root` and `claim_nullifier` are canonical.
5. **Nullifier single-use:** `claim_nullifier` has not been consumed; it is marked consumed
   exactly once, protocol-wide.
6. **Version:** `circuit_version` equals the supported version for this adapter.
7. **Pause:** the protocol is not paused.
8. **No settlement invariants:** there are deliberately **no** fund-movement, pool-balance,
   fee, or rent invariants — a claim moves nothing.
9. **Locked public-input order:** `[claim_root, claim_nullifier, claim_intent_hash]`.
10. **Frozen reference:** `WITHDRAW_SOL_V1` behavior is unchanged by the presence of this adapter.

---

## Privacy and metadata risks

- **Candidate-set size and bucket structure.** A claim is only as private as the plausible
  note set at the chosen root; thin buckets or fresh roots shrink it. `requires review`.
- **Adapter-frequency fingerprint.** While claims are rare, each one stands out
  (`ADAPTER_FREQUENCY`). Low-volume claims have weak candidate sets. `known limitation`.
- **Adapter-type disclosure.** The claim event reveals that the action was a claim, even
  though the nullifier value alone would not.
- **Opaque-commitment linkability.** `claim_context_commitment` is opaque but stable; once
  published it links any later reference to that same claim. It does not prevent linkability.
- **Low-entropy or predictable claim context.** A commitment over claim context drawn from a
  small or predictable domain can be recovered or correlated by enumerating candidate
  preimages, despite being a commitment, unless `claim_blinding` supplies sufficient
  unpredictable entropy. Committing low-entropy claim data does not make it private. This
  requires review.
- **Timing and submitter linkability.** Deposit→claim timing, and the submitter that sends
  the transaction, are observable and can link actions. Delayed binding does not solve this.
- **Infrastructure metadata.** RPC/IP/network observation is outside the chain and the proof
  and is not addressed here (`INFRASTRUCTURE_METADATA` → `UNKNOWN`).
- **`proof privacy is not action privacy`.** The proof hides the note opening; it does not
  make the claim action private.

No part of this design provides anonymity, untraceability, or a privacy guarantee, and none
is claimed.

---

## Implementation staging (not now)

No step begins without an explicit follow-up task. This document authorizes none of it.

1. This design document (review and approval).
2. Circuit + proving-artifact pipeline + cross-language parity tests (circuit ↔ Rust ↔ TS),
   with a locked public-input order — a **new adapter id**, never an edit to `WITHDRAW_SOL_V1`.
3. New verifying-key module and a `PRIVATE_CLAIM_V1` verify function with its own public-input
   count.
4. A `private_claim` instruction + handler that performs the checks above, recomputes the
   intent hash, verifies the proof, marks the nullifier, and emits events — **no settlement,
   no new persistent on-chain state**.
5. Claim-specific and diagnostic surfaces extended per the models above.
6. Privacy-surface review before any devnet exposure.

No generic adapter router. No hidden exit commitment. `WITHDRAW_SOL_V1` stays frozen.

---

## Required tests (for the future implementation, not now)

- A wrong adapter id changes `claim_intent_hash` (domain separation holds).
- A wrong claim intent invalidates the action binding (recompute mismatch → invalid proof).
- The same proof cannot be reused with a different claim intent.
- The same `claim_nullifier` cannot be consumed twice (across claim and withdraw).
- A wrong `claim_root` (not in allowed roots / non-canonical) fails.
- A wrong circuit version fails.
- A public-input order mismatch fails.
- Raw claim metadata is absent from generic claim commitment vectors (the generic note and
  on-chain data contain no claim identifiers).
- The event policy does not expose raw private claim metadata.
- Diagnostics return `UNKNOWN` for missing data rather than a pass.
- `WITHDRAW_SOL_V1` behavior remains unchanged (regression).

---

## Open questions

- Should `claim_context_commitment` be an opaque instruction argument folded on-chain (the
  recommended V1 approach, preserving withdraw-style recompute-and-compare), or bound by a
  different mechanism that keeps it off-chain entirely?
- Should `claim_intent_hash` bind `denomination` at all? V1 leans toward no value semantics.
- What exactly does "consuming a claim" authorize off-chain? The chain only records
  consumption + binding; the interpretation contract belongs to a later milestone.
- Should claims have an expiry policy distinct from withdraw, or share the same `expiry_slot`
  semantics?
- How should the adapter-frequency fingerprint be mitigated at low volume (e.g., guidance to
  wait for more unrelated activity before claiming)?
- Is single global consumption (a note is either claimed or withdrawn, never both) the
  desired user-facing behavior, and how is it communicated?
- What is the minimal, non-leaky structure of the committed claim domain / verifier context /
  request metadata, and how is the off-chain mapping specified without exposing raw fields?
- Should value-backed generic notes be usable as claims at all, given that claiming forfeits
  their withdrawable value, or should claims require zero-value, dedicated, or explicit
  sacrificial notes?
- What minimum `claim_blinding` entropy is required for `claim_context_commitment` over
  low-entropy claim domains to resist dictionary attacks?
