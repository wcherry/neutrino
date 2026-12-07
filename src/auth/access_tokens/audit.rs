//! The audit log for personal access tokens: one `audit_events` row per request a token makes,
//! with the route, the resource the handler named, and the status it answered.

use std::sync::Arc;

use actix_web::body::MessageBody;
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::middleware::Next;
use actix_web::{web, Error, HttpMessage};
use chrono::Utc;

use super::principal::AuditSlot;
use super::service::{AccessTokensService, AuditEvent};
use super::token;

/// How long rows are kept, unless `AUDIT_RETENTION_DAYS` says otherwise.
pub const DEFAULT_RETENTION_DAYS: i64 = 90;

/// Wraps `/api/v1`. Requests that don't carry a token pass straight through.
pub async fn record_token_requests(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    let carries_token = req
        .headers()
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(token::is_pat);
    if !carries_token {
        return next.call(req).await;
    }
    let slot = AuditSlot::default();
    req.extensions_mut().insert(slot.clone());
    let service = req.app_data::<web::Data<Arc<AccessTokensService>>>().cloned();
    let method = req.method().to_string();

    let res = next.call(req).await?;

    let info = slot.take();
    if let (Some(service), Some(user_id), Some(token_id)) = (service, info.user_id, info.token_id) {
        let route = res
            .request()
            .match_pattern()
            .unwrap_or_else(|| res.request().path().to_string());
        let event = AuditEvent {
            user_id,
            actor_type: "pat",
            actor_id: token_id,
            action: format!("{method} {route}"),
            resource_type: info.resource_type,
            resource_id: info.resource_id,
            status: res.status().as_u16() as i32,
            ip: info.ip,
        };
        let service = service.into_inner();
        let _ = web::block(move || service.record_audit(event)).await;
    }
    Ok(res)
}

/// Purges rows past the retention window once a day.
pub async fn run_retention(service: Arc<AccessTokensService>) {
    let days = std::env::var("AUDIT_RETENTION_DAYS")
        .ok()
        .and_then(|v| v.trim().parse::<i64>().ok())
        .filter(|d| *d > 0)
        .unwrap_or(DEFAULT_RETENTION_DAYS);
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(24 * 60 * 60));
    loop {
        tick.tick().await;
        let cutoff = (Utc::now() - chrono::Duration::days(days)).naive_utc();
        let service = service.clone();
        match web::block(move || service.purge_audit(cutoff)).await {
            Ok(Ok(n)) if n > 0 => tracing::info!("Purged {n} audit events older than {days} days"),
            Ok(Err(e)) => tracing::warn!("Audit purge failed: {:?}", e),
            _ => {}
        }
    }
}
