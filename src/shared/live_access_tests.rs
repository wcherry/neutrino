//! The live-editing sockets (#381), over real connections: who gets in, what a follower's edits
//! do, and what happens when access changes while a socket is open.

use super::*;
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::repository::AuthRepository;
use crate::auth::service::AuthService;
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
use crate::drive::permissions::repository::PermissionsRepository;
use crate::drive::storage::repository::StorageRepository;
use crate::drive::storage::store::LocalFileStore;
use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
use crate::relay;
use crate::schema::{files, permissions};
use crate::shared::DbPool;
use crate::{sheets::presence as sheets, slides::presence as slides};
use actix_web::{test::TestRequest, App, HttpServer};
use diesel::prelude::*;
use diesel::r2d2::ConnectionManager;
use diesel_migrations::MigrationHarness;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const EVERY: Duration = Duration::from_millis(100);
const SOCKETS: [&str; 2] = ["sheets", "slides"];

/// `file`, owned by `owner` and shared with `editor` and `viewer`; `stranger` has nothing.
struct Server {
    addr: std::net::SocketAddr,
    pool: DbPool,
    tokens: Arc<TokenService>,
    access: Arc<FileAccess>,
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
                        files::mime_type.eq("application/octet-stream"),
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
        let relay_access = relay::state::RelayAccess::new(permissions.clone(), storage.clone());
        let access = Arc::new(FileAccess::new(permissions, storage).rechecking_every(EVERY));

        let data = (
            web::Data::new(tokens.clone()),
            web::Data::new(access.clone()),
            web::Data::new(Arc::new(sheets::state::SheetPresenceState::new())),
            web::Data::new(Arc::new(slides::state::SlidePresenceState::new())),
            web::Data::new(Arc::new(relay::state::RelayState::new())),
            web::Data::new(Arc::new(relay::repository::RelayRepository::new(
                pool.clone(),
            ))),
            web::Data::new(Arc::new(relay_access)),
        );
        let server = HttpServer::new(move || {
            let d = data.clone();
            App::new()
                .app_data(d.0)
                .app_data(d.1)
                .app_data(d.2)
                .app_data(d.3)
                .app_data(d.4)
                .app_data(d.5)
                .app_data(d.6)
                .configure(sheets::api::configure)
                .configure(slides::api::configure)
                .configure(relay::api::configure)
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
            access,
            handle,
        }
    }

    fn token(&self, user: &str) -> String {
        self.tokens
            .generate_access_token(user, &format!("{user}@example.com"))
            .expect("token")
    }

    /// The handshake's status, and the socket if it was let in.
    async fn dial(&self, app: &str, file: &str, query: &str) -> (u16, Socket) {
        self.dial_path(&format!("{app}/{file}/ws{query}")).await
    }

    async fn dial_path(&self, path: &str) -> (u16, Socket) {
        let mut stream = TcpStream::connect(self.addr).await.expect("connect");
        let request = format!(
            "GET /{path} HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\n\
             Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n\
             Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
        );
        stream.write_all(request.as_bytes()).await.expect("request");
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.expect("response"));
        }
        let head = String::from_utf8(head).expect("ascii");
        (head[9..12].parse().expect("status"), Socket(stream))
    }

    async fn join(&self, app: &str, user: &str) -> Socket {
        let query = format!("?token={}", self.token(user));
        let (status, socket) = self.dial(app, "file", &query).await;
        assert_eq!(status, 101, "{user} on {app}");
        socket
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

/// Just enough of a WebSocket client: masked binary frames out, whole frames in.
struct Socket(TcpStream);

impl Socket {
    async fn send(&mut self, payload: &[u8]) {
        self.send_frame(0x82, payload).await;
    }

    async fn say(&mut self, message: Value) {
        self.send_frame(0x81, message.to_string().as_bytes()).await;
    }

    async fn ask(&mut self, message: Value) -> Value {
        self.say(message).await;
        self.hear().await
    }

    async fn hear(&mut self) -> Value {
        serde_json::from_slice(&self.message().await).expect("json")
    }

    async fn send_frame(&mut self, opcode: u8, payload: &[u8]) {
        let mut frame = vec![opcode];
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

/// A cursor message. Followers may send these, so one arriving proves what was sent before it on
/// the same socket has been dealt with.
fn awareness(tag: &str) -> Vec<u8> {
    [&[1, tag.len() as u8], tag.as_bytes()].concat()
}

#[test]
fn only_owners_and_editors_write() {
    assert_eq!(access_for_role("owner"), Access::Write);
    assert_eq!(access_for_role("editor"), Access::Write);
    assert_eq!(access_for_role("commenter"), Access::Read);
    assert_eq!(access_for_role("viewer"), Access::Read);
}

#[actix_web::test]
async fn every_socket_refuses_someone_without_access_to_the_file() {
    let s = Server::start().await;
    let (owner, stranger) = (s.token("owner"), s.token("stranger"));
    for app in SOCKETS {
        assert_eq!(s.dial(app, "file", "").await.0, 401, "{app}, no token");
        assert_eq!(s.dial(app, "file", "?token=nonsense").await.0, 401, "{app}, bad token");
        for (file, token, what) in [
            ("file", &stranger, "a stranger"),
            ("nowhere", &owner, "no such file"),
            ("binned", &owner, "a file in the trash"),
        ] {
            let (status, _) = s.dial(app, file, &format!("?token={token}")).await;
            assert_eq!(status, 404, "{app}, {what}");
        }
        for user in ["owner", "editor", "viewer"] {
            s.join(app, user).await;
        }
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_viewers_cell_and_slide_changes_go_nowhere() {
    let s = Server::start().await;
    for app in ["sheets", "slides"] {
        let mut editor = s.join(app, "editor").await;
        let mut viewer = s.join(app, "viewer").await;
        if app == "sheets" {
            assert_eq!(editor.message().await, [0, 1, 0]);
            assert_eq!(viewer.message().await, [0, 1, 0]);
        }
        viewer.send(&[2, b'x']).await;
        viewer.send(&awareness("v")).await;
        assert_eq!(editor.message().await, awareness("v"), "{app}: no change before it");
        assert_eq!(viewer.message().await, awareness("v"));
        editor.send(&[2, b'y']).await;
        assert_eq!(viewer.message().await, [2, b'y'], "{app}: the viewer follows");
    }
    s.handle.stop(false).await;
}

/// People editing together learn of each other's saves (#413). A follower can't claim one: an
/// editor who believed it would save over a version they never saw.
#[actix_web::test]
async fn only_someone_who_can_write_may_say_they_saved() {
    let s = Server::start().await;
    for app in SOCKETS {
        let mut editor = s.join(app, "editor").await;
        if app != "slides" {
            editor.message().await; // the room as it is
        }
        let mut viewer = s.join(app, "viewer").await;
        viewer.send(&[4, 5, 6]).await;
        viewer.send(&[4, 5]).await; // cut short
        viewer.send(&awareness("v")).await;
        assert_eq!(editor.message().await, awareness("v"), "{app}: no claim before it");

        editor.send(&[4, 5, 6]).await;
        let saved = loop {
            let m = viewer.message().await;
            if m[0] == 4 {
                break m;
            }
        };
        assert_eq!(saved, [4, 5, 6], "{app}: an editor's save is passed on");
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn unsharing_the_file_closes_every_open_socket() {
    let s = Server::start().await;
    let mut open = Vec::new();
    for app in SOCKETS {
        open.push((app, s.join(app, "editor").await));
    }
    s.set_role("editor", None);
    for (app, socket) in &mut open {
        let code = loop {
            if let Frame::Closed(code) = socket.next().await {
                break code;
            }
        };
        assert_eq!(code, 1008, "{app}");
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_failing_database_does_not_end_a_session_until_it_has_failed_for_a_while() {
    let s = Server::start().await;
    let req = TestRequest::get()
        .uri(&format!("/sheets/file/ws?token={}", s.token("editor")))
        .to_http_request();
    let mut live = LiveAccess::open(&req, "file", &s.tokens, &s.access)
        .await
        .unwrap_or_else(|r| panic!("{}", r.status()));
    diesel::sql_query("ALTER TABLE permissions RENAME TO gone")
        .execute(&mut s.pool.get().unwrap())
        .unwrap();

    assert!(live.recheck().await.is_ok());
    assert!(live.may_write().await.unwrap());
    let refused = LiveAccess::open(&req, "file", &s.tokens, &s.access).await;
    assert_eq!(refused.err().expect("nobody new").status(), 503);

    if let Some(long_ago) = Instant::now().checked_sub(GRACE) {
        live.checked_at = long_ago;
        let reason = live.recheck().await.unwrap_err();
        assert!(matches!(reason.code, CloseCode::Error));
    }
    s.handle.stop(false).await;
}

fn update(id: &str) -> Value {
    json!({"t": "update", "id": id, "data": "AAAA"})
}

#[actix_web::test]
async fn the_relay_serves_documents_and_diagrams_and_nothing_else_new() {
    let server = Server::start().await;
    let path = format!("relay/file?token={}", server.token("editor"));
    use crate::drive::storage::native_types::{DIAGRAM, DOCX, DOTX, LIST, PPTX, XLSX};
    for (mime, status) in [
        (LIST, 101),
        (DIAGRAM, 101),
        ("image/svg+xml", 101),
        (DOCX, 101),
        (DOTX, 101),
        (XLSX, 404),
        (PPTX, 404),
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
    server.set_kind(crate::drive::storage::native_types::DOCX);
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
    server.set_kind(crate::drive::storage::native_types::DIAGRAM);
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
