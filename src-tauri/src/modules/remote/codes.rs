//! One-time codes the user reads off Anbo's own screen and types elsewhere:
//! what lets a new device (`devices`) or an agent outside this computer
//! (`browser_automation::outside`) in.
//!
//! A code is twelve characters from an alphabet without look-alikes, good for
//! ten minutes and one use. Wrong codes are counted: after a few in a minute
//! every code is refused for a minute, which leaves a guesser about 60 bits
//! to search at a handful of tries a minute.

use std::collections::{HashMap, VecDeque};

const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const LEN: usize = 12;
pub const TTL_MS: u64 = 10 * 60 * 1000;
const OPEN: usize = 5;
/// Wrong codes one address may try in a minute; all addresses together get
/// more, so one device guessing does not lock the others out.
const FAILURES_ALLOWED: usize = 5;
const FAILURES_ALLOWED_ALL: usize = 30;
const FAILURE_WINDOW_MS: u64 = 60 * 1000;

#[derive(Debug, PartialEq)]
pub enum RedeemError {
    /// Too many wrong codes lately: nothing is checked for a while.
    Locked,
    /// No such code, or it ran out.
    Refused,
}

/// The codes open now, each with what it grants.
pub struct Codes<T> {
    open: HashMap<String, (u64, T)>,
    /// Wrong codes in the last minute: when, and from which address.
    failures: VecDeque<(u64, String)>,
}

impl<T> Default for Codes<T> {
    fn default() -> Self {
        Self {
            open: HashMap::new(),
            failures: VecDeque::new(),
        }
    }
}

impl<T> Codes<T> {
    /// A new code, shown as `XXXX-XXXX-XXXX`, and when it runs out. Older ones
    /// stay good until they run out, up to a few.
    pub fn offer(&mut self, grants: T, now: u64) -> Result<(String, u64), String> {
        self.open.retain(|_, (expires, _)| *expires > now);
        if self.open.len() >= OPEN {
            // The oldest gives way: a user asking again wants a new one.
            if let Some(oldest) = self
                .open
                .iter()
                .min_by_key(|(_, (expires, _))| *expires)
                .map(|(code, _)| code.clone())
            {
                self.open.remove(&oldest);
            }
        }
        let mut bytes = [0u8; LEN];
        getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
        let code: String = bytes
            .iter()
            .map(|byte| ALPHABET[usize::from(*byte) % ALPHABET.len()] as char)
            .collect();
        let expires = now + TTL_MS;
        let shown = format!("{}-{}-{}", &code[0..4], &code[4..8], &code[8..12]);
        self.open.insert(code, (expires, grants));
        Ok((shown, expires))
    }

    pub fn cancel(&mut self, code: &str) {
        self.open.remove(&normalize(code));
    }

    /// Spends a code typed at `from`: what it grants, once.
    pub fn redeem(&mut self, code: &str, from: &str, now: u64) -> Result<T, RedeemError> {
        while self
            .failures
            .front()
            .is_some_and(|(at, _)| now.saturating_sub(*at) > FAILURE_WINDOW_MS)
        {
            self.failures.pop_front();
        }
        let own = self.failures.iter().filter(|(_, by)| by == from).count();
        if own >= FAILURES_ALLOWED || self.failures.len() >= FAILURES_ALLOWED_ALL {
            return Err(RedeemError::Locked);
        }
        self.open.retain(|_, (expires, _)| *expires > now);
        // With no code open there is nothing to guess: a stranger's tries at
        // a public address must not lock out the code made a moment later.
        if self.open.is_empty() {
            return Err(RedeemError::Refused);
        }
        match self.open.remove(&normalize(code)) {
            Some((_, grants)) => Ok(grants),
            None => {
                self.failures.push_back((now, from.to_string()));
                Err(RedeemError::Refused)
            }
        }
    }

    /// Whether a code that grants what `wanted` says still waits.
    pub fn waits(&self, now: u64, wanted: impl Fn(&T) -> bool) -> bool {
        self.open
            .values()
            .any(|(expires, grants)| *expires > now && wanted(grants))
    }

    pub fn clear(&mut self) {
        self.open.clear();
        self.failures.clear();
    }
}

/// The code as typed: case, spaces and dashes do not matter.
fn normalize(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_code_works_once_however_it_is_typed() {
        let mut codes = Codes::default();
        let (code, expires) = codes.offer("phone", 1_000).unwrap();
        assert_eq!(code.len(), 14);
        assert_eq!(expires, 1_000 + TTL_MS);
        assert!(code
            .chars()
            .all(|c| c == '-' || ALPHABET.contains(&(c as u8))));
        let typed = code.to_lowercase().replace('-', " ");
        assert_eq!(codes.redeem(&typed, "", 2_000), Ok("phone"));
        assert_eq!(codes.redeem(&code, "", 2_000), Err(RedeemError::Refused));
        assert_eq!(normalize(" k7qm-4xwd tp9h "), "K7QM4XWDTP9H");
    }

    #[test]
    fn a_code_runs_out_and_a_cancelled_one_is_gone() {
        let mut codes = Codes::default();
        let (code, expires) = codes.offer((), 0).unwrap();
        assert_eq!(codes.redeem(&code, "", expires), Err(RedeemError::Refused));
        let (code, _) = codes.offer((), 0).unwrap();
        codes.cancel(&code);
        assert_eq!(codes.redeem(&code, "", 1), Err(RedeemError::Refused));
    }

    #[test]
    fn wrong_codes_lock_their_address_then_everybody_for_a_minute() {
        let mut codes = Codes::default();
        let (code, _) = codes.offer(1, 0).unwrap();
        for _ in 0..FAILURES_ALLOWED {
            assert_eq!(codes.redeem("AAAA", "a", 10), Err(RedeemError::Refused));
        }
        // A good code is refused there too; another address still gets in.
        assert_eq!(codes.redeem(&code, "a", 10), Err(RedeemError::Locked));
        assert_eq!(codes.redeem(&code, "b", 10), Ok(1));

        // With no code open a try is refused and counts for nothing: a
        // stranger's knocking must not lock the user's next code.
        for _ in 0..FAILURES_ALLOWED_ALL {
            assert_eq!(codes.redeem("AAAA", "z", 15), Err(RedeemError::Refused));
        }
        let (code, _) = codes.offer(2, 20).unwrap();
        for n in 0..FAILURES_ALLOWED_ALL - FAILURES_ALLOWED {
            let from = format!("x{n}");
            assert_eq!(codes.redeem("AAAA", &from, 20), Err(RedeemError::Refused));
        }
        assert_eq!(codes.redeem(&code, "new", 20), Err(RedeemError::Locked));
        let later = 21 + FAILURE_WINDOW_MS;
        assert_eq!(codes.redeem(&code, "new", later), Ok(2));
    }

    #[test]
    fn a_sixth_open_code_replaces_the_oldest() {
        let mut codes = Codes::default();
        let first = codes.offer(0, 0).unwrap().0;
        let rest: Vec<String> = (1..=OPEN as u64)
            .map(|n| codes.offer(n, n).unwrap().0)
            .collect();
        assert_eq!(codes.redeem(&first, "", 9), Err(RedeemError::Refused));
        assert_eq!(codes.redeem(&rest[0], "", 9), Ok(1));
    }
}
