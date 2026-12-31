//! The live-editing socket (#381), over real connections: who gets in, what a follower's edits
//! do, and what happens when access changes while it is open.

use super::state::{RelayAccess, RelayState};
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::repository::AuthRepository;
use crate::auth::service::AuthService;
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
use crate::drive::permissions::repository::PermissionsRepository;
use crate::drive::storage::repository::StorageRepository;
use crate::drive::storage::store::LocalFileStore;
use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
use crate::schema::{files, permissions};
use crate::drive::permissions::service::PermissionsService;
use crate::drive::storage::native_types::{DIAGRAM, DOCX, DOTX, LIST, POTX, PPTX, XLSX, XLTX};
use crate::drive::storage::service::StorageService;
use crate::shared::{DbPool, TokenService};
use actix_web::{App, HttpServer, web};
use diesel::prelude::*;
use diesel::r2d2::ConnectionManager;
use diesel_migrations::MigrationHarness;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpStream;

const EVERY: Duration = Duration::from_millis(100);

/// `file`, owned by `owner` and shared with `editor` and `viewer`; `stranger` has nothing.
struct Server {
    addr: std::net::SocketAddr,
    pool: DbPool,
    tokens: Arc<TokenService>,
    handle: actix_web::dev::ServerHandle,
}

impl Server {
    async fn start() -> Self {
        let pool: DbPool = diesel::r2d2::Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .expect("pool");
        {
            let mut conn = pool.get().expect("conn");
            conn.run_pending_migrations(crate::MIGRATIONS)
                .expect("migrations");
            for id in ["file", "binned"] {
                diesel::insert_into(files::table)
                    .values((
                        files::id.eq(id),
                        files::user_id.eq("owner"),
                        files::name.eq(id),
                        files::size_bytes.eq(1),
                        files::mime_type.eq(DOCX),
                        files::storage_path.eq(id),
                    ))
                    .execute(&mut conn)
                    .expect("file");
                for role in ["owner", "editor", "viewer"] {
                    diesel::insert_into(permissions::table)
                        .values((
                            permissions::id.eq(format!("{id}-{role}")),
                            permissions::resource_type.eq("file"),
                            permissions::resource_id.eq(id),
                            permissions::user_id.eq(role),
                            permissions::role.eq(role),
                            permissions::granted_by.eq("owner"),
                            permissions::user_email.eq(format!("{role}@example.com")),
                            permissions::user_name.eq(role),
                        ))
                        .execute(&mut conn)
                        .expect("grant");
                }
            }
            diesel::update(files::table.find("binned"))
                .set(files::deleted_at.eq(chrono::Utc::now().naive_utc()))
                .execute(&mut conn)
                .expect("trash");
        }

        let tokens = Arc::new(TokenService::new_with_expiry("test-secret".into(), 3600, 0));
        let permissions = Arc::new(PermissionsService::new(
            Arc::new(PermissionsRepository::new(pool.clone())),
            Arc::new(WorkspaceService::new(Arc::new(WorkspaceRepository::new(
                pool.clone(),
            )))),
            Arc::new(EncryptionRepository::new(pool.clone())),
            Arc::new(AuthService::new(
                Arc::new(AuthRepository::new(pool.clone())),
                tokens.clone(),
                Arc::new(PasswordPolicyRepository::new(pool.clone())),
            )),
            FeatureGate::new(Arc::new(FeatureFlagsRepository::new(pool.clone()))),
        ));
        let dir = std::env::temp_dir().join(format!("neutrino-live-{}", uuid::Uuid::new_v4()));
        let storage = Arc::new(StorageService::new(
            Arc::new(StorageRepository::new(pool.clone())),
            Arc::new(LocalFileStore::new(dir).expect("store")),
            permissions.clone(),
        ));
        let mut access = RelayAccess::new(permissions, storage);
        access.recheck = EVERY;
        access.write_recheck = EVERY;

        let data = (
            web::Data::new(tokens.clone()),
            web::Data::new(Arc::new(RelayState::new())),
            web::Data::new(Arc::new(super::repository::RelayRepository::new(pool.clone()))),
            web::Data::new(Arc::new(access)),
        );
        let server = HttpServer::new(move || {
            let d = data.clone();
            App::new()
                .app_data(d.0)
                .app_data(d.1)
                .app_data(d.2)
                .app_data(d.3)
                .configure(super::api::configure)
        })
        .workers(1)
        .disable_signals()
        .bind("127.0.0.1:0")
        .expect("bind");
        let addr = server.addrs()[0];
        let server = server.run();
        let handle = server.handle();
        actix_web::rt::spawn(server);
        Server {
            addr,
            pool,
            tokens,
            handle,
        }
    }

    fn token(&self, user: &str) -> String {
        self.tokens
            .generate_access_token(user, &format!("{user}@example.com"))
            .expect("token")
    }

    /// The handshake's status, and the socket if it was let in.
    async fn dial_path(&self, path: &str) -> (u16, Socket) {
        let (head, socket) = self.handshake(path, "").await;
        (head[9..12].parse().expect("status"), socket)
    }

    /// The whole answer to a handshake with `header` added, which ends in a line break.
    async fn handshake(&self, path: &str, header: &str) -> (String, Socket) {
        let mut stream = TcpStream::connect(self.addr).await.expect("connect");
        let request = format!(
            "GET /{path} HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\n\
             Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n{header}\r\n"
        );
        stream.write_all(request.as_bytes()).await.expect("request");
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.expect("response"));
        }
        (String::from_utf8(head).expect("ascii"), Socket(stream))
    }

    /// `user` on the file's relay, having said `hello`; and the server's answer.
    async fn relay(&self, user: &str, epoch: i64) -> (Socket, Value) {
        let path = format!("relay/file?token={}", self.token(user));
        let (status, mut socket) = self.dial_path(&path).await;
        assert_eq!(status, 101, "{user} on the relay");
        let answer = socket.ask(json!({"t": "hello", "since": 0, "epoch": epoch})).await;
        (socket, answer)
    }

    fn set_kind(&self, mime: &str) {
        diesel::update(files::table.find("file"))
            .set(files::mime_type.eq(mime))
            .execute(&mut self.pool.get().unwrap())
            .unwrap();
    }

    fn set_version(&self, version: i32) {
        diesel::update(files::table.find("file"))
            .set(files::content_version.eq(version))
            .execute(&mut self.pool.get().unwrap())
            .unwrap();
    }

    /// Change `user`'s role on the file, or take their access away.
    fn set_role(&self, user: &str, role: Option<&str>) {
        let mut conn = self.pool.get().expect("conn");
        let row = permissions::table.find(format!("file-{user}"));
        match role {
            Some(role) => diesel::update(row)
                .set(permissions::role.eq(role))
                .execute(&mut conn),
            None => diesel::delete(row).execute(&mut conn),
        }
        .expect("role");
    }
}

#[derive(Debug, PartialEq)]
enum Frame {
    Message(Vec<u8>),
    Closed(u16),
}

/// Just enough of a WebSocket client: masked text frames out, whole frames in.
struct Socket(TcpStream);

impl Socket {
    async fn say(&mut self, message: Value) {
        self.send_frame(message.to_string().as_bytes()).await;
    }

    async fn ask(&mut self, message: Value) -> Value {
        self.say(message).await;
        self.hear().await
    }

    async fn hear(&mut self) -> Value {
        serde_json::from_slice(&self.message().await).expect("json")
    }

    async fn send_frame(&mut self, payload: &[u8]) {
        let mut frame = vec![0x81];
        if payload.len() < 126 {
            frame.push(0x80 | payload.len() as u8);
        } else {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        frame.extend_from_slice(&[0; 4]); // a zero mask leaves the payload as it is
        frame.extend_from_slice(payload);
        self.0.write_all(&frame).await.expect("send");
    }

    async fn next(&mut self) -> Frame {
        tokio::time::timeout(Duration::from_secs(10), async {
            let opcode = self.0.read_u8().await.expect("frame") & 0x0f;
            let len = match self.0.read_u8().await.expect("length") {
                126 => self.0.read_u16().await.expect("length") as usize,
                n => n as usize,
            };
            let mut payload = vec![0; len];
            self.0.read_exact(&mut payload).await.expect("payload");
            match opcode {
                1 | 2 => Frame::Message(payload),
                8 => Frame::Closed(u16::from_be_bytes([payload[0], payload[1]])),
                other => panic!("unexpected frame {other}"),
            }
        })
        .await
        .expect("a frame in time")
    }

    async fn message(&mut self) -> Vec<u8> {
        match self.next().await {
            Frame::Message(m) => m,
            closed => panic!("{closed:?}"),
        }
    }
}

#[actix_web::test]
async fn it_takes_the_token_outside_the_address() {
    let s = Server::start().await;
    let token = s.token("owner");
    let path = "relay/file";
    let (app, _) = s.handshake(path, &format!("Authorization: Bearer {token}\r\n")).await;
    assert!(app.starts_with("HTTP/1.1 101"), "{app}");
    let offer = format!("Sec-WebSocket-Protocol: neutrino, bearer.{token}\r\n");
    let (browser, _) = s.handshake(path, &offer).await;
    assert!(browser.starts_with("HTTP/1.1 101"), "{browser}");
    let picked = browser.to_lowercase();
    assert!(picked.contains("sec-websocket-protocol: neutrino\r\n"), "{browser}");
    assert!(!picked.contains("bearer"));
    let (refused, _) = s.handshake(path, "Authorization: Bearer nonsense\r\n").await;
    assert!(refused.starts_with("HTTP/1.1 401"), "{refused}");
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn it_refuses_someone_without_access_to_the_file() {
    let s = Server::start().await;
    let (owner, stranger) = (s.token("owner"), s.token("stranger"));
    assert_eq!(s.dial_path("relay/file").await.0, 401, "no token");
    assert_eq!(s.dial_path("relay/file?token=nonsense").await.0, 401, "bad token");
    for (file, token, what) in [
        ("file", &stranger, "a stranger"),
        ("nowhere", &owner, "no such file"),
        ("binned", &owner, "a file in the trash"),
    ] {
        let (status, _) = s.dial_path(&format!("relay/{file}?token={token}")).await;
        assert_eq!(status, 404, "{what}");
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn only_owners_and_editors_write_and_everyone_else_follows() {
    let s = Server::start().await;
    s.set_role("viewer", Some("commenter"));
    let (mut commenter, _) = s.relay("viewer", 0).await;
    let (mut owner, _) = s.relay("owner", 0).await;
    let (mut editor, _) = s.relay("editor", 0).await;
    assert_eq!(commenter.ask(update("x")).await["code"], "FORBIDDEN");
    assert_eq!(owner.ask(update("a")).await["seq"], 1);
    assert_eq!(commenter.hear().await["seq"], 1);
    editor.hear().await;
    assert_eq!(editor.ask(update("b")).await["seq"], 2);
    assert_eq!(commenter.hear().await["seq"], 2);
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn unsharing_the_file_closes_the_socket() {
    let s = Server::start().await;
    let (mut socket, _) = s.relay("editor", 0).await;
    s.set_role("editor", None);
    assert_eq!(socket.next().await, Frame::Closed(1008));
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn an_editor_made_a_viewer_stops_writing() {
    let s = Server::start().await;
    let (mut socket, _) = s.relay("editor", 0).await;
    assert_eq!(socket.ask(update("a")).await["seq"], 1);
    s.set_role("editor", Some("viewer"));
    tokio::time::sleep(EVERY * 2).await;
    assert_eq!(socket.ask(update("b")).await["code"], "FORBIDDEN");
    s.handle.stop(false).await;
}

fn update(id: &str) -> Value {
    json!({"t": "update", "id": id, "data": "AAAA"})
}

#[actix_web::test]
async fn the_relay_serves_the_kinds_edited_live_and_no_others() {
    let server = Server::start().await;
    let path = format!("relay/file?token={}", server.token("editor"));
    for (mime, status) in [
        (LIST, 101),
        (DIAGRAM, 101),
        ("image/svg+xml", 101),
        (DOCX, 101),
        (DOTX, 101),
        (XLSX, 101),
        (XLTX, 101),
        (PPTX, 101),
        (POTX, 101),
        ("text/plain", 404),
    ] {
        server.set_kind(mime);
        assert_eq!(server.dial_path(&path).await.0, status, "{mime}");
    }
    server.handle.stop(false).await;
}

#[actix_web::test]
async fn a_rewritten_file_starts_a_new_epoch_and_tells_those_on_the_old_one() {
    let server = Server::start().await;
    server.set_kind(DOCX);
    server.set_version(3);
    let (mut old, _) = server.relay("owner", 3).await;
    assert_eq!(old.ask(update("a")).await, json!({"t": "ack", "id": "a", "seq": 1}));

    // A phone saves the file, and someone opens that.
    server.set_version(4);
    let (mut new, answer) = server.relay("editor", 4).await;
    assert_eq!(answer, json!({"t": "sync", "updates": [], "head": 0}));
    assert_eq!(old.hear().await, json!({"t": "epoch", "epoch": 4}));

    // Neither what the new one writes reaches the old, nor the other way round.
    assert_eq!(new.ask(update("b")).await["seq"], 1);
    let refused = old.ask(update("late")).await;
    assert_eq!((&refused["code"], &refused["id"]), (&json!("WRONG_EPOCH"), &json!("late")));
    let refused = old.ask(json!({"t": "compact", "through": 1})).await;
    assert_eq!(refused["code"], "WRONG_EPOCH");
    old.say(json!({"t": "awareness", "data": "AAAA"})).await;
    let asked = old.ask(json!({"t": "hello", "since": 1, "epoch": 3})).await;
    assert_eq!(asked, json!({"t": "epoch", "epoch": 4}));

    // Having loaded the file again it is back, on the same socket.
    let asked = old.ask(json!({"t": "hello", "since": 0, "epoch": 4})).await;
    assert_eq!((&asked["head"], &asked["updates"][0]["seq"]), (&json!(1), &json!(1)));
    old.ask(update("c")).await;
    // The first thing `new` hears: the cursor from the old epoch was not passed on.
    let heard = new.hear().await;
    assert_eq!((&heard["t"], &heard["seq"]), (&json!("update"), &json!(2)));
    server.handle.stop(false).await;
}

#[actix_web::test]
async fn a_follower_cannot_start_an_epoch_but_is_there_when_an_editor_does() {
    let server = Server::start().await;
    server.set_kind(DIAGRAM);
    server.set_version(3);
    let (mut old, _) = server.relay("owner", 3).await;
    old.ask(update("a")).await;
    server.set_version(4);

    let (mut viewer, answer) = server.relay("viewer", 4).await;
    assert_eq!(answer, json!({"t": "sync", "updates": [], "head": 0}));
    assert_eq!(old.ask(update("b")).await["seq"], 2, "the log is still the owner's");

    let (mut editor, _) = server.relay("editor", 4).await;
    assert_eq!(old.hear().await["t"], "epoch");
    editor.ask(update("c")).await;
    let heard = viewer.hear().await;
    assert_eq!((&heard["t"], &heard["seq"]), (&json!("update"), &json!(1)));

    // Nobody can name a version the file has not had.
    assert_eq!(server.relay("editor", 99).await.1["code"], "BAD_EPOCH");
    server.handle.stop(false).await;
}
