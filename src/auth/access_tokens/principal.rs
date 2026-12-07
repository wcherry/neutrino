//! Who is calling: the account holder, or a personal access token acting for them.
//!
//! `AuthenticatedUser` refuses tokens (`shared::auth::extractor`), so an endpoint is closed to
//! them until its handler takes a `Principal` instead, declares its permission in
//! `routes::PAT_ROUTES`, and checks the resource. A user principal passes every check.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use actix_web::{web, FromRequest, HttpMessage, HttpRequest};

use super::scopes::{Permission, ScopeSet};
use super::service::AccessTokensService;
use super::token;
use crate::auth::signup_guard::client_ip::ClientIpSource;
use crate::shared::auth::extractor::bearer_or_query_token;
use crate::shared::{ApiError, AuthenticatedUser};

/// A verified token, as one request sees it.
#[derive(Debug, Clone)]
pub struct TokenPrincipal {
    pub token_id: String,
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub scopes: ScopeSet,
    pub agent_public_key: Option<String>,
    pub(crate) audit: Option<AuditSlot>,
}

impl TokenPrincipal {
    /// The recipient subject this token's file keys are sealed to.
    pub fn key_subject(&self) -> String {
        key_subject(&self.token_id)
    }
}

/// `pat:{id}`: the `file_key_refs.user_id` a token's sealed file keys are stored under, as a
/// folder link's are under `guest:{id}`.
pub fn key_subject(token_id: &str) -> String {
    format!("pat:{token_id}")
}

pub enum Principal {
    User(AuthenticatedUser),
    Token(TokenPrincipal),
}

impl Principal {
    /// The account acted on.
    pub fn user_id(&self) -> &str {
        match self {
            Principal::User(u) => &u.user_id,
            Principal::Token(t) => &t.user_id,
        }
    }

    pub fn token(&self) -> Option<&TokenPrincipal> {
        match self {
            Principal::User(_) => None,
            Principal::Token(t) => Some(t),
        }
    }

    /// The identity the services act as: the user, or the token's owner. Only call this after
    /// the scope and resource checks, since a token's owner can do far more than the token can.
    pub fn acting_user(&self) -> AuthenticatedUser {
        match self {
            Principal::User(u) => AuthenticatedUser {
                user_id: u.user_id.clone(),
                email: u.email.clone(),
                token: u.token.clone(),
                is_admin: u.is_admin,
            },
            Principal::Token(t) => AuthenticatedUser {
                user_id: t.user_id.clone(),
                email: t.email.clone(),
                token: String::new(),
                // A token never carries admin rights, whoever its owner is.
                is_admin: false,
            },
        }
    }

    /// The coarse check: whether the caller holds `wanted` for anything at all. `403` when not.
    pub fn require(&self, wanted: Permission) -> Result<(), ApiError> {
        match self {
            Principal::User(_) => Ok(()),
            Principal::Token(t) if t.scopes.has(wanted) => Ok(()),
            Principal::Token(_) => Err(ApiError::new(
                403,
                "PAT_SCOPE",
                format!("This access token does not have the {wanted} permission"),
            )),
        }
    }

    /// Whether `wanted` reaches the calendar or task list `id`. Records the resource for the
    /// audit log either way.
    pub fn allows(&self, wanted: Permission, resource_type: &str, id: &str) -> bool {
        match self {
            Principal::User(_) => true,
            Principal::Token(t) => {
                if let Some(slot) = &t.audit {
                    slot.resource(resource_type, id);
                }
                t.scopes.allows(wanted, id)
            }
        }
    }

    /// `allows`, as a `404` when it doesn't: what a token can't reach reads as absent, as
    /// another account's does.
    pub fn ensure(&self, wanted: Permission, resource_type: &str, id: &str) -> Result<(), ApiError> {
        if self.allows(wanted, resource_type, id) {
            Ok(())
        } else {
            Err(ApiError::not_found("Not found"))
        }
    }

    /// Whether `wanted` reaches everything in its area: what belongs to no calendar or list.
    pub fn allows_all(&self, wanted: Permission) -> bool {
        match self {
            Principal::User(_) => true,
            Principal::Token(t) => t.scopes.allows_all(wanted),
        }
    }

    /// The ids `wanted` reaches; `None` for everything.
    pub fn ids(&self, wanted: Permission) -> Option<HashSet<String>> {
        match self {
            Principal::User(_) => None,
            Principal::Token(t) => t.scopes.ids(wanted),
        }
    }

    /// Records what a handler touched, for the audit log, when the caller is a token.
    pub fn record(&self, resource_type: &str, id: &str) {
        if let Principal::Token(TokenPrincipal { audit: Some(slot), .. }) = self {
            slot.resource(resource_type, id);
        }
    }
}

impl FromRequest for Principal {
    type Error = ApiError;
    type Future = Pin<Box<dyn Future<Output = Result<Self, Self::Error>>>>;

    fn from_request(req: &HttpRequest, payload: &mut actix_web::dev::Payload) -> Self::Future {
        let header = req
            .headers()
            .get("Authorization")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .map(str::to_string);
        match header {
            Some(bearer) if token::is_pat(&bearer) => {
                let result = authenticate_token(req, &bearer);
                Box::pin(async move { result.map(Principal::Token) })
            }
            _ => {
                // Query-string tokens are JWT-only: `bearer_or_query_token` refuses a PAT there.
                if let Err(e) = bearer_or_query_token(req) {
                    return Box::pin(async move { Err(e) });
                }
                let user = AuthenticatedUser::from_request(req, payload);
                Box::pin(async move { user.await.map(Principal::User) })
            }
        }
    }
}

fn authenticate_token(req: &HttpRequest, bearer: &str) -> Result<TokenPrincipal, ApiError> {
    let service = req
        .app_data::<web::Data<Arc<AccessTokensService>>>()
        .ok_or_else(|| ApiError::internal("Access tokens unavailable"))?;
    let ip = req
        .app_data::<web::Data<ClientIpSource>>()
        .map(|source| source.client_ip(req))
        .or_else(|| req.peer_addr().map(|a| a.ip().to_string()))
        .unwrap_or_default();
    let mut principal = service.authenticate(bearer, &ip)?;
    let slot = req.extensions().get::<AuditSlot>().cloned();
    if let Some(slot) = &slot {
        slot.actor(&principal.user_id, &principal.token_id, &ip);
    }
    principal.audit = slot;
    Ok(principal)
}

/// What the audit middleware learns about a request while it runs: the token (from the
/// extractor) and the resource (from the handler's checks).
#[derive(Debug, Clone, Default)]
pub struct AuditSlot(Arc<Mutex<AuditInfo>>);

#[derive(Debug, Clone, Default)]
pub struct AuditInfo {
    pub user_id: Option<String>,
    pub token_id: Option<String>,
    pub ip: Option<String>,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
}

impl AuditSlot {
    pub fn actor(&self, user_id: &str, token_id: &str, ip: &str) {
        let mut info = self.0.lock().unwrap();
        info.user_id = Some(user_id.to_string());
        info.token_id = Some(token_id.to_string());
        info.ip = Some(ip.to_string()).filter(|s| !s.is_empty());
    }

    /// The first resource a handler names is the one recorded: the target, not what it then
    /// filters through.
    pub fn resource(&self, resource_type: &str, id: &str) {
        let mut info = self.0.lock().unwrap();
        if info.resource_id.is_none() {
            info.resource_type = Some(resource_type.to_string());
            info.resource_id = Some(id.to_string());
        }
    }

    pub fn take(&self) -> AuditInfo {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}
