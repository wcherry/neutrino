use actix_web::{web, FromRequest, HttpRequest};
use std::future::{ready, Ready};
use std::sync::Arc;

use crate::auth::access_tokens::token as pat;
use crate::shared::auth::tokens::TokenService;
use crate::shared::ApiError;

/// The account holder, signed in with a session (JWT).
///
/// **Refuses personal access tokens** (`ntp_…`). This is the extractor every handler uses, and it
/// means "full access to this account". An endpoint opts in to tokens by taking
/// `auth::access_tokens::Principal` instead and checking scope and resource
/// (`agent_docs/personal-access-tokens.md` §3).
#[allow(dead_code)]
pub struct AuthenticatedUser {
    pub user_id: String,
    pub email: String,
    pub token: String,
    pub is_admin: bool,
}

impl FromRequest for AuthenticatedUser {
    type Error = ApiError;
    type Future = Ready<Result<Self, Self::Error>>;

    fn from_request(req: &HttpRequest, _payload: &mut actix_web::dev::Payload) -> Self::Future {
        let result = extract_user(req);
        ready(result)
    }
}

/// The answer an endpoint that hasn't opted in gives a personal access token.
pub fn pat_not_allowed() -> ApiError {
    ApiError::new(
        403,
        "PAT_NOT_ALLOWED",
        "This endpoint can't be used with an access token",
    )
}

/// The token a request carries: the `Authorization: Bearer` header, or the `?token=` query
/// parameter (direct download URLs). A personal access token is refused in the query outright,
/// so one never ends up in an access log, and refused in the header here (`pat_not_allowed`).
pub fn bearer_or_query_token(req: &HttpRequest) -> Result<String, ApiError> {
    let token = if let Some(auth_header) = req.headers().get("Authorization") {
        let header_str = auth_header
            .to_str()
            .map_err(|_| ApiError::unauthorized("Invalid Authorization header"))?;
        let token = header_str
            .strip_prefix("Bearer ")
            .ok_or_else(|| ApiError::unauthorized("Authorization header must use Bearer scheme"))?
            .to_string();
        if pat::is_pat(&token) {
            return Err(pat_not_allowed());
        }
        token
    } else {
        let query = req.query_string();
        let token = query
            .split('&')
            .find_map(|pair| {
                let mut parts = pair.splitn(2, '=');
                let key = parts.next()?;
                let val = parts.next()?;
                if key == "token" {
                    Some(val.to_string())
                } else {
                    None
                }
            })
            .ok_or_else(|| ApiError::unauthorized("Missing Authorization header"))?;
        if pat::is_pat(&token) {
            return Err(ApiError::unauthorized(
                "Access tokens are accepted only in the Authorization header",
            ));
        }
        token
    };
    Ok(token)
}

fn extract_user(req: &HttpRequest) -> Result<AuthenticatedUser, ApiError> {
    let token_service = req
        .app_data::<web::Data<Arc<TokenService>>>()
        .ok_or_else(|| ApiError::internal("Token service unavailable"))?;

    let token = bearer_or_query_token(req)?;
    let claims = token_service.validate_access_token(&token)?;

    Ok(AuthenticatedUser {
        user_id: claims.sub,
        email: claims.email,
        token,
        is_admin: claims.is_admin,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::test::TestRequest;

    fn user(req: TestRequest) -> Result<AuthenticatedUser, ApiError> {
        let service = Arc::new(TokenService::new_with_expiry("secret".into(), 900, 3600));
        let req = req.app_data(web::Data::new(service)).to_http_request();
        extract_user(&req)
    }

    #[test]
    fn a_session_token_signs_in() {
        let service = TokenService::new_with_expiry("secret".into(), 900, 3600);
        let jwt = service.generate_access_token_with_admin("u1", "a@b.c", false).unwrap();
        let ok = user(TestRequest::default().insert_header(("Authorization", format!("Bearer {jwt}"))));
        assert_eq!(ok.unwrap().user_id, "u1");
    }

    #[test]
    fn a_personal_access_token_is_refused_in_the_header_and_the_query() {
        let header = user(TestRequest::default().insert_header(("Authorization", "Bearer ntp_abc_def")));
        assert_eq!(header.err().map(|e| e.code), Some("PAT_NOT_ALLOWED".to_string()));
        let query = user(TestRequest::with_uri("/x?token=ntp_abc_def"));
        assert_eq!(query.err().map(|e| e.status), Some(401));
    }
}
