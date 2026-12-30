pub mod admin_extractor;
pub mod ai;
pub mod api_error;
pub mod auth;
pub mod collab_protocol;
pub mod content_version;
pub mod double_option;
pub mod drive_client;
pub mod drive_events;
pub mod errors;
pub mod file_events;
pub mod helper;
pub mod live_access;
pub mod live_room;
pub mod logger;
pub mod mail;
pub mod pagination;
pub mod presence_room;
pub mod request_log;
pub mod security_headers;

pub use ai::{AiClient, AiCredentials};
pub use api_error::ApiError;
pub use content_version::{ContentVersionCheck, ContentVersionQuery};
pub use double_option::double_option;
pub use helper::get_env_or_secret;
pub use logger::init_logging;

use diesel::prelude::*;
use diesel::r2d2::{ConnectionManager, Pool};

pub use auth::extractor::AuthenticatedUser;

pub type DbPool = Pool<ConnectionManager<SqliteConnection>>;

pub use admin_extractor::AdminUser;
pub use auth::fetch_auth_profile;
pub use auth::tokens::TokenService;
pub use pagination::*;
