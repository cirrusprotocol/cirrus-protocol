# Status Notes

This folder keeps historical status and promotion records.

These files record how the project got here. They are not the primary source of current
operator guidance, and a recorded run is not a guarantee of anything beyond what it says.

For current status, start with:

- [`../../README.md`](../../README.md)
- [`../SECURITY_MODEL.md`](../SECURITY_MODEL.md)
- [`../KNOWN_LIMITATIONS.md`](../KNOWN_LIMITATIONS.md)

## Adapter promotion records

Guarded manual devnet promotion records for private-action adapters. These are
index/summary records; the authoritative evidence for each run lives in its
dedicated result doc under [`../`](../).

| Record | Summary |
|---|---|
| [`devnet/2026-07-07-private-claim-v1-devnet-promotion.md`](devnet/2026-07-07-private-claim-v1-devnet-promotion.md) | Guarded manual `PRIVATE_CLAIM_V1` (adapter #2) devnet promotion: fresh sacrificial note deposited, claim root submitted, Groth16 claim proof accepted on devnet, global nullifier consumed by one live claim (`markerUsed: true`); no SOL moved, no event emitted; verdict **PASS**. Devnet-only, manual, unaudited, not mainnet-ready, not production-ready. Authoritative evidence: [`../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md`](../PRIVATE_CLAIM_V1_DEVNET_PROMOTION_RESULT.md) |

A promotion record is not an audit, not a privacy or anonymity guarantee, and not
legal/compliance/entitlement evidence.
