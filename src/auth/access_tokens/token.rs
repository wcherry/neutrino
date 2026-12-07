//! The token string: `ntp_<id>_<secret>`.
//!
//! `<id>` is the row's UUID in 22 base62 characters, so a request finds its row without a scan.
//! `<secret>` is 43 random base62 characters (≈ 256 bits). Only a SHA-256 of the whole string is
//! stored. The `ntp_` prefix is what secret scanners, log redaction and the CalDAV sign-in look for.

use rand::Rng;
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub const PREFIX: &str = "ntp_";
const ALPHABET: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ID_LEN: usize = 22;
const SECRET_LEN: usize = 43;
/// How much of a token the UI shows to tell tokens apart: `ntp_` and eight more.
pub const DISPLAY_PREFIX_LEN: usize = PREFIX.len() + 8;

/// Whether `s` looks like a personal access token. Cheap: the extractors call it on every request.
pub fn is_pat(s: &str) -> bool {
    s.starts_with(PREFIX)
}

/// A new token for row `id`: the string to show once, and the hash to store.
pub fn mint(id: Uuid) -> (String, String) {
    let mut rng = rand::thread_rng();
    let secret: String = (0..SECRET_LEN)
        .map(|_| ALPHABET[rng.gen_range(0..ALPHABET.len())] as char)
        .collect();
    let token = format!("{PREFIX}{}_{secret}", encode_id(id));
    let hash = hash(&token);
    (token, hash)
}

/// The row id a token names, or `None` when it isn't shaped like one.
pub fn parse_id(token: &str) -> Option<Uuid> {
    let rest = token.strip_prefix(PREFIX)?;
    let (id, secret) = rest.split_once('_')?;
    if id.len() != ID_LEN || secret.len() != SECRET_LEN || !secret.bytes().all(|b| ALPHABET.contains(&b)) {
        return None;
    }
    decode_id(id)
}

pub fn hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// Compares two hashes without returning early, so timing says nothing about how much matched.
pub fn hashes_match(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn encode_id(id: Uuid) -> String {
    let mut n = id.as_u128();
    let mut out = [b'0'; ID_LEN];
    for slot in out.iter_mut().rev() {
        *slot = ALPHABET[(n % 62) as usize];
        n /= 62;
    }
    String::from_utf8(out.to_vec()).expect("ascii")
}

fn decode_id(s: &str) -> Option<Uuid> {
    let mut n: u128 = 0;
    for b in s.bytes() {
        let digit = ALPHABET.iter().position(|&c| c == b)? as u128;
        n = n.checked_mul(62)?.checked_add(digit)?;
    }
    Some(Uuid::from_u128(n))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_minted_token_names_its_row_and_hashes_to_what_is_stored() {
        let id = Uuid::new_v4();
        let (token, stored) = mint(id);
        assert!(is_pat(&token));
        assert_eq!(token.len(), PREFIX.len() + ID_LEN + 1 + SECRET_LEN);
        assert_eq!(parse_id(&token), Some(id));
        assert!(hashes_match(&hash(&token), &stored));
        let (again, _) = mint(id);
        assert_ne!(token, again);
    }

    #[test]
    fn ids_at_the_edges_round_trip() {
        for id in [Uuid::nil(), Uuid::from_u128(u128::MAX),Uuid::from_u128(61), Uuid::from_u128(62)] {
            assert_eq!(decode_id(&encode_id(id)), Some(id));
        }
    }

    #[test]
    fn malformed_tokens_name_no_row() {
        let (token, _) = mint(Uuid::new_v4());
        assert_eq!(parse_id("ntp_abc"), None);
        assert_eq!(parse_id(&token.replacen("ntp_", "ntx_", 1)), None);
        assert_eq!(parse_id(&format!("{token}x")), None);
        assert_eq!(parse_id(&token.replace('_', "-")), None);
        // An id past u128 overflows rather than wrapping to someone else's row.
        let big = format!("ntp_{}_{}", "z".repeat(ID_LEN), "a".repeat(SECRET_LEN));
        assert_eq!(parse_id(&big), None);
    }
}
