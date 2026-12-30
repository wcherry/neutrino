//! Two-way calendar sync: changes made in Neutrino go back to the provider, and the provider's
//! come in, without either undoing the other. The design is in
//! `agent_docs/two-way-calendar-sync.md`.
//!
//! `engine` decides what to do and knows no provider. A provider is a [`Remote`].

pub mod caldav;
pub mod engine;
pub mod fields;
pub mod google;
pub mod links;
pub mod outlook;
mod recurrence;
mod windows_zones;
#[cfg(test)]
mod caldav_tests;
#[cfg(test)]
mod fake_google;
#[cfg(test)]
mod outlook_tests;
#[cfg(test)]
mod tests;

use crate::shared::ApiError;
use chrono::NaiveDateTime;
use fields::Fields;

/// An event as the provider has it.
#[derive(Debug, Clone)]
pub struct RemoteEvent {
    pub id: String,
    /// What it was created with, when that was here and the provider says.
    pub key: Option<String>,
    /// For a changed occurrence: its series' id, and when it was to start.
    pub series: Option<(String, NaiveDateTime)>,
    pub fields: Fields,
    /// This account may not change it.
    pub read_only: bool,
    /// When it was last changed.
    pub updated: Option<NaiveDateTime>,
    /// Where it is, for a provider that has to be asked for it by that.
    pub href: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Change {
    Event(RemoteEvent),
    /// One occurrence was deleted. Providers say no more about it than this.
    Cancelled { id: String, series: String, original: NaiveDateTime },
    Gone(String),
}

pub struct Pull {
    pub changes: Vec<Change>,
    /// Where the next pull carries on from.
    pub cursor: Option<String>,
    /// Set when `changes` is everything there is between these times, so that an event that
    /// should be there and isn't has been deleted.
    pub everything_in: Option<(NaiveDateTime, NaiveDateTime)>,
    /// Set when a series in `changes` comes with all of its changed and deleted occurrences, so
    /// that one that isn't there is an ordinary occurrence again.
    pub whole_series: bool,
}

/// An event just read from the provider, to be changed.
pub struct Found {
    pub event: RemoteEvent,
    /// The version that was read.
    pub etag: Option<String>,
    /// The provider's own form of it.
    pub raw: String,
}

#[derive(Debug)]
pub enum WriteError {
    /// It was changed there since it was read.
    Changed,
    /// The provider won't have it, and asking again won't help.
    Refused { forbidden: bool, reason: String },
    /// It might work another time.
    Failed(ApiError),
}

impl From<ApiError> for WriteError {
    fn from(e: ApiError) -> Self {
        WriteError::Failed(e)
    }
}

/// A calendar account at a provider.
pub trait Remote {
    /// The provider's name, as people know it.
    const NAME: &'static str;

    /// What changed since `cursor`, or everything.
    async fn pull(&self, cursor: Option<&str>) -> Result<Pull, ApiError>;

    /// The event as it is now; `None` if it is gone.
    async fn get(&self, id: &str) -> Result<Option<Found>, ApiError>;

    /// The occurrence of `series` that was to start at `original`, changed, deleted or neither.
    async fn occurrence(&self, series: &str, original: NaiveDateTime) -> Result<Option<Found>, ApiError>;

    /// Makes an event. Asked twice with one `key`, makes one event.
    async fn create(&self, key: &str, event: &Fields) -> Result<RemoteEvent, WriteError>;

    /// Changes what differs between `from` and `to`, and nothing else: the event may hold things
    /// that Neutrino doesn't show.
    async fn update(&self, found: &Found, from: &Fields, to: &Fields) -> Result<RemoteEvent, WriteError>;

    async fn delete(&self, found: &Found) -> Result<(), WriteError>;
}
