//! The relay's wire format: JSON text frames, one message each. Every `data` field is base64 of
//! bytes the client encrypted with the file's key; the server neither decodes nor inspects them.
//!
//! Client → server:
//! - `{"t":"hello","since":N,"epoch":E}`: start (or resume) after update N. Answered with `sync`,
//!   `gap` or `epoch`. `epoch` is the file version the sender's live state was started from, and
//!   may be left out (0) for a kind of file only ever written through live editing, as lists are.
//!   An editor whose epoch is newer than the log's starts the log again from it.
//! - `{"t":"update","id":"c1","data":"…"}`: append an update. Answered with `ack` (its number);
//!   every other socket on the file receives it as `update`.
//! - `{"t":"compact","through":N}`: the sender has saved a snapshot holding every update up to N,
//!   so the log may drop them. Answered with `compacted`.
//! - `{"t":"awareness","data":"…"}`: presence (who is here, what they have selected). Relayed to
//!   the other sockets and never stored.
//!
//! Server → client:
//! - `{"t":"sync","updates":[{"seq":1,"from":"user","data":"…"}],"head":H}`
//! - `{"t":"gap","compactedThrough":C,"head":H}`: the updates after `since` are partly gone;
//!   reload the snapshot (it holds them) and say `hello` again from its number.
//! - `{"t":"epoch","epoch":E}`: the file was rewritten outside live editing, and the live state
//!   everyone builds on now started from version E. Nothing more arrives for the old one: load the
//!   file again, then say `hello`.
//! - `{"t":"ack","id":"c1","seq":S}`
//! - `{"t":"update","seq":S,"from":"user","data":"…"}`
//! - `{"t":"compacted","through":C}`
//! - `{"t":"awareness","conn":7,"from":"user","data":"…"}`
//! - `{"t":"error","code":"…","message":"…","id":"c1"?}`

use serde::{Deserialize, Serialize};

/// The largest single update accepted, in base64 characters (about 1 MiB of ciphertext). An
/// ordinary edit is a few hundred bytes; this only stops a client using the log as bulk storage.
pub const MAX_UPDATE_B64: usize = 1_400_000;
/// The largest awareness payload, in base64 characters.
pub const MAX_AWARENESS_B64: usize = 16_384;
/// Updates waiting to be compacted, past which writes are refused until a client compacts.
/// Clients compact well before this (agent_docs/lists-app.md); it bounds a misbehaving one.
pub const MAX_PENDING: i64 = 5_000;

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ClientMessage {
    Hello {
        since: i64,
        #[serde(default)]
        epoch: i64,
    },
    Update {
        id: String,
        data: String,
    },
    Compact {
        through: i64,
    },
    Awareness {
        data: String,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
pub struct WireUpdate {
    pub seq: i64,
    pub from: String,
    pub data: String,
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum ServerMessage {
    Sync {
        updates: Vec<WireUpdate>,
        head: i64,
    },
    #[serde(rename_all = "camelCase")]
    Gap {
        compacted_through: i64,
        head: i64,
    },
    Epoch {
        epoch: i64,
    },
    Ack {
        id: String,
        seq: i64,
    },
    Update(WireUpdate),
    Compacted {
        through: i64,
    },
    Awareness {
        conn: u64,
        from: String,
        data: String,
    },
    Error {
        code: &'static str,
        message: &'static str,
        #[serde(skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
}

impl ServerMessage {
    pub fn error(code: &'static str, message: &'static str, id: Option<String>) -> Self {
        ServerMessage::Error { code, message, id }
    }

    pub fn to_text(&self) -> String {
        // Every variant is plain strings and integers; serialisation cannot fail.
        serde_json::to_string(self).expect("relay message serialises")
    }
}

/// Whether `s` is plausibly base64 (standard alphabet, padded). The server never decodes the
/// payload; this only keeps a client from storing arbitrary text it would hand to other clients.
pub fn is_base64(s: &str) -> bool {
    !s.is_empty()
        && s.len() % 4 == 0
        && s.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || (b == b'=' && i + 2 >= s.len())
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_each_client_message() {
        let parse = |s: &str| serde_json::from_str::<ClientMessage>(s).unwrap();
        assert_eq!(
            parse(r#"{"t":"hello","since":4}"#),
            ClientMessage::Hello { since: 4, epoch: 0 }
        );
        assert_eq!(
            parse(r#"{"t":"hello","since":4,"epoch":7}"#),
            ClientMessage::Hello { since: 4, epoch: 7 }
        );
        assert_eq!(
            parse(r#"{"t":"update","id":"a","data":"AAAA"}"#),
            ClientMessage::Update {
                id: "a".into(),
                data: "AAAA".into()
            }
        );
        assert_eq!(
            parse(r#"{"t":"compact","through":9}"#),
            ClientMessage::Compact { through: 9 }
        );
        assert!(serde_json::from_str::<ClientMessage>(r#"{"t":"nope"}"#).is_err());
    }

    #[test]
    fn writes_server_messages_in_the_documented_shape() {
        assert_eq!(
            ServerMessage::Gap {
                compacted_through: 3,
                head: 5
            }
            .to_text(),
            r#"{"t":"gap","compactedThrough":3,"head":5}"#
        );
        assert_eq!(
            ServerMessage::Update(WireUpdate {
                seq: 2,
                from: "u".into(),
                data: "AA==".into()
            })
            .to_text(),
            r#"{"t":"update","seq":2,"from":"u","data":"AA=="}"#
        );
        assert_eq!(
            ServerMessage::Epoch { epoch: 7 }.to_text(),
            r#"{"t":"epoch","epoch":7}"#
        );
        assert_eq!(
            ServerMessage::error("FORBIDDEN", "Edit access required", None).to_text(),
            r#"{"t":"error","code":"FORBIDDEN","message":"Edit access required"}"#
        );
    }

    #[test]
    fn accepts_only_padded_standard_base64() {
        assert!(is_base64("AAAA"));
        assert!(is_base64("AA=="));
        assert!(is_base64("ab+/"));
        assert!(!is_base64(""));
        assert!(!is_base64("AAA"));
        assert!(!is_base64("A=AA"));
        assert!(!is_base64("<scr"));
    }
}
