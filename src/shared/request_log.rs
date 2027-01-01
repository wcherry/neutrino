//! The request log, with nothing in it that would let a reader in (#386).
//!
//! actix's own format logs whole addresses. Those can hold an access token, a password reset or
//! invitation code, or what someone searched for, so queries are left out, here and in the referrer.

use actix_web::dev::ServiceRequest;
use actix_web::http::header::REFERER;
use actix_web::middleware::Logger;

/// `Logger::default()`, without queries.
pub fn logger() -> Logger {
    Logger::new(r#"%a "%{request}xi" %s %b "%{referrer}xi" "%{User-Agent}i" %T"#)
        .custom_request_replace("request", request_line)
        .custom_request_replace("referrer", referrer)
}

fn request_line(req: &ServiceRequest) -> String {
    format!("{} {} {:?}", req.method(), req.path(), req.version())
}

fn referrer(req: &ServiceRequest) -> String {
    let value = req.headers().get(REFERER).and_then(|v| v.to_str().ok()).unwrap_or("-");
    value.split(['?', '#']).next().unwrap_or("-").to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::test::TestRequest;

    #[test]
    fn queries_are_left_out() {
        let req = TestRequest::get()
            .uri("/api/v1/files/f1/ws?token=secret")
            .insert_header((REFERER, "https://n.example/reset-password?token=secret"))
            .to_srv_request();
        assert_eq!(request_line(&req), "GET /api/v1/files/f1/ws HTTP/1.1");
        assert_eq!(referrer(&req), "https://n.example/reset-password");
        assert_eq!(referrer(&TestRequest::get().to_srv_request()), "-");
    }
}
