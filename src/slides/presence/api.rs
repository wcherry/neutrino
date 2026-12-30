use actix_web::{get, web, HttpRequest, HttpResponse};
use actix_ws::AggregatedMessage;
use futures_util::StreamExt;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use tracing::warn;

use crate::shared::collab_protocol::{read_varint, saved_message, write_varint, MESSAGE_SAVED};
use crate::shared::live_access::{FileAccess, LiveAccess};
use crate::shared::TokenService;
use crate::slides::presence::state::SlidePresenceState;

enum ParsedMessage {
    Awareness(Vec<u8>),
    PresentationUpdate(Vec<u8>),
    Saved(Vec<u8>), // the whole message, ready to pass on
    Other,
}

fn parse_message(data: &[u8]) -> ParsedMessage {
    let Some((msg_type, c1)) = read_varint(data) else {
        return ParsedMessage::Other;
    };
    match msg_type {
        1 => ParsedMessage::Awareness(data[c1..].to_vec()),
        2 => ParsedMessage::PresentationUpdate(data[c1..].to_vec()),
        MESSAGE_SAVED => saved_message(&data[c1..]).map_or(ParsedMessage::Other, ParsedMessage::Saved),
        _ => ParsedMessage::Other,
    }
}

/// Open the presence socket for a presentation.
///
/// Awareness only — collaborator cursors and selections, not slide content. Authenticates from
/// an `Authorization` header or, from a browser, a subprotocol.
///
/// Drive's own rules decide who gets in: owners and editors write, anyone else who can open the
/// file follows, and access is read again while the socket is open.
#[utoipa::path(
    get,
    path = "/api/v1/slides/{id}/ws",
    params(
        ("id" = String, Path, description = "Slide presentation ID"),
        ("token" = Option<String>, Query, deprecated, description = "Access token, for older apps. Send it in the `Authorization` header instead, or from a browser as the subprotocol `bearer.<token>` next to `neutrino`"),
    ),
    responses(
        (status = 101, description = "WebSocket upgrade — awareness-only presence protocol"),
        (status = 401, description = "Unauthorized"),
        (status = 404, description = "No such file, or no access to it"),
    ),
    tag = "slides-presence"
)]
#[get("/slides/{id}/ws")]
pub async fn slide_presence_ws(
    req: HttpRequest,
    stream: web::Payload,
    path: web::Path<String>,
    presence_state: web::Data<Arc<SlidePresenceState>>,
    token_service: web::Data<Arc<TokenService>>,
    file_access: web::Data<Arc<FileAccess>>,
) -> Result<HttpResponse, actix_web::Error> {
    let slide_id = path.into_inner();

    let mut live = match LiveAccess::open(&req, &slide_id, &token_service, &file_access).await {
        Ok(live) => live,
        Err(refusal) => return Ok(refusal),
    };

    let room = presence_state.get_or_create_room(&slide_id);
    room.session_count.fetch_add(1, Ordering::SeqCst);

    let (response, mut session, msg_stream) = crate::shared::auth::socket::accept(&req, stream)?;

    let room_clone = room.clone();

    actix_web::rt::spawn(async move {
        let mut rx = room_clone.tx.subscribe();
        let mut stream = msg_stream
            .max_frame_size(1 * 1024 * 1024)
            .aggregate_continuations()
            .max_continuation_size(2 * 1024 * 1024);

        let mut closing = None;
        loop {
            tokio::select! {
                msg = stream.next() => {
                    match msg {
                        None => break,
                        Some(Err(e)) => {
                            warn!("WS error for slide presence {}: {:?}", slide_id, e);
                            break;
                        }
                        Some(Ok(AggregatedMessage::Binary(bytes))) => {
                            match parse_message(&bytes) {
                                ParsedMessage::Awareness(awareness_bytes) => {
                                    let mut msg = Vec::new();
                                    write_varint(&mut msg, 1);
                                    msg.extend_from_slice(&awareness_bytes);
                                    let _ = room_clone.tx.send(msg);
                                }
                                ParsedMessage::PresentationUpdate(update_bytes) => {
                                    match live.may_write().await {
                                        Ok(true) => {}
                                        Ok(false) => continue,
                                        Err(reason) => {
                                            closing = Some(reason);
                                            break;
                                        }
                                    }
                                    let mut msg = Vec::new();
                                    write_varint(&mut msg, 2);
                                    msg.extend_from_slice(&update_bytes);
                                    let _ = room_clone.tx.send(msg);
                                }
                                ParsedMessage::Saved(msg) => {
                                    match live.may_write().await {
                                        Ok(true) => {}
                                        Ok(false) => continue,
                                        Err(reason) => {
                                            closing = Some(reason);
                                            break;
                                        }
                                    }
                                    let _ = room_clone.tx.send(msg);
                                }
                                ParsedMessage::Other => {}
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
                _ = live.due() => {
                    if let Err(reason) = live.recheck().await {
                        closing = Some(reason);
                        break;
                    }
                }
                Ok(broadcast) = rx.recv() => {
                    if session.binary(broadcast).await.is_err() {
                        break;
                    }
                }
            }
        }

        if let Some(reason) = closing {
            let _ = session.close(Some(reason)).await;
        }
        room_clone.session_count.fetch_sub(1, Ordering::SeqCst);
    });

    Ok(response)
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(slide_presence_ws);
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(slide_presence_ws),
    tags((
        name = "slides-presence",
        description = "The awareness channel for a presentation — collaborator cursors, selections and which slide each person is on, relayed over a WebSocket. Slide content is not carried here; the handshake authenticates with the usual `Authorization` header, or from a browser with a subprotocol."
    ))
)]
pub struct SlidesPresenceApiDoc;
