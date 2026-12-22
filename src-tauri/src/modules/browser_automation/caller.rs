use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// What each agent inside Anbo goes by.
///
/// The CLI brand names the tool, not the worker: several Claude agents can
/// drive tabs at once, and a cursor that says "Claude" over all of them tells
/// the user nothing about which one is acting. The callsign is minted in the
/// frontend, so it is published here and looked up by the terminal the caller
/// speaks from.
static CALLSIGNS: Mutex<Option<HashMap<u32, String>>> = Mutex::new(None);

pub fn set_agent_callsigns(names: HashMap<u32, String>) {
    if let Ok(mut guard) = CALLSIGNS.lock() {
        *guard = Some(names);
    }
}

fn callsign_for(pty_id: Option<u32>) -> Option<String> {
    let pty_id = pty_id?;
    CALLSIGNS.lock().ok()?.as_ref()?.get(&pty_id).cloned()
}

#[derive(Clone, Debug)]
pub struct Caller {
    pub brand: &'static str,
    pub label: &'static str,
    owner: Option<String>,
    pub(super) pty_id: Option<u32>,
    /// The signed-in app this is, when it reaches Anbo from outside this
    /// computer (`outside`).
    outside: Option<String>,
}

impl Serialize for Caller {
    /// The icon comes from the brand, the badge name from whoever is actually
    /// holding the tab, and the terminal id travels alongside so the window can
    /// resolve that name itself rather than trusting one off the wire.
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeStruct;
        let mut state = serializer.serialize_struct("Caller", 3)?;
        state.serialize_field("brand", self.brand)?;
        state.serialize_field(
            "label",
            callsign_for(self.pty_id).as_deref().unwrap_or(self.label),
        )?;
        state.serialize_field("ptyId", &self.pty_id)?;
        state.end()
    }
}

/// Two calls are the same caller when they come from the same agent, not merely
/// from the same connection.
///
/// `owner` is the transport session id, and a CLI may rotate it mid-task --
/// measured on Claude Code, which changed it twice inside two minutes. Comparing
/// it made each rotation look like a brand new agent: a fresh control id was
/// minted, the id the agent was told to hold went stale, and its own
/// browser_end_session answered ended:false because the session was no longer
/// recognised as its own. A pty is the agent's terminal, which outlives any one
/// connection, so when both sides have one it settles identity by itself.
impl PartialEq for Caller {
    fn eq(&self, other: &Self) -> bool {
        if self.brand != other.brand {
            return false;
        }
        match (self.pty_id, other.pty_id) {
            (Some(mine), Some(theirs)) => mine == theirs,
            _ => self.owner == other.owner && self.pty_id == other.pty_id,
        }
    }
}
impl Eq for Caller {}

impl Default for Caller {
    fn default() -> Self {
        Self {
            brand: "remote",
            label: "Remote agent",
            owner: None,
            pty_id: None,
            outside: None,
        }
    }
}

impl Caller {
    pub fn internal() -> Self {
        Self {
            brand: "anbo",
            label: "Anbo",
            owner: Some("internal".into()),
            pty_id: None,
            outside: None,
        }
    }

    /// Anbo itself, driving the browser from its own UI rather than over MCP.
    /// It answers for its actions directly, so the session gate does not apply.
    pub fn is_internal(&self) -> bool {
        self.brand == "anbo" && self.owner.as_deref() == Some("internal")
    }

    pub fn from_client_info(info: &Value) -> Self {
        let name = info.get("name").and_then(Value::as_str).unwrap_or("");
        if name.len() > 128 {
            return Self::default();
        }
        let name = name.trim().to_ascii_lowercase();
        let words: Vec<_> = name.split(|c: char| !c.is_ascii_alphanumeric()).collect();
        let has = |word: &str| words.contains(&word);
        let (brand, label) = if has("claude") || has("claudecode") {
            ("claude", "Claude")
        } else if has("codex") || has("codexcli") {
            ("codex", "Codex")
        } else if has("antigravity") || has("agy") {
            ("antigravity", "Antigravity")
        } else if has("opencode") {
            ("opencode", "OpenCode")
        } else if has("kimi") {
            ("kimi", "Kimi")
        } else if has("pi") {
            ("pi", "Pi")
        } else if has("grok") {
            ("grok", "Grok")
        } else {
            return Self::default();
        };
        Self {
            brand,
            label,
            owner: None,
            pty_id: None,
            outside: None,
        }
    }

    pub fn from_pipe_info(info: &Value) -> Self {
        let mut caller = Self::from_client_info(info);
        if let Some(id) = info
            .get("instance")
            .and_then(Value::as_str)
            .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            caller.owner = Some(format!("pipe:{id}"));
        }
        caller
    }

    pub(super) fn with_pty(mut self, pty_id: Option<u32>) -> Self {
        self.pty_id = pty_id;
        self
    }

    fn with_outside(mut self, client: Option<&str>) -> Self {
        self.outside = client.map(str::to_owned);
        self
    }
}

const MAX_SESSIONS: usize = 128;
const SESSION_TTL: Duration = Duration::from_secs(24 * 60 * 60);
static SESSIONS: Mutex<Option<Sessions>> = Mutex::new(None);

#[derive(Default)]
struct Sessions(HashMap<String, (Caller, Instant)>);

impl Sessions {
    fn prune(&mut self, now: Instant) {
        self.0
            .retain(|_, (_, touched)| now.saturating_duration_since(*touched) < SESSION_TTL);
    }

    fn insert(&mut self, id: String, mut caller: Caller, now: Instant) {
        self.prune(now);
        // A client that never says goodbye must not lock everyone else out.
        // Print-mode agents open a session per run and close none, and after
        // the 128th every new agent got 503 until Anbo restarted; the session
        // touched longest ago makes room instead, and a client that is still
        // alive simply initializes again on its next call.
        if self.0.len() >= MAX_SESSIONS {
            if let Some(stalest) = self
                .0
                .iter()
                .min_by_key(|(_, (_, touched))| *touched)
                .map(|(id, _)| id.clone())
            {
                self.0.remove(&stalest);
            }
        }
        caller.owner = Some(format!("http:{id}"));
        self.0.insert(id, (caller, now));
    }

    /// The caller of a session, for whoever opened it: an app outside gets no
    /// session of another one or of an agent on this computer, nor the other
    /// way round.
    fn caller(&mut self, id: &str, outside: Option<&str>, now: Instant) -> Option<Caller> {
        if id.len() != 64 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        self.prune(now);
        let (caller, touched) = self.0.get_mut(id)?;
        if caller.outside.as_deref() != outside {
            return None;
        }
        *touched = now;
        Some(caller.clone())
    }
}

pub fn create_session(
    info: &Value,
    pty_id: Option<u32>,
    outside: Option<&str>,
) -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    let id = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let mut guard = SESSIONS
        .lock()
        .map_err(|_| "session registry unavailable")?;
    guard.get_or_insert_with(Sessions::default).insert(
        id.clone(),
        Caller::from_client_info(info)
            .with_pty(pty_id)
            .with_outside(outside),
        Instant::now(),
    );
    Ok(id)
}

pub fn session_caller(id: &str, outside: Option<&str>) -> Option<Caller> {
    let mut guard = SESSIONS.lock().ok()?;
    guard.as_mut()?.caller(id, outside, Instant::now())
}

pub fn remove_session(id: &str, outside: Option<&str>) -> Option<Caller> {
    let mut guard = SESSIONS.lock().ok()?;
    let sessions = guard.as_mut()?;
    let caller = sessions.caller(id, outside, Instant::now())?;
    sessions.0.remove(id);
    Some(caller)
}

/// Ends the sessions of one app outside this computer, or of all of them.
pub fn remove_outside_sessions(client: Option<&str>) -> Vec<Caller> {
    let Ok(mut guard) = SESSIONS.lock() else {
        return Vec::new();
    };
    let Some(sessions) = guard.as_mut() else {
        return Vec::new();
    };
    let mut ended = Vec::new();
    sessions.0.retain(|_, (caller, _)| {
        let goes = match client {
            Some(client) => caller.outside.as_deref() == Some(client),
            None => caller.outside.is_some(),
        };
        if goes {
            ended.push(caller.clone());
        }
        !goes
    });
    ended
}

pub fn clear_sessions() {
    if let Ok(mut guard) = SESSIONS.lock() {
        *guard = None;
    }
}

#[cfg(test)]
mod callsign_tests {
    use super::*;

    #[test]
    fn a_driven_tab_is_named_after_the_agent_not_its_cli() {
        let claude = Caller::from_client_info(&serde_json::json!({"name":"claude-code"}))
            .with_pty(Some(4242));
        // Without a published roster there is nothing better than the brand.
        let plain = serde_json::to_value(&claude).unwrap();
        assert_eq!(plain["brand"], "claude");
        assert_eq!(plain["label"], "Claude");
        assert_eq!(plain["ptyId"], 4242);

        set_agent_callsigns(HashMap::from([(4242, "Leander".to_string())]));
        let named = serde_json::to_value(&claude).unwrap();
        // The icon still follows the CLI; the name follows the worker.
        assert_eq!(named["brand"], "claude");
        assert_eq!(named["label"], "Leander");

        // A caller from another terminal keeps its own answer, and one with no
        // terminal at all is never mistaken for a named agent.
        let other =
            Caller::from_client_info(&serde_json::json!({"name":"claude-code"})).with_pty(Some(99));
        assert_eq!(serde_json::to_value(&other).unwrap()["label"], "Claude");
        let anonymous = Caller::default();
        assert_eq!(
            serde_json::to_value(&anonymous).unwrap()["label"],
            "Remote agent"
        );
        set_agent_callsigns(HashMap::new());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn one_agent_terminal_stays_one_caller_across_a_reconnect() {
        // Measured on Claude Code: it rotated its MCP session twice inside a two
        // minute task. Comparing the transport id made each rotation a new
        // agent, so a fresh control id was minted, the id the agent had been
        // told to hold went stale, and its own browser_end_session answered
        // ended:false. The terminal is what the agent actually is.
        let first = Caller::from_client_info(&json!({"name": "claude"})).with_pty(Some(7));
        let mut reconnected = first.clone();
        reconnected.owner = Some("http:".to_string() + &"b".repeat(64));
        assert_eq!(first, reconnected, "same terminal, later connection");

        // A second terminal of the same CLI is still a different agent.
        let sibling = Caller::from_client_info(&json!({"name": "claude"})).with_pty(Some(8));
        assert_ne!(first, sibling);

        // With no terminal to go on, the connection is all there is, so two
        // separate clients stay separate.
        let piped = Caller::from_pipe_info(&json!({"name":"codex","instance":"a".repeat(64)}));
        let other = Caller::from_pipe_info(&json!({"name":"codex","instance":"b".repeat(64)}));
        assert_ne!(piped, other);
        assert_eq!(piped, piped.clone());
    }

    #[test]
    fn the_open_request_names_the_caller_in_the_shape_the_ui_reads() {
        // browser_open cannot be tracked -- the tab has no id while the call
        // runs -- so the UI takes the tab's identity straight off this payload.
        // If the field names drift, nothing errors: the tab strip quietly falls
        // back to the generic robot until a tracked action arrives, which is the
        // bug this shape exists to prevent.
        let caller = Caller::from_client_info(&json!({"name": "opencode"}));
        let payload = serde_json::to_value(&caller).unwrap();
        assert_eq!(payload["brand"], "opencode");
        assert_eq!(payload["label"], "OpenCode");
        // A caller the registry cannot place still has to serialize, or the open
        // request would carry nothing at all.
        let unknown = serde_json::to_value(Caller::default()).unwrap();
        assert_eq!(unknown["brand"], "remote");
        assert_eq!(unknown["label"], "Remote agent");
    }

    #[test]
    fn a_session_answers_only_whoever_opened_it() {
        let mut sessions = Sessions::default();
        let now = Instant::now();
        let (here, app) = ("a".repeat(64), "b".repeat(64));
        let claude = Caller::from_client_info(&json!({"name": "claude-ai"}));
        sessions.insert(here.clone(), claude.clone(), now);
        sessions.insert(app.clone(), claude.with_outside(Some("app-1")), now);

        assert!(sessions.caller(&here, None, now).is_some());
        assert!(sessions.caller(&app, Some("app-1"), now).is_some());
        // Knowing another caller's session id is not being it.
        assert!(sessions.caller(&here, Some("app-1"), now).is_none());
        assert!(sessions.caller(&app, None, now).is_none());
        assert!(sessions.caller(&app, Some("app-2"), now).is_none());
    }

    #[test]
    fn private_connection_ids_are_stable_but_never_serialized() {
        let info = json!({"name":"codex", "instance":"a".repeat(64)});
        let caller = Caller::from_pipe_info(&info).with_pty(Some(123));
        assert_eq!(caller, Caller::from_pipe_info(&info).with_pty(Some(123)));
        assert_ne!(caller, Caller::from_client_info(&info));
        // The terminal travels so the window can name the agent itself; the
        // connection instance never does.
        let wire = serde_json::to_value(&caller).unwrap();
        assert_eq!(wire, json!({"brand":"codex", "label":"Codex", "ptyId":123}));
        assert!(!wire.to_string().contains(&"a".repeat(64)));
        assert_eq!(
            Caller::from_pipe_info(&json!({"name":"codex","instance":"invalid"})),
            Caller::from_client_info(&info)
        );
    }

    #[test]
    fn client_brand_is_bounded_and_never_echoes_arbitrary_metadata() {
        for (name, brand) in [
            ("claude-code", "claude"),
            ("codex_cli_rs", "codex"),
            ("OpenCode", "opencode"),
            ("antigravity", "antigravity"),
            ("pi", "pi"),
        ] {
            assert_eq!(
                Caller::from_client_info(&json!({"name": name})).brand,
                brand
            );
        }
        for name in ["notcodex", "secret-value", "<img src=x>", &"a".repeat(129)] {
            assert_eq!(
                Caller::from_client_info(&json!({"name": name})),
                Caller::default()
            );
        }
        assert_eq!(Caller::from_client_info(&Value::Null), Caller::default());
    }

    #[test]
    fn simultaneous_clients_keep_separate_identity_and_can_disconnect() {
        let mut sessions = Sessions::default();
        let now = Instant::now();
        let first = "a".repeat(64);
        let second = "b".repeat(64);
        sessions.insert(
            first.clone(),
            Caller::from_client_info(&json!({"name":"claude-code"})),
            now,
        );
        sessions.insert(
            second.clone(),
            Caller::from_client_info(&json!({"name":"codex_cli_rs"})),
            now,
        );
        assert_eq!(sessions.caller(&first, None, now).unwrap().brand, "claude");
        assert_eq!(sessions.caller(&second, None, now).unwrap().brand, "codex");
        sessions.0.remove(&first);
        assert!(sessions.caller(&first, None, now).is_none());
        assert_eq!(sessions.caller(&second, None, now).unwrap().brand, "codex");
        assert!(sessions.caller("invalid", None, now).is_none());
    }

    #[test]
    fn a_full_registry_makes_room_by_forgetting_the_stalest_session() {
        let mut sessions = Sessions::default();
        let now = Instant::now();
        for id in 0..MAX_SESSIONS {
            sessions.insert(
                format!("{id:064x}"),
                Caller::default(),
                now + Duration::from_secs(id as u64),
            );
        }
        assert_eq!(sessions.0.len(), MAX_SESSIONS);
        let stalest = format!("{:064x}", 0);
        let newest = format!("{:064x}", MAX_SESSIONS - 1);
        let later = now + Duration::from_secs(MAX_SESSIONS as u64);
        // The client after the cap is served; the session touched longest ago goes.
        sessions.insert("e".repeat(64), Caller::default(), later);
        assert_eq!(sessions.0.len(), MAX_SESSIONS);
        assert!(sessions.caller(&stalest, None, later).is_none());
        assert!(sessions.caller(&newest, None, later).is_some());
        assert!(sessions.caller(&"e".repeat(64), None, later).is_some());
        // A session that is still being used is not the one to go.
        let second = format!("{:064x}", 1);
        assert!(sessions
            .caller(&second, None, later + Duration::from_secs(1))
            .is_some());
        sessions.insert(
            "f".repeat(64),
            Caller::default(),
            later + Duration::from_secs(2),
        );
        let after = later + Duration::from_secs(3);
        assert!(sessions.caller(&second, None, after).is_some());
        assert!(sessions
            .caller(&format!("{:064x}", 2), None, after)
            .is_none());
    }

    #[test]
    fn sessions_expire_only_after_a_day_of_inactivity() {
        let mut sessions = Sessions::default();
        let now = Instant::now();
        let live = "0".repeat(64);
        sessions.insert(live.clone(), Caller::default(), now);
        assert!(sessions
            .caller(&live, None, now + SESSION_TTL / 2)
            .is_some());
        sessions.insert("e".repeat(64), Caller::default(), now + SESSION_TTL);
        // The half-day touch kept it; a full day after that touch it is gone.
        assert_eq!(sessions.0.len(), 2);
        assert!(sessions
            .caller(&live, None, now + SESSION_TTL * 2)
            .is_none());
    }
}
