//! The headers that limit what a browser lets a page do with this server's answers, and which other
//! sites may read them. See `agent_docs/security-headers.md`.

use std::collections::HashSet;
use std::sync::Mutex;

use actix_cors::Cors;
use actix_web::body::MessageBody;
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::http::header::{
    HeaderName, HeaderValue, CONTENT_SECURITY_POLICY, CONTENT_SECURITY_POLICY_REPORT_ONLY,
    REFERRER_POLICY, STRICT_TRANSPORT_SECURITY, X_CONTENT_TYPE_OPTIONS, X_FRAME_OPTIONS,
};
use actix_web::middleware::Next;
use actix_web::{post, web, Error, HttpResponse};
use base64::Engine;
use sha2::{Digest, Sha256};

use crate::shared::ApiError;

/// Whether browsers block what [`page_policy`] doesn't allow, or only report it.
const ENFORCE_PAGE_POLICY: bool = false;

/// What already holds for every page. `page_policy` repeats it.
const FRAMING_POLICY: &str = "frame-ancestors 'self'; base-uri 'self'";

/// An API answer opened as a page of its own: a shared file, a picture. It may show itself, and run
/// nothing.
const API_POLICY: &str = "default-src 'none'; img-src 'self' data: blob:; media-src 'self' blob:; \
     object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'";

/// The policy for a page of the web app, apart from its scripts.
///
/// Scripts are what matters: with those held to the app's own files, text that finds its way into a
/// page can't become code that reads what the page decrypted. Pictures, media and requests may go
/// to any site, because people put addresses of their own into documents and slides, and "insert
/// from a URL" downloads from wherever it points.
const PAGE_POLICY: &str = "default-src 'self'; \
     style-src 'self' 'unsafe-inline'; \
     img-src * data: blob:; \
     media-src * data: blob:; \
     font-src 'self' data: blob:; \
     connect-src * data: blob:; \
     worker-src 'self' blob:; \
     frame-src 'self' blob: https://www.youtube.com https://player.vimeo.com https://www.loom.com https://challenges.cloudflare.com; \
     object-src 'self' blob:; \
     form-action 'self'; \
     base-uri 'self'; \
     frame-ancestors 'self'";

const REPORT_PATH: &str = "/api/v1/csp-report";

/// The text between the tags of every inline `<script>`.
fn inline_scripts(html: &str) -> impl Iterator<Item = &str> {
    let mut rest = html;
    std::iter::from_fn(move || loop {
        let tag = rest.find("<script")? + "<script".len();
        let open = tag + rest[tag..].find('>')?;
        let close = open + 1 + rest[open + 1..].find("</script")?;
        let (attributes, script) = (&rest[tag..open], &rest[open + 1..close]);
        rest = &rest[close..];
        if !attributes.contains(" src=") {
            return Some(script);
        }
    })
}

/// The policy for this page: its own inline scripts are named by their hashes, so no other inline
/// script runs.
fn page_policy(html: &str) -> String {
    let mut scripts = String::from("script-src 'self' 'wasm-unsafe-eval' https://challenges.cloudflare.com");
    let mut seen = HashSet::new();
    for script in inline_scripts(html) {
        let hash = base64::engine::general_purpose::STANDARD.encode(Sha256::digest(script));
        if seen.insert(hash.clone()) {
            scripts.push_str(&format!(" 'sha256-{hash}'"));
        }
    }
    format!("{scripts}; {PAGE_POLICY}; report-uri {REPORT_PATH}")
}

/// Changes whenever the policy does. A browser keeps the headers it has when told a page is
/// unchanged, so this is part of what "unchanged" means (`branding::inject`).
pub fn page_policy_version() -> String {
    format!("{ENFORCE_PAGE_POLICY}{}", page_policy(""))
}

/// Sets the policy for `html`, which is what is about to be sent.
pub fn protect_page(res: &mut HttpResponse<impl MessageBody>, html: &str) {
    let Ok(policy) = HeaderValue::from_str(&page_policy(html)) else { return };
    if ENFORCE_PAGE_POLICY {
        res.headers_mut().insert(CONTENT_SECURITY_POLICY, policy);
    } else {
        res.headers_mut().insert(CONTENT_SECURITY_POLICY_REPORT_ONLY, policy);
        res.headers_mut().insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(FRAMING_POLICY));
    }
}

/// Whether the server is reached over HTTPS, from `PUBLIC_URL`.
#[derive(Clone, Copy)]
pub struct ServedOverHttps(pub bool);

/// Adds the headers every answer carries, and refuses to serve the API as code.
pub async fn security_headers(
    req: ServiceRequest,
    next: Next<impl MessageBody + 'static>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    let api = req.path().starts_with("/api/");
    let https = req.app_data::<web::Data<ServedOverHttps>>().is_some_and(|s| s.0);

    // Somebody's uploaded file is on this origin too, and the page policy allows the origin's
    // scripts. No page has a reason to load one from the API.
    let as_code = req
        .headers()
        .get("sec-fetch-dest")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|dest| matches!(dest, "script" | "worker" | "sharedworker" | "serviceworker"));
    let mut res = if api && as_code {
        req.into_response(HttpResponse::Forbidden().finish()).map_into_right_body()
    } else {
        next.call(req).await?.map_into_left_body()
    };

    let headers = res.headers_mut();
    let mut default = |name: HeaderName, value: &'static str| {
        if !headers.contains_key(&name) {
            headers.insert(name, HeaderValue::from_static(value));
        }
    };
    default(X_CONTENT_TYPE_OPTIONS, "nosniff");
    // Other sites learn which server, never which page: some addresses are links that open a file.
    // Not `no-referrer`, which the map and YouTube refuse.
    default(REFERRER_POLICY, "strict-origin-when-cross-origin");
    default(X_FRAME_OPTIONS, "SAMEORIGIN");
    default(CONTENT_SECURITY_POLICY, if api { API_POLICY } else { FRAMING_POLICY });
    if https {
        default(STRICT_TRANSPORT_SECURITY, "max-age=15552000");
    }
    Ok(res)
}

/// Which sites' pages may read this server's answers: its own, those in `CORS_ALLOWED_ORIGINS`, and
/// apps loaded from a file (`null` or `file://`), which is what Photos for LG TVs is.
///
/// The phone and desktop apps aren't pages, so none of this applies to them. Cookies are never
/// allowed along.
pub fn cors(public_url: &str, extra: &[String]) -> Cors {
    let mut allowed: HashSet<String> = extra.iter().filter_map(|o| origin_of(o)).collect();
    allowed.extend(origin_of(public_url));
    allowed.extend(["null", "file://"].map(String::from));
    Cors::default()
        .allowed_origin_fn(move |origin, _| origin.to_str().is_ok_and(|o| allowed.contains(o)))
        .allow_any_method()
        .allow_any_header()
        .expose_any_header()
        .max_age(3600)
}

fn origin_of(url: &str) -> Option<String> {
    let url = url::Url::parse(url.trim()).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// How many different problems are logged before the rest are dropped, until a restart.
const MAX_REPORTS: usize = 200;

/// The problems already logged.
#[derive(Default)]
pub struct PolicyReports(Mutex<HashSet<String>>);

/// What a browser's report says, cut to what is safe to log: a page's address can hold a link's
/// secret, so only its first part is kept, and only the host of what was blocked.
fn summarise(report: &serde_json::Value) -> Option<String> {
    let report = report.get("csp-report")?;
    let text = |key: &str| report.get(key).and_then(|v| v.as_str()).unwrap_or("");
    let tidy = |s: &str| -> String {
        s.chars().filter(|c| c.is_ascii_alphanumeric() || "-_.:/".contains(*c)).take(80).collect()
    };
    let app = url::Url::parse(text("document-uri"))
        .ok()
        .and_then(|u| u.path_segments()?.next().map(tidy))
        .unwrap_or_default();
    let blocked = match url::Url::parse(text("blocked-uri")) {
        Ok(u) if u.host_str().is_some() => tidy(&u.origin().ascii_serialization()),
        Ok(u) => tidy(u.scheme()),
        Err(_) => tidy(text("blocked-uri")),
    };
    let rule = match text("effective-directive") {
        "" => text("violated-directive"),
        rule => rule,
    };
    Some(format!("{} blocked {blocked} on /{app}", tidy(rule)))
}

/// Receive a browser's report that a page did something its content policy doesn't allow.
///
/// Sent by browsers on their own, without signing in. Each different problem is logged once.
#[utoipa::path(
    post,
    path = "/api/v1/csp-report",
    request_body = String,
    responses((status = 204, description = "Received"), (status = 400, description = "Not a report")),
    tag = "auth"
)]
#[post("/csp-report")]
pub async fn csp_report(
    reports: web::Data<PolicyReports>,
    mut body: web::Payload,
) -> Result<HttpResponse, ApiError> {
    let bad = || ApiError::bad_request("Not a policy report");
    let mut bytes = web::BytesMut::new();
    while let Some(chunk) = futures_util::StreamExt::next(&mut body).await {
        bytes.extend_from_slice(&chunk.map_err(|_| bad())?);
        if bytes.len() > 16 * 1024 {
            return Err(bad());
        }
    }
    let report = serde_json::from_slice(&bytes).map_err(|_| bad())?;
    let summary = summarise(&report).ok_or_else(bad)?;
    let mut seen = reports.0.lock().unwrap_or_else(|e| e.into_inner());
    if seen.len() < MAX_REPORTS && seen.insert(summary.clone()) {
        tracing::warn!("content policy: {summary}");
    }
    Ok(HttpResponse::NoContent().finish())
}

#[derive(utoipa::OpenApi)]
#[openapi(paths(csp_report))]
pub struct SecurityHeadersApiDoc;

#[cfg(test)]
mod tests {
    use super::*;
    use actix_web::middleware::from_fn;
    use actix_web::{test, App};
    use serde_json::json;

    #[::core::prelude::v1::test]
    fn a_page_may_run_its_own_inline_scripts_and_no_others() {
        let html = r#"<head><script id="a">one()</script><script src="/x.js" async=""></script><script>two()</script><script>two()</script></head>"#;
        assert_eq!(inline_scripts(html).collect::<Vec<_>>(), ["one()", "two()", "two()"]);
        let policy = page_policy(html);
        let scripts = policy.split(';').next().unwrap();
        assert_eq!(scripts.matches("'sha256-").count(), 2, "{scripts}");
        // printf 'one()' | openssl dgst -sha256 -binary | base64
        assert!(scripts.contains("'sha256-HR7iaask9daLMRRskMI++QeJtjWDOjyPA6lGzYGzKW4='"), "{scripts}");
        for loose in ["unsafe-inline", "'unsafe-eval'", " * ", "data:", "blob:"] {
            assert!(!scripts.contains(loose), "{loose}");
        }
        assert_ne!(page_policy_version(), "");
    }

    #[::core::prelude::v1::test]
    fn a_report_is_logged_without_the_link_it_happened_on() {
        let report = |doc: &str, blocked: &str| {
            summarise(&json!({"csp-report": {"document-uri": doc, "blocked-uri": blocked, "effective-directive": "script-src-elem"}})).unwrap()
        };
        assert_eq!(
            report("https://n.example/share/secret?token=secret", "https://evil.example/a.js?secret"),
            "script-src-elem blocked https://evil.example on /share"
        );
        assert_eq!(report("https://n.example/", "inline"), "script-src-elem blocked inline on /");
        assert_eq!(report("https://n.example/a\nb", "eval\n\u{1b}[31m"), "script-src-elem blocked eval31m on /ab");
        assert_eq!(summarise(&json!({"other": 1})), None);
    }

    async fn page() -> HttpResponse {
        let mut res = HttpResponse::Ok().body("");
        protect_page(&mut res, "");
        res
    }

    #[actix_web::test]
    async fn every_answer_carries_the_headers() {
        let app = test::init_service(
            App::new()
                .app_data(web::Data::new(ServedOverHttps(true)))
                .app_data(web::Data::new(PolicyReports::default()))
                .wrap(from_fn(security_headers))
                .wrap(cors("https://n.example/", &["https://other.example".into(), "junk".into()]))
                .service(web::scope("/api/v1").service(csp_report).route("/file", web::get().to(|| async { "x" })))
                .route("/", web::get().to(page)),
        )
        .await;
        let get = |path: &str, header: (&'static str, &'static str)| {
            test::call_service(&app, test::TestRequest::get().uri(path).insert_header(header).to_request())
        };
        let of = |res: &ServiceResponse<_>, name: &str| {
            res.headers().get(name).map(|v| v.to_str().unwrap().to_string())
        };

        let res = get("/", ("accept", "*/*")).await;
        assert_eq!(of(&res, "content-security-policy").as_deref(), Some(FRAMING_POLICY));
        assert!(of(&res, "content-security-policy-report-only").unwrap().starts_with("script-src 'self'"));
        for (name, value) in [
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "strict-origin-when-cross-origin"),
            ("x-frame-options", "SAMEORIGIN"),
            ("strict-transport-security", "max-age=15552000"),
        ] {
            assert_eq!(of(&res, name).as_deref(), Some(value), "{name}");
        }

        let res = get("/api/v1/file", ("sec-fetch-dest", "image")).await;
        assert_eq!(of(&res, "content-security-policy").as_deref(), Some(API_POLICY));
        assert_eq!(get("/api/v1/file", ("sec-fetch-dest", "script")).await.status(), 403);
        assert_eq!(get("/api/v1/none", ("accept", "*/*")).await.status(), 404);

        for (origin, allowed) in [
            ("https://n.example", true),
            ("https://other.example", true),
            ("null", true),
            ("file://", true),
            ("https://evil.example", false),
            ("https://n.example.evil.example", false),
        ] {
            let res = get("/api/v1/file", ("origin", origin)).await;
            assert_eq!(res.status(), 200);
            assert_eq!(of(&res, "access-control-allow-origin").as_deref(), allowed.then_some(origin));
            assert_eq!(of(&res, "access-control-allow-credentials"), None);
        }
    }

    #[actix_web::test]
    async fn reports_are_bounded() {
        let app = test::init_service(
            App::new().app_data(web::Data::new(PolicyReports::default())).service(csp_report),
        )
        .await;
        let post = |body: String| {
            test::call_service(&app, test::TestRequest::post().uri("/csp-report").set_payload(body).to_request())
        };
        assert_eq!(post(json!({"csp-report": {"document-uri": "https://n.example/"}}).to_string()).await.status(), 204);
        assert_eq!(post("nonsense".into()).await.status(), 400);
        assert_eq!(post("x".repeat(20_000)).await.status(), 400);
    }
}
