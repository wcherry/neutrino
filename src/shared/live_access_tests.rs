//! The four editor sockets (#381), over real connections: who gets in, what a follower's edits
//! do, and what happens when access changes while a socket is open.

use super::*;
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::repository::AuthRepository;
use crate::auth::service::AuthService;
use crate::diagrams::collab as diagrams;
use crate::docs::collab as docs;
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
use crate::drive::permissions::repository::PermissionsRepository;
use crate::drive::storage::repository::StorageRepository;
use crate::drive::storage::store::LocalFileStore;
use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
use crate::schema::{files, permissions};
use crate::shared::DbPool;
use crate::{sheets::presence as sheets, slides::presence as slides};
use actix_web::{test::TestRequest, App, HttpServer};
use diesel::prelude::*;
use diesel::r2d2::ConnectionManager;
use diesel_migrations::MigrationHarness;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use yrs::updates::decoder::Decode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

const EVERY: Duration = Duration::from_millis(100);
const SOCKETS: [&str; 4] = ["docs", "diagrams", "sheets", "slides"];

/// `file`, owned by `owner` and shared with `editor` and `viewer`; `stranger` has nothing.
struct Server {
    addr: std::net::SocketAddr,
    pool: DbPool,
    tokens: Arc<TokenService>,
    access: Arc<FileAccess>,
    handle: actix_web::dev::ServerHandle,
    docs: Arc<docs::state::CollabState>,
    diagrams: Arc<diagrams::state::DiagramCollabState>,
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
        let access = Arc::new(FileAccess::new(permissions, storage).rechecking_every(EVERY));

        let docs_rooms =
            Arc::new(docs::state::CollabState::new().waiting(Duration::from_millis(300)));
        let diagram_rooms =
            Arc::new(diagrams::state::DiagramCollabState::new().waiting(Duration::from_millis(300)));
        let data = (
            web::Data::new(tokens.clone()),
            web::Data::new(access.clone()),
            web::Data::new(docs_rooms.clone()),
            web::Data::new(Arc::new(docs::repository::CollabRepository::new(
                pool.clone(),
            ))),
            web::Data::new(diagram_rooms.clone()),
            web::Data::new(Arc::new(
                diagrams::repository::DiagramCollabRepository::new(pool.clone()),
            )),
            web::Data::new(Arc::new(sheets::state::SheetPresenceState::new())),
            web::Data::new(Arc::new(slides::state::SlidePresenceState::new())),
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
                .app_data(d.7)
                .service(web::scope("/docs").configure(docs::api::configure))
                .configure(diagrams::api::configure)
                .configure(sheets::api::configure)
                .configure(slides::api::configure)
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
            docs: docs_rooms,
            diagrams: diagram_rooms,
        }
    }

    fn token(&self, user: &str) -> String {
        self.tokens
            .generate_access_token(user, &format!("{user}@example.com"))
            .expect("token")
    }

    /// The handshake's status, and the socket if it was let in.
    async fn dial(&self, app: &str, file: &str, query: &str) -> (u16, Socket) {
        let mut stream = TcpStream::connect(self.addr).await.expect("connect");
        let request = format!(
            "GET /{app}/{file}/ws{query} HTTP/1.1\r\nHost: test\r\nConnection: Upgrade\r\n\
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
        let mut frame = vec![0x82];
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
                2 => Frame::Message(payload),
                8 => Frame::Closed(u16::from_be_bytes([payload[0], payload[1]])),
                other => panic!("unexpected frame {other}"),
            }
        })
        .await
        .expect("a frame in time")
    }

    /// Close as a browser does: say so, and wait for the server to agree.
    async fn close(mut self) {
        let frame = [0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]; // masked, code 1000
        self.0.write_all(&frame).await.expect("close");
        let _ = tokio::time::timeout(Duration::from_secs(10), async {
            let mut rest = [0; 256];
            while self.0.read(&mut rest).await.is_ok_and(|n| n > 0) {}
        })
        .await
        .expect("the server closes too");
    }

    async fn message(&mut self) -> Vec<u8> {
        match self.next().await {
            Frame::Message(m) => m,
            closed => panic!("{closed:?}"),
        }
    }
}

/// `permissionDenied`, the first thing a follower hears.
fn read_only() -> Vec<u8> {
    let mut m = vec![2, 0, 9];
    m.extend_from_slice(b"read-only");
    m
}

/// A cursor message. Followers may send these, so one arriving proves what was sent before it on
/// the same socket has been dealt with.
fn awareness(tag: &str) -> Vec<u8> {
    [&[1, tag.len() as u8], tag.as_bytes()].concat()
}

/// An edit, as Yjs clients send it.
fn edit(text: &str) -> Vec<u8> {
    let doc = Doc::new();
    let content = doc.get_or_insert_text("content");
    let mut txn = doc.transact_mut();
    content.insert(&mut txn, 0, text);
    let mut m = vec![0, 2];
    write_var_bytes(&mut m, &txn.encode_update_v1());
    m
}

/// The text in a `SyncStep2` or update message.
fn text_in(message: &[u8]) -> String {
    let (payload, _) = crate::shared::collab_protocol::read_var_bytes(&message[2..]).expect("sync");
    let doc = Doc::new();
    let content = doc.get_or_insert_text("content");
    let mut txn = doc.transact_mut();
    txn.apply_update(Update::decode_v1(payload).expect("update"))
        .expect("apply");
    content.get_string(&txn)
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
async fn a_viewer_follows_a_document_but_cannot_change_it() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        let mut editor = s.join(app, "editor").await;
        assert_eq!(text_in(&editor.message().await), "", "{app} starts empty");
        let mut viewer = s.join(app, "viewer").await;
        assert_eq!(viewer.message().await, read_only(), "{app} says so first");
        assert_eq!(text_in(&viewer.message().await), "");

        viewer.send(&edit("vandalism")).await;
        viewer.send(&awareness("v")).await;
        assert_eq!(editor.message().await, awareness("v"), "{app}: no edit before it");

        editor.send(&edit("hello")).await;
        editor.send(&holds(1)).await;
        let mut seen = viewer.message().await;
        if seen == awareness("v") {
            seen = viewer.message().await; // Docs echoes a client's own messages to it
        }
        assert_eq!(text_in(&seen), "hello", "{app}: the viewer follows");

        let mut later = s.join(app, "owner").await;
        assert_eq!(text_in(&later.message().await), "hello", "{app}: nothing kept");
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
async fn an_editor_made_a_viewer_is_told_and_stops_writing() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        s.set_role("editor", Some("editor"));
        let mut owner = s.join(app, "owner").await;
        let mut editor = s.join(app, "editor").await;
        owner.message().await;
        editor.message().await;
        s.set_role("editor", Some("viewer"));
        assert_eq!(editor.message().await, read_only(), "{app}");
        editor.send(&edit("too late")).await;
        editor.send(&awareness("e")).await;
        assert_eq!(owner.message().await, awareness("e"), "{app}: no edit before it");
    }
    s.handle.stop(false).await;
}

/// "My copy holds this version of the file."
fn holds(version: u8) -> Vec<u8> {
    vec![3, version]
}

/// Put `text` in the room as an editor whose copy holds `version` of the file.
async fn show(socket: &mut Socket, app: &str, text: &str, version: u8) {
    socket.send(&edit(text)).await;
    socket.send(&holds(version)).await;
    if app == "docs" {
        assert_eq!(text_in(&socket.message().await), text); // Docs echoes a client's own edits
    }
}

impl Server {
    /// Something that isn't a room writes the file: a phone, a synced folder, a restored version.
    fn write_file(&self) {
        diesel::update(files::table.find("file"))
            .set(files::content_version.eq(files::content_version + 1))
            .execute(&mut self.pool.get().unwrap())
            .unwrap();
    }

    async fn everyone_left(&self) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while self.docs.open_rooms() + self.diagrams.open_rooms() > 0 {
            assert!(Instant::now() < deadline, "a room outlived its sockets");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    /// Someone opens the file, shows it to an empty room, and leaves again.
    async fn one_session(&self, app: &str, text: &str) {
        let mut editor = self.join(app, "editor").await;
        assert_eq!(text_in(&editor.message().await), "", "{app}");
        show(&mut editor, app, text, 1).await;
        editor.close().await;
        self.everyone_left().await;
    }
}

#[actix_web::test]
async fn a_live_copy_is_kept_between_sessions_only_while_the_file_is_unchanged() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        s.set_version(1);
        s.one_session(app, "unsaved").await;
        let mut again = s.join(app, "editor").await;
        assert_eq!(text_in(&again.message().await), "unsaved", "{app}");
        again.close().await;
        s.everyone_left().await;

        s.write_file();
        let mut after = s.join(app, "editor").await;
        assert_eq!(text_in(&after.message().await), "", "{app}: the file wins");
        after.close().await;
        s.everyone_left().await;
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_live_copy_nobody_vouched_for_is_not_kept() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        let mut editor = s.join(app, "editor").await;
        editor.message().await;
        editor.send(&edit("from an older web app")).await;
        editor.close().await;
        s.everyone_left().await;
        let mut after = s.join(app, "editor").await;
        assert_eq!(text_in(&after.message().await), "", "{app}");
        after.close().await;
        s.everyone_left().await;
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_file_changed_elsewhere_replaces_the_room_that_is_open_on_it() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        s.set_version(1);
        let mut old = s.join(app, "editor").await;
        old.message().await;
        show(&mut old, app, "old", 1).await;
        s.write_file();

        let mut new = s.join(app, "owner").await;
        assert_eq!(text_in(&new.message().await), "", "{app}: starts from the file");
        assert_eq!(old.message().await, [3], "{app}: asked first");
        assert_eq!(old.next().await, Frame::Closed(4409), "{app}");

        // The one that left last must not store the old copy over the new room's.
        show(&mut new, app, "new", 2).await;
        new.close().await;
        s.everyone_left().await;
        let mut again = s.join(app, "owner").await;
        assert_eq!(text_in(&again.message().await), "new", "{app}");
        again.close().await;
        s.everyone_left().await;
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn an_editors_own_save_keeps_the_room() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        s.set_version(1);
        let mut writer = s.join(app, "editor").await;
        writer.message().await;
        show(&mut writer, app, "mine", 1).await;
        s.write_file(); // the writer's autosave

        let joining = s.join(app, "owner");
        let answering = async {
            assert_eq!(writer.message().await, [3], "{app}: asked");
            writer.send(&holds(2)).await;
        };
        let (mut joined, ()) = tokio::join!(joining, answering);
        assert_eq!(text_in(&joined.message().await), "mine", "{app}");
        drop((joined, writer));
        s.everyone_left().await;
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_viewer_cannot_vouch_for_a_room() {
    let s = Server::start().await;
    for app in ["docs", "diagrams"] {
        s.set_version(1);
        let mut editor = s.join(app, "editor").await;
        editor.message().await;
        show(&mut editor, app, "old", 1).await;
        let mut viewer = s.join(app, "viewer").await;
        s.write_file();
        viewer.send(&holds(2)).await;
        let mut new = s.join(app, "owner").await;
        assert_eq!(text_in(&new.message().await), "", "{app}");
        drop((editor, viewer, new));
        s.everyone_left().await;
    }
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn giving_up_while_joining_leaves_no_one_behind() {
    let s = Server::start().await;
    let rooms = s.docs.clone();
    let store = Arc::new(docs::repository::CollabRepository::new(s.pool.clone()));
    let joining = rooms.join("file", &store, vec![3], || async {
        std::future::pending::<Result<i32, ()>>().await
    });
    assert!(tokio::time::timeout(Duration::from_millis(20), joining).await.is_err());
    s.everyone_left().await;
    s.handle.stop(false).await;
}

#[actix_web::test]
async fn a_failing_database_does_not_end_a_session_until_it_has_failed_for_a_while() {
    let s = Server::start().await;
    let req = TestRequest::get()
        .uri(&format!("/docs/file/ws?token={}", s.token("editor")))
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
