use super::*;
use actix_web::test::TestRequest;

#[test]
fn the_cookie_counts_only_with_the_header() {
    let req = |header: bool| {
        let req = TestRequest::default().cookie(Cookie::new(NAME, "token"));
        if header { req.insert_header((HEADER, "1")) } else { req }.to_http_request()
    };
    assert_eq!(read(&req(true)).as_deref(), Some("token"));
    assert_eq!(read(&req(false)), None);
    assert_eq!(read(&TestRequest::default().insert_header((HEADER, "1")).to_http_request()), None);
}

#[test]
fn scripts_and_other_sites_never_get_it() {
    let sent = |origin: &str| {
        let req = TestRequest::default().insert_header((ORIGIN, origin)).to_http_request();
        set(&req, "token", 60).to_string()
    };
    assert_eq!(
        sent("https://n.example"),
        "neutrino_session=token; HttpOnly; SameSite=Strict; Secure; Path=/api/v1/auth; Max-Age=60"
    );
    // A server at home without HTTPS: a `Secure` cookie would be dropped, and everyone signed out.
    assert!(!sent("http://192.168.1.5:8080").contains("Secure"));
    let req = TestRequest::default().to_http_request();
    assert!(clear(&req).to_string().contains("Max-Age=0"));
}
