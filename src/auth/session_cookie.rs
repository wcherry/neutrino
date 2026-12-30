//! The web app's refresh token, kept in a cookie that scripts can't read.
//!
//! The browser asks for it with `X-Session-Cookie: 1`. Then the token is sent as a cookie and left
//! out of the answer, so code running in a page has at most a fifteen-minute access token to take.
//! The phone and desktop apps don't ask, and get it in the answer as before.
//!
//! The header is also what makes the cookie count when it comes back: another site's page can't
//! send it, on top of `SameSite=Strict` never sending the cookie from there at all.

use actix_web::cookie::{time::Duration, Cookie, SameSite};
use actix_web::http::header::ORIGIN;
use actix_web::HttpRequest;

const NAME: &str = "neutrino_session";
const PATH: &str = "/api/v1/auth";
pub const HEADER: &str = "x-session-cookie";

/// Whether this browser wants its refresh token in a cookie.
pub fn wanted(req: &HttpRequest) -> bool {
    req.headers().get(HEADER).is_some_and(|v| v == "1")
}

/// The refresh token the browser holds, if it asked for this arrangement.
pub fn read(req: &HttpRequest) -> Option<String> {
    if !wanted(req) {
        return None;
    }
    req.cookie(NAME).map(|c| c.value().to_string()).filter(|v| !v.is_empty())
}

/// A cookie scripts can't read, sent back only to `path` and only by this site's own pages.
pub fn private(
    req: &HttpRequest,
    name: &'static str,
    path: String,
    value: String,
    life: Duration,
) -> Cookie<'static> {
    // The page's own address says whether it came over HTTPS, whatever a proxy in between does.
    let origin = req.headers().get(ORIGIN).and_then(|v| v.to_str().ok());
    let https = origin.map_or(req.connection_info().scheme() == "https", |o| o.starts_with("https://"));
    Cookie::build(name, value)
        .path(path)
        .http_only(true)
        .same_site(SameSite::Strict)
        .secure(https)
        .max_age(life)
        .finish()
}

pub fn set(req: &HttpRequest, token: &str, secs: i64) -> Cookie<'static> {
    private(req, NAME, PATH.into(), token.to_string(), Duration::seconds(secs))
}

pub fn clear(req: &HttpRequest) -> Cookie<'static> {
    private(req, NAME, PATH.into(), String::new(), Duration::ZERO)
}

#[cfg(test)]
#[path = "session_cookie_tests.rs"]
mod tests;
