//! How a WebSocket handshake signs in without its token appearing in a URL (#386).
//!
//! - Phone and desktop apps send `Authorization: Bearer <jwt>`, as on any other request.
//! - Browsers can't set headers on a WebSocket, but can offer subprotocols, which travel in one:
//!   `new WebSocket(url, ['neutrino', 'bearer.<jwt>'])`. The server picks `neutrino`.
//! - `?token=<jwt>` still works, for apps that haven't been updated. Remove it when they have.

use actix_web::http::header::{HeaderValue, AUTHORIZATION, SEC_WEBSOCKET_PROTOCOL};
use actix_web::{web, HttpRequest, HttpResponse};
use actix_ws::{MessageStream, Session};

const PROTOCOL: &str = "neutrino";

fn offered(req: &HttpRequest) -> impl Iterator<Item = &str> {
    req.headers()
        .get_all(SEC_WEBSOCKET_PROTOCOL)
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
}

/// The access token a handshake carries. Not yet checked.
pub fn token(req: &HttpRequest) -> Option<&str> {
    let header = req.headers().get(AUTHORIZATION).and_then(|v| v.to_str().ok()?.strip_prefix("Bearer "));
    header
        .or_else(|| offered(req).find_map(|p| p.strip_prefix("bearer.")))
        .or_else(|| req.query_string().split('&').find_map(|kv| kv.strip_prefix("token=")))
}

/// Accept the handshake. A browser gives up on the socket unless one of the subprotocols it
/// offered is picked, so this is the way to do it for every socket.
pub fn accept(
    req: &HttpRequest,
    stream: web::Payload,
) -> Result<(HttpResponse, Session, MessageStream), actix_web::Error> {
    let (mut response, session, messages) = actix_ws::handle(req, stream)?;
    if offered(req).any(|p| p == PROTOCOL) {
        response
            .headers_mut()
            .insert(SEC_WEBSOCKET_PROTOCOL, HeaderValue::from_static(PROTOCOL));
    }
    Ok((response, session, messages))
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::test::TestRequest;

    #[test]
    fn a_header_wins_over_the_address() {
        let of = |req: TestRequest| token(&req.to_http_request()).map(str::to_string);
        let request = || TestRequest::with_uri("/ws?token=url");
        assert_eq!(of(request()).as_deref(), Some("url"));
        assert_eq!(of(request().insert_header(("Authorization", "Bearer head"))).as_deref(), Some("head"));
        let browser = request().insert_header(("Sec-WebSocket-Protocol", "neutrino, bearer.a.b-c_d"));
        assert_eq!(of(browser).as_deref(), Some("a.b-c_d"));
        assert_eq!(of(TestRequest::with_uri("/ws?xtoken=no")), None);
    }
}
