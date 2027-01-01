pub mod ai;
pub mod diagrams;
pub mod private_library;

pub fn configure(cfg: &mut actix_web::web::ServiceConfig) {
    ai::api::configure(cfg);
    private_library::api::configure(cfg);
    diagrams::api::configure(cfg);
}
