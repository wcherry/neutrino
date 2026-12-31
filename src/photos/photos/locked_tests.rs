//! A locked photo is in no listing, and comes back to all of them when unlocked.

use super::locked::UnlockToken;
use super::repository::{PhotoOrder, PhotosRepository};
use super::service::PhotosService;
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::{repository::AuthRepository, service::AuthService};
use crate::drive::encryption::repository::EncryptionRepository;
use crate::drive::feature_flags::{gate::FeatureGate, repository::FeatureFlagsRepository};
use crate::drive::filesystem::{repository::FilesystemRepository, service::FilesystemService};
use crate::drive::permissions::{repository::PermissionsRepository, service::PermissionsService};
use crate::drive::storage::{
    dto::ListFilesResponse, repository::StorageRepository, service::StorageService,
    store::LocalFileStore,
};
use crate::drive::tags::repository::TagsRepository;
use crate::drive::workspace::{repository::WorkspaceRepository, service::WorkspaceService};
use crate::photos::albums::{repository::AlbumsRepository, service::AlbumsService};
use crate::photos::faces::repository::FacesRepository;
use crate::photos::persons::{repository::PersonsRepository, service::PersonsService};
use crate::photos::suggestions::repository::SuggestionsRepository;
use crate::shared::auth::AuthenticatedUser;
use crate::shared::drive_client::DriveClient;
use crate::shared::{DbPool, TokenService};
use diesel::connection::SimpleConnection;
use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel_migrations::MigrationHarness;
use std::sync::Arc;

const PIN: &str = "2468";

struct World {
    pool: DbPool,
    user: AuthenticatedUser,
    photos: PhotosService,
    albums: AlbumsService,
    persons: PersonsService,
    storage: Arc<StorageService>,
    filesystem: FilesystemService,
}

impl World {
    /// `u1` has two photos taken on this day two years ago, `open` and `secret`, in the folder
    /// `trip`. Each is starred, tagged, in the album and has one face of Ada; `secret` has the
    /// cover face, and Ben's only one. `clip` is the video of the Live Photo `secret`.
    fn new() -> World {
        let pool: DbPool = Pool::builder()
            .max_size(1)
            .build(ConnectionManager::<SqliteConnection>::new(":memory:"))
            .expect("pool");
        pool.get().unwrap().run_pending_migrations(crate::MIGRATIONS).expect("migrations");
        pool.get().unwrap().batch_execute(SEED).expect("seed");

        let permissions = Arc::new(PermissionsService::new(
            Arc::new(PermissionsRepository::new(pool.clone())),
            Arc::new(WorkspaceService::new(Arc::new(WorkspaceRepository::new(pool.clone())))),
            Arc::new(EncryptionRepository::new(pool.clone())),
            Arc::new(AuthService::new(
                Arc::new(AuthRepository::new(pool.clone())),
                Arc::new(TokenService::new("test-secret".into())),
                Arc::new(PasswordPolicyRepository::new(pool.clone())),
            )),
            FeatureGate::new(Arc::new(FeatureFlagsRepository::new(pool.clone()))),
        ));
        let dir = std::env::temp_dir().join(format!("neutrino-locked-{}", uuid::Uuid::new_v4()));
        let store = Arc::new(LocalFileStore::new(dir).expect("store"));
        let storage = Arc::new(StorageService::new(
            Arc::new(StorageRepository::new(pool.clone())),
            store.clone(),
            permissions.clone(),
        ));
        let fs_repo = Arc::new(FilesystemRepository::new(pool.clone()));
        let photos_repo = Arc::new(PhotosRepository::new(pool.clone()));
        World {
            user: AuthenticatedUser {
                user_id: "u1".into(),
                email: "u1@example.com".into(),
                token: String::new(),
                is_admin: false,
            },
            photos: PhotosService::new(
                photos_repo.clone(),
                Arc::new(DriveClient::new(storage.clone(), permissions.clone(), fs_repo.clone())),
                "http://127.0.0.1:1".into(),
                String::new(),
            ),
            albums: AlbumsService::new(Arc::new(AlbumsRepository::new(pool.clone())), photos_repo),
            persons: PersonsService::new(
                Arc::new(PersonsRepository::new(pool.clone())),
                Arc::new(SuggestionsRepository::new(pool.clone())),
            ),
            filesystem: FilesystemService::new(fs_repo, store, permissions),
            storage,
            pool,
        }
    }

    fn sql(&self, sql: &str) {
        self.pool.get().unwrap().batch_execute(sql).expect(sql);
    }

    fn lock_secret(&self) -> UnlockToken {
        self.photos.setup_locked_folder(&self.user, PIN, None).expect("set PIN");
        self.photos.lock_photo(&self.user, "secret").expect("lock");
        self.open()
    }

    fn open(&self) -> UnlockToken {
        UnlockToken(Some(self.photos.unlock_locked_folder(&self.user, PIN).expect("unlock").unlock_token))
    }

    fn files(&self, query: &str) -> ListFilesResponse {
        let query: actix_web::web::Query<std::collections::HashMap<String, String>> =
            actix_web::web::Query::from_query(query).unwrap();
        let file_type = query.get("type").map(|t| serde_json::from_value(t.as_str().into()).unwrap());
        let mut value = serde_json::to_value(&*query).unwrap();
        value["limit"] = 50.into();
        value["offset"] = 0.into();
        self.storage
            .list_files("u1", &serde_json::from_value(value).unwrap(), file_type)
            .expect("list files")
    }

    /// Every listing, by name, with the ids in it (of photos or of their files).
    async fn listings(&self) -> Vec<(&'static str, Vec<String>)> {
        let photo = |r: super::dto::ListPhotosResponse| {
            assert_eq!(r.total, r.photos.len());
            r.photos.into_iter().map(|p| p.id).collect::<Vec<_>>()
        };
        let file = |files: Vec<crate::drive::storage::model::FileRecord>| {
            files.into_iter().map(|f| f.id).collect::<Vec<_>>()
        };
        let (p, u) = (&self.photos, &self.user);
        let timeline = p.list_photos(u, false, false, PhotoOrder::Created, None).await.unwrap();
        assert!(timeline.photos.iter().all(|p| p.folder_id.as_deref() == Some("trip")));
        let folder = |query: &str| {
            let query = actix_web::web::Query::from_query(query).unwrap();
            self.filesystem.get_folder_contents("u1", Some("trip"), &query).unwrap().files
        };
        let fs = FilesystemRepository::new(self.pool.clone());
        let page = super::repository::PhotoPage { limit: 10, offset: 0 };
        let ada = vec!["ada".to_string()];
        let year = p.get_year_in_review(u, Some(taken_year())).await.unwrap();
        let mut all = vec![
            ("timeline", photo(p.list_photos(u, false, false, PhotoOrder::Created, None).await.unwrap())),
            ("a page", photo(p.list_photos(u, true, true, PhotoOrder::Capture, Some(page)).await.unwrap())),
            ("with a person", photo(p.list_photos_by_person_filter(u, &ada, &[]).await.unwrap())),
            ("without a person", photo(p.list_photos_by_person_filter(u, &[], &["cy".into()]).await.unwrap())),
            ("by file", photo(p.list_photos_by_file_ids(u, &["f-open".into(), "f-secret".into()]).await.unwrap())),
            ("album", self.albums.photo_ids_in_album(u, "album").unwrap()),
            ("person", photo(p.list_photos_by_ids(u, &self.persons.get_photo_ids_for_person("ada", "u1").unwrap()).await.unwrap())),
            ("map", p.get_photo_map(u, None, 10).await.unwrap().items.into_iter().map(|i| i.id).collect()),
            ("memories", p.get_memories(u).await.unwrap().memories.into_iter().flat_map(|y| y.photos).map(|i| i.id).collect()),
            ("year in review", year.photos.into_iter().map(|i| i.id).collect()),
            ("free up space", p.get_backed_up_photos(u).await.unwrap().photos.into_iter().map(|i| i.id).collect()),
            ("faces", FacesRepository::new(self.pool.clone()).list_faces_by_user("u1").unwrap().into_iter().map(|f| f.photo_id).collect()),
            ("suggestions", SuggestionsRepository::new(self.pool.clone()).list_pending_for_user("u1").unwrap().into_iter().map(|s| s.face_id).collect()),
            ("Drive folder", folder("").into_iter().map(|f| f.id).collect()),
            ("Drive folder, photos", folder("type=photo").into_iter().map(|f| f.id).collect()),
            ("Drive recent", file(fs.list_recent_files("u1", 10, None).unwrap())),
            ("Drive starred", file(fs.list_starred_files("u1").unwrap())),
            ("Drive tag", file(TagsRepository::new(self.pool.clone()).get_files_for_tag("tag").unwrap())),
            ("Drive photos", self.files("type=photo").files.into_iter().map(|f| f.id).collect()),
            ("Drive by type", self.files("mimeType=image/jpeg").files.into_iter().map(|f| f.id).collect()),
            ("Drive newest", self.files("").files.into_iter().map(|f| f.id).collect()),
            ("Drive, last changed", self.files("orderBy=updatedAt&direction=desc").files.into_iter().map(|f| f.id).collect()),
        ];
        // Not all of them promise an order.
        all.iter_mut().for_each(|(_, ids)| ids.sort());
        all
    }
}

fn taken_year() -> i32 {
    use chrono::Datelike;
    // 29 February has no "two years ago"; four always works.
    chrono::Utc::now().year() - 4
}

const SEED: &str = "
    INSERT INTO users (id, email, name, password_hash, created_at, role, totp_enabled)
        VALUES ('u1', 'u1@example.com', 'U', 'x', '2026-01-01 00:00:00', 'user', 0),
               ('u2', 'u2@example.com', 'V', 'x', '2026-01-01 00:00:00', 'user', 0);
    INSERT INTO folders (id, user_id, name) VALUES ('trip', 'u1', 'trip');
    INSERT INTO files (id, user_id, name, size_bytes, mime_type, storage_path, folder_id, is_starred, cover_thumbnail_mime_type)
        VALUES ('f-open', 'u1', 'open.jpg', 1, 'image/jpeg', 'a', 'trip', 1, 'image/jpeg'),
               ('f-secret', 'u1', 'secret.jpg', 1, 'image/jpeg', 'b', 'trip', 1, 'image/jpeg'),
               ('f-secret-clip', 'u1', 'secret.mov', 1, 'video/quicktime', 'c', 'trip', 1, NULL);
    INSERT INTO permissions (id, resource_type, resource_id, user_id, role, granted_by, user_email, user_name)
        SELECT 'p-' || id, 'file', id, 'u1', 'owner', 'u1', 'u1@example.com', 'U' FROM files;
    INSERT INTO photos (id, user_id, file_id, is_starred, is_archived, capture_date, metadata, created_at, updated_at)
        VALUES ('open', 'u1', 'f-open', 1, 0, strftime('%Y-%m-%d 12:00:00', 'now', '-4 years'),
                '{\"latitude\":1,\"longitude\":1}', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
               ('secret', 'u1', 'f-secret', 1, 0, strftime('%Y-%m-%d 12:00:00', 'now', '-4 years'),
                '{\"latitude\":1,\"longitude\":1,\"device\":{\"liveVideoFileID\":\"f-secret-clip\"}}', '2026-01-01 00:00:00', '2026-01-01 00:00:00');
    INSERT INTO albums (id, user_id, title) VALUES ('album', 'u1', 'Trip');
    INSERT INTO album_photos (album_id, photo_id, added_at) VALUES ('album', 'open', '2026-01-01 00:00:00'), ('album', 'secret', '2026-01-02 00:00:00');
    INSERT INTO persons (id, user_id, name, cover_face_id, cover_thumbnail, face_count)
        VALUES ('ada', 'u1', 'Ada', 'ada-secret', 'SECRET', 2), ('ben', 'u1', 'Ben', 'ben-secret', 'SECRET', 1);
    INSERT INTO faces (id, photo_id, bounding_box, thumbnail, person_id)
        VALUES ('ada-open', 'open', '{}', 'OPEN', 'ada'), ('ada-secret', 'secret', '{}', 'SECRET', 'ada'),
               ('ben-secret', 'secret', '{}', 'SECRET', 'ben'),
               ('new-open', 'open', '{}', 'OPEN', NULL), ('new-secret', 'secret', '{}', 'SECRET', NULL);
    INSERT INTO face_suggestions (id, face_id, person_id, confidence)
        VALUES ('s1', 'new-open', 'ada', 0.5), ('s2', 'new-secret', 'ada', 0.5);
    INSERT INTO tags (id, user_id, name) VALUES ('tag', 'u1', 'tag');
    INSERT INTO file_tags (file_id, tag_id) SELECT id, 'tag' FROM files;
";

#[actix_web::test]
async fn a_locked_photo_is_in_no_listing_and_unlocking_brings_it_back_to_all() {
    let w = World::new();
    let before = w.listings().await;
    for (name, ids) in &before {
        assert!(ids.iter().any(|id| id.contains("secret")), "{name} should start with it: {ids:?}");
        assert!(ids.iter().any(|id| id.contains("open")), "{name}: {ids:?}");
    }

    let unlock = w.lock_secret();
    for (name, ids) in w.listings().await {
        assert!(!ids.iter().any(|id| id.contains("secret")), "{name} shows it: {ids:?}");
        assert!(ids.iter().any(|id| id.contains("open")), "{name} lost the other: {ids:?}");
    }

    w.photos.unlock_photo(&w.user, "secret", &unlock).expect("unlock");
    assert_eq!(w.listings().await, before);
}

#[actix_web::test]
async fn memories_and_the_map_name_a_thumbnail_that_exists() {
    let w = World::new();
    let memories = w.photos.get_memories(&w.user).await.unwrap().memories;
    let map = w.photos.get_photo_map(&w.user, None, 10).await.unwrap().items;
    let urls = [memories[0].photos[1].thumbnail_url.clone(), map[1].thumbnail_url.clone()];
    for url in urls {
        assert!(url.as_deref().is_some_and(|u| u.starts_with("/api/v1/drive/files/f-open/thumbnail?v=")), "{url:?}");
    }
}

#[actix_web::test]
async fn trash_listings_leave_it_out_too() {
    let w = World::new();
    w.lock_secret();
    w.sql("UPDATE photos SET deleted_at = '2026-12-01 00:00:00'; UPDATE files SET deleted_at = '2026-12-01 00:00:00'");
    let ids: Vec<_> = w.photos.list_trash(&w.user).await.unwrap().photos.into_iter().map(|p| p.id).collect();
    assert_eq!(ids, ["open"]);
    let files = FilesystemRepository::new(w.pool.clone()).list_trashed_files("u1").unwrap();
    assert_eq!(files.iter().map(|f| f.id.as_str()).collect::<Vec<_>>(), ["f-open"]);
}

#[actix_web::test]
async fn album_and_people_covers_are_never_cut_from_it() {
    let w = World::new();
    w.lock_secret();
    let album = w.albums.get_album(&w.user, "album").unwrap();
    assert_eq!((album.photo_count, album.cover_photo_id.as_deref()), (1, Some("open")));

    let people = w.persons.list_persons("u1").unwrap();
    // Ben is only on the locked photo.
    assert_eq!((people.total, people.persons.len()), (1, 1));
    let ada = &people.persons[0];
    assert_eq!((ada.id.as_str(), ada.face_count), ("ada", 1));
    assert_eq!(ada.cover_thumbnail.as_deref(), Some("OPEN"));
    assert_eq!(ada.faces.len(), 1);
    assert_eq!(w.persons.get_person_for_user("ben", "u1").err().unwrap().status, 404);
    assert!(w.persons.get_relationships("u1").unwrap().relationships.is_empty());
}

#[actix_web::test]
async fn only_an_unlock_token_shows_the_folder_or_a_photo_in_it() {
    let w = World::new();
    let unlock = w.lock_secret();
    let ids = |r: super::dto::ListPhotosResponse| r.photos.into_iter().map(|p| p.id).collect::<Vec<_>>();
    assert_eq!(ids(w.photos.list_locked(&w.user, &unlock).await.unwrap()), ["secret"]);
    assert!(w.photos.get_photo(&w.user, "secret", &unlock).await.is_ok());

    let other = AuthenticatedUser {
        user_id: "u2".into(),
        email: "u2@example.com".into(),
        token: String::new(),
        is_admin: false,
    };
    w.photos.setup_locked_folder(&other, PIN, None).unwrap();
    let theirs = UnlockToken(Some(w.photos.unlock_locked_folder(&other, PIN).unwrap().unlock_token));
    for bad in [UnlockToken(None), UnlockToken(Some("guess".into())), theirs] {
        assert_eq!(w.photos.list_locked(&w.user, &bad).await.err().unwrap().status, 403);
        assert_eq!(w.photos.get_photo(&w.user, "secret", &bad).await.err().unwrap().status, 404);
        assert_eq!(w.photos.get_photo_edits(&w.user, "secret", &bad).err().unwrap().status, 404);
        assert_eq!(w.photos.unlock_photo(&w.user, "secret", &bad).err().unwrap().status, 403);
    }
    assert!(w.photos.get_photo(&w.user, "open", &UnlockToken(None)).await.is_ok());
}

#[actix_web::test]
async fn the_pin_comes_first_takes_the_old_one_to_change_and_cannot_be_guessed_at_speed() {
    let w = World::new();
    assert_eq!(w.photos.lock_photo(&w.user, "secret").err().unwrap().status, 409);

    let unlock = w.lock_secret();
    assert_eq!(w.photos.setup_locked_folder(&w.user, "1111", None).err().unwrap().code, "CURRENT_PIN_REQUIRED");
    assert_eq!(w.photos.setup_locked_folder(&w.user, "1111", Some("0")).err().unwrap().status, 403);
    w.photos.setup_locked_folder(&w.user, "1111", Some(PIN)).unwrap();
    // Whoever had it open has to give the new one.
    assert_eq!(w.photos.list_locked(&w.user, &unlock).await.err().unwrap().status, 403);

    let mut last = 0;
    for _ in 0..7 {
        last = w.photos.unlock_locked_folder(&w.user, "0").err().unwrap().status;
    }
    assert_eq!(last, 429);
}

#[test]
fn a_pin_set_before_they_were_salted_still_opens_the_folder() {
    let w = World::new();
    w.sql(&format!(
        "INSERT INTO locked_folder_settings (user_id, is_enabled, pin_hash, created_at, updated_at)
         VALUES ('u1', 1, '{}', '2026-01-01 00:00:00', '2026-01-01 00:00:00')",
        "8a4b1e8f1a1e0b1d"
    ));
    assert_eq!(w.photos.unlock_locked_folder(&w.user, PIN).err().unwrap().status, 403);
    use sha2::{Digest, Sha256};
    w.sql(&format!("UPDATE locked_folder_settings SET pin_hash = '{:x}'", Sha256::digest(PIN)));
    assert!(w.photos.unlock_locked_folder(&w.user, PIN).is_ok());
}

/// A phone re-sealing file keys walks the whole drive this way. A photo it missed could never be
/// opened again.
#[test]
fn the_walk_that_reseals_every_key_still_sees_it() {
    let w = World::new();
    w.lock_secret();
    let walk = w.files("orderBy=createdAt&direction=asc");
    assert_eq!((walk.total, walk.files.len()), (3, 3));
}

#[test]
fn a_folder_names_what_it_left_out_so_a_synced_copy_is_not_taken_for_deleted() {
    let w = World::new();
    w.lock_secret();
    let query = actix_web::web::Query::from_query("limit=1").unwrap();
    let mut ids = w.filesystem.get_folder_contents("u1", Some("trip"), &query).unwrap().locked_file_ids;
    ids.sort();
    assert_eq!(ids, ["f-secret", "f-secret-clip"]);
}

/// Someone a file is shared with can register it as their own photo. Locking that hides it from
/// them, not from its owner.
#[test]
fn locking_someone_elses_file_does_not_hide_it_from_them() {
    let w = World::new();
    w.sql("INSERT INTO photos (id, user_id, file_id, is_starred, is_archived, is_locked, created_at, updated_at)
           VALUES ('theirs', 'u2', 'f-open', 0, 0, 1, '2026-01-01 00:00:00', '2026-01-01 00:00:00')");
    assert_eq!(w.files("type=photo").total, 2);
}
