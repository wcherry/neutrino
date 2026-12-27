//! A signed-in device authorising another one (Photos for TV): the phone gets a code for the TV's
//! challenge, and only the TV, which holds the verifier, can turn it into a session.

use super::*;
use crate::auth::dto::{LoginRequest, RegisterRequest};
use crate::auth::password_policy::PasswordPolicyRepository;
use crate::auth::service::AuthService;
use crate::oauth::api::{OauthApiState, configure};
use crate::shared::DbPool;
use actix_web::{App, http::header, test, web};
use diesel::SqliteConnection;
use diesel::r2d2::{ConnectionManager, Pool};
use diesel_migrations::MigrationHarness;

const REDIRECT: &str = "neutrino://oauth/callback";
const TV: &str = "neutrino-photos-tv";
const LG: &str = "neutrino-photos-lg";
const VERIFIER: &str = "a-verifier-that-never-leaves-the-tv-0123456789";

struct Fx {
    auth: Arc<AuthService>,
    tokens: Arc<TokenService>,
    oauth: Arc<OauthService>,
    user_id: String,
    bearer: String,
}

fn fx() -> Fx {
    let manager = ConnectionManager::<SqliteConnection>::new(":memory:");
    let pool: DbPool = Pool::builder().max_size(1).build(manager).expect("pool");
    pool.get()
        .expect("conn")
        .run_pending_migrations(crate::MIGRATIONS)
        .expect("migrations");
    let tokens = Arc::new(TokenService::new_with_expiry("secret".into(), 900, 604800));
    let auth_repo = Arc::new(AuthRepository::new(pool.clone()));
    let auth = Arc::new(AuthService::new(
        auth_repo.clone(),
        tokens.clone(),
        Arc::new(PasswordPolicyRepository::new(pool.clone())),
    ));
    let user = auth
        .register(RegisterRequest {
            email: "a@example.com".into(),
            password: "Correct-Horse-9-Battery".into(),
            name: "A".into(),
            invite_token: None,
            turnstile_token: None,
        })
        .expect("register");
    let bearer = tokens
        .generate_access_token_with_admin(&user.id, "a@example.com", false)
        .expect("token");
    let oauth = Arc::new(OauthService::new(
        Arc::new(OauthRepository::new(pool)),
        auth_repo,
        tokens.clone(),
    ));
    Fx {
        auth,
        tokens,
        oauth,
        user_id: user.id,
        bearer,
    }
}

fn challenge() -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(VERIFIER.as_bytes()))
}

/// The phone's request, answered with the code from the redirect.
async fn code_for_tv(fx: &Fx) -> String {
    code_for(fx, TV).await
}

async fn code_for(fx: &Fx, client: &str) -> String {
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(fx.tokens.clone()))
            .app_data(web::Data::new(OauthApiState {
                oauth_service: fx.oauth.clone(),
            }))
            .configure(configure),
    )
    .await;
    let uri = format!(
        "/oauth/authorize?client_id={client}&redirect_uri={REDIRECT}&response_type=code\
         &code_challenge={}&code_challenge_method=S256&state=xyz",
        challenge()
    );
    let res = test::call_service(
        &app,
        test::TestRequest::get()
            .uri(&uri)
            .insert_header((header::AUTHORIZATION, format!("Bearer {}", fx.bearer)))
            .to_request(),
    )
    .await;
    assert_eq!(res.status(), 302);
    let location = res
        .headers()
        .get(header::LOCATION)
        .unwrap()
        .to_str()
        .unwrap();
    let query = location
        .strip_prefix(&format!("{REDIRECT}?code="))
        .expect("redirect");
    query.strip_suffix("&state=xyz").expect("state").to_string()
}

async fn redeem(
    fx: &Fx,
    code: &str,
    verifier: &str,
    device_name: Option<&str>,
) -> (u16, serde_json::Value) {
    redeem_as(fx, TV, code, verifier, device_name).await
}

async fn redeem_as(
    fx: &Fx,
    client: &str,
    code: &str,
    verifier: &str,
    device_name: Option<&str>,
) -> (u16, serde_json::Value) {
    let app = test::init_service(
        App::new()
            .app_data(web::Data::new(OauthApiState {
                oauth_service: fx.oauth.clone(),
            }))
            .configure(configure),
    )
    .await;
    let mut req = test::TestRequest::post().uri("/oauth/token").set_form([
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", verifier),
        ("redirect_uri", REDIRECT),
        ("client_id", client),
    ]);
    if let Some(name) = device_name {
        req = req.insert_header(("X-Device-Name", name));
    }
    let res = test::call_service(&app, req.to_request()).await;
    let status = res.status().as_u16();
    (status, test::read_body_json(res).await)
}

fn session_names(fx: &Fx) -> Vec<Option<String>> {
    fx.auth
        .list_sessions(&fx.user_id)
        .expect("sessions")
        .sessions
        .into_iter()
        .map(|s| s.device_name)
        .collect()
}

#[actix_web::test]
async fn a_signed_in_phone_gets_a_code_only_the_tv_can_redeem() {
    let fx = fx();
    let code = code_for_tv(&fx).await;
    let (status, body) = redeem(
        &fx,
        &code,
        VERIFIER,
        Some("Living Room - Neutrino Photos TV"),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let claims = fx
        .tokens
        .validate_access_token(body["access_token"].as_str().unwrap())
        .expect("claims");
    assert_eq!(claims.sub, fx.user_id);
    assert_eq!(
        session_names(&fx),
        vec![Some("Living Room - Neutrino Photos TV".to_string())]
    );

    // Single use.
    assert_eq!(redeem(&fx, &code, VERIFIER, None).await.0, 400);
}

#[actix_web::test]
async fn a_code_without_the_tvs_verifier_is_worthless() {
    let fx = fx();
    let code = code_for_tv(&fx).await;
    assert_eq!(
        redeem(&fx, &code, "someone-elses-verifier", None).await.0,
        400
    );
    assert!(session_names(&fx).is_empty());
}

#[actix_web::test]
async fn a_client_that_sends_no_name_keeps_the_old_one() {
    let fx = fx();
    let code = code_for_tv(&fx).await;
    assert_eq!(redeem(&fx, &code, VERIFIER, None).await.0, 200);
    let code = code_for_tv(&fx).await;
    assert_eq!(
        redeem(&fx, &code, VERIFIER, Some(&"x".repeat(500))).await.0,
        200
    );
    assert_eq!(
        session_names(&fx),
        vec![Some(DEFAULT_DEVICE_NAME.to_string()); 2]
    );
}

#[actix_web::test]
async fn a_refresh_keeps_the_sessions_name() {
    let fx = fx();
    let code = code_for_tv(&fx).await;
    let (_, body) = redeem(&fx, &code, VERIFIER, Some("Den TV")).await;
    fx.oauth
        .refresh_token(body["refresh_token"].as_str().unwrap())
        .expect("refresh");
    assert!(
        session_names(&fx)
            .iter()
            .all(|n| n.as_deref() == Some("Den TV"))
    );
}

#[actix_web::test]
async fn an_lg_tv_signs_in_as_its_own_client() {
    let fx = fx();
    let code = code_for(&fx, LG).await;
    let (status, body) = redeem_as(&fx, LG, &code, VERIFIER, Some("LG OLED77C4PUA")).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(session_names(&fx), vec![Some("LG OLED77C4PUA".to_string())]);
}
