//! How this server says who it is to a browser's push service (RFC 8292).

use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine;
use diesel::prelude::*;
use jsonwebtoken::{Algorithm, EncodingKey, Header};
use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde::Serialize;

use crate::schema::server_keys;
use crate::shared::ApiError;

const NAME: &str = "vapid";
/// RFC 8292 allows a day at most.
const VALID_SECS: i64 = 12 * 60 * 60;

pub struct Vapid {
    pkcs8: Vec<u8>,
    /// What a browser is given when it subscribes, and only accepts pushes signed for.
    pub public_key: String,
    contact: String,
}

#[derive(Serialize)]
struct Claims<'a> {
    aud: &'a str,
    exp: i64,
    sub: &'a str,
}

impl Vapid {
    /// The server's key, made the first time it is asked for. It has to stay the same: a browser
    /// that subscribed under one key can't be reached with another.
    pub fn load(conn: &mut SqliteConnection, public_url: &str) -> Result<Vapid, ApiError> {
        let stored = conn.immediate_transaction(|c| -> Result<String, ApiError> {
            let found: Option<String> =
                server_keys::table.find(NAME).select(server_keys::value).first(c).optional()?;
            if let Some(found) = found {
                return Ok(found);
            }
            let made = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &SystemRandom::new())
                .map_err(|_| ApiError::internal("Could not make the push key"))?;
            let value = STANDARD.encode(made.as_ref());
            diesel::insert_into(server_keys::table)
                .values((server_keys::name.eq(NAME), server_keys::value.eq(&value)))
                .execute(c)?;
            Ok(value)
        })?;
        let pkcs8 = STANDARD.decode(stored).map_err(|_| ApiError::internal("The push key is damaged"))?;
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &pkcs8, &SystemRandom::new())
            .map_err(|_| ApiError::internal("The push key is damaged"))?;
        Ok(Vapid {
            public_key: URL_SAFE_NO_PAD.encode(pair.public_key().as_ref()),
            pkcs8,
            // A push service may use this to say something is wrong. It has to be a real-looking URL.
            contact: if public_url.starts_with("https://") {
                public_url.trim_end_matches('/').to_string()
            } else {
                "mailto:push@neutrino.invalid".to_string()
            },
        })
    }

    /// The `Authorization` header for a push to `endpoint`.
    pub fn authorization(&self, endpoint: &url::Url, now: i64) -> Result<String, ApiError> {
        let claims = Claims {
            aud: &endpoint.origin().ascii_serialization(),
            exp: now + VALID_SECS,
            sub: &self.contact,
        };
        let jwt = jsonwebtoken::encode(&Header::new(Algorithm::ES256), &claims, &EncodingKey::from_ec_der(&self.pkcs8))
            .map_err(|e| ApiError::internal(format!("Could not sign a push: {e}")))?;
        Ok(format!("vapid t={jwt}, k={}", self.public_key))
    }
}
