use actix_web::{HttpRequest, HttpResponse, get, web};
use actix_ws::{AggregatedMessage, CloseCode, CloseReason, Session};
use futures_util::StreamExt;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast::error::RecvError;
use tracing::warn;

use crate::relay::protocol::{
    ClientMessage, MAX_AWARENESS_B64, MAX_PENDING, MAX_UPDATE_B64, ServerMessage, WireUpdate,
    is_base64,
};
use crate::relay::repository::{Catchup, RelayRepository};
use crate::relay::state::{Access, Broadcast, RelayAccess, RelayState, Room};
use crate::shared::TokenService;

/// How often an open socket re-reads the caller's access, so unsharing a file closes the live
/// channel too. A write also re-reads it when the last check is older than `WRITE_RECHECK`.
const ACCESS_RECHECK: Duration = Duration::from_secs(60);
const WRITE_RECHECK: Duration = Duration::from_secs(5);

fn query_token(req: &HttpRequest) -> Option<String> {
    req.uri().query().and_then(|q| {
        q.split('&')
            .find_map(|kv| kv.strip_prefix("token="))
            .map(str::to_string)
    })
}

fn unauthorized(message: &str) -> HttpResponse {
    HttpResponse::Unauthorized().json(serde_json::json!({
        "error": {"code": "UNAUTHORIZED", "message": message}
    }))
}

/// Open the encrypted relay for a file.
///
/// Live editing for end-to-end encrypted files: clients exchange CRDT updates they have encrypted
/// with the file's key, and the server numbers, stores and forwards them without reading them.
/// The protocol is JSON text frames, described in `relay::protocol`. Authenticates from
/// `?token=<jwt>`, since a browser cannot set headers on a WebSocket, and then checks the caller's
/// Drive access to the file: owners and editors may write, anyone else who can open it may follow.
#[utoipa::path(
    get,
    path = "/api/v1/relay/{id}",
    params(
        ("id" = String, Path, description = "File ID"),
        ("token" = String, Query, description = "JWT access token for authentication"),
    ),
    responses(
        (status = 101, description = "WebSocket upgrade — the encrypted relay protocol"),
        (status = 401, description = "Unauthorized"),
        (status = 404, description = "No such file, not a relayed kind, or no access to it"),
    ),
    tag = "relay"
)]
#[get("/relay/{id}")]
pub async fn relay_ws(
    req: HttpRequest,
    stream: web::Payload,
    path: web::Path<String>,
    state: web::Data<Arc<RelayState>>,
    repo: web::Data<Arc<RelayRepository>>,
    access: web::Data<Arc<RelayAccess>>,
    token_service: web::Data<Arc<TokenService>>,
) -> Result<HttpResponse, actix_web::Error> {
    let file_id = path.into_inner();
    let Some(token) = query_token(&req) else {
        return Ok(unauthorized("Token required"));
    };
    let Ok(claims) = token_service.validate_access_token(&token) else {
        return Ok(unauthorized("Invalid token"));
    };
    let user_id = claims.sub;

    // One answer for "no file", "not a list" and "not yours", as the file endpoints give.
    let checker = access.get_ref().clone();
    let (u, f) = (user_id.clone(), file_id.clone());
    let initial = match web::block(move || checker.check(&u, &f)).await? {
        Ok(Some(access)) => access,
        Ok(None) => {
            return Ok(HttpResponse::NotFound().json(serde_json::json!({
                "error": {"code": "NOT_FOUND", "message": "File not found"}
            })));
        }
        // Not an answer: the client's handshake fails and it tries again after its backoff.
        Err(e) => {
            warn!("relay access check failed for {}: {:?}", file_id, e);
            return Ok(HttpResponse::ServiceUnavailable().json(serde_json::json!({
                "error": {"code": "UNAVAILABLE", "message": "Try again shortly"}
            })));
        }
    };

    let (response, session, msg_stream) = actix_ws::handle(&req, stream)?;
    let conn = Connection {
        file_id,
        user_id,
        access: initial,
        checked_at: Instant::now(),
        delivered: None,
        session,
        state: state.get_ref().clone(),
        repo: repo.get_ref().clone(),
        checker: access.get_ref().clone(),
    };
    actix_web::rt::spawn(conn.run(msg_stream));
    Ok(response)
}

struct Connection {
    file_id: String,
    user_id: String,
    access: Access,
    checked_at: Instant,
    /// The newest update this socket has delivered from the log or from another socket, once the
    /// client has said `hello`. Broadcasts at or below it are already with the client.
    delivered: Option<i64>,
    session: Session,
    state: Arc<RelayState>,
    repo: Arc<RelayRepository>,
    checker: Arc<RelayAccess>,
}

/// Why a socket ends: the client went away, or the server closes it with a reason.
enum End {
    Gone,
    Close(CloseReason),
}

impl Connection {
    async fn run(mut self, msg_stream: actix_ws::MessageStream) {
        let (conn_id, room, mut rx) = self.state.join(&self.file_id);
        let mut stream = msg_stream
            .max_frame_size(2 * 1024 * 1024)
            .aggregate_continuations()
            .max_continuation_size(2 * 1024 * 1024);
        let mut recheck = tokio::time::interval(ACCESS_RECHECK);
        recheck.tick().await; // the first tick is immediate; access was just checked

        let end = loop {
            let step = tokio::select! {
                msg = stream.next() => match msg {
                    None | Some(Ok(AggregatedMessage::Close(_))) => Err(End::Gone),
                    Some(Err(e)) => {
                        warn!("relay socket error on {}: {:?}", self.file_id, e);
                        Err(End::Gone)
                    }
                    Some(Ok(AggregatedMessage::Text(text))) => {
                        self.handle(&text, conn_id, &room).await
                    }
                    Some(Ok(AggregatedMessage::Ping(p))) => {
                        self.session.pong(&p).await.map_err(|_| End::Gone)
                    }
                    Some(Ok(AggregatedMessage::Binary(_))) => {
                        self.send(&ServerMessage::error("BAD_MESSAGE", "Send JSON text frames", None)).await
                    }
                    Some(Ok(_)) => Ok(()),
                },
                got = rx.recv() => match got {
                    Ok(b) => self.forward(b, conn_id).await,
                    Err(RecvError::Lagged(_)) => self.catch_up().await,
                    Err(RecvError::Closed) => Err(End::Gone),
                },
                _ = recheck.tick() => self.recheck().await,
            };
            if let Err(end) = step {
                break end;
            }
        };

        if let End::Close(reason) = end {
            let _ = self.session.close(Some(reason)).await;
        }
        drop(rx);
        drop(room);
        self.state.leave(&self.file_id);
    }

    async fn send(&mut self, msg: &ServerMessage) -> Result<(), End> {
        self.session
            .text(msg.to_text())
            .await
            .map_err(|_| End::Gone)
    }

    async fn handle(&mut self, text: &str, conn_id: u64, room: &Arc<Room>) -> Result<(), End> {
        let Ok(msg) = serde_json::from_str::<ClientMessage>(text) else {
            return self
                .send(&ServerMessage::error(
                    "BAD_MESSAGE",
                    "Unrecognised message",
                    None,
                ))
                .await;
        };
        match msg {
            ClientMessage::Hello { since } => {
                let since = since.max(0);
                let reply = match self.db(move |r, f| r.since(f, since)).await {
                    Ok(Catchup::Updates { updates, head }) => {
                        self.delivered = Some(head);
                        ServerMessage::Sync {
                            updates: updates.into_iter().map(wire).collect(),
                            head,
                        }
                    }
                    Ok(Catchup::Gap {
                        compacted_through,
                        head,
                    }) => ServerMessage::Gap {
                        compacted_through,
                        head,
                    },
                    Err(e) => return self.internal(e, None).await,
                };
                self.send(&reply).await
            }
            ClientMessage::Update { id, data } => {
                if !self.may_write().await? {
                    return self
                        .send(&ServerMessage::error(
                            "FORBIDDEN",
                            "Edit access required",
                            Some(id),
                        ))
                        .await;
                }
                if data.len() > MAX_UPDATE_B64 || !is_base64(&data) {
                    return self
                        .send(&ServerMessage::error(
                            "BAD_UPDATE",
                            "Update too large or not base64",
                            Some(id),
                        ))
                        .await;
                }
                match self.db(|r, f| r.pending(f)).await {
                    Ok(n) if n >= MAX_PENDING => {
                        return self
                            .send(&ServerMessage::error(
                                "LOG_FULL",
                                "Save a snapshot and compact first",
                                Some(id),
                            ))
                            .await;
                    }
                    Ok(_) => {}
                    Err(e) => return self.internal(e, Some(id)).await,
                }
                // Number and broadcast under the room's lock, so sockets see the log's order. Both
                // run on the blocking pool: the append can wait on SQLite's busy timeout, and the
                // lock is held for as long, so neither may sit on an async worker.
                let room = room.clone();
                let user = self.user_id.clone();
                let appended = self
                    .db(move |r, f| {
                        let _order = room.order.lock().unwrap_or_else(|p| p.into_inner());
                        r.append(f, &user, data.as_bytes()).map(|seq| {
                            let text = ServerMessage::Update(WireUpdate {
                                seq,
                                from: user.clone(),
                                data,
                            })
                            .to_text();
                            let _ = room.tx.send(Broadcast {
                                from_conn: conn_id,
                                seq: Some(seq),
                                text: text.into(),
                            });
                            seq
                        })
                    })
                    .await;
                match appended {
                    Ok(seq) => self.send(&ServerMessage::Ack { id, seq }).await,
                    Err(e) => self.internal(e, Some(id)).await,
                }
            }
            ClientMessage::Compact { through } => {
                if !self.may_write().await? {
                    return self
                        .send(&ServerMessage::error(
                            "FORBIDDEN",
                            "Edit access required",
                            None,
                        ))
                        .await;
                }
                match self.db(move |r, f| r.compact(f, through)).await {
                    Ok(through) => self.send(&ServerMessage::Compacted { through }).await,
                    Err(e) => self.internal(e, None).await,
                }
            }
            ClientMessage::Awareness { data } => {
                if data.len() > MAX_AWARENESS_B64 || !is_base64(&data) {
                    return self
                        .send(&ServerMessage::error(
                            "BAD_AWARENESS",
                            "Awareness too large or not base64",
                            None,
                        ))
                        .await;
                }
                let text = ServerMessage::Awareness {
                    conn: conn_id,
                    from: self.user_id.clone(),
                    data,
                }
                .to_text();
                let _ = room.tx.send(Broadcast {
                    from_conn: conn_id,
                    seq: None,
                    text: text.into(),
                });
                Ok(())
            }
        }
    }

    /// Run a repository call on the blocking pool. Diesel and SQLite are synchronous, and a write
    /// can wait out the busy timeout; on an async worker that would stall every other socket and
    /// request scheduled there.
    async fn db<T, F>(&self, f: F) -> Result<T, String>
    where
        T: Send + 'static,
        F: FnOnce(&RelayRepository, &str) -> Result<T, String> + Send + 'static,
    {
        let repo = self.repo.clone();
        let file_id = self.file_id.clone();
        web::block(move || f(&repo, &file_id))
            .await
            .map_err(|e| e.to_string())?
    }

    async fn internal(&mut self, e: String, id: Option<String>) -> Result<(), End> {
        warn!("relay storage error on {}: {}", self.file_id, e);
        self.send(&ServerMessage::error(
            "INTERNAL",
            "The relay could not store that",
            id,
        ))
        .await
    }

    /// Pass another socket's message on, unless this client has not said `hello` yet (it will get
    /// the update from the log) or already has it.
    async fn forward(&mut self, b: Broadcast, conn_id: u64) -> Result<(), End> {
        if b.from_conn == conn_id {
            return Ok(());
        }
        match (b.seq, self.delivered) {
            (Some(_), None) => return Ok(()),
            (Some(seq), Some(d)) if seq <= d => return Ok(()),
            (Some(seq), Some(_)) => self.delivered = Some(seq),
            (None, _) => {}
        }
        self.session
            .text(b.text.to_string())
            .await
            .map_err(|_| End::Gone)
    }

    /// The broadcast channel dropped messages for this socket: resend from the log instead.
    async fn catch_up(&mut self) -> Result<(), End> {
        let Some(since) = self.delivered else {
            return Ok(());
        };
        match self.db(move |r, f| r.since(f, since)).await {
            Ok(Catchup::Updates { updates, .. }) => {
                for u in updates {
                    self.delivered = Some(u.seq);
                    self.send(&ServerMessage::Update(wire(u))).await?;
                }
                Ok(())
            }
            Ok(Catchup::Gap {
                compacted_through,
                head,
            }) => {
                self.delivered = None;
                self.send(&ServerMessage::Gap {
                    compacted_through,
                    head,
                })
                .await
            }
            Err(e) => self.internal(e, None).await,
        }
    }

    async fn recheck(&mut self) -> Result<(), End> {
        let checker = self.checker.clone();
        let (u, f) = (self.user_id.clone(), self.file_id.clone());
        let now = match web::block(move || checker.check(&u, &f)).await {
            Ok(result) => result.map_err(|e| format!("{e:?}")),
            Err(e) => Err(e.to_string()),
        };
        if let Err(e) = &now {
            warn!("relay access recheck failed for {}: {}", self.file_id, e);
        }
        let access = recheck_outcome(now).map_err(End::Close)?;
        self.checked_at = Instant::now();
        self.access = access;
        Ok(())
    }

    async fn may_write(&mut self) -> Result<bool, End> {
        if self.checked_at.elapsed() >= WRITE_RECHECK {
            self.recheck().await?;
        }
        Ok(self.access == Access::Write)
    }
}

/// What a periodic access check means for an open socket: keep it with this access, or close it.
///
/// A failed check is not a revoked one. It closes as an error rather than a policy refusal: the
/// client treats a policy close (1008) as final and stops, but reconnects after an error, and its
/// connect asks the question again.
fn recheck_outcome(now: Result<Option<Access>, String>) -> Result<Access, CloseReason> {
    match now {
        Ok(Some(access)) => Ok(access),
        Ok(None) => Err(CloseReason {
            code: CloseCode::Policy,
            description: Some("Access to this file has ended".into()),
        }),
        Err(_) => Err(CloseReason {
            code: CloseCode::Error,
            description: Some("Try again shortly".into()),
        }),
    }
}

fn wire(u: crate::relay::repository::StoredUpdate) -> WireUpdate {
    WireUpdate {
        seq: u.seq,
        from: u.sender_id,
        // Stored as the base64 text the client sent, so it goes back out unchanged.
        data: String::from_utf8(u.ciphertext).unwrap_or_default(),
    }
}

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(relay_ws);
}

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(relay_ws),
    tags((
        name = "relay",
        description = "Live editing for end-to-end encrypted files. A WebSocket over which clients exchange CRDT updates encrypted with the file's key; the server numbers, stores and forwards them, and never reads one. The handshake authenticates from a `token` query parameter because browsers cannot set headers on a WebSocket."
    ))
)]
pub struct RelayApiDoc;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_access_check_asks_the_client_to_reconnect_rather_than_ending_access() {
        assert_eq!(
            recheck_outcome(Ok(Some(Access::Write))).unwrap(),
            Access::Write
        );
        let revoked = recheck_outcome(Ok(None)).unwrap_err();
        assert!(matches!(revoked.code, CloseCode::Policy));
        let failed = recheck_outcome(Err("database is locked".into())).unwrap_err();
        assert!(matches!(failed.code, CloseCode::Error));
    }
}
