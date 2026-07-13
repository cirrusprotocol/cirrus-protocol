# WITHDRAW_SOL_V1 — adapter #1 (frozen reference)

> Devnet-alpha only. Unaudited. `WITHDRAW_SOL_V1` is the **first value-moving
> adapter** of the Cirrus private action layer — the frozen reference other
> adapters are measured against — not the whole product. See
> [`README.md`](README.md) for the adapter model and registry.

---

## Summary

`WITHDRAW_SOL_V1` proves ownership of a deposited note and settles it: the pool
pays out the note's fixed denomination to a recipient, minus a relayer fee. It
instantiates the core invariant as:

```text
proof + root + nullifier_hash + tx_hash = valid private withdrawal
```

with role mapping `nullifier_hash = global_nullifier`, `tx_hash = intent_hash`.

## Fields

| Field | Value |
|---|---|
| `adapter_id` | `WITHDRAW_SOL_V1` (versioned, immutable, frozen) |
| `status` | Implemented, deployed on devnet (program `E593efjkVU3Z6pJQtSLf7jECFeGBVy2UQZwET4nqLhyq`); one live devnet withdrawal completed end-to-end; artifact manifest status `real` |
| `circuit` | [`circuits/WITHDRAW_SOL_V1.circom`](../../circuits/WITHDRAW_SOL_V1.circom) |
| `circuit_version` | `1` (`SUPPORTED_CIRCUIT_VERSION`) |
| `domain_tags` | `TAG_NULLIFIER = 1`, `TAG_LEAF = 2`, `TAG_NODE = 3`, `TAG_TX = 4`, `TAG_TX_INNER = 5` |
| `public_inputs` | `[root, nullifier_hash, tx_hash]` — locked order, `nPublic = 3` |
| `nullifier_policy` | `GLOBAL_V1` (see below) |
| `root_policy` | Shared note-tree root domain; windowed allowed-roots set (`MAX_ROOTS = 10`) in `VerifierConfig`; operator-managed root submission; canonical field elements required |
| `verifying_key` | `programs/shielded_pool_anchor/src/zk_vk_withdraw_sol_v1.rs`, VK sha256 `2f13a8318ad49fdca7abc0e475b2d17b090d8eecdf69a483266d9c08f9197b84` (must match `tests/fixtures/zk/withdraw_sol_v1/artifact_manifest.json`); binary-embedded — VK rotation requires a program upgrade |
| `settlement_effect` | `SOL_TRANSFER` (see below) |
| `event_policy` | `NullifierConsumed { nullifier, slot }` + `ZkWithdrawExecuted { nullifier_hash, recipient, relayer, denomination, fee, circuit_version, slot }`; events never contain witness data |
| `metadata_profile` | recipient, relayer, denomination, fee, timing, root selection — all plaintext (see below) |
| `replay_boundary` | nullifier single-use + everything `tx_hash` binds (see below) |
| `promotion_status` | Not promotable. Devnet-only artifacts, unaudited; do not use where real funds are at risk |

## Intent hash schema (`tx_hash`)

Recomputed on-chain from the real accounts and instruction parameters; the
prover cannot substitute a different recipient, relayer, or amount after
proving:

```text
tx_hash = Poseidon(TAG_TX = 4,
    pubkeys_hash, denomination, fee, chain_id, expiry_slot, circuit_version)

pubkeys_hash = Poseidon(TAG_TX_INNER = 5,
    program_id, pool_pda, config_pda, recipient, relayer)
    // each pubkey split into two little-endian u128 halves
```

A mismatch (wrong recipient/relayer/amount/config) changes the recomputed
`tx_hash`, so the Groth16 verification fails with `InvalidProof`.

## Nullifier policy (`GLOBAL_V1`)

```text
nullifier_hash = Poseidon(TAG_NULLIFIER = 1, secret)
```

Consumption is recorded in a marker PDA (`seeds = [b"nullifier",
nullifier_hash]`). The keyspace is **protocol-wide and shared with every other
adapter** (including `PRIVATE_CLAIM_V1`): a note can be actioned exactly once,
by exactly one adapter.

## Settlement effect (`SOL_TRANSFER`)

On success, lamports move atomically:

- pool PDA: `− denomination`
- recipient: `+ (denomination − fee)`
- relayer: `+ fee`

`denomination` must be one of the fixed buckets
(`1_000`, `0.1 SOL`, `1 SOL`, `10 SOL`, `100 SOL`, in lamports); `fee` is
bounded (`rent_cost ≤ fee ≤ denomination`); the pool must remain rent-exempt.

## Metadata risks

The proof hides the note opening (which deposit this is). It does **not** hide
the action: recipient, relayer, denomination, fee, slot, and the chosen root
are all on-chain and indexed by the emitted events. Recipient/relayer reuse,
thin denomination buckets, fresh or unusual roots, and deposit→withdraw timing
are the primary deanonymizers. See
[`../PRIVACY_SURFACE_MODEL.md`](../PRIVACY_SURFACE_MODEL.md).

## Replay boundary

A withdrawal cannot be replayed because (a) the nullifier marker makes the note
single-use protocol-wide, and (b) `tx_hash` binds the deployment
(`program_id`, `pool_pda`, `config_pda`), the parties (`recipient`, `relayer`),
the amounts (`denomination`, `fee`), the chain (`chain_id` read from config),
a deadline (`expiry_slot`), and the `circuit_version`. The same proof cannot be
redirected to different parameters, another deployment, or another chain id.

## Trust assumptions

- **Single operator.** Root submission, config administration, and relaying are
  operator-controlled; a threshold of committee keys can drain the pool via the
  non-ZK `withdraw` path.
- **Upgrade authority.** The program is upgradeable; the upgrade-authority
  holder can replace the binary (and the embedded VK) entirely.
- **Trusted setup.** Published `powersOfTau28_hez_final_13` ptau plus a single
  local phase-2 contribution — devnet-quality, not a production ceremony.
- **Unaudited.** No independent audit of circuit, VK transcription, or handler.
