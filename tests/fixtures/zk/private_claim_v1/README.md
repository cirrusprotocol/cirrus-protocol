# PRIVATE_CLAIM_V1 ZK Fixture Plumbing

> Devnet-alpha only. Unaudited. Not a production trusted setup and not a
> privacy claim: a valid proof is not privacy, claim truth, entitlement,
> identity correctness, or safe metadata.

This directory holds artifact provenance for the `PRIVATE_CLAIM_V1` circuit.

## Committed files

| File | Description |
| --- | --- |
| `artifact_manifest.json` | Stage 5B provenance record (hashes only; no artifact bytes). `status` is `"integrated-devnet-alpha"`. |

## `artifact_manifest.json`

- Records the sha256 hashes of the Stage 5B scratch dev-rehearsal export that
  produced the Rust constants module
  `programs/shielded_pool_anchor/src/zk_vk_private_claim_v1.rs` via the
  hash-gated generator `scripts/generate_rust_vk_private_claim_v1.ts`.
- The ceremony behind these hashes was a single-machine, single-contribution
  dev rehearsal. It is **not** promotable production material; a future
  promotion requires a fresh, reviewer-witnessed export with its own
  provenance and per-artifact approval
  (see `docs/PRIVATE_CLAIM_V1_STAGE4C_VK_TRANSCRIPTION_REVIEW.md`).
- Since Stage 5B the module is consumed by
  `zk_verifier::verify_private_claim_v1_proof` over exactly
  `[claim_root, claim_nullifier, claim_intent_hash]`; a claim moves nothing
  and the nullifier is consumed only after verifier success.
- Dev-only proving artifacts for Stage 5C proof generation (final zkey,
  witness-generation wasm, metadata) are retained OUTSIDE the repository
  under an operator-local directory
  (`<retained-private-claim-v1-artifact-dir>`, whose final path segment is the
  VK sha256) with owner-only permissions. They are never committed, and the
  concrete location is resolved at runtime rather than recorded here.
- Consistency between this manifest and the committed Rust module header is
  pinned by `tests/zk_private_claim_vk_generator.ts`.

## Never committed in this directory

`verification_key.json`, `.ptau`, `.zkey`, `.r1cs`, `.wasm`, `.sym`, `.wtns`,
proof/public/input/witness json, keypairs, secrets, ceremony entropy. Verify
with `git check-ignore` before staging anything generated.
