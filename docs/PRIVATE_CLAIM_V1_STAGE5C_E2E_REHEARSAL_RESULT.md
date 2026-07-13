# PRIVATE_CLAIM_V1 Stage 5C — end-to-end claim rehearsal result

> Devnet-alpha only. Unaudited. This stage proves the real usage flow of the
> Stage 5B verifier integration: a FRESH Groth16 proof generated from the
> retained external proving artifacts (no embedded proof constants) drives a
> real `private_claim` transaction against a local rehearsal target. A valid
> proof is not privacy, claim truth, entitlement, identity correctness, or
> safe metadata. The retained devnet-alpha proving artifacts are not
> production trusted-setup material, and devnet-alpha success is not mainnet
> readiness. A claim still moves nothing: no transfer, no recipient, no
> relayer, no fee, no amount, no pool debit/credit, no note-tree mutation,
> no event.

## Status

**PASS** — fresh proof generated from the retained external artifacts,
verified against the committed Stage 5B VK, submitted as a real
`private_claim` transaction on a local validator; success semantics, replay
rejection, and the full negative matrix proven; scratch deleted; repo scan
clean; `programs/` untouched.

## Rehearsal target

A locally spawned `solana-test-validator` (script-managed, `--reset`, ledger
in the scratch directory outside the repo), loaded with the prebuilt
`target/deploy/shielded_pool_anchor.so` at the program id from the committed
IDL snapshot. Local and deterministic — no devnet, no remote RPC, no real
funds. A LiteSVM harness was deliberately NOT added because new Rust test
files live under the hard-frozen `programs/` path.

## Files changed

| File | Change |
|---|---|
| `scripts/ops/private_claim_v1_stage5c_rehearsal.ts` | **NEW** — the rehearsal harness |
| `docs/PRIVATE_CLAIM_V1_STAGE5C_E2E_REHEARSAL_RESULT.md` | **NEW** — this report |
| `README.md` | minimal — how to run the rehearsal |

Not touched: anything under `programs/` (no `[freeze-ok]` required), all
circuits, `zk_vk_private_claim_v1.rs`, `zk_vk_withdraw_sol_v1.rs`,
`zk_verifier.rs`, `private_claim.rs`, `withdraw_zk.rs`, the artifact
manifest, `package.json` / `package-lock.json`, the IDL snapshot, all
`lib/` helpers, all existing tests.

## Retained external artifacts

Retained OUTSIDE the repository, with owner-only permissions, and never
committed: `<retained-private-claim-v1-artifact-dir>` (an operator-local
directory whose final path segment is the VK sha256). The concrete location is
resolved at runtime by the rehearsal script and is deliberately not recorded
here.

Verified before any use (fail-closed, re-checked on every run):

| Check | Result |
|---|---|
| Directory / file permissions | `700` / `600`, owner-only |
| `claim_final.zkey` sha256 | `24c30e54…2ee8be` == metadata == manifest ✓ |
| `PRIVATE_CLAIM_V1.wasm` sha256 | `f8ece023…75ede` == metadata ✓ |
| metadata VK hash == manifest VK hash | ✓ |
| manifest VK hash == `zk_vk_private_claim_v1.rs` header | ✓ (`46f18d5b…b020c8`) |
| VK exported from the retained zkey at runtime | sha256 == `46f18d5b…b020c8` ✓ — binds every fresh proof to the committed Stage 5B VK constants |
| Retained dir after the run | exactly the 5 expected files, hashes unchanged ✓ |

## Fresh proof generation flow

Everything generated lives in a `mkdtemp` scratch directory outside the repo
(mode `700`, files `600`) and is deleted at the end:

1. `snarkjs@0.7.6` (the metadata-pinned version) installed into a scratch
   toolchain with `npm install --no-save` — repo `node_modules` and
   `package.json` untouched.
2. `snarkjs zkey export verificationkey` from the retained zkey; the export
   must hash to the committed VK sha256 before anything else runs.
3. Fresh synthetic dev-only input built with the existing
   `buildPrivateClaimV1CircomInput` (no hand-rolled JSON): fresh random note
   secret, claim blinding, and context preimage commitments (canonical Fr,
   generated per run, never logged), denomination 1e9, a single-leaf
   depth-20 `IncrementalMerkleTree`, the real program id / config PDA /
   fresh in-memory submitter keypair, `chain_id = 1`,
   `expiry_slot = 500000`, `circuit_version = 1`.
4. Witness generation uses the **retained** `generate_witness.js` +
   `PRIVATE_CLAIM_V1.wasm`; the proof comes from `snarkjs groth16 prove`
   against the **retained** `claim_final.zkey`.
5. `snarkjs groth16 verify` must pass, and a tampered public signal must
   fail, before any transaction is sent.
6. Proof bytes encoded with the existing `encodeSnarkjsGroth16Proof`.

## Transaction submission flow

1. The harness spawns the local validator and funds fresh in-memory
   keypairs (admin, submitter, wrong-submitter) by airdrop — no real keys,
   nothing persisted.
2. Setup: `initialize_pool`, `initialize_config` (chain_id = 1),
   `add_allowed_root` for the fresh `claim_root` **and** for a
   wrong-but-allowed sibling root, `init_note_tree`; the pool PDA is funded
   so the no-pool-mutation assertion is meaningful.
3. All claim transactions carry `SetComputeUnitLimit(1_400_000)` and are
   sent with `skipPreflight` so failure cases execute **on-chain** and
   exercise real rollback (not client-side simulation).
4. Negative matrix first, then the success claim, then the replay.

## Public input order (verified per run)

- `public[0] = claim_root`
- `public[1] = claim_nullifier`
- `public[2] = claim_intent_hash`
- exactly 3 public signals — there is no `public[3]`
- `claim_context_commitment` is **not** a Groth16 public input (opaque
  instruction argument only, folded into the on-chain recomputed
  `claim_intent_hash`)
- `chain_id` is **not** a Groth16 public input (read from config on-chain)
- recipient / relayer / fee / amount / settlement fields are absent
  (enforced by `assertPrivateClaimV1NoSettlementFields` over the submitted
  argument set)
- the snarkjs `public.json` triple is asserted element-wise equal to the
  builder's locked-order `publicSignals`

## Success assertions (all held)

| Assertion | Result |
|---|---|
| `private_claim` transaction succeeds with the fresh proof | ✓ (CU 112,798 < 1,400,000) |
| Nullifier marker exists and `used = true`, owned by the program | ✓ |
| Replay of the same claim | `NullifierAlreadyUsed` ✓, marker still used |
| Pool lamports and data unchanged | ✓ (no SOL moved — no recipient exists) |
| No relayer fee | ✓ (no relayer exists) |
| Note-tree account byte-identical | ✓ |
| Config account byte-identical | ✓ |
| No event emitted | ✓ — no `Program data:` in the success logs, and by code inspection Stage 5B/5C emits no event |

## Negative matrix (all held; no marker persisted in any case)

| Case | Expected error | Result |
|---|---|---|
| Tampered `proof_a` | `InvalidProof` | ✓ |
| Wrong-but-allowed `claim_root` (reaches the verifier) | `InvalidProof` | ✓ |
| Tampered `claim_nullifier` (own unused PDA) | `InvalidProof` | ✓ (neither marker persisted) |
| Tampered `claim_intent_hash` | `ClaimIntentHashMismatch` | ✓ |
| Tampered `claim_context_commitment` | `ClaimIntentHashMismatch` | ✓ |
| Wrong submitter (different funded signer) | `ClaimIntentHashMismatch` | ✓ |
| Expired slot (`expiry_slot = 1`) | `ClaimExpired` | ✓ |
| Wrong `circuit_version` (= 2) | `InvalidCircuitVersion` | ✓ |
| Unknown (unregistered) canonical root | `UnknownMerkleRoot` | ✓ |

## Scratch deletion and scans

- Scratch directory (input.json, witness, proof.json, public.json,
  tampered public, exported VK, snarkjs toolchain, validator ledger)
  deleted at the end of the run and verified absent. ✓
- Repo artifact scan (`.ptau`, `.zkey`, `.r1cs`, `.wasm`, `.sym`, `.wtns`,
  `proof.json`, `public.json`, `input.json`, `witness.json`,
  `verification_key.json` under repo paths) — **clean**; the scan runs
  inside the harness and fails the rehearsal on any hit. ✓
- No proof bytes, public inputs, note secrets, or private witness values
  are committed anywhere — this report deliberately contains none.
- Retained external directory re-verified after the run: exactly the 5
  expected files, hashes unchanged. ✓

## How to run

```bash
anchor build   # once, to produce target/deploy/shielded_pool_anchor.so
npx ts-node --project tsconfig.json scripts/ops/private_claim_v1_stage5c_rehearsal.ts
```

Optional flags: `--artifacts-dir <path>`, `--so <path>`,
`--rpc-port <port>` (default 8999), `--faucet-port <port>` (default 9911),
`--keep-scratch` (debugging only — the scratch contains witness/proof
material; delete it yourself). The script prints a machine-readable JSON
summary and `STAGE5C_REHEARSAL_PASS` on success, and exits non-zero on any
failed assertion.

## Limitations

- The rehearsal target is a local validator, not devnet; devnet submission
  remains a separately authorized step.
- The trusted setup behind the retained artifacts is a single-machine,
  single-contribution dev rehearsal — **not** a production ceremony, not
  promotable, and not reusable for mainnet.
- The synthetic note is self-issued into a local one-leaf tree whose root is
  registered by the test admin; nothing here validates real deposit flows,
  root governance, or indexer behavior.
- Event absence is asserted from transaction logs plus code inspection;
  there is no event schema to inspect because Stage 5B/5C deliberately emits
  none.

## Privacy / security caveat

- A valid proof is **not** privacy.
- A valid claim action is **not** claim truth.
- A valid claim action is **not** entitlement.
- A valid claim action is **not** identity correctness.
- A valid claim action is **not** safe metadata.
- The retained devnet-alpha proving artifacts are **not** production
  trusted-setup material.
- Devnet-alpha success is **not** mainnet readiness.
- Privacy surfaces remain: candidate-set size, timing, adapter rarity,
  claim-context linkability, submitter/RPC metadata, and operational
  metadata.

## Next milestone

Stage 5D — docs / security / privacy / runbook wave.
