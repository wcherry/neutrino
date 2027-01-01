use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(60);
/// Past this many callers the counts of a finished minute are cleared out.
const TIDY_AT: usize = 10_000;

/// How often something may happen in a minute, for each key.
pub struct Limit {
    most: u32,
    counts: Mutex<HashMap<String, (Instant, u32)>>,
}

impl Limit {
    pub fn new(most: u32) -> Limit {
        Limit { most, counts: Mutex::default() }
    }

    pub fn allow(&self, key: &str, now: Instant) -> bool {
        let mut counts = self.counts.lock().unwrap_or_else(|e| e.into_inner());
        if counts.len() >= TIDY_AT {
            counts.retain(|_, (since, _)| now.duration_since(*since) < WINDOW);
        }
        let (since, count) = counts.entry(key.to_string()).or_insert((now, 0));
        if now.duration_since(*since) >= WINDOW {
            (*since, *count) = (now, 0);
        }
        *count += 1;
        *count <= self.most
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_key_has_its_own_minute() {
        let limit = Limit::new(2);
        let now = Instant::now();
        assert!(limit.allow("a", now) && limit.allow("a", now) && !limit.allow("a", now));
        assert!(limit.allow("b", now));
        assert!(limit.allow("a", now + WINDOW));
    }
}
