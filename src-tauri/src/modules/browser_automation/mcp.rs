//! MCP metadata for the in-app HTTP browser automation server: the canonical
//! tool list (one entry per `handle_action` method) and tool-name → method map.
//! The legacy standalone stdio binary remains intentionally decoupled.

use serde_json::{json, Value};

macro_rules! tool_array {
    ($($tool:tt),* $(,)?) => {
        Value::Array(vec![$(json!($tool)),*])
    };
}

/// MCP protocol version this server speaks (Streamable HTTP spec baseline).
pub const PROTOCOL_VERSION: &str = "2025-06-18";

/// Server name reported in `initialize`.
pub const SERVER_NAME: &str = "anbo";

/// What every MCP client shows its model the moment it connects.
///
/// Kept here rather than in the transport so both the HTTP and the pipe path
/// say the same thing. The browser sentence is load-bearing: a CLI that has its
/// own web search will reach for that instead unless it is told what this
/// browser is. Measured with a plain request to open and explore three pages --
/// Claude and OpenCode used these tools, Codex answered from its own web search
/// and Antigravity from memory, and neither ever read the skill. Nothing here
/// describes a tool; it says what the tools are for, which is the part a model
/// weighs when it decides whether to bother.
pub const SERVER_INSTRUCTIONS: &str = concat!(
    "You are working inside Anbo. browser_ tools drive a real browser the user is watching, with visible cursor and clicks. ",
    "Which tab is in front stays the user's choice and every tool works behind it; browser_show brings a tab forward, only when they should look at it now. ",
    "Use them rather than fetching or searching the web yourself. ",
    "The usual shape of a browser task: browser_open with your own workspace ",
    "root, with find:{by,value,...} or snapshot:true to read after commit. For a disposable lookup use browser_open {url,workspace,snapshot:true,closeTab:true,endSession:true} instead of open + read + close; omit closeTab for follow-up interaction or user review. Check readOk: readError retains the new tab for recovery. ",
    "Reuse a live ref or act/read directly with a known unique locator. ",
    "Use observed names, labels and placeholders in the page's language, not ",
    "guessed translations or CSS attributes. If unknown, use browser_find ",
    "without a guessed name filter for discovery or disambiguation, ",
    "not before every action; browser_snapshot is for unfamiliar page structure. ",
    "A click or type that opens a menu, date picker or autocomplete returns ",
    "its items in revealed with refs: act on one of those instead of looking ",
    "the page up again. ",
    "To search, browser_type with submit:true and waitFor types and presses Enter in one call. ",
    "Use waitFor to describe the result you expect (each navigation-shaped ",
    "action reply carries page.url and page.title, and a new page adds page.hints: its heading and result links with refs, and page.media while its player plays, so no separate URL read or find), a ",
    "read of that result with browser_get_text or browser_find (both take ",
    "ancestors:'row' for a table/ARIA row, or ancestors:N for explicit levels) or ",
    "browser_get_property (live ",
    "state such as paused, currentTime, value, checked), then endSession: true ",
    "on your last call: browser_close if you close the tab, or that final read ",
    "if the page stays open for the user. ",
    "Ambiguous errors include candidate refs: select the intended one, never blindly the first. exact:true requests a full name match. ",
    "Streaming pages need an explicit text/URL/locator condition, not networkIdle. ",
    "Tools that take a workspace argument need your own workspace root, ",
    "never the one currently on screen. ",
    "For files, downloads, dialogs, terminals, other agents or scheduled tasks, call skills_list ",
    "with your workspace root: it lists this project's own procedures and Anbo's ",
    "built-in skill, which skills_read returns section by section."
);

pub const BROWSER_SESSION_INSTRUCTIONS: &str = "Browser work runs in a session that names you as the tab's controller. The first browser tool you call opens it, and every browser result carries its controlId; there is nothing to start. When the task is finished or handed back to the user, put endSession: true on your last call: browser_close if you close the tab, or the final read (browser_get_text, browser_get_property, browser_screenshot, browser_snapshot), click, press, key or wait if the page stays open. The cursor and tab badge go at once, tabs and the MCP connection stay. Not between steps and not per tab. A session left alone is drawn as idle after a minute and a half and released after ten minutes of silence, or when your terminal turn ends, so forgetting costs nothing but a lingering badge.";

/// The calls a task can end on. Each takes endSession so the release rides the
/// last call instead of costing one more; browser_close carries it in its own
/// definition, since closing the last tab is the other way a task ends.
const LAST_CALL_TOOLS: [&str; 9] = [
    "browser_open",
    "browser_click",
    "browser_press",
    "browser_page_info",
    "browser_wait",
    "browser_get_text",
    "browser_get_property",
    "browser_screenshot",
    "browser_snapshot",
];

fn tab_id_prop() -> Value {
    json!({ "type": "integer", "description": "Browser tab ID." })
}
fn ref_prop() -> Value {
    json!({ "type": "string", "description": "Live tab ref (last 32 scans); rediscover on stale_ref." })
}

fn ancestors_prop() -> Value {
    json!({"oneOf":[{"type":"integer","minimum":0,"maximum":10},{"type":"string","enum":["row"]}],"default":0,"description":"Read enclosing context: row finds the nearest table/ARIA row (up to 32 ancestors); a number climbs 0-10 levels. No row never falls back to body text. Shared blocks use blockRef."})
}

/// How long an action waits for the surface it opens before replying. The wait
/// is bounded in animation frames; the round trip it replaces is not.
fn reveal_prop() -> Value {
    json!({
        "type": "integer", "minimum": 0, "maximum": 2000, "default": 400,
        "description": "Milliseconds to wait for a menu, listbox or dialog this action opens; its items come back in revealed with refs. 0 skips the wait."
    })
}

fn fraction_point_prop(description: &str) -> Value {
    json!({
        "type": "object", "additionalProperties": false, "description": description,
        "properties": {
            "x": { "type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 1 },
            "y": { "type": "number", "exclusiveMinimum": 0, "exclusiveMaximum": 1 }
        },
        "required": ["x", "y"]
    })
}

fn workspace_prop() -> Value {
    json!({ "type": "string", "minLength": 1, "description": "Required Anbo workspace root or space id. UI focus is never used as a fallback." })
}

fn file_workspace_prop() -> Value {
    json!({ "type": "string", "minLength": 1, "description": "Required absolute workspace root. Upload sources and download destinations are confined to this tab's workspace." })
}

fn agent_id_prop() -> Value {
    json!({ "type": "string", "minLength": 1, "description": "The agent to address: its name from agent_list, such as Orion, or the id such as codex:11. Names are unique within a workspace." })
}

fn terminal_id_prop() -> Value {
    json!({ "type": "string", "minLength": 1, "description": "Workspace-scoped shared terminal id returned by terminal_open or terminal_list, such as terminal:12:12." })
}

fn page_expectation_prop() -> Value {
    json!({
        "type": "object", "additionalProperties": false,
        "description": "All conditions must hold for stableFor ms. A timeout never repeats input.",
        "properties": {
            "url": {"type":"string", "minLength":1, "maxLength":8192, "description":"Exact URL or a glob with * wildcards."},
            "title": {"type":"string", "minLength":1, "maxLength":2048, "description":"Exact by default; * is literal. Use titleMatch:prefix for a changing suffix."},
            "titleSource": {"type":"string", "enum":["document","native"], "default":"document", "description":"Requires title; match page_info source."},
            "titleMatch": {"type":"string", "enum":["exact","prefix"], "default":"exact", "description":"Requires title. prefix compares its start; pass plain text, no *."},
            "text": {"type":"string", "minLength":1, "maxLength":2048, "description":"Case-insensitive substring of visible text or title."},
            "timeout": {"type":"integer", "minimum":100, "maximum":60000, "default":10000},
            "stableFor": {"type":"integer", "minimum":0, "maximum":2000, "default":200, "description":"Continuous match window in ms."}
        },
        "anyOf": [{"required":["url"]}, {"required":["title"]}, {"required":["text"]}]
    })
}

/// Antigravity 1.4.7 and later load MCP tools on demand: the agent reads a
/// tool's file under ~/.gemini/antigravity-cli/mcp/<server>/ before it can call
/// it. Gemini found Anbo's tools that way, with extra turns at the start of
/// every task, but GPT-OSS 120B never did: it guessed server names and failed
/// both missions it ran in the round 70 soak (R70-1). A tool marked so reaches
/// the agent at once, as every tool did before 1.4.7. Other clients ignore it.
const ALWAYS_LOAD_KEY: &str = "antigravity/alwaysLoad";

/// The `tools` array returned by `tools/list`, grouped by capability prefix.
/// When a scheduled task runs (round 179): its own small schema, shared by
/// schedule_create and schedule_update.
fn schedule_prop() -> Value {
    json!({
        "type": "object",
        "description": "When it runs. once: at, a local date and time such as 2026-12-19T09:30. daily: time HH:MM (24 h, local), with weekdays 0-6 (0 is Sunday) or none for every day. interval: everyMinutes, at least 1.",
        "properties": {
            "type": { "type": "string", "enum": ["once", "daily", "interval"] },
            "at": { "type": "string", "maxLength": 40 },
            "time": { "type": "string", "pattern": "^([01]?[0-9]|2[0-3]):[0-5][0-9]$" },
            "weekdays": { "type": "array", "items": { "type": "integer", "minimum": 0, "maximum": 6 }, "maxItems": 7 },
            "everyMinutes": { "type": "integer", "minimum": 1, "maximum": 43200 }
        },
        "required": ["type"],
        "additionalProperties": false
    })
}

pub fn tool_definitions() -> Value {
    let tab = tab_id_prop();
    let refr = ref_prop();
    let reveal = reveal_prop();
    let workspace = workspace_prop();
    let file_workspace = file_workspace_prop();
    let agent_id = agent_id_prop();
    let terminal_id = terminal_id_prop();
    let mut definitions = tool_array![
        { "name": "skills_list", "description": "List the skills available in a workspace: project procedures kept in .anbo/skills, plus the skills Anbo ships. Returns names, one-line descriptions and, for skills read on demand, their section titles, so it stays cheap to scan. Check this before solving a task from first principles.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone() }, "required": ["workspace"] } },
        { "name": "skills_read", "description": "Read a skill and follow it. A skill read on demand returns its essentials plus a section index; pass section to read one section in full. Names come from skills_list.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "name": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Skill name from skills_list." }, "section": { "type": "string", "minLength": 1, "maxLength": 120, "description": "A section title from the skill's index, matched case-insensitively." } }, "required": ["workspace", "name"] } },
        { "name": "browser_open", "description": "Open a page in the user's real browser: a visible tab in this app, not a private fetch. Pass your own workspace root or space id. To read the page in this same call, add find:{by,value} or snapshot:true; both wait for it to load, so no separate wait or snapshot. With find, closeTab:true makes a one-off lookup one call. The reply carries the tabId and your controlId.", "inputSchema": { "type": "object", "properties": { "url": { "type": "string" }, "workspace": { "type": "string", "minLength": 1, "description": "Required Anbo workspace root or space id for agent isolation." }, "profile": { "type": "string", "minLength": 1, "maxLength": 256, "description": "Which browser, where Chrome/Edge profiles are approved: a profile name or id (needed when several are approved), or \"built-in\" for Anbo's own. browser_tabs lists them as browsers." }, "show": { "type": "boolean", "default": false, "description": "As browser_show, once open. Otherwise the tab opens behind the one the user is looking at." } }, "required": ["url", "workspace"] } },
        { "name": "browser_show", "description": "Bring a tab to the front of the user's browser panel, only when they should look at it now, such as a page they asked to see. No other tool needs a tab in front: clicks and screenshots work behind. shown:false says why it stayed behind.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone() }, "required": ["tabId"] } },
        { "name": "browser_close", "description": "Close a native browser tab of your workspace. Pass endSession: true when this is the last tab of your task, so closing it and ending your session is one call instead of two.", "annotations": { "destructiveHint": true, "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "workspace": { "type": "string", "minLength": 1, "description": "Optional workspace root or space id; left out, the tab's own, and a tab of another workspace is still refused." }, "endSession": { "type": "boolean", "default": false, "description": "Also end your control session after the tab closes; the reply then carries sessionEnded: true." } }, "required": ["tabId"] } },
        { "name": "browser_tabs", "description": "List the open browser tabs of your workspace with foreground, space, loading, pendingUrl and automation metadata; while loading, url is the last committed URL. Other workspaces' tabs are neither listed nor usable. yours marks tabs you opened or drove (yourTabs counts them); otherTabsInSpace counts the shown space's terminal and editor tabs; browsers names those browser_open can use here.", "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone() }, "required": ["workspace"] } },
        { "name": "browser_navigate", "description": "Navigate a browser tab to an http(s) URL. Returns at once unless waitFor names the page to wait for; browser_stop interrupts the load.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "url": { "type": "string" }, "waitFor": { "type": "object", "description": "As browser_press waitFor." } }, "required": ["tabId", "url"] } },
        { "name": "browser_emulate", "description": "Emulate a device viewport on a browser tab so the page lays out as it would on that device. Pass width 0 to clear the emulation. Sets the device pixel ratio and, for mobile, touch support. The emulation survives navigation until cleared.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "width": { "type": "integer", "minimum": 0, "maximum": 10000, "description": "CSS pixels wide. 0 clears the emulation." }, "height": { "type": "integer", "minimum": 0, "maximum": 10000 }, "scale": { "type": "number", "minimum": 0.1, "maximum": 4, "default": 1, "description": "Device pixel ratio." }, "mobile": { "type": "boolean", "default": false, "description": "Report a mobile device and enable touch." }, "fit": { "type": "number", "minimum": 0.05, "maximum": 1, "default": 1, "description": "Shrink the painted result so a viewport wider than the pane is shown whole instead of cropped." } }, "required": ["tabId", "width", "height"] } },
        { "name": "browser_reload", "description": "Start reloading a browser tab and return immediately. Use browser_wait or browser_tabs to observe completion.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone() }, "required": ["tabId"] } },
        { "name": "browser_back", "description": "Start navigating a browser tab back in history and return immediately.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone() }, "required": ["tabId"] } },
        { "name": "browser_forward", "description": "Start navigating a browser tab forward in history and return immediately.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone() }, "required": ["tabId"] } },
        { "name": "browser_stop", "description": "Stop a browser tab's page load. Reports wasLoading, whether a load was actually in flight when the call arrived, and cancelledUrl, the target that was interrupted when one was known.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone() }, "required": ["tabId"] } },
        { "name": "browser_snapshot", "description": "Token-bounded accessibility snapshot: viewport text first, then interactive elements with refs; 8000 characters by default, 16000 at most, paged with offset and nextOffset. Reuse live refs through the next 32 scans; a new find or snapshot alone does not invalidate them.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "offset": { "type": "integer", "minimum": 0, "description": "Skip this many items; the reply carries nextOffset while more of the page is waiting." }, "maxChars": { "type": "integer", "minimum": 2000, "maximum": 16000, "default": 8000 } }, "required": ["tabId"] } },
        { "name": "browser_find", "description": "Discover or disambiguate elements and return refs across Shadow DOM and child frames. Prefer role + name or label using visible wording; do not guess CSS attributes. Known unique targets can go directly into an action/read's locator without find. Implicit roles include link, button, textbox, searchbox, combobox, heading and dialog. hiddenMatches counts non-rendered matches left out (0 with includeHidden). A settled complete miss returns not_found early with observed controls and nearest simpler CSS: hints, not fallback targets. Inspect candidates before choosing a ref.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "by": { "type": "string", "enum": ["role", "text", "label", "placeholder", "testId", "title", "alt", "css"] }, "value": { "type": "string", "minLength": 1, "maxLength": 4096 }, "name": { "type": "string", "minLength": 1, "maxLength": 4096, "description": "Computed accessible-name filter for role or any other by: visible text, referenced/associated label, aria-label, alt or title. Not a CSS name attribute." }, "exact": { "type": "boolean", "default": false }, "includeHidden": { "type": "boolean", "default": false }, "limit": { "type": "integer", "minimum": 1, "maximum": 20, "default": 10 }, "ancestors": { "type": "integer", "minimum": 0, "maximum": 10, "default": 0, "description": "Climb N ancestors from each match and return that block's text with it, so a row, card or section is read in the find itself instead of one call per fact. Matches that climb to the same block share it through blockRef." }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 5000 } }, "required": ["tabId", "by", "value"] } },
        { "name": "browser_click", "description": "Click an element by ref after bounded visibility, stability, enabled, and hit-target checks. A menu, date picker or dialog the click opens comes back in revealed with refs; a status or alert message it posts, in announced. An alert, confirm or prompt it opens is dismissed and named in dialog; browser_dialog accepts one.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "reveal": reveal.clone() }, "required": ["tabId", "ref"] } },
        { "name": "browser_focus", "description": "Focus a visible enabled element by ref without activating the user's workspace.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone() }, "required": ["tabId", "ref"] } },
        { "name": "browser_check", "description": "Set a checkbox or radio ref to the requested checked state and verify the result.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "checked": { "type": "boolean", "default": true } }, "required": ["tabId", "ref"] } },
        { "name": "browser_drag", "description": "Native mouse drag from one ref to another, or inside one element by passing the same ref twice with sourcePosition and targetPosition (fractions of the element, e.g. {x:0.7,y:0.5} to {x:0.4,y:0.5} pans a chart left). Both points must be visible; nothing is retried automatically.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "sourceRef": refr.clone(), "targetRef": refr.clone(), "sourcePosition": fraction_point_prop("Where the press lands inside sourceRef, as fractions strictly between 0 and 1 (0.5 is the center), not pixels."), "targetPosition": fraction_point_prop("Where the release lands inside targetRef, as fractions strictly between 0 and 1, not pixels.") }, "required": ["tabId", "sourceRef", "targetRef"] } },
        { "name": "browser_type", "description": "Fill a known input by ref or locator; find only to discover or disambiguate. Sets the value with input/change, not per key (a combobox showing no list is retyped key by key), and returns the ref and immediate valueVerified. An autocomplete field also returns its suggestions in revealed with refs, as does a dialog search with its new result rows. submit:true then presses Enter in this call, value-guarded like browser_press, and waitFor checks the result.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "text": { "type": "string" }, "reveal": reveal.clone(), "append": { "type": "boolean", "description": "Append to existing value instead of replacing it." }, "verifyValue": { "type": "boolean", "description": "Verify the field kept the value (default true). false for canvas, terminal or remote-desktop inputs that clear after capturing keys; the value is still sent, so confirm by screenshot." }, "force": { "type": "boolean", "description": "Skip the viewport/hit-test gate for an off-viewport or covered input (canvas, terminal, remote desktop). It must still be rendered, enabled and editable. Try browser_focus first; confirm by screenshot." } }, "required": ["tabId", "ref", "text"] } },
        { "name": "browser_fill_form", "description": "Fill several fields in one call, in order. Each field names its target by ref or a unique locator and carries exactly one of text (typed and verified like browser_type, replacing the value), checked (checkbox or radio) or option (select value or label). Stops at the first field that fails and says which fields were done; never submits.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "fields": { "type": "array", "minItems": 1, "maxItems": 20, "items": { "type": "object", "additionalProperties": false, "properties": { "ref": refr.clone(), "text": { "type": "string" }, "checked": { "type": "boolean" }, "option": { "type": "string" } } } } }, "required": ["tabId", "fields"] } },
        { "name": "browser_press", "description": "Press a keyboard key through the browser input pipeline (e.g. Enter, Tab). Key dispatch holds the tab lock, but Enter observation does not, so stop and navigation remain responsive. submissionObserved and navigationObserved report only effects seen within the bounded observation window; false does not mean dispatch failed.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "key": { "type": "string" }, "observationTimeout": { "type": "integer", "minimum": 0, "maximum": 10000, "default": 3000, "description": "Milliseconds to observe submit or navigation after Enter without holding the tab lock. Ignored for other keys." } }, "required": ["tabId", "key"] } },
        { "name": "browser_scroll", "description": "Scroll the page, or the container it scrolls, by x/y pixels; answers the distance moved and the position.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "x": { "type": "number" }, "y": { "type": "number" } }, "required": ["tabId"] } },
        { "name": "browser_wait", "description": "Wait for text, URL, document load state, or a ref state. networkIdle observes native page-target HTTP requests until completion or failure plus 500ms of quiet; it is not a guarantee of application readiness. Use explicit text or waitFor for streaming pages. Backward-compatible text-only calls remain supported.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "condition": { "type": "string", "enum": ["text", "url", "load", "ref"] }, "text": { "type": "string" }, "url": { "type": "string", "description": "Exact URL or a glob containing * wildcards." }, "ref": refr.clone(), "state": { "type": "string", "enum": ["attached", "detached", "visible", "hidden", "enabled", "disabled", "checked", "unchecked"] }, "loadState": { "type": "string", "enum": ["interactive", "complete", "networkIdle"], "default": "complete" }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "description": "Timeout in milliseconds (default 10000). Values above 50000 are accepted but run to 50000, so the tool always reports what it saw instead of losing the answer to the transport timeout." } }, "required": ["tabId"] } },
        { "name": "browser_dialog", "description": "Click a ref and handle its alert, confirm, or prompt. Returns clickDispatched and dialogOpened separately. If no dialog opens, ok is false but the click already happened; do not blindly retry it.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "dialogAction": { "type": "string", "enum": ["accept", "dismiss"] }, "promptText": { "type": "string", "maxLength": 4096 } }, "required": ["tabId", "ref", "dialogAction"] } },
        { "name": "browser_screenshot", "description": "Capture viewport to the tab workspace .anbo/artifacts/browser/<task-folder>. Reuse context for related shots; label names this image. Returns path and manifestPath, plus inline image up to 600 KB. Cursor effects excluded. Existing files are kept.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "context": { "type": "string", "minLength": 1, "maxLength": 120, "description": "Task name, reused within this control session; default site host." }, "label": { "type": "string", "minLength": 1, "maxLength": 120, "description": "Image purpose, e.g. after-pause; default viewport." }, "format": { "type": "string", "enum": ["png", "jpeg", "webp"], "default": "png" }, "quality": { "type": "integer", "minimum": 1, "maximum": 100 }, "inline": { "type": "boolean", "default": true }, "fullPage": { "type": "boolean", "default": false, "description": "Whole page, not just the viewport." }, "workspace": { "type": "string", "description": "Optional verification of the tab workspace, never a different destination." } }, "required": ["tabId"] } },
        { "name": "browser_upload", "description": "Attach one or more workspace files to an <input type=file> ref without opening a native file chooser. Hidden file inputs and refs in open Shadow DOM or child frames are supported. This selects files only; use a separate click/press to submit the form.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "workspace": file_workspace.clone(), "paths": { "type": "array", "minItems": 1, "maxItems": 16, "items": { "type": "string", "minLength": 1 }, "description": "Absolute paths inside the workspace, or paths relative to the workspace root." } }, "required": ["tabId", "ref", "workspace", "paths"] } },
        { "name": "browser_download", "description": "Arm a workspace-scoped native download and click a ref. Returns a downloadId once the download starts; completed files land under <workspace>/.anbo/downloads. Use browser_download_wait for large files.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "workspace": file_workspace.clone(), "fileName": { "type": "string", "minLength": 1, "maxLength": 255, "description": "Optional safe destination file name. Existing files are never overwritten." }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 10000, "description": "How long to wait for the page to start the download." } }, "required": ["tabId", "ref", "workspace"] } },
        { "name": "browser_download_status", "description": "Read the current state and verified destination of a workspace-scoped browser download.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "downloadId": { "type": "string", "minLength": 1, "maxLength": 128 }, "workspace": file_workspace.clone() }, "required": ["downloadId", "workspace"] } },
        { "name": "browser_download_wait", "description": "Wait for a browser download to change state or finish. Normal timeout returns timedOut:true so large downloads can be polled without losing their downloadId.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "downloadId": { "type": "string", "minLength": 1, "maxLength": 128 }, "workspace": file_workspace, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 30000 } }, "required": ["downloadId", "workspace"] } },
        { "name": "browser_select_option", "description": "Select an option on a <select> element by ref (by value or label), rather than clicking it: the browser's own option list never shows in snapshots.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "value": { "type": "string" } }, "required": ["tabId", "ref", "value"] } },
        { "name": "browser_hover", "description": "Hover a ref with one native mouse move and CSS :hover verification. position picks a point inside the same target, e.g. to reveal auto-hiding media controls; CSS hover does not prove controls are visible. Child-frame targets fall back to a DOM-only hover.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "position": fraction_point_prop("Fractions strictly between 0 and 1 inside the painted target, not pixels; defaults to the center {x:0.5,y:0.5}. The point must be visible and unobscured.") }, "required": ["tabId", "ref"] } },
        { "name": "browser_scroll_to_element", "description": "Scroll an element into view by ref.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone() }, "required": ["tabId", "ref"] } },
        { "name": "browser_get_text", "description": "Read a known target directly by ref or locator; omit both for body text. Returns DOM text or accessible name, visible and source. Hidden labels may be outdated: reveal controls before treating their text as live state. Use ancestors:N to read the whole enclosing block (row, list, card, section) a found element sits in, in one call instead of probing each fact.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "maxLength": { "type": "integer", "minimum": 1, "maximum": 16000, "default": 8000 }, "ancestors": { "type": "integer", "minimum": 0, "maximum": 10, "default": 0, "description": "Climb N ancestors from the ref/locator target before reading, so one call returns the surrounding block instead of just the leaf. Target an element inside the block (a value or item), not a distant heading -- the block is its nearest shared ancestor. Needs ref or locator." } }, "required": ["tabId"] } },
        { "name": "browser_get_property", "description": "Read up to 8 live properties by ref or locator in one call, e.g. paused/currentTime or value/checked. Only the listed DOM properties are allowed, never caller-supplied JavaScript. Reuse the returned ref for a later state check.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "ref": refr.clone(), "properties": { "type": "array", "minItems": 1, "maxItems": 8, "uniqueItems": true, "items": { "type": "string", "enum": super::actions::ELEMENT_PROPERTIES } } }, "required": ["tabId", "ref", "properties"] } },
        { "name": "browser_page_info", "description": "Get native title, committed URL, loading and pendingUrl without page JavaScript. pendingUrl is not a committed navigation. titleSource document opts into a bounded DOM-title read. When waiting for this title, pass the returned titleSource to waitFor; native and DOM titles can differ after SPA back/forward.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "titleSource": {"type":"string", "enum":["native","document"], "default":"native"} }, "required": ["tabId"] } },
        { "name": "browser_network_requests", "description": "Requests a browser tab made, newest last (the last 200 are kept): method, url, type, status, size, ms, error.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "filter": { "type": "string", "maxLength": 200, "description": "URL substring, or a pattern with * (*.js) over the URL without its query." }, "limit": { "type": "integer", "minimum": 1, "maximum": 200, "default": 50 } }, "required": ["tabId"] } },
        { "name": "browser_console_logs", "description": "Get up to 50 bounded recent console messages, uncaught runtime errors, unhandled promise rejections and failed requests of the current page, from the main document and accessible child frames.", "inputSchema": { "type": "object", "properties": { "tabId": tab.clone(), "level": { "description": "Keep only these console levels, as one name or a list.", "anyOf": [ { "type": "string" }, { "type": "array", "items": { "type": "string" }, "maxItems": 8 } ] }, "maxCharsPerMessage": { "type": "integer", "minimum": 40, "maximum": 4000, "description": "Clip each message; one advert frame can otherwise spend the whole budget on a single tracking URL." }, "since": { "type": "integer", "minimum": 0, "description": "Only entries at or after this timestamp." } }, "required": ["tabId"] } },
        { "name": "agent_spawn", "description": "Spawn one configured built-in or custom CLI agent in an explicitly selected open Anbo workspace, in the workspace folder or, with worktree: true, in its own git worktree. Displays its first tab only in an empty active workspace; later spawns stay in the background and inactive workspaces never activate. The stored command cannot be supplied or overridden by the caller.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "agent": { "type": "string", "minLength": 1, "maxLength": 71, "description": "Built-in launcher id or label, or the display name or custom:<id> of an agent registered in Anbo Settings." }, "worktree": { "type": "boolean", "default": false, "description": "Start it in its own git worktree: a new branch anbo/<its name> in a folder beside the repository, from what the workspace has checked out, so it can change files while other agents work in the same repository. Uncommitted changes in the workspace do not go with it. Local workspaces in a git repository only; agent_list shows its worktree." }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 15000, "description": "How long to wait for live agent detection before returning pending: true." } }, "required": ["workspace", "agent"] } },
        { "name": "agent_list", "description": "List live non-private terminal agents in an explicitly selected Anbo workspace. Each carries the name it goes by, such as Orion, alongside its cli and id. Use the name when addressing it. An agent restored from the last session whose workspace has not resumed yet, or one in a workspace the user paused, lists as dormant, and one coming back as resuming; agent_send, agent_read or agent_wait on a dormant agent resumes it, so do not start another in its place. Does not activate the workspace or move UI focus.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone() }, "required": ["workspace"] } },
        { "name": "agent_status", "description": "Get the callsign, CLI type, working or waiting state, tab, space, workspace, and discovered resume session for one live agent. Agent ids are readable and workspace-scoped, such as lucian-claude:14 or claude:14.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "agentId": agent_id.clone() }, "required": ["workspace", "agentId"] } },
        { "name": "agent_read", "description": "Read a redacted, bounded increment of an agent terminal. Reuse the returned opaque cursor to receive only newer output; reset indicates that terminal history changed or the cursor expired.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "agentId": agent_id.clone(), "cursor": { "type": "string", "description": "Opaque cursor returned by an earlier agent_read call." }, "maxChars": { "type": "integer", "minimum": 1, "maximum": 12000, "default": 4000 } }, "required": ["workspace", "agentId"] } },
        { "name": "agent_send", "description": "Send one bounded instruction to a live agent without activating its workspace. By default waits until the agent is ready, serializes concurrent sends to the same agent, and rejects duplicate message ids. Set waitForReady to false to deliver immediately even while the reported state is working. When the agent takes a long message in more slowly than the timeout allows, the result says delivery: typing; Anbo keeps typing it and presses Enter itself, so do not send it again.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "agentId": agent_id.clone(), "message": { "type": "string", "minLength": 1, "maxLength": 8000 }, "waitForReady": { "type": "boolean", "default": true }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 30000 }, "sourceAgentId": { "type": "string", "description": "Optional sender agent id. Sending to the same id is rejected." }, "messageId": { "type": "string", "maxLength": 128, "description": "Optional idempotency key scoped to the target agent." } }, "required": ["workspace", "agentId", "message"] } },
        { "name": "agent_wait", "description": "Wait for an agent to become working, waiting for input, or finished, or for its state to change when status is omitted; at most 50 s per call. A normal timeout is returned as timedOut rather than a tool error.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "agentId": agent_id, "status": { "type": "string", "enum": ["working", "waiting", "finished"] }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 10000 } }, "required": ["workspace", "agentId"] } },
        { "name": "schedule_create", "description": "Schedule a prompt to run later or again and again in this workspace, as the user's own Scheduled tasks in Anbo do. Called from an agent in this workspace, each run by default continues your own conversation: the prompt arrives as a new message to you (freshSession: true starts each later run in a fresh session of your CLI instead). With bindToCurrentThread: false each run starts a new agent from the workspace's launcher (agent picks which, worktree: true gives each run its own git worktree). Runs happen only while Anbo is open; a run missed while it was closed happens once when it opens again. The user sees the task, can change or delete it, and is told you created it. Returns the task with its taskId and nextRunAt.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "prompt": { "type": "string", "minLength": 1, "maxLength": 8000, "description": "What each run sends, as a message from the user." }, "title": { "type": "string", "maxLength": 80, "description": "A short name for the task list; omitted, the prompt's first line." }, "schedule": schedule_prop(), "bindToCurrentThread": { "type": "boolean", "description": "Continue your own conversation on each run (default when you are an agent in this workspace)." }, "freshSession": { "type": "boolean", "default": false, "description": "With bindToCurrentThread: each run after the first starts a fresh session of your CLI in your tab." }, "agent": { "type": "string", "minLength": 1, "maxLength": 71, "description": "For a new agent each run: a launcher id or name, as agent_spawn takes. Default: your own CLI, else claude." }, "worktree": { "type": "boolean", "default": false, "description": "For a new agent each run: start it in its own git worktree." }, "sendMode": { "type": "string", "enum": ["queue", "auto"], "default": "queue", "description": "queue: a run waits until the agent is idle; auto: it joins a turn that is already running." }, "enabled": { "type": "boolean", "default": true } }, "required": ["workspace", "prompt", "schedule"] } },
        { "name": "schedule_list", "description": "List the scheduled tasks of a workspace: title, prompt, schedule, next run, last run and its status, whether each is enabled, where it runs and who created it.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone() }, "required": ["workspace"] } },
        { "name": "schedule_update", "description": "Change a scheduled task of this workspace; only the fields given change, and enabled: false pauses it. The user may have changed it since it was made, so schedule_list first.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "taskId": { "type": "string", "minLength": 1, "maxLength": 64 }, "prompt": { "type": "string", "minLength": 1, "maxLength": 8000 }, "title": { "type": "string", "maxLength": 80 }, "schedule": schedule_prop(), "enabled": { "type": "boolean" }, "freshSession": { "type": "boolean" }, "sendMode": { "type": "string", "enum": ["queue", "auto"] } }, "required": ["workspace", "taskId"] } },
        { "name": "schedule_delete", "description": "Delete a scheduled task of this workspace. Threads its runs started stay open.", "annotations": { "destructiveHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "taskId": { "type": "string", "minLength": 1, "maxLength": 64 } }, "required": ["workspace", "taskId"] } },
        { "name": "terminal_open", "description": "Open a shared terminal in an explicit workspace. Displays the first tab only in an empty active workspace; later opens stay in the background and inactive workspaces never activate.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "title": { "type": "string", "minLength": 1, "maxLength": 64, "description": "Required purpose-specific tab title." } }, "required": ["workspace", "title"] } },
        { "name": "terminal_close", "description": "Close an idle terminal created by terminal_open or agent_spawn during the current Anbo application session, once any agent CLI in it has ended. Refuses user-created terminals, agents the user opened, a running agent_spawn agent, pending input, and foreground processes; force true closes it anyway, ending its shell and everything running in it, an agent_spawn agent stuck at its own question included.", "annotations": { "readOnlyHint": false, "destructiveHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "terminalId": terminal_id.clone(), "force": { "type": "boolean", "default": false } }, "required": ["workspace", "terminalId"] } },
        { "name": "terminal_list", "description": "List normal non-private Anbo shell terminals in an explicitly selected workspace. Agent CLI terminals are excluded. Does not activate the workspace or move UI focus. Status is idle, busy, starting, exited, dormant (restored and not started yet; terminal_execute starts it and runs the command once its prompt shows) or failed (its shell could not start; terminal_execute starts it again). A terminal you opened, or agent_spawn made, stays listed after its agent CLI ran. unsubmittedInput is there while a line stands at the prompt unsubmitted: user (they typed it; it takes no command until they submit it, so leave it and use another terminal) or tool (staged with terminal_insert).", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone() }, "required": ["workspace"] } },
        { "name": "terminal_read", "description": "Read a redacted bounded increment from a shared normal terminal. Reuse the returned cursor to receive only newer output. hasMore reports unread output after this response; historyTruncated: a read without a cursor left older output out; reset and replayed identify a terminal buffer repaint. A dormant terminal stays asleep and answers terminal_unavailable. Private and agent CLI terminals are never available.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "terminalId": terminal_id.clone(), "cursor": { "type": "string", "description": "Opaque cursor returned by an earlier terminal_read call." }, "maxChars": { "type": "integer", "minimum": 1, "maximum": 12000, "default": 4000 } }, "required": ["workspace", "terminalId"] } },
        { "name": "terminal_insert", "description": "Insert one bounded single-line string into an explicitly selected idle normal terminal without pressing Enter or changing UI focus. Waits briefly for visible terminal echo and returns inputVisible plus a cursor for terminal_read polling.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "terminalId": terminal_id.clone(), "text": { "type": "string", "minLength": 1, "maxLength": 8000 } }, "required": ["workspace", "terminalId", "text"] } },
        { "name": "terminal_execute", "description": "Queue one bounded single-line command for visible cancellable dispatch in an explicitly selected idle normal terminal. Returns an executionId in phase queued; call terminal_wait for the stable final result. A line the shell reads as unfinished, such as one with an open quote or bracket, is cancelled with Ctrl+C and ends dispatch_failed. Rejects private terminals, agent CLI terminals, foreground processes, and prompts containing unsubmitted input.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "terminalId": terminal_id.clone(), "text": { "type": "string", "minLength": 1, "maxLength": 8000 } }, "required": ["workspace", "terminalId", "text"] } },
        { "name": "terminal_wait", "description": "Wait for a command started by terminal_execute, at most 50 s per call, without holding the terminal lock. Returns phase, completionReason, interrupted, the exitCode its shell reported, durationMs from when the command was typed (queuedMs before that), and this execution's redacted output. Output over maxChars keeps its start and its latest part around a note of what was left out (a maxChars under 400 keeps only the latest part); terminal_read with omittedCursor reads that part. After terminal_interrupt, interrupted means it ended within 3 s of the last Ctrl+C; one that ran on reads exited, with endedAfterInterruptMs. interruptResent: Anbo sent Ctrl+C again for a program that started too late for the one before. endUnconfirmed: it ended after a Ctrl+C without its shell marking the end, so no exit code. outputStalled: Anbo is fetching this terminal's latest output again; wait again. repeated: true from the second wait on this execution, whatever the earlier ones answered; a completed one answers the same for the same maxChars. reset: the terminal repainted meanwhile; replayed: the output's start was not found and may include older lines.", "annotations": { "readOnlyHint": true }, "inputSchema": { "type": "object", "properties": { "workspace": workspace.clone(), "terminalId": terminal_id.clone(), "executionId": { "type": "string", "minLength": 1, "maxLength": 128 }, "timeout": { "type": "integer", "minimum": 100, "maximum": 60000, "default": 10000 }, "maxChars": { "type": "integer", "minimum": 1, "maximum": 12000, "default": 4000 } }, "required": ["workspace", "terminalId", "executionId"] } },
        { "name": "terminal_interrupt", "description": "Cancel a specific queued, dispatched, or running execution by executionId. When executionId is omitted, send Ctrl+C to the terminal foreground command or clear unsubmitted prompt input a tool staged; a line the user typed at the prompt is not cleared, and the call is refused. A Windows batch file's Terminate batch job question is answered yes; a program can ignore Ctrl+C, and terminal_wait says how it ended. A program that starts too late for the Ctrl+C gets one more, never one that was already running. With none of its programs left for 2 s and no end marked 5 s after the Ctrl+C, the execution ends with endUnconfirmed.", "annotations": { "readOnlyHint": false }, "inputSchema": { "type": "object", "properties": { "workspace": workspace, "terminalId": terminal_id, "executionId": { "type": "string", "minLength": 1, "maxLength": 128 } }, "required": ["workspace", "terminalId"] } }
    ];
    for tool in definitions.as_array_mut().unwrap() {
        if matches!(
            tool["name"].as_str(),
            Some("browser_find" | "browser_get_text")
        ) {
            tool["inputSchema"]["properties"]["ancestors"] = ancestors_prop();
        }
    }
    let find_schema = definitions
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "browser_find")
        .unwrap()["inputSchema"]["properties"]
        .clone();
    for tool in definitions.as_array_mut().unwrap() {
        let name = tool["name"].as_str().unwrap().to_string();
        if name == "browser_open" {
            let mut properties = find_schema.clone();
            properties.as_object_mut().unwrap().remove("tabId");
            for property in properties.as_object_mut().unwrap().values_mut() {
                property.as_object_mut().unwrap().remove("description");
            }
            properties["timeout"]["maximum"] = json!(10000);
            tool["inputSchema"]["properties"]["find"] = json!({"type":"object","properties":properties,"required":["by","value"],"additionalProperties":false,"description":"Initial find; timeout includes readiness. Result: read; failure: readError, tab kept."});
            tool["inputSchema"]["properties"]["snapshot"] = json!({"type":"boolean","default":false,"description":"Snapshot once the page has committed and stopped growing, up to 10s. Cannot combine with find."});
            tool["inputSchema"]["properties"]["closeTab"] = json!({"type":"boolean","default":false,"description":"Only with find/snapshot: close this new tab after a successful read; a failed read keeps it open, as does a partial snapshot. Closed refs cannot be reused."});
        }
        if matches!(
            name.as_str(),
            "browser_click" | "browser_press" | "browser_wait"
        ) {
            tool["inputSchema"]["properties"]["waitFor"] = page_expectation_prop();
        }
        if name == "browser_type" {
            // The press path validates it; the full schema already rides on
            // click, press and wait, so a pointer keeps the budget.
            tool["inputSchema"]["properties"]["submit"] = json!({"type":"boolean","default":false,"description":"Press Enter after filling; skips suggestion waits."});
            tool["inputSchema"]["properties"]["waitFor"] = json!({"type":"object","description":"Same fields as browser_press waitFor; checked after the fill or its submit."});
        }
        if matches!(
            name.as_str(),
            "browser_click" | "browser_press" | "browser_wait" | "browser_type" | "browser_check"
        ) {
            tool["inputSchema"]["properties"]["diagnostics"] = json!({"type":"boolean", "default":false, "description":"Phase timings, without input values."});
        }
        if name == "browser_press" {
            tool["inputSchema"]["properties"]["ref"] = ref_prop();
            tool["inputSchema"]["properties"]["expectedValue"] = json!({"type":"string", "maxLength":65536, "description":"Requires ref. Verify the input's current value before the key is sent; a mismatch sends nothing. Values are not echoed in errors."});
            tool["inputSchema"]["properties"]["keyAction"] = json!({"type":"string","enum":["press","down","up"],"default":"press","description":"waitFor/Enter observation require press."});
            tool["inputSchema"]["properties"]["modifiers"] = json!({"type":"array","maxItems":4,"uniqueItems":true,"items":{"type":"string","enum":["Alt","Control","Meta","Shift"]},"description":"Per call, not held across tools or mouse clicks."});
            tool["description"] = json!("Native keyboard press, down or up with optional modifiers. For forms use ref/locator and expectedValue to guard the input, plus waitFor to verify the result; waitFor replaces Enter's default observation window. Never blindly resubmit after a timeout.");
        } else if name == "browser_click" {
            // A range, not an integer enum: Gemini takes enum values only as
            // strings and refused every request of an agent that sent this one.
            tool["inputSchema"]["properties"]["clickCount"] = json!({"type":"integer","minimum":1,"maximum":2,"default":1,"description":"2 for a double-click; each press rechecks the target."});
            tool["description"] = json!("Click a ref after visibility, stability, enabled and hit-target checks. clickCount 2 double-clicks. A menu, date picker or dialog the click opens comes back in revealed with refs, so choosing from it needs no separate look. Optional waitFor verifies the resulting page state; a timed-out wait never repeats input.");
        } else if name == "browser_wait" {
            tool["description"] = json!("Wait for text, URL, load state, or a ref state; or pass waitFor alone for a stable url, title and visible-text combination (put timeout inside it). A load event alone does not prove SPA readiness.");
        }
        let method = tool_name_to_method(&name).unwrap_or("");
        if super::locator_target::supports_locator(method) || name == "browser_wait" {
            let waiting = name == "browser_wait";
            let fields = if waiting {
                vec!["by", "value", "name", "exact"]
            } else {
                vec!["by", "value", "name", "exact", "includeHidden", "timeout"]
            };
            // The embedded copy keeps the shapes and enums but not the prose:
            // browser_find already carries every description once, and this
            // object rides along in fourteen tools. Measured: 763 characters
            // per tool with the prose, a third of that without.
            let props: serde_json::Map<String, Value> = fields
                .into_iter()
                .map(|key| {
                    let mut prop = find_schema[key].clone();
                    if let Some(object) = prop.as_object_mut() {
                        object.remove("description");
                    }
                    (key.into(), prop)
                })
                .collect();
            tool["inputSchema"]["properties"]["locator"] = json!({
                "type":"object", "properties":props, "required":["by","value"], "additionalProperties":false,
                "description": if waiting { "Locator (hidden included); unique unless minCount. Top-level timeout." } else { "Observed unique target, no find needed. Never guess names, labels or CSS; find if unknown. Ambiguous targets send no input." }
            });
            if waiting {
                tool["inputSchema"]["properties"]["condition"]["enum"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("locator"));
                tool["inputSchema"]["properties"]["state"]["enum"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("absent"));
                tool["inputSchema"]["properties"]["minCount"] = json!({
                    "type": "integer", "minimum": 1, "maximum": 20,
                    "description": "Wait for at least this many matches instead of exactly one, for lazily loaded feeds, results or rows (attached, visible, hidden, absent, detached)."
                });
                tool["description"] = json!(format!("{} Or pass locator + state (including absent/hidden) with top-level timeout, without other conditions.", tool["description"].as_str().unwrap()));
            } else {
                let required = tool["inputSchema"]["required"].as_array_mut().unwrap();
                if required.iter().any(|field| field == "ref") {
                    required.retain(|field| field != "ref");
                }
                tool["description"] = json!(format!(
                    "{} Accepts exactly one ref or unique locator.",
                    tool["description"].as_str().unwrap()
                ));
            }
            if name == "browser_drag" {
                // Every measured canvas drag was a pan inside one element, and
                // each cost a find first because drag took refs only. A locator
                // plus the two positions goes straight there.
                tool["inputSchema"]["required"] = json!(["tabId"]);
                tool["description"] = json!(format!("{} With locator instead of refs, sourcePosition and targetPosition are required and the drag pans inside that one element.", tool["description"].as_str().unwrap()));
            }
        }
        if name == "browser_find" {
            tool["description"] = json!(format!(
                "{} Matches also carry editable, readOnly, inViewport and bounds as metadata.",
                tool["description"].as_str().unwrap()
            ));
        }
        if LAST_CALL_TOOLS.iter().any(|last| *last == name) {
            tool["inputSchema"]["properties"]["endSession"] = json!({
                "type": "boolean", "default": false,
                "description": "Optional, on a call you make anyway; it ends by itself too."
            });
        }
    }
    // The fields of browser_fill_form take the same compact locator as the
    // single-target tools; copied from browser_type once the loop built it.
    let locator = definitions
        .as_array()
        .unwrap()
        .iter()
        .find(|tool| tool["name"] == "browser_type")
        .unwrap()["inputSchema"]["properties"]["locator"]
        .clone();
    if let Some(tool) = definitions
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|tool| tool["name"] == "browser_fill_form")
    {
        tool["inputSchema"]["properties"]["fields"]["items"]["properties"]["locator"] = locator;
    }
    for tool in definitions.as_array_mut().unwrap() {
        let mut meta = serde_json::Map::new();
        meta.insert(ALWAYS_LOAD_KEY.into(), Value::Bool(true));
        tool["_meta"] = Value::Object(meta);
    }
    definitions
}

/// Map an MCP tool name to the `handle_action` method it dispatches to.
pub fn tool_name_to_method(name: &str) -> Option<&'static str> {
    Some(match name {
        "skills_list" => "skills_list",
        "skills_read" => "skills_read",
        "browser_open" => "open",
        "browser_close" => "close",
        "browser_tabs" => "list_tabs",
        "browser_get_url" => "get_url",
        "browser_navigate" => "navigate",
        "browser_emulate" => "emulate",
        "browser_reload" => "reload",
        "browser_back" => "back",
        "browser_forward" => "forward",
        "browser_stop" => "stop",
        "browser_snapshot" => "snapshot",
        "browser_find" => "find",
        "browser_click" => "click",
        "browser_double_click" => "double_click",
        "browser_show" => "show",
        "browser_focus" => "focus",
        "browser_check" => "check",
        "browser_drag" => "drag",
        "browser_type" => "type_text",
        "browser_fill_form" => "fill_form",
        "browser_press" => "press_key",
        "browser_key" => "key",
        "browser_scroll" => "scroll",
        "browser_wait" => "wait",
        "browser_dialog" => "dialog",
        "browser_screenshot" => "screenshot",
        "browser_upload" => "upload_files",
        "browser_download" => "download",
        "browser_download_status" => "download_status",
        "browser_download_wait" => "download_wait",
        "browser_select_option" => "select_option",
        "browser_hover" => "hover",
        "browser_scroll_to_element" => "scroll_to_element",
        "browser_get_text" => "get_text",
        "browser_get_property" => "get_property",
        "browser_page_info" => "get_page_info",
        "browser_console_logs" => "console_logs",
        "browser_network_requests" => "network_requests",
        "agent_spawn" => "agent_spawn",
        "agent_list" => "agent_list",
        "agent_status" => "agent_status",
        "agent_read" => "agent_read",
        "agent_send" => "agent_send",
        "agent_wait" => "agent_wait",
        "schedule_create" => "schedule_create",
        "schedule_list" => "schedule_list",
        "schedule_update" => "schedule_update",
        "schedule_delete" => "schedule_delete",
        "terminal_open" => "terminal_open",
        "terminal_close" => "terminal_close",
        "terminal_list" => "terminal_list",
        "terminal_read" => "terminal_read",
        "terminal_insert" => "terminal_insert",
        "terminal_execute" => "terminal_execute",
        "terminal_wait" => "terminal_wait",
        "terminal_interrupt" => "terminal_interrupt",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn consolidated_browser_catalog_keeps_legacy_dispatch_aliases() {
        let definitions = tool_definitions();
        let tools = definitions.as_array().unwrap();
        assert_eq!(
            tools
                .iter()
                .filter(|tool| tool["name"].as_str().unwrap().starts_with("browser_"))
                .count(),
            35
        );
        for (alias, method) in [
            ("browser_double_click", "double_click"),
            ("browser_key", "key"),
            ("browser_get_url", "get_url"),
        ] {
            assert!(tools.iter().all(|tool| tool["name"] != alias));
            assert_eq!(tool_name_to_method(alias), Some(method));
        }
        let find = |name| tools.iter().find(|tool| tool["name"] == name).unwrap();
        let click_count = &find("browser_click")["inputSchema"]["properties"]["clickCount"];
        assert_eq!(click_count["minimum"], json!(1));
        assert_eq!(click_count["maximum"], json!(2));
        assert_eq!(
            find("browser_press")["inputSchema"]["properties"]["keyAction"]["enum"],
            json!(["press", "down", "up"])
        );
        for field in ["ref", "locator", "expectedValue", "waitFor", "modifiers"] {
            assert!(find("browser_press")["inputSchema"]["properties"]
                .get(field)
                .is_some());
        }
        assert_eq!(
            find("browser_page_info")["inputSchema"]["properties"]["titleSource"]["default"],
            "native"
        );
    }

    #[test]
    fn browser_tabs_takes_the_callers_workspace() {
        let definitions = tool_definitions();
        let tabs = definitions
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_tabs")
            .unwrap();
        assert_eq!(tabs["inputSchema"]["required"], json!(["workspace"]));
        assert!(tabs["inputSchema"]["properties"]["workspace"].is_object());
    }

    #[test]
    fn workflow_tools_are_not_advertised_or_routed() {
        let definitions = tool_definitions();
        let tools = definitions.as_array().unwrap();
        for name in ["browser_workflow", "browser_workflow_control"] {
            assert!(tools.iter().all(|tool| tool["name"] != name));
            assert_eq!(tool_name_to_method(name), None);
            assert!(!include_str!("../skills/anbo.md").contains(name));
            for tool in tools {
                assert!(!tool["description"]
                    .as_str()
                    .unwrap_or_default()
                    .contains(name));
            }
        }
        for (name, method) in [
            ("browser_fill_form", "fill_form"),
            ("browser_click", "click"),
            ("browser_screenshot", "screenshot"),
        ] {
            assert!(tools.iter().any(|tool| tool["name"] == name));
            assert_eq!(tool_name_to_method(name), Some(method));
        }
    }

    #[test]
    fn tools_have_capability_prefixes_and_unique_names() {
        let tools = tool_definitions().as_array().unwrap().clone();
        assert_eq!(tools.len(), 55);
        let mut names = std::collections::HashSet::new();
        for t in &tools {
            let n = t.get("name").and_then(|v| v.as_str()).unwrap();
            assert!(
                n.starts_with("browser_")
                    || n.starts_with("agent_")
                    || n.starts_with("terminal_")
                    || n.starts_with("schedule_")
                    || n.starts_with("skills_"),
                "{n} missing capability prefix"
            );
            assert!(names.insert(n), "duplicate tool name {n}");
            assert!(
                tool_name_to_method(n).is_some(),
                "no method mapping for {n}"
            );
        }
    }

    #[test]
    fn antigravity_gets_every_tool_without_looking_it_up() {
        // Round 70 (R70-1): on demand, GPT-OSS 120B in Antigravity 1.4.7 never
        // found one Anbo tool.
        for tool in tool_definitions().as_array().unwrap() {
            assert_eq!(
                tool["_meta"],
                json!({ "antigravity/alwaysLoad": true }),
                "{}",
                tool["name"]
            );
        }
    }

    #[test]
    fn every_enum_lists_strings_only() {
        // Gemini takes enum values only as strings: one integer enum, browser_click's
        // clickCount [1, 2], made it refuse every request of a resumed Antigravity.
        fn walk(value: &Value, path: &str) {
            match value {
                Value::Object(map) => {
                    if let Some(Value::Array(values)) = map.get("enum") {
                        assert!(
                            values.iter().all(Value::is_string),
                            "{path} has a non-string enum: {values:?}"
                        );
                    }
                    for (key, child) in map {
                        walk(child, &format!("{path}.{key}"));
                    }
                }
                Value::Array(items) => {
                    for (index, item) in items.iter().enumerate() {
                        walk(item, &format!("{path}[{index}]"));
                    }
                }
                _ => {}
            }
        }
        for tool in tool_definitions().as_array().unwrap() {
            walk(&tool["inputSchema"], tool["name"].as_str().unwrap());
        }
    }

    #[test]
    fn the_session_tools_are_gone_and_the_flag_rides_the_last_call() {
        // Measured over forty-five agent-driven tasks: browser_start_session
        // was never called once the first action opened the session itself,
        // and browser_end_session was only ever the call after the last real
        // one. Both are gone; endSession on that last call does the ending,
        // and a session left alone is parked and then released by the sweep.
        let tools = tool_definitions().as_array().unwrap().clone();
        let names: Vec<&str> = tools
            .iter()
            .filter_map(|t| t.get("name").and_then(|v| v.as_str()))
            .collect();
        assert!(!names.contains(&"browser_start_session"));
        assert!(!names.contains(&"browser_end_session"));
        assert_eq!(tool_name_to_method("browser_start_session"), None);
        assert_eq!(tool_name_to_method("browser_end_session"), None);
        for last in LAST_CALL_TOOLS.iter().chain(["browser_close"].iter()) {
            let tool = tools
                .iter()
                .find(|tool| tool["name"] == *last)
                .unwrap_or_else(|| panic!("{last} is a tool"));
            assert_eq!(
                tool["inputSchema"]["properties"]["endSession"]["type"], "boolean",
                "{last} takes endSession"
            );
            // OpenCode and Kimi spent a page_info of its own on endSession at
            // the end of every task: the flag is optional and never a call.
            if *last != "browser_close" {
                assert_eq!(
                    tool["inputSchema"]["properties"]["endSession"]["description"],
                    "Optional, on a call you make anyway; it ends by itself too."
                );
            }
        }
        // No tool text sends the agent to a tool that no longer exists.
        for tool in &tools {
            let description = tool["description"].as_str().unwrap_or_default();
            assert!(
                !description.contains("browser_end_session"),
                "{description}"
            );
            assert!(
                !description.contains("browser_start_session"),
                "{description}"
            );
        }
    }

    #[test]
    fn the_first_browser_tool_opens_the_session_and_the_text_says_so() {
        // The gate used to refuse any action without an explicit
        // browser_start_session; the first action opens the session itself
        // now, and the connect message has to say so, or an agent keeps
        // looking for a start call out of habit. It also has to say how a
        // task ends without an end tool, and what happens if it never does.
        assert!(BROWSER_SESSION_INSTRUCTIONS.contains("first browser tool"));
        assert!(BROWSER_SESSION_INSTRUCTIONS.contains("nothing to start"));
        assert!(BROWSER_SESSION_INSTRUCTIONS.contains("endSession: true on your last call"));
        assert!(BROWSER_SESSION_INSTRUCTIONS.contains("released after ten minutes"));
        assert!(!BROWSER_SESSION_INSTRUCTIONS.contains("browser_end_session"));
        assert!(!BROWSER_SESSION_INSTRUCTIONS.contains("browser_start_session"));
        assert!(!SERVER_INSTRUCTIONS.contains("browser_end_session"));
    }

    #[test]
    fn acting_and_seeing_what_opened_is_one_call() {
        // The surface a click or a type opens used to be discovered by the
        // caller in its next turn, which for an LLM costs seconds and tokens
        // against a wait measured in animation frames.
        let tools = tool_definitions();
        let tools = tools.as_array().unwrap();
        for name in ["browser_click", "browser_type"] {
            let tool = tools
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap_or_else(|| panic!("{name}"));
            let reveal = &tool["inputSchema"]["properties"]["reveal"];
            assert_eq!(reveal["type"], "integer", "{name}");
            assert_eq!(reveal["minimum"], 0, "{name}");
            assert_eq!(reveal["maximum"], 2000, "{name}");
            assert!(
                tool["description"].as_str().unwrap().contains("revealed"),
                "{name} must say where the items come back"
            );
        }
        assert!(SERVER_INSTRUCTIONS.contains("revealed"));
        assert!(SERVER_INSTRUCTIONS.contains("browser_type with submit:true"));
    }

    #[test]
    fn find_can_read_the_block_a_match_sits_in() {
        let tools = tool_definitions();
        let find = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_find")
            .unwrap();
        let ancestors = &find["inputSchema"]["properties"]["ancestors"];
        assert_eq!(ancestors["oneOf"][0]["type"], "integer");
        assert_eq!(ancestors["oneOf"][0]["maximum"], 10);
        assert_eq!(ancestors["oneOf"][1]["enum"], json!(["row"]));
        assert_eq!(ancestors["default"], 0);
        assert!(SERVER_INSTRUCTIONS.contains("ancestors:N"));
    }

    #[test]
    fn browser_drag_positions_are_typed_fractions() {
        // The backend accepted sourcePosition and targetPosition long before the
        // schema advertised them: they sat next to `properties` instead of inside
        // it, so a model that wanted to pan a chart had nothing to follow, sent
        // the fractions as a JSON string, and was refused twice per attempt.
        let tools = tool_definitions();
        let drag = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_drag")
            .unwrap();
        for key in ["sourcePosition", "targetPosition"] {
            let position = &drag["inputSchema"]["properties"][key];
            assert_eq!(position["type"], "object", "{key}");
            assert_eq!(position["required"], json!(["x", "y"]), "{key}");
            assert_eq!(position["additionalProperties"], false, "{key}");
            for axis in ["x", "y"] {
                assert_eq!(position["properties"][axis]["exclusiveMinimum"], 0);
                assert_eq!(position["properties"][axis]["exclusiveMaximum"], 1);
            }
        }
        assert!(drag["inputSchema"].get("sourcePosition").is_none());
        // Refs are no longer required: a locator with both positions pans inside
        // one element (a_drag_can_pan_inside_one_element_found_by_locator).
        assert_eq!(drag["inputSchema"]["required"], json!(["tabId"]));
    }

    #[test]
    fn a_form_fills_in_one_call_with_ref_or_locator_per_field() {
        let tools = tool_definitions();
        let tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_fill_form")
            .expect("browser_fill_form");
        assert_eq!(tool["inputSchema"]["required"], json!(["tabId", "fields"]));
        let item = &tool["inputSchema"]["properties"]["fields"]["items"]["properties"];
        for key in ["ref", "locator", "text", "checked", "option"] {
            assert!(item.get(key).is_some(), "field item lacks {key}");
        }
        assert_eq!(item["locator"]["required"], json!(["by", "value"]));
        assert_eq!(
            tool["inputSchema"]["properties"]["fields"]["maxItems"],
            json!(20)
        );
        // The call itself takes no locator: each field names its own target.
        assert!(tool["inputSchema"]["properties"].get("locator").is_none());
        assert_eq!(tool_name_to_method("browser_fill_form"), Some("fill_form"));
    }

    #[test]
    fn browser_tool_schemas_fit_the_token_budget() {
        // Every schema an agent loads is prompt it pays for on each turn. The
        // browser tools measured 44,792 characters before the trim, most of it
        // the locator object repeated with its prose in fourteen tools; the
        // budget keeps a future description from quietly growing them back.
        let tools = tool_definitions();
        // `_meta` is for the client (R70-1), never part of a prompt.
        let browser: Vec<Value> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter(|tool| tool["name"].as_str().unwrap().starts_with("browser_"))
            .map(|tool| {
                let mut tool = tool.clone();
                tool.as_object_mut().unwrap().remove("_meta");
                tool
            })
            .collect();
        let size = serde_json::to_string(&browser).unwrap().len();
        // 39.5k since round 6: the locator object rides on browser_drag too, and
        // browser_find and browser_drag say what a miss and a locator drag give.
        // 41.1k since 0.33.2: browser_type no longer claims it never types per
        // key; a combobox that shows no list is retyped (0.32.0).
        // 41.2k since Oct 10 2026: browser_screenshot takes fullPage, the whole
        // page rather than only the viewport. 41.7k the same day for
        // browser_network_requests, the one tool a debugging agent missed.
        // 41.8k since Oct 13 2026: browser_open takes profile, without which
        // two profiles approved for one workspace refused every open.
        // 41.9k since Oct 17 2026: browser_select_option says to choose rather
        // than click, after an agent's arrow keys in the browser's own option
        // list paid for the wrong shipping.
        // 42.0k since Oct 21 2026: browser_scroll says how far the page went,
        // after a y of 600 read as done on a page that stayed at 0.
        // 42.1k the same day: console_logs lists failed requests too, and the
        // network filter takes a * pattern, after ".js" also took ".json".
        // 42.4k since Oct 23 2026: browser_tabs takes the caller's workspace
        // and lists only its tabs, after agents read and drove other
        // workspaces' Chrome and Edge tabs in the round 60 soak.
        // 42.5k since Oct 24 2026: browser_click says it dismisses an alert,
        // confirm or prompt it opens, after a confirm on a hidden Chrome tab
        // blocked the click for 10 s and the tab was lost (round 63, R63-1).
        // 42.7k since Dec 21 2026: browser_open can name Anbo's own browser and
        // browser_tabs says which browsers there are, after an agent beside an
        // approved profile had no way to either (round 190, the user's wish).
        // 43.3k since Dec 23 2026: browser_show, and show on browser_open, as
        // no other tool brings a tab forward any more (round 201, the user's
        // word).
        assert!(size <= 43_300, "browser tool schemas are {size} characters");
    }

    #[test]
    fn locator_guidance_skips_redundant_discovery_without_weakening_targets() {
        assert!(SERVER_INSTRUCTIONS.contains("known unique locator"));
        assert!(SERVER_INSTRUCTIONS.contains("page's language"));
        assert!(SERVER_INSTRUCTIONS.contains("without a guessed name filter"));
        let tools = tool_definitions();
        for tool in tools.as_array().unwrap() {
            let Some(locator) = tool["inputSchema"]["properties"].get("locator") else {
                continue;
            };
            if tool["name"] == "browser_wait" {
                continue;
            }
            let description = locator["description"].as_str().unwrap();
            assert!(description.contains("Observed unique target, no find needed"));
            assert!(description.contains("Never guess names, labels or CSS"));
            assert!(description.contains("Ambiguous targets send no input"));
            assert_eq!(locator["additionalProperties"], false);
            assert_eq!(locator["required"], json!(["by", "value"]));
            assert!(locator["properties"].get("index").is_none());
            assert!(locator["properties"].get("first").is_none());
        }
        let find = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "browser_find")
            .unwrap();
        assert!(find["description"]
            .as_str()
            .unwrap()
            .contains("Inspect candidates"));
        let type_tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == "browser_type")
            .unwrap();
        assert!(type_tool["description"]
            .as_str()
            .unwrap()
            .contains("immediate valueVerified"));
    }

    #[test]
    fn get_property_reads_a_closed_list_and_takes_a_locator() {
        // The list is the safety argument: the agent names a DOM property,
        // never code. Measured on YouTube before this tool existed, "is the
        // video paused" cost 12 finds, 3 focuses and 6 key presses per task.
        let tools = tool_definitions();
        let tool = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_get_property")
            .expect("browser_get_property");
        let items = &tool["inputSchema"]["properties"]["properties"]["items"];
        let allowed = items["enum"].as_array().expect("enum");
        assert!(allowed.iter().any(|v| v == "paused"));
        assert!(allowed.iter().any(|v| v == "value"));
        assert!(!allowed.iter().any(|v| v == "innerHTML"));
        assert_eq!(
            allowed.len(),
            super::super::actions::ELEMENT_PROPERTIES.len()
        );
        assert!(tool["inputSchema"]["properties"].get("locator").is_some());
        assert_eq!(tool["annotations"]["readOnlyHint"], true);
        assert_eq!(
            tool_name_to_method("browser_get_property"),
            Some("get_property")
        );
    }

    #[test]
    fn closing_the_last_tab_can_end_the_session_in_the_same_call() {
        // browser_close followed by browser_end_session was the last two calls
        // of every one of fifteen measured tasks; the flag folds them.
        let tools = tool_definitions();
        let close = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_close")
            .unwrap();
        assert_eq!(
            close["inputSchema"]["properties"]["endSession"]["type"],
            "boolean"
        );
        assert!(close["description"]
            .as_str()
            .unwrap()
            .contains("endSession"));
        assert!(SERVER_INSTRUCTIONS.contains("endSession: true"));
        assert!(SERVER_INSTRUCTIONS.contains("page.url"));
        assert!(BROWSER_SESSION_INSTRUCTIONS.contains("endSession: true"));
    }

    #[test]
    fn opening_a_tab_tells_the_agent_which_session_it_is_in() {
        // An agent that opens three tabs and then has to end the session needs
        // the id. Leaving it out of the open response sent them digging through
        // a later call's payload for it, or guessing.
        let definitions = tool_definitions();
        let open = definitions
            .as_array()
            .expect("tools")
            .iter()
            .find(|tool| tool["name"] == "browser_open")
            .expect("browser_open");
        let description = open["description"].as_str().unwrap_or_default();
        assert!(description.contains("controlId"), "{description}");
    }

    #[test]
    fn opening_a_tab_can_name_the_profile_among_several() {
        // Two profiles approved for one workspace refused every open, and the
        // agent had no way to say which one it meant (prod, Oct 13 2026).
        let definitions = tool_definitions();
        let open = definitions
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_open")
            .unwrap();
        let profile = &open["inputSchema"]["properties"]["profile"];
        assert_eq!(profile["type"], "string");
        let described = profile["description"].as_str().unwrap();
        assert!(described.contains("when several are approved"));
        assert!(described.contains("\"built-in\""), "{described}");
        assert_eq!(open["inputSchema"]["required"], json!(["url", "workspace"]));
    }

    #[test]
    fn initial_read_guidance_covers_disposable_reads_and_retained_tabs() {
        assert!(SERVER_INSTRUCTIONS.contains("snapshot:true,closeTab:true,endSession:true"));
        assert!(
            SERVER_INSTRUCTIONS.contains("omit closeTab for follow-up interaction or user review")
        );
        assert!(SERVER_INSTRUCTIONS.contains("readError retains the new tab for recovery"));
        let definitions = tool_definitions();
        let open = definitions
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_open")
            .unwrap();
        let properties = &open["inputSchema"]["properties"];
        assert!(properties["find"]["description"]
            .as_str()
            .unwrap()
            .contains("timeout includes readiness"));
        assert!(properties["snapshot"]["description"]
            .as_str()
            .unwrap()
            .contains("up to 10s"));
        assert!(properties["closeTab"]["description"]
            .as_str()
            .unwrap()
            .contains("failed read keeps it open"));
    }

    #[test]
    fn the_connect_message_says_what_the_browser_tools_are_for() {
        // A CLI with its own web search will use that instead unless it is told
        // what this browser is. Measured with a plain "open and explore three
        // pages" request: Claude and OpenCode drove these tools, Codex answered
        // from its own web search and Antigravity from memory, and neither of
        // those two ever read the skill. Pointing at the skills is not enough --
        // the model decides whether to bother before it reads anything.
        let text = SERVER_INSTRUCTIONS.to_ascii_lowercase();
        assert!(text.contains("real browser"), "say the browser is real");
        assert!(
            text.contains("watching") || text.contains("screen"),
            "say the user can see it"
        );
        assert!(
            text.contains("rather than fetching or searching the web yourself"),
            "steer off the model's own web tools"
        );
        assert!(text.contains("skills_list"), "still point at the skills");

        // browser_open carries it too, for clients that weigh tool descriptions
        // more heavily than the connect message.
        let tools = tool_definitions();
        let open = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t.get("name").and_then(|v| v.as_str()) == Some("browser_open"))
            .expect("browser_open");
        let description = open
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap()
            .to_ascii_lowercase();
        assert!(description.contains("real browser"));
        assert!(description.contains("not a private fetch"));
        // Only Claude Code showed the connect message: Kimi, OpenCode and agy
        // opened plainly, then waited, snapshotted and closed in separate calls.
        assert!(description.contains("find:{by,value} or snapshot:true"));
        assert!(description.contains("with find, closetab:true makes a one-off lookup one call"));
    }

    #[test]
    fn unknown_tool_maps_to_none() {
        assert!(tool_name_to_method("browser_nope").is_none());
        assert!(tool_name_to_method("navigate").is_none());
    }

    #[test]
    fn hover_position_schema_is_explicit_bounded_and_optional() {
        let tools = tool_definitions();
        let hover = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_hover")
            .unwrap();
        let schema = &hover["inputSchema"];
        assert_eq!(schema["required"], json!(["tabId"]));
        assert!(schema.get("anyOf").is_none());
        assert!(schema.get("not").is_none());
        assert!(schema["properties"].get("ref").is_some());
        assert!(schema["properties"].get("locator").is_some());
        let position = &schema["properties"]["position"];
        assert_eq!(position["additionalProperties"], false);
        assert_eq!(position["required"], json!(["x", "y"]));
        for axis in ["x", "y"] {
            assert_eq!(position["properties"][axis]["exclusiveMinimum"], 0);
            assert_eq!(position["properties"][axis]["exclusiveMaximum"], 1);
        }
    }

    #[test]
    fn shared_terminal_tools_are_workspace_scoped() {
        let tools = tool_definitions();
        for (name, method) in [
            ("terminal_open", "terminal_open"),
            ("terminal_close", "terminal_close"),
            ("terminal_list", "terminal_list"),
            ("terminal_read", "terminal_read"),
            ("terminal_insert", "terminal_insert"),
            ("terminal_execute", "terminal_execute"),
            ("terminal_wait", "terminal_wait"),
            ("terminal_interrupt", "terminal_interrupt"),
        ] {
            let tool = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            assert!(tool["inputSchema"]["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("workspace"))));
            assert_eq!(tool_name_to_method(name), Some(method));
        }
    }

    #[test]
    fn browser_close_needs_only_its_tab() {
        // Claude and GPT-OSS both called browser_close without a workspace and
        // were refused (benchmark R47, round 74's Antigravity check); the tab
        // id names its workspace, and another workspace's tab is still refused.
        let tools = tool_definitions();
        let close = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_close")
            .unwrap();
        assert_eq!(close["inputSchema"]["required"], json!(["tabId"]));
        assert!(
            close["inputSchema"]["properties"]["workspace"]["description"]
                .as_str()
                .unwrap()
                .contains("another workspace is still refused")
        );
        assert_eq!(close["annotations"]["destructiveHint"], true);
        assert_eq!(tool_name_to_method("browser_close"), Some("close"));
    }

    #[test]
    fn browser_file_tools_are_workspace_scoped() {
        let tools = tool_definitions();
        for name in [
            "browser_upload",
            "browser_download",
            "browser_download_status",
            "browser_download_wait",
        ] {
            let tool = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            assert!(tool["inputSchema"]["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("workspace"))));
        }
        assert_eq!(tool_name_to_method("browser_upload"), Some("upload_files"));
        assert_eq!(tool_name_to_method("browser_download"), Some("download"));
    }

    #[test]
    fn p0_browser_tools_have_public_contracts_and_dispatch_mappings() {
        let tools = tool_definitions();
        for (name, method) in [
            ("browser_find", "find"),
            ("browser_click", "click"),
            ("browser_focus", "focus"),
            ("browser_check", "check"),
            ("browser_drag", "drag"),
            ("browser_fill_form", "fill_form"),
            ("browser_press", "press_key"),
            ("browser_dialog", "dialog"),
        ] {
            assert!(tools
                .as_array()
                .unwrap()
                .iter()
                .any(|tool| tool["name"] == name));
            assert_eq!(tool_name_to_method(name), Some(method));
        }
        let find = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_find")
            .unwrap();
        assert_eq!(find["inputSchema"]["properties"]["limit"]["maximum"], 20);
        let name_description = find["inputSchema"]["properties"]["name"]["description"]
            .as_str()
            .unwrap();
        for source in [
            "accessible-name",
            "role",
            "visible text",
            "referenced/associated label",
            "aria-label",
            "alt",
            "title",
        ] {
            assert!(
                name_description.contains(source),
                "missing name source: {source}"
            );
        }
        let press = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_press")
            .unwrap();
        assert_eq!(
            press["inputSchema"]["properties"]["observationTimeout"]["default"],
            3_000
        );
        assert_eq!(
            press["inputSchema"]["properties"]["observationTimeout"]["maximum"],
            10_000
        );
        assert_eq!(
            press["inputSchema"]["properties"]["expectedValue"]["maxLength"],
            65536
        );
        for name in ["browser_type", "browser_check"] {
            let tool = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            let properties = &tool["inputSchema"]["properties"];
            assert_eq!(properties["diagnostics"]["default"], false);
            // Only a submitted type has a result to wait for.
            assert_eq!(properties.get("waitFor").is_some(), name == "browser_type");
            assert_eq!(properties.get("submit").is_some(), name == "browser_type");
        }
        for name in ["browser_press", "browser_click", "browser_wait"] {
            let tool = tools
                .as_array()
                .unwrap()
                .iter()
                .find(|tool| tool["name"] == name)
                .unwrap();
            let properties = &tool["inputSchema"]["properties"];
            assert_eq!(properties["diagnostics"]["default"], false);
            assert_eq!(properties["waitFor"]["additionalProperties"], false);
            assert_eq!(
                properties["waitFor"]["properties"]["titleMatch"]["enum"],
                json!(["exact", "prefix"])
            );
            assert_eq!(
                properties["waitFor"]["properties"]["titleMatch"]["default"],
                "exact"
            );
            assert!(properties["waitFor"]["properties"]["title"]["description"]
                .as_str()
                .unwrap()
                .contains("* is literal"));
            assert_eq!(
                properties["waitFor"]["properties"]["stableFor"]["maximum"],
                2000
            );
        }
    }

    #[test]
    fn snapshot_description_preserves_retained_refs() {
        let tools = tool_definitions();
        let snapshot = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_snapshot")
            .unwrap();
        let description = snapshot["description"].as_str().unwrap();
        // The number is the registry's own. The description said 8 for a
        // month after the window grew to 32, beside a ref argument and a skill
        // that said 32.
        let kept = super::super::snapshot::REF_GENERATIONS_KEPT;
        assert!(description.contains(&format!("Reuse live refs through the next {kept} scans")));
        assert!(ref_prop()["description"]
            .as_str()
            .unwrap()
            .contains(&format!("last {kept} scans")));
        assert!(include_str!("../skills/anbo.md").contains(&format!("Refs survive {kept} scans")));
        assert!(!description.contains("replace older refs"));
    }

    #[test]
    fn the_skill_says_what_the_answers_carry_now() {
        // The skill sent an agent to browser_tabs for a tab its own click had
        // opened, twelve days after the click's answer began to name it, and
        // knew a dormant agent only from a workspace not shown yet.
        let skill = include_str!("../skills/anbo.md");
        for field in ["`openedTabs`", "`openingTabs`"] {
            assert!(skill.contains(field), "{field}");
        }
        assert!(skill.contains("one in a workspace the user paused"));
        let agents = tool_definitions();
        let list = agents
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "agent_list")
            .unwrap();
        assert!(list["description"]
            .as_str()
            .unwrap()
            .contains("one in a workspace the user paused"));
    }

    #[test]
    fn locator_contracts_preserve_target_choice_and_workspace_requirements() {
        for tool in tool_definitions().as_array().unwrap() {
            let name = tool["name"].as_str().unwrap();
            let method = tool_name_to_method(name).unwrap();
            let schema = &tool["inputSchema"];
            if super::super::locator_target::supports_locator(method) {
                assert_eq!(
                    schema["properties"]["locator"]["additionalProperties"], false,
                    "{name}"
                );
                assert!(schema.get("not").is_none(), "{name}");
                assert!(
                    !schema["required"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("ref")),
                    "{name}"
                );
                assert!(schema.get("anyOf").is_none(), "{name}");
                assert!(tool["description"]
                    .as_str()
                    .unwrap()
                    .contains("exactly one ref or unique locator"));
            } else if name == "browser_drag" {
                assert!(schema["properties"].get("locator").is_none());
            } else if name == "browser_wait" {
                let props = &schema["properties"]["locator"]["properties"];
                assert!(props.get("timeout").is_none());
                assert!(props.get("includeHidden").is_none());
                assert!(schema["properties"]["state"]["enum"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("absent")));
            }
        }
    }

    #[test]
    fn schedule_tools_need_a_workspace_and_map_to_their_methods() {
        let tools = tool_definitions();
        let schedule_tools: Vec<_> = tools
            .as_array()
            .unwrap()
            .iter()
            .filter(|tool| {
                tool["name"]
                    .as_str()
                    .is_some_and(|name| name.starts_with("schedule_"))
            })
            .collect();
        assert_eq!(schedule_tools.len(), 4);
        for tool in schedule_tools {
            let name = tool["name"].as_str().unwrap();
            assert_eq!(tool_name_to_method(name), Some(name));
            assert!(tool["inputSchema"]["required"]
                .as_array()
                .unwrap()
                .contains(&json!("workspace")));
        }
        assert!(include_str!("../skills/anbo.md").contains("## Scheduled tasks"));
    }

    #[test]
    fn agent_tools_require_explicit_workspace_and_use_agent_prefix() {
        let tools = tool_definitions();
        let agent_tools = tools
            .as_array()
            .unwrap()
            .iter()
            .filter(|tool| {
                tool.get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.starts_with("agent_"))
            })
            .collect::<Vec<_>>();
        assert_eq!(agent_tools.len(), 6);
        for tool in agent_tools {
            assert!(tool["inputSchema"]["required"]
                .as_array()
                .is_some_and(|required| required.contains(&json!("workspace"))));
        }
    }

    #[test]
    fn a_drag_can_pan_inside_one_element_found_by_locator() {
        // Every measured canvas drag on Maps and TradingView was a pan inside
        // one element, reached by find(css:canvas) after a missed selector;
        // with a locator on drag the miss goes straight to the drag.
        let tools = tool_definitions();
        let drag = tools
            .as_array()
            .unwrap()
            .iter()
            .find(|tool| tool["name"] == "browser_drag")
            .unwrap();
        assert_eq!(
            drag["inputSchema"]["properties"]["locator"]["type"],
            "object"
        );
        assert_eq!(drag["inputSchema"]["required"], json!(["tabId"]));
        assert!(drag["description"]
            .as_str()
            .unwrap()
            .contains("pans inside that one element"));
    }
}
