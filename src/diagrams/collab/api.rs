use actix_web::{get, web, HttpRequest, HttpResponse};
use actix_ws::{AggregatedMessage, CloseCode, CloseReason};
use futures_util::StreamExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tracing::warn;
use yrs::updates::decoder::Decode;
use yrs::{ReadTxn, StateVector, Transact, Update};

use crate::diagrams::collab::repository::DiagramCollabRepository;
use crate::diagrams::collab::state::DiagramCollabState;
use crate::shared::collab_protocol::{
    read_var_bytes, read_varint, saved_message, write_var_bytes, write_varint, MESSAGE_SAVED,
};
use crate::shared::live_access::{FileAccess, LiveAccess};
use crate::shared::live_room::{
    file_version_question, read_file_version, CLOSE_REPLACED, MESSAGE_FILE_VERSION,
};
use crate::shared::TokenService;

fn encode_sync_step2(update: &[u8]) -> Vec<u8> {
    let mut buf = Vec::new();
    write_varint(&mut buf, 0); // messageSync
    write_varint(&mut buf, 1); // syncStep2
    write_var_bytes(&mut buf, update);
    buf
}

fn encode_update(update: &[u8]) -> Vec<u8> {
    let mut buf = Vec::new();
    write_varint(&mut buf, 0); // messageSync
    write_varint(&mut buf, 2); // update
    write_var_bytes(&mut buf, update);
    buf
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

enum ParsedMessage {
    SyncStep1(Vec<u8>),
    Update(Vec<u8>),
    FileVersion(i32), // the file version this client's copy holds
    Saved(Vec<u8>),     // the whole message, ready to pass on
    Awareness(Vec<u8>),
}

fn parse_message(data: &[u8]) -> Option<ParsedMessage> {
    let (msg_type, c1) = read_varint(data)?;
    let rest = &data[c1..];
    match msg_type {
        0 => {
            let (sync_type, c2) = read_varint(rest)?;
            let payload_data = &rest[c2..];
            let (payload, _) = read_var_bytes(payload_data)?;
            match sync_type {
                0 => Some(ParsedMessage::SyncStep1(payload.to_vec())),
                1 | 2 => Some(ParsedMessage::Update(payload.to_vec())),
                _ => None,
            }
        }
        1 => Some(ParsedMessage::Awareness(rest.to_vec())),
        MESSAGE_FILE_VERSION => read_file_version(rest).map(ParsedMessage::FileVersion),
        MESSAGE_SAVED => saved_message(rest).map(ParsedMessage::Saved),
        _ => None,
    }
}

// ── WebSocket handler ─────────────────────────────────────────────────────────

/// Open the real-time collaboration socket for a diagram.
///
/// The same y-websocket CRDT protocol the document editor uses, so two people can move shapes
/// at once. Signs in as `shared::auth::socket` describes.
///
/// Drive's own rules decide who gets in: owners and editors write, anyone else who can open the
/// file follows, and access is read again while the socket is open.
#[utoipa::path(
    get,
    path = "/api/v1/diagrams/{id}/ws",
    params(
        ("id" = String, Path, description = "Diagram ID"),
        ("token" = Option<String>, Query, deprecated, description = "Access token, for older apps. Send it in the `Authorization` header instead, or from a browser as the subprotocol `bearer.<token>` next to `neutrino`"),
    ),
    responses(
        (status = 101, description = "WebSocket upgrade — y-websocket protocol for real-time collaboration"),
        (status = 401, description = "Unauthorized"),
        (status = 404, description = "No such file, or no access to it"),
    ),
    tag = "diagrams-collab"
)]
#[get("/diagrams/{id}/ws")]
pub async fn diagram_collab_ws(
    req: HttpRequest,
    stream: web::Payload,
    path: web::Path<String>,
    collab_state: web::Data<Arc<DiagramCollabState>>,
    collab_repo: web::Data<Arc<DiagramCollabRepository>>,
    token_service: web::Data<Arc<TokenService>>,
    file_access: web::Data<Arc<FileAccess>>,
) -> Result<HttpResponse, actix_web::Error> {
    let file_id = path.into_inner();

    let mut live = match LiveAccess::open(&req, &file_id, &token_service, &file_access).await {
        Ok(live) => live,
        Err(refusal) => return Ok(refusal),
    };

    // The room's copy only stands while it holds the file as it is now (shared/live_room.rs).
    let joined = collab_state
        .join(&file_id, collab_repo.get_ref(), (0, file_version_question()), || live.file_version())
        .await;
    let room = match joined {
        Ok(room) => room,
        Err(refusal) => return Ok(refusal),
    };
    let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::SeqCst);

    let (response, mut session, msg_stream) = crate::shared::auth::socket::accept(&req, stream)?;

    let file_id_clone = file_id.clone();

    actix_web::rt::spawn(async move {
        // Held until the socket ends; giving it up is what leaves the room.
        let room = room;
        let mut rx = room.tx.subscribe();
        let mut stream = msg_stream
            .max_frame_size(8 * 1024 * 1024)
            .aggregate_continuations()
            .max_continuation_size(16 * 1024 * 1024);

        // Before anything else, so a follower's editor never offers its copy to the room.
        if let Some(notice) = live.read_only_notice() {
            if session.binary(notice).await.is_err() {
                return;
            }
        }

        let initial_state = room.state();
        if session
            .binary(encode_sync_step2(&initial_state))
            .await
            .is_err()
        {
            return;
        }

        let mut closing = None;
        loop {
            tokio::select! {
                msg = stream.next() => {
                    match msg {
                        None => break,
                        Some(Err(e)) => {
                            warn!("WS error for diagram {}: {:?}", file_id_clone, e);
                            break;
                        }
                        Some(Ok(AggregatedMessage::Binary(bytes))) => {
                            match parse_message(&bytes) {
                                Some(ParsedMessage::SyncStep1(sv_bytes)) => {
                                    let reply = {
                                        let client_sv = StateVector::decode_v1(&sv_bytes)
                                            .unwrap_or_default();
                                        let txn = room.doc.transact();
                                        let update = txn.encode_state_as_update_v1(&client_sv);
                                        encode_sync_step2(&update)
                                    };
                                    if session.binary(reply).await.is_err() {
                                        break;
                                    }
                                }
                                Some(ParsedMessage::Update(update_bytes)) => {
                                    match live.may_write().await {
                                        Ok(true) => {}
                                        Ok(false) => {
                                            if let Some(notice) = live.read_only_notice() {
                                                if session.binary(notice).await.is_err() {
                                                    break;
                                                }
                                            }
                                            continue;
                                        }
                                        Err(reason) => {
                                            closing = Some(reason);
                                            break;
                                        }
                                    }
                                    {
                                        let mut txn = room.doc.transact_mut();
                                        match Update::decode_v1(&update_bytes) {
                                            Ok(update) => {
                                                if let Err(e) = txn.apply_update(update) {
                                                    warn!("Failed to apply update for diagram {}: {:?}", file_id_clone, e);
                                                }
                                            }
                                            Err(e) => {
                                                warn!("Failed to decode update for diagram {}: {:?}", file_id_clone, e);
                                            }
                                        }
                                    }
                                    let _ = room.tx.send((session_id, encode_update(&update_bytes)));
                                }
                                Some(ParsedMessage::FileVersion(version)) => {
                                    match live.may_write().await {
                                        Ok(true) => room.holds_version(version),
                                        Ok(false) => {}
                                        Err(reason) => {
                                            closing = Some(reason);
                                            break;
                                        }
                                    }
                                }
                                Some(ParsedMessage::Saved(msg)) => {
                                    match live.may_write().await {
                                        Ok(true) => {
                                            let _ = room.tx.send((session_id, msg));
                                        }
                                        Ok(false) => {}
                                        Err(reason) => {
                                            closing = Some(reason);
                                            break;
                                        }
                                    }
                                }
                                Some(ParsedMessage::Awareness(awareness_bytes)) => {
                                    let mut msg = Vec::new();
                                    write_varint(&mut msg, 1);
                                    msg.extend_from_slice(&awareness_bytes);
                                    let _ = room.tx.send((session_id, msg));
                                }
                                None => {
                                    warn!("Unknown WS message format for diagram {}", file_id_clone);
                                }
                            }
                        }
                        Some(Ok(AggregatedMessage::Ping(msg))) => {
                            if session.pong(&msg).await.is_err() {
                                break;
                            }
                        }
                        Some(Ok(AggregatedMessage::Close(_))) => break,
                        _ => {}
                    }
                }
                _ = room.replaced() => {
                    closing = Some(CloseReason {
                        code: CloseCode::Other(CLOSE_REPLACED),
                        description: Some("The file was changed elsewhere".into()),
                    });
                    break;
                }
                _ = live.due() => {
                    if let Err(reason) = live.recheck().await {
                        closing = Some(reason);
                        break;
                    }
                    if let Some(notice) = live.read_only_notice() {
                        if session.binary(notice).await.is_err() {
                            break;
                        }
                    }
                }
                Ok((origin_session_id, broadcast)) = rx.recv() => {
                    // Skip messages this same session produced — the server
                    // broadcasts to every subscriber in the room, including the
                    // sender, so without this the sender would see its own
                    // edits echoed back as if a remote peer had made them.
                    if origin_session_id != session_id
                        && session.binary(broadcast).await.is_err() {
                        break;
                    }
                }
            }
        }

        if let Some(reason) = closing {
            let _ = session.close(Some(reason)).await;
        }
    });

    Ok(response)
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(diagram_collab_ws);
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(diagram_collab_ws),
    tags((
        name = "diagrams-collab",
        description = "The real-time editing channel for diagrams — the same y-websocket CRDT protocol the document editor uses, so several people can move shapes on one canvas at once. Authenticates with the usual `Authorization` header, or from a browser with a subprotocol."
    ))
)]
pub struct DiagramsCollabApiDoc;
