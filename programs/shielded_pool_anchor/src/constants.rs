use anchor_lang::prelude::*;

#[constant]
pub const SEED: &str = "anchor";

pub const BN254_FR_MODULUS: [u8; 32] = [
    0x30, 0x64, 0x4e, 0x72, 0xe1, 0x31, 0xa0, 0x29,
    0xb8, 0x50, 0x45, 0xb6, 0x81, 0x81, 0x58, 0x5d,
    0x28, 0x33, 0xe8, 0x48, 0x79, 0xb9, 0x70, 0x91,
    0x43, 0xe1, 0xf5, 0x93, 0xf0, 0x00, 0x00, 0x01,
];

pub const ALLOWED_BUCKET_AMOUNTS: [u64; 5] = [
    1_000,
    100_000_000,
    1_000_000_000,
    10_000_000_000,
    100_000_000_000,
];

pub const SUPPORTED_CIRCUIT_VERSION: u64 = 1;

// PRIVATE_CLAIM_V1 claim-adapter circuit version. Intentionally a separate
// constant from SUPPORTED_CIRCUIT_VERSION (WITHDRAW_SOL_V1): the two adapters
// version independently.
pub const PRIVATE_CLAIM_V1_SUPPORTED_CIRCUIT_VERSION: u64 = 1;

pub fn is_canonical_fr(b: &[u8; 32]) -> bool {
    b < &BN254_FR_MODULUS
}
