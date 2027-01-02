//! What a personal access token may do: a list of `{ permission, resources }`, deny by default.
//! Design: `agent_docs/personal-access-tokens.md` §2.

use std::collections::HashSet;
use std::fmt;

use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use utoipa::ToSchema;

/// A grantable permission. Anything not listed here (auth, sharing, keys, admin, PATs themselves)
/// can never be granted to a token.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Permission {
    CalendarRead,
    CalendarWrite,
    /// Deleting events and reminders, for apps connected to the account (`crate::connector`). A
    /// personal access token can't hold it: its `calendar:write` deletes too.
    CalendarDelete,
    TasksRead,
    TasksWrite,
    /// As `CalendarDelete`, for tasks.
    TasksDelete,
    DriveList,
    DriveRead,
    DriveWrite,
}

impl Permission {
    pub fn as_str(self) -> &'static str {
        match self {
            Permission::CalendarRead => "calendar:read",
            Permission::CalendarWrite => "calendar:write",
            Permission::CalendarDelete => "calendar:delete",
            Permission::TasksRead => "tasks:read",
            Permission::TasksWrite => "tasks:write",
            Permission::TasksDelete => "tasks:delete",
            Permission::DriveList => "drive:list",
            Permission::DriveRead => "drive:read",
            Permission::DriveWrite => "drive:write",
        }
    }

    /// Parses a permission name. `notes:read` and `notes:write` are the Notes UI's names for the
    /// Drive scopes (a note is a Drive file) and come back as those.
    pub fn parse(s: &str) -> Option<Permission> {
        Some(match s {
            "calendar:read" => Permission::CalendarRead,
            "calendar:write" => Permission::CalendarWrite,
            "calendar:delete" => Permission::CalendarDelete,
            "tasks:read" => Permission::TasksRead,
            "tasks:write" => Permission::TasksWrite,
            "tasks:delete" => Permission::TasksDelete,
            "drive:list" => Permission::DriveList,
            "drive:read" | "notes:read" => Permission::DriveRead,
            "drive:write" | "notes:write" => Permission::DriveWrite,
            _ => return None,
        })
    }

    pub fn is_drive(self) -> bool {
        matches!(self, Permission::DriveList | Permission::DriveRead | Permission::DriveWrite)
    }

    /// Only for an app connected to the account, never for a personal access token.
    pub fn for_connections_only(self) -> bool {
        matches!(self, Permission::CalendarDelete | Permission::TasksDelete)
    }

    /// Content the server can't read: the token needs an agent key to be any use.
    pub fn needs_agent_key(self) -> bool {
        matches!(self, Permission::DriveRead | Permission::DriveWrite)
    }

    /// Whether a scope holding `self` grants `wanted`. Only `drive:read` grants more than
    /// itself (`drive:list`): reading a file needs finding it. Write never implies read.
    pub fn grants(self, wanted: Permission) -> bool {
        self == wanted || (self == Permission::DriveRead && wanted == Permission::DriveList)
    }
}

impl fmt::Display for Permission {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl Serialize for Permission {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Permission {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Permission::parse(&s).ok_or_else(|| D::Error::custom(format!("unknown permission `{s}`")))
    }
}

/// `"*"` (the whole area) or a list of ids.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resources {
    All,
    Ids(Vec<String>),
}

impl Serialize for Resources {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        match self {
            Resources::All => s.serialize_str("*"),
            Resources::Ids(ids) => ids.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for Resources {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Star(String),
            Ids(Vec<String>),
        }
        match Raw::deserialize(d)? {
            Raw::Star(s) if s == "*" => Ok(Resources::All),
            Raw::Star(s) => Err(D::Error::custom(format!(
                "resources must be \"*\" or a list of ids, not `{s}`"
            ))),
            Raw::Ids(ids) => Ok(Resources::Ids(ids)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Scope {
    /// `calendar:read`, `calendar:write`, `tasks:read`, `tasks:write`, `drive:list`,
    /// `drive:read`, `drive:write`; `notes:read` and `notes:write` are accepted for the Drive two.
    /// Only a connected app's may be `calendar:delete` or `tasks:delete`.
    #[schema(value_type = String, example = "calendar:read")]
    pub permission: Permission,
    /// `"*"` or a list of calendar, task list or folder ids. Drive scopes name folders.
    #[schema(value_type = Object, example = json!(["calendar-id"]))]
    pub resources: Resources,
}

/// A token's scopes, as checked on every request.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScopeSet(pub Vec<Scope>);

impl ScopeSet {
    pub fn from_json(json: &str) -> Result<ScopeSet, serde_json::Error> {
        serde_json::from_str::<Vec<Scope>>(json).map(ScopeSet)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(&self.0).expect("scopes serialize")
    }

    /// Whether any scope grants `wanted`, for some resource.
    pub fn has(&self, wanted: Permission) -> bool {
        self.0.iter().any(|s| s.permission.grants(wanted))
    }

    /// The ids `wanted` reaches, or `None` when it reaches everything (`*`). An empty set when
    /// it reaches nothing.
    pub fn ids(&self, wanted: Permission) -> Option<HashSet<String>> {
        let mut ids = HashSet::new();
        for scope in self.0.iter().filter(|s| s.permission.grants(wanted)) {
            match &scope.resources {
                Resources::All => return None,
                Resources::Ids(list) => ids.extend(list.iter().cloned()),
            }
        }
        Some(ids)
    }

    /// Whether `wanted` reaches the resource `id` directly (calendars and task lists; Drive
    /// checks go through folder ancestry, `drive_roots`).
    pub fn allows(&self, wanted: Permission, id: &str) -> bool {
        match self.ids(wanted) {
            None => true,
            Some(ids) => ids.contains(id),
        }
    }

    /// Whether `wanted` reaches the whole area (`*`), needed for what belongs to no calendar or
    /// list: standalone reminders, tasks in no list.
    pub fn allows_all(&self, wanted: Permission) -> bool {
        self.ids(wanted).is_none()
    }

    /// The folders whose subtrees `wanted` reaches. Drive scopes never hold `*`.
    pub fn drive_roots(&self, wanted: Permission) -> Vec<String> {
        let mut roots: Vec<String> = self.ids(wanted).unwrap_or_default().into_iter().collect();
        roots.sort();
        roots
    }

    pub fn needs_agent_key(&self) -> bool {
        self.0.iter().any(|s| s.permission.needs_agent_key())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn set(json: &str) -> ScopeSet {
        ScopeSet::from_json(json).unwrap()
    }

    #[test]
    fn star_and_lists_round_trip() {
        let s = set(r#"[{"permission":"calendar:read","resources":"*"},{"permission":"tasks:write","resources":["l1"]}]"#);
        assert_eq!(s.0[0].resources, Resources::All);
        assert_eq!(s.0[1].resources, Resources::Ids(vec!["l1".into()]));
        assert_eq!(ScopeSet::from_json(&s.to_json()).unwrap(), s);
    }

    #[test]
    fn unknown_permissions_and_resources_are_refused() {
        assert!(ScopeSet::from_json(r#"[{"permission":"admin","resources":"*"}]"#).is_err());
        assert!(ScopeSet::from_json(r#"[{"permission":"calendar:read","resources":"all"}]"#).is_err());
    }

    #[test]
    fn notes_scopes_are_drive_scopes() {
        let s = set(r#"[{"permission":"notes:read","resources":["f"]}]"#);
        assert_eq!(s.0[0].permission, Permission::DriveRead);
        assert!(s.to_json().contains("drive:read"));
    }

    #[test]
    fn write_does_not_imply_read_but_drive_read_implies_list() {
        let s = set(r#"[{"permission":"calendar:write","resources":"*"},{"permission":"drive:read","resources":["f"]}]"#);
        assert!(!s.has(Permission::CalendarRead));
        assert!(s.has(Permission::DriveList));
        assert!(!s.has(Permission::DriveWrite));
        assert_eq!(s.drive_roots(Permission::DriveList), vec!["f".to_string()]);
    }

    #[test]
    fn ids_are_the_union_and_star_wins() {
        let s = set(r#"[{"permission":"calendar:read","resources":["a"]},{"permission":"calendar:read","resources":["b"]}]"#);
        assert!(s.allows(Permission::CalendarRead, "a"));
        assert!(s.allows(Permission::CalendarRead, "b"));
        assert!(!s.allows(Permission::CalendarRead, "c"));
        assert!(!s.allows_all(Permission::CalendarRead));
        assert!(!s.allows(Permission::TasksRead, "a"));
        assert_eq!(s.ids(Permission::TasksRead), Some(HashSet::new()));

        let all = set(r#"[{"permission":"calendar:read","resources":["a"]},{"permission":"calendar:read","resources":"*"}]"#);
        assert!(all.allows_all(Permission::CalendarRead));
        assert!(all.allows(Permission::CalendarRead, "zzz"));
    }
}
