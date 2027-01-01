//! Slowing down guesses at a password or a two-factor code.
//!
//! Everything that checks one asks here first. After a few wrong tries the next has to wait: 30
//! seconds, then twice as long each time, up to 15 minutes. Tries made while waiting are refused
//! unchecked and don't count, so the wait always ends. A run is forgotten an hour after its last
//! wrong try, and on restart.
//!
//! Three things are counted:
//! - **an account from one address**: the usual case, somebody guessing or somebody forgetful;
//! - **one address, over all accounts**: a list of leaked passwords tried on everyone;
//! - **one account, from all addresses**: guesses spread over many machines. This one could keep the
//!   owner out, so it isn't asked of an address the account has a session from.
//!
//! Unknown emails are counted as real ones are, so a refusal says nothing about who has an account.
//! An administrator can also have an account locked for good (`password_policy`, off by default);
//! that is separate and stays as it was.

use crate::shared::ApiError;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const FREE_PER_ACCOUNT_AND_ADDRESS: u32 = 5;
const FREE_PER_ADDRESS: u32 = 50;
const FREE_PER_ACCOUNT: u32 = 50;
const FIRST_WAIT: Duration = Duration::from_secs(30);
const LONGEST_WAIT: Duration = Duration::from_secs(15 * 60);
const FORGET_AFTER: Duration = Duration::from_secs(60 * 60);
/// How many runs are kept before the oldest are dropped.
const MAX_TRACKED: usize = 100_000;

#[derive(Clone, Copy)]
struct Run {
    count: u32,
    last: Instant,
}

impl Run {
    /// How much longer the next try has to wait.
    fn wait(&self, free: u32, now: Instant) -> Option<Duration> {
        let doublings = self.count.checked_sub(free)?.min(10);
        let wait = (FIRST_WAIT * 2u32.pow(doublings)).min(LONGEST_WAIT);
        wait.checked_sub(now.saturating_duration_since(self.last))
            .filter(|left| !left.is_zero())
    }
}

#[derive(Default)]
pub struct AttemptLimiter {
    runs: Mutex<HashMap<String, Run>>,
    #[cfg(test)]
    ahead: Mutex<Duration>,
}

/// One try. It counts as wrong unless it is said to have been right.
#[must_use]
pub struct Attempt<'a> {
    limiter: &'a AttemptLimiter,
    /// The runs it was counted in, each with when it last had a wrong try before this.
    counted: Vec<(String, Option<Instant>)>,
    address: Option<String>,
}

impl AttemptLimiter {
    fn now(&self) -> Instant {
        #[cfg(test)]
        return Instant::now() + *self.ahead.lock().unwrap();
        #[cfg(not(test))]
        Instant::now()
    }

    fn runs(&self) -> MutexGuard<'_, HashMap<String, Run>> {
        self.runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Begin a try at `email`'s password or code from `address` (`None` when it can't be known).
    /// `known` says the account already has a session from there.
    ///
    /// It is counted before the check rather than after, so that many at once can't all get in
    /// under the limit.
    pub fn begin(
        &self,
        email: &str,
        address: Option<&str>,
        known: impl FnOnce() -> bool,
    ) -> Result<Attempt<'_>, ApiError> {
        let email: String = email.trim().to_lowercase().chars().take(254).collect();
        let now = self.now();
        let account = format!("account {email}");
        let account_wait = self.runs().get(&account).and_then(|r| r.wait(FREE_PER_ACCOUNT, now));
        // Only then is it worth asking.
        let ask_account = account_wait.is_none() || address.is_none() || !known();

        let mut keys = vec![(account, if ask_account { FREE_PER_ACCOUNT } else { u32::MAX })];
        let address = address.map(|a| format!("address {a}"));
        if let Some(address) = &address {
            keys.push((address.clone(), FREE_PER_ADDRESS));
            keys.push((format!("{address} {email}"), FREE_PER_ACCOUNT_AND_ADDRESS));
        }

        let mut runs = self.runs();
        for (key, _) in &keys {
            if runs.get(key).is_some_and(|r| now.saturating_duration_since(r.last) >= FORGET_AFTER) {
                runs.remove(key);
            }
        }
        let wait = keys
            .iter()
            .filter_map(|(key, free)| runs.get(key)?.wait(*free, now))
            .max();
        if let Some(wait) = wait {
            return Err(too_many(wait));
        }
        make_room(&mut runs, now);
        let counted = keys
            .into_iter()
            .map(|(key, _)| {
                let before = runs.get(&key).map(|r| r.last);
                let run = runs.entry(key.clone()).or_insert(Run { count: 0, last: now });
                run.count = run.count.saturating_add(1);
                run.last = now;
                (key, before)
            })
            .collect();
        Ok(Attempt { limiter: self, counted, address })
    }

    #[cfg(test)]
    pub fn skip(&self, time: Duration) {
        *self.ahead.lock().unwrap() += time;
    }
}

impl Attempt<'_> {
    /// Right, and that is all there is to check: the account's runs are over. The address's goes
    /// on, or signing in to an account of one's own would reset it.
    pub fn succeeded(self) {
        let mut runs = self.limiter.runs();
        for (key, before) in &self.counted {
            if Some(key) == self.address.as_ref() {
                take_back(&mut runs, key, *before);
            } else {
                runs.remove(key);
            }
        }
    }

    /// Not a wrong guess, but not a sign-in either: the password was right and the two-factor code
    /// is still to come.
    pub fn undecided(self) {
        let mut runs = self.limiter.runs();
        for (key, before) in &self.counted {
            take_back(&mut runs, key, *before);
        }
    }
}

fn take_back(runs: &mut HashMap<String, Run>, key: &str, before: Option<Instant>) {
    let Some(run) = runs.get_mut(key) else { return };
    run.count = run.count.saturating_sub(1);
    match before {
        Some(before) if run.count > 0 => run.last = before,
        _ if run.count == 0 => {
            runs.remove(key);
        }
        _ => {}
    }
}

fn make_room(runs: &mut HashMap<String, Run>, now: Instant) {
    if runs.len() < MAX_TRACKED {
        return;
    }
    runs.retain(|_, r| now.saturating_duration_since(r.last) < FORGET_AFTER);
    if runs.len() >= MAX_TRACKED {
        let mut times: Vec<Instant> = runs.values().map(|r| r.last).collect();
        let (_, middle, _) = times.select_nth_unstable(MAX_TRACKED / 2);
        let middle = *middle;
        runs.retain(|_, r| r.last > middle);
    }
}

fn too_many(wait: Duration) -> ApiError {
    let secs = wait.as_secs().max(1);
    let when = match secs {
        1 => "1 second".to_string(),
        2..=90 => format!("{secs} seconds"),
        _ => format!("{} minutes", secs.div_ceil(60)),
    };
    ApiError::new(
        429,
        "TOO_MANY_ATTEMPTS",
        format!("Too many attempts. Try again in {when}."),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const HERE: Option<&str> = Some("192.0.2.1");

    fn wrong(l: &AttemptLimiter, email: &str, from: Option<&str>, times: u32) {
        for n in 0..times {
            drop(l.begin(email, from, || false).unwrap_or_else(|e| panic!("try {n}: {e}")));
        }
    }

    fn refused(l: &AttemptLimiter, email: &str, from: Option<&str>) -> bool {
        match l.begin(email, from, || false) {
            Ok(attempt) => {
                attempt.undecided();
                false
            }
            Err(e) => {
                assert_eq!((e.status, e.code.as_str()), (429, "TOO_MANY_ATTEMPTS"));
                true
            }
        }
    }

    #[test]
    fn waits_after_a_few_wrong_tries_then_longer_and_never_for_good() {
        let l = AttemptLimiter::default();
        wrong(&l, "ada@x.com", HERE, 5);
        assert!(refused(&l, " ADA@x.com ", HERE));
        l.skip(Duration::from_secs(29));
        assert!(refused(&l, "ada@x.com", HERE), "being refused does not count, nor restart the wait");
        l.skip(Duration::from_secs(1));
        wrong(&l, "ada@x.com", HERE, 1);
        l.skip(Duration::from_secs(59));
        assert!(refused(&l, "ada@x.com", HERE));
        l.skip(Duration::from_secs(1));
        for _ in 0..20 {
            wrong(&l, "ada@x.com", HERE, 1);
            l.skip(LONGEST_WAIT);
        }
        assert!(!refused(&l, "ada@x.com", HERE));
        l.skip(FORGET_AFTER);
        wrong(&l, "ada@x.com", HERE, 5);
    }

    #[test]
    fn guessing_at_an_account_from_one_place_does_not_keep_its_owner_out() {
        let l = AttemptLimiter::default();
        wrong(&l, "ada@x.com", HERE, 5);
        assert!(!refused(&l, "ada@x.com", Some("192.0.2.2")));
        assert!(!refused(&l, "bob@x.com", HERE));
    }

    #[test]
    fn a_spread_out_attack_is_slowed_but_not_where_the_owner_has_signed_in() {
        let l = AttemptLimiter::default();
        for n in 0..FREE_PER_ACCOUNT {
            wrong(&l, "ada@x.com", Some(&format!("198.51.100.{n}")), 1);
        }
        assert!(refused(&l, "ada@x.com", Some("203.0.113.5")));
        assert!(refused(&l, "ada@x.com", None));
        let owner = l.begin("ada@x.com", HERE, || true).expect("the owner's own place");
        drop(owner);
        // Still five tries from there, like anywhere.
        for _ in 0..4 {
            drop(l.begin("ada@x.com", HERE, || true).expect("a typo"));
        }
        assert!(l.begin("ada@x.com", HERE, || true).is_err());
    }

    #[test]
    fn one_address_trying_everyone_is_slowed_even_between_sign_ins_of_its_own() {
        let l = AttemptLimiter::default();
        for n in 0..FREE_PER_ADDRESS {
            wrong(&l, &format!("user{n}@x.com"), HERE, 1);
            if n + 1 < FREE_PER_ADDRESS {
                l.begin("mallory@x.com", HERE, || true).expect("own account").succeeded();
            }
        }
        assert!(refused(&l, "fresh@x.com", HERE));
        assert!(!refused(&l, "fresh@x.com", Some("192.0.2.2")));
    }

    #[test]
    fn a_right_password_before_the_code_neither_counts_nor_clears() {
        let l = AttemptLimiter::default();
        wrong(&l, "ada@x.com", HERE, 5);
        l.skip(FIRST_WAIT);
        l.begin("ada@x.com", HERE, || false).expect("password").undecided();
        // The code follows at once.
        l.begin("ada@x.com", HERE, || false).expect("code").succeeded();
        wrong(&l, "ada@x.com", HERE, 5);
        assert!(refused(&l, "ada@x.com", HERE));
    }

    #[test]
    fn many_at_once_count_before_any_of_them_is_checked() {
        let l = AttemptLimiter::default();
        let open: Vec<_> = (0..10).filter_map(|_| l.begin("ada@x.com", HERE, || false).ok()).collect();
        assert_eq!(open.len(), 5);
    }

    #[test]
    fn a_flood_of_names_does_not_grow_without_end() {
        let l = AttemptLimiter::default();
        for n in 0..MAX_TRACKED + 10 {
            drop(l.begin(&format!("{n}"), None, || false).unwrap());
        }
        assert!(l.runs().len() <= MAX_TRACKED);
    }
}
