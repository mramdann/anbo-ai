use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use crate::modules::proc::ManagedChild;

const MAX_KEPT_RUNS: usize = 256;

/// The user's Stop for one command of the built-in agent. It ends the command
/// with everything it started, and a command still waiting for its turn in the
/// shell never starts.
#[derive(Default)]
pub struct RunStop {
    state: Mutex<StopState>,
}

#[derive(Default)]
struct StopState {
    stopped: bool,
    finished: bool,
    child: Option<Weak<ManagedChild>>,
}

impl RunStop {
    fn state(&self) -> MutexGuard<'_, StopState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub fn stop(&self) {
        let child = {
            let mut state = self.state();
            if state.finished {
                return;
            }
            state.stopped = true;
            state.child.take()
        };
        if let Some(child) = child.and_then(|child| child.upgrade()) {
            child.kill_tree();
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.state().stopped
    }

    /// Names the process to end. A stop that came while it was being started
    /// ends it here.
    pub fn attach(&self, child: &Arc<ManagedChild>) {
        let stopped = {
            let mut state = self.state();
            state.child = Some(Arc::downgrade(child));
            state.stopped
        };
        if stopped {
            child.kill_tree();
        }
    }

    /// The command is over: a stop from here on has nothing to end.
    pub fn finish(&self) {
        let mut state = self.state();
        state.finished = true;
        state.child = None;
    }
}

/// The commands at work, by the id the page gave each call.
#[derive(Default)]
pub struct RunStops {
    runs: Mutex<HashMap<String, Arc<RunStop>>>,
}

impl RunStops {
    /// The same entry for the run and for its stop, whichever comes first: the
    /// two calls reach Rust on different threads.
    fn entry(&self, run: &str) -> Arc<RunStop> {
        let mut runs = self.runs.lock().unwrap_or_else(|error| error.into_inner());
        if runs.len() >= MAX_KEPT_RUNS {
            // Stops that came after their command was over.
            runs.retain(|_, stop| Arc::strong_count(stop) > 1);
        }
        Arc::clone(runs.entry(run.to_string()).or_default())
    }

    pub fn begin(&self, run: &str) -> Arc<RunStop> {
        self.entry(run)
    }

    pub fn stop(&self, run: &str) {
        self.entry(run).stop();
    }

    pub fn end(&self, run: &str) {
        self.runs
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(run);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_that_comes_before_its_run_still_counts() {
        let stops = RunStops::default();
        stops.stop("a");
        assert!(stops.begin("a").is_stopped());
        assert!(!stops.begin("b").is_stopped());
    }

    #[test]
    fn a_stop_after_the_end_changes_nothing() {
        let stops = RunStops::default();
        let run = stops.begin("a");
        run.finish();
        stops.stop("a");
        assert!(!run.is_stopped());
    }

    #[test]
    fn late_stops_do_not_pile_up() {
        let stops = RunStops::default();
        let live = stops.begin("live");
        for index in 0..MAX_KEPT_RUNS * 2 {
            stops.stop(&format!("late-{index}"));
        }
        assert!(stops.runs.lock().unwrap().len() <= MAX_KEPT_RUNS);
        stops.stop("live");
        assert!(live.is_stopped());
    }
}
