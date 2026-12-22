---
name: anbo
description: How to drive Anbo from an agent CLI. The essentials for browser work come first; workspace isolation, files, terminals, other agents and the finer browser behaviour are sections you read only when a task needs them.
sections: on-demand
---

# Working inside Anbo

Anbo provides a real browser, terminals and other agents through MCP. Use your
own workspace root or assigned space id wherever `workspace` is required,
never whichever workspace the user is viewing. Other browser calls use `tabId`;
a tab works only from its own workspace: `browser_tabs {workspace}` lists yours,
and a call on another workspace's tab is refused.

Five browser patterns:

1. **Open and read.** `browser_open {url, workspace}` returns `tabId` and
   `controlId`. Add `find: {by:"role", value:"heading"}` or `snapshot:true`
   for an initial read after document commit in the same call. Check `readOk`;
   `readError` keeps the new tab for recovery, so do not open a duplicate.
   One-shot research: `browser_open {url,workspace,snapshot:true,closeTab:true,endSession:true}`.
   Or replace snapshot with `find:{by:"text",value:"India",ancestors:"row"}`.
   Use this instead of open + read + close when no follow-up interaction is needed.
   `closeTab` only closes the new tab after a successful read; returned refs then
   cannot be reused. Omit it when you need to click, inspect more, or show the user.
2. **Discover once, act directly.** Use `browser_find` for unknown targets or
   `browser_snapshot` for unfamiliar structure (paged with `offset`). Otherwise
   pass one live `ref` or unique `locator`, e.g. `{by:"label",value:"Email",exact:true}`.
   Use observed names in the page's language, never guessed CSS or translations.
   `exact:true` requests a full name match. Ambiguous errors carry candidate refs;
   choose the intended one without another find, never blindly the first.
   Refs survive 32 scans while their node and identity survive, not navigation
   or replacement. On `stale_ref`, rediscover, or use the ref it names for the one
   element that replaced it; no similar target is clicked silently.
3. **Act and observe.** Type/click return menu or autocomplete items in `revealed`;
   use their refs. A click also returns status or alert text it posted in
   `announced`. Type verifies the immediate value; autocomplete may use guarded
   native key events when a value-only fill opens nothing. Append is never replayed.
   To search, `browser_type {ref,text,submit:true,waitFor}` types and presses
   Enter in one call. A separate Enter uses `browser_press` with the input `ref`,
   `expectedValue` and a result `waitFor`.
   Navigation-shaped replies already carry `page.url` and `page.title`; a new page
   adds `page.hints` with its `heading` and `results` (title links with refs).
   `waitFor:{url,title,text,timeout}` checks the result; URL supports globs, text
   is a visible substring, title is exact (`*` is literal). A changing title can
   use `titleMatch:"prefix"`. `browser_navigate` takes the same `waitFor` and
   answers once the new page matches, so it needs no `browser_wait` after it.
   Streaming pages need explicit readiness, not
   `networkIdle`. `matched:true,stable:false` means matched but not stable.
   A timeout after dispatch must not trigger blind resubmission.
4. **Read facts together.** `browser_find` and `browser_get_text` accept
   `ancestors:"row"` for the nearest table/ARIA row or `ancestors:N` for explicit
   levels. No row never means the whole page. Shared blocks use `blockRef`.
   `browser_get_property` reads live `paused`, `currentTime`, `value`, `checked`
   and other allowed properties without eval; a press or click on a player
   already returns them in `media`, and landing on a playing player adds
   `page.media`. Screenshot checks visual state (`fullPage:true` for the whole
   page); console logs and `browser_network_requests` help diagnose failures.
   Absence/hints describe observed state, not guaranteed future absence or
   unique substitute targets. Bound retries.
5. **Finish.** Put `endSession:true` on the last successful call. Use
   `browser_close {tabId,workspace,endSession:true}` to close a task tab, or a final
   read to leave it for the user. Ending control removes cursor/badge, not tabs.

Screenshots live in `.anbo/artifacts/browser/<task-folder>/`: reuse `context`
per task, `label` per image, and the returned path. Downloads use `.anbo/downloads/`;
uploads must stay inside your workspace. Never use another workspace's files,
cookies or sessions as test data. Read the relevant section below for details.

## Browser details

### Screenshot artifacts

For example, `browser_screenshot {tabId, context:"youtube-playback", label:"after-pause", format:"jpeg"}`
groups related captures in a readable task folder. Keep the context identical
throughout the task, and choose a short label for each state being verified.
Folders use `<UTC-date>_<task>_<run-id>` and contain numbered images and
`manifest.jsonl`. Optional `workspace` verifies the tab root, never redirects output.
Use a new context for a different task. Folder identity is scoped to the active
browser control session and workspace; a new session, app restart, ten minutes
without a capture, or bounded cache eviction starts a new run folder. Parallel
agents do not share runs. Calls without context group by host, not inferred intent.
Captures always write a file, even when returned inline. `inline:false` only
omits the reply image. Existing files are neither moved nor deleted. Grouping
does not reduce disk usage. Metadata stores source origin only, never URL
credentials, path, query or fragment; avoid putting secrets in context/label.
Read `metadataRecorded` and any warning: if the image saved but its manifest
failed, keep the returned path instead of automatically taking another shot.

### Form filling

`browser_fill_form {tabId, fields: [{locator, text}, {locator, checked: true},
{ref, option}]}` runs type, check or select per field in order. It stops at the
first failure and names the fields already done; submit separately with
`browser_click` or `browser_press`.

Choose a `<select>` option with `browser_select_option` or a field's `option`,
not by clicking the select or pressing arrow keys: the browser's own option
list never shows in a snapshot. The select's snapshot line names its choice as
`[selected="..."]`.

Refs are generation-scoped. A reused link whose resolved URL changes also
returns `stale_ref`, including refs inside that link, as do controls in
recognizable list items, rows and cards whose identity changed; large or
unrecognized containers keep only node identity protection. Re-find controls
after replacing a list and verify the current item before acting. A capped scan
or skipped frame does not prove absence: inspect `nodeLimitReached`,
`skippedFrames` and the timeout's coverage diagnostics. A lookup that read the
whole page and found the element absent, or only not rendered, ends early with
`not_found`; `timeout` means the deadline came first. A miss that ran to its
whole timeout says why it did not end early: a timeout you set (waited out in
full), a tab still loading, or a page that kept changing its structure. On a
Chrome or Edge tab of the user's that is not shown, a find or wait that runs
out of time says so: its browser runs a hidden page's timers about once a
second, so retry with a longer timeout. A tab you opened or acted in runs at
full speed, shown or not. Open Shadow DOM and child frames are searched; CSS descendant
combinators do not cross a shadow boundary.

`locator` on a single-target action, for example `browser_click: {tabId,
locator: {by: "role", value: "button", name: "Search", exact: true}}`, requires
one unique match across the bounded scan and creates fresh refs; ambiguous or
incomplete scans dispatch no input, and `locator.timeout` bounds the lookup only.
To wait without a ref: `browser_wait: {tabId, locator: {by: "testId", value:
"loading"}, state: "absent", timeout: 5000}`; hidden matches are included,
`hidden` accepts absence or one non-rendered match, `absent` requires none, and
`minCount` waits for several. Do not mix locator waits with ref, text, URL,
loadState or waitFor.

A control session is a contract with you, not with a tab: one `controlId`
covers every tab you open or act on, and browser results repeat it. Never
invent one from a tabId, and never look for a start tool: your first action
on a tab paints it as yours. `endSession: true` on a successful last call
releases it at once (an error leaves it, so you can recover). A session you
leave alone is drawn as idle after a minute and a half, released after ten
minutes of silence or when your terminal turn ends, and a new task starts a
new session by itself. Another agent acting on your tab takes it over: the
tab follows whoever acted last.

Postconditions: with `waitFor`, `browser_press` returns only `postcondition`,
without the Enter observation flags; read `postcondition.matched`. A failed postcondition does not undo a click or
submit. A click or `browser_press` whose page opened a tab names it in
`openedTabs` (`tabId`, `url`) and counts one not there yet in `openingTabs`,
which `browser_tabs` lists once it is. Go on in that tab instead of clicking an
equivalent link again: a popup does not navigate the source tab. A target that
moves, hides, disables or gets covered after pointer movement returns
`input_not_ready` before mouse-down; a double-click can stop after its first
click and reports how many clicks were dispatched. Failure never means no input
reached the page.
Use `browser_click` with `clickCount: 2` for a double-click.
Fill and select verify the final value without waiting for a stationary box;
visibility, enabled/editable and identity checks still apply. A mismatch after
dispatch is not permission to repeat the input.

Page titles: `browser_page_info` defaults to fast native metadata
(`titleSource: native`); `titleSource: document` reads the DOM title. Snapshot
titles are document titles. When waiting for a title you just read, pass the
same source. `browser_page_info` also returns `loading` and `pendingUrl`; while
loading, `url` is the last committed address.

`browser_get_text` reports `source` and `visible`; a hidden accessible label is
not proof of live state, especially for auto-hiding media controls. For those,
hover the video once, then hover the same ref at `position: {x: 0.6, y: 0.5}`
(entering from outside or repeating the exact center can leave controls
hidden), start a bounded `browser_wait` for the clock ref to become visible, and
read the clock element itself. Verify playback with two visible clock readings;
distinguish ads, paused playback and hidden UI before calling a video frozen.
Charts can expose axis labels without the plotted value: verify with a
screenshot when semantics are not enough. Screenshots cover the viewport unless
`fullPage:true`, which captures the whole page up to 16384 device pixels tall
(`fullPageCut` says where a taller page stops; without a label the file is named
full-page). They exclude remote-control effects and do not replace
postcondition checks.

`browser_drag` takes two refs, or the same ref twice with `sourcePosition` and
`targetPosition` as fractions of the element to pan inside it, or a `locator`
with both positions to pan inside one element straight from a missed find.
Both points must be visible; nothing is retried automatically. A point that is
covered or off screen is refused with what covers it and, as fractions of the
element to pass back, the free stretch of that row and column and the part of
the element on screen (a map's canvas is often larger than the viewport); a
drag answers once the same block has held for 1.5 s ("unchanged for 1.5 s").
A click or hover refused as covered names what covers it, such as a cookie
dialog. `browser_emulate` lays a page out
as another device would; `width: 0` clears it, it survives navigation, and it
never resizes the application window. Its reply's `seenByPage` is what the page
itself reads (`innerWidth`, `innerHeight`, `devicePixelRatio`,
`maxTouchPoints`): a page with no viewport meta lays a phone out 980 px wide.
`browser_press` modifiers are per call: pass the whole combination on every key
event, or write it into `key` as `"Control+A"` (`"Ctrl+Shift+K"` and
`"Control++"` work too). Key names match in any case; send one key per call.
`keyAction` is `press` by default,
or `down`/`up`; only `press` supports postconditions and Enter observation.
`browser_dialog` clicks a ref
and answers the alert, confirm or prompt it raises, reporting `clickDispatched`
and `dialogOpened` separately. A plain `browser_click` that opens one dismisses
it, so it cannot block the page, and names it in `dialog`; to accept it, use
`browser_dialog` on the same ref. `browser_download` arms exactly one download and
clicks a ref; a `timedOut` result from `browser_download_wait` is normal for a
large file and keeps the `downloadId`, so poll it again rather than arming a
second download. `browser_console_logs` returns up to 50 recent bounded
messages, uncaught errors and unhandled rejections from the main document and
reachable frames. `browser_network_requests` lists the last 200 requests of a
tab, newest last (method, URL, type, status, size, ms, error), with a URL
`filter` and a `limit`. A Chrome or Edge tab lists them from extension 0.5.4
on and from when Anbo connected to it: until its page loads again the reply's
`note` says that load is missing (`browser_reload` lists it), and an older
extension's tab says how many requests it could not list. Its URLs show
`<REDACTED>` for query values shaped like a credential (a token, key, secret,
password, session or signature parameter, or a token-like value); Anbo's own
tabs show URLs whole.

A workspace with a Chrome or Edge profile approved opens new tabs in that
profile. `browser_open`'s `profile` chooses another: a profile's name (or id),
or `"built-in"` for Anbo's own browser, which has its own logins. Where such
profiles are approved, `browser_tabs` lists the choices as `browsers`; with
several approved `profile` is needed. Use the browser the user named, else the
default; Anbo never opens the page under another login by itself.
A Chrome or Edge action that times out keeps its tab, but may still finish in
the page: read the page before repeating it. Clicks, hovers, drags and
screenshots are real on a page nobody sees, so no tab needs to come forward for
them. Should its browser refuse the pointer all the same, the answer carries
`pageHidden: true` and a `note` with the input that ran instead; check the
result then.
`browser_close` on a Chrome or Edge tab closes it in that browser too, and one
the user closes there closes in Anbo. A tab a page there opens (a `target=_blank` link, `window.open`) becomes an Anbo tab of
its own, in the background when your click opened it: the click's answer names
it in `openedTabs`.

When the active workspace has no tabs, `browser_open`, `terminal_open` and
`agent_spawn` display their first tab automatically (`placement:
visible-first-tab`); any existing tab keeps later opens in the background, and
an inactive workspace is never activated. Which tab is in front is the user's
choice, also while they watch you work. When they should look at a page now, as
one they asked to see or have to sign in on, call `browser_show: {tabId}` or
open it with `show: true`; `shown: false` comes with the reason, and then tell
them where to look. Never use it just to act or to capture. `activeTabId: null`
is normal while a terminal is in front. `automationTarget` is the workspace's
routing selection, not proof of a live session; `automationActive` says whether
one is running.

## Design feedback

The user can mark up a page in Anbo's browser directly: boxes, arrows,
sketches and picked elements, each with a numbered badge and an optional note.
When they send it, you receive one message that names the page, the annotated
capture (`.anbo/artifacts/design/<name>.png`, or `.jpg` for a very large
viewport) and a JSON document next to it, followed by the numbered notes. Open
the image to see the marks; the numbers on it match the list in the message
and the `marks` array in the JSON.

Each JSON mark carries `kind` (`box`, `pick`, `arrow` or `pen`), `note`,
`rect` in document CSS pixels, `viewport` in viewport CSS pixels (multiply by
`viewport.dpr` for image pixels), `inViewport`, and for marks on an element an
`element` object with `tag`, `role`, `name`, `text`, `selector`, `testId` and
a ready-made `locator` you can pass straight to `browser_find` or a
single-target action. Prefer the locator over the raw pixel geometry; the
selector is a bounded path and may drift after your own edits.

While design mode is on, that tab's input tools return `input_not_ready` with
a `design_mode` reason, because the drawing layer sits over the page. Reading,
finding, navigating and reloading keep working, and `browser_screenshot`
captures the page without the marks. Do not retry input against it; act on
the feedback in the code, then reload the page and verify. Anbo's own overlay
elements never appear in snapshots or find results.

## Terminals

`terminal_open` and `terminal_execute` drive **shared** terminals, not the ones
other agents are typing in. Anbo refuses commands aimed at an agent's own CLI
terminal on purpose. `terminal_execute` queues a command and returns an
`executionId`; call `terminal_wait` for the result instead of polling output.

`terminal_list` shows the shared terminals in a workspace. `terminal_open` adds
one and requires a purpose-specific title such as Dev Server or Tests. Only
that terminal is yours to close: `terminal_close` refuses user-created
terminals and agent CLI terminals, and refuses yours while it is busy (unsent
input, a command still running, or a program in it, which the answer names)
unless you pass `force: true`, which ends its shell and everything running in
it. A terminal you opened stays yours: it stays in
`terminal_list` after an agent CLI ran in it (while that CLI runs it also
shows in `agent_list`), and `terminal_close` closes it once the CLI ended.

Every execute needs an idle prompt. Anbo revalidates that the PTY is attached,
sitting at a prompt, and free of a foreground job immediately before writing,
so a busy or exited terminal fails instead of running half a command.
A prompt that holds a line nobody submitted takes no command either
(`terminal_input_pending`), and `terminal_list` marks such a terminal with
`unsubmittedInput`. `"user"` means the user typed it, brought it back from
history, or began a block the shell still waits to see closed: it is theirs,
so leave it there, do not wait on it, and run your command in another terminal
or open one. `terminal_interrupt` refuses to clear
it. `"tool"` is input staged with `terminal_insert`, which `terminal_interrupt`
without an `executionId` clears.
A new terminal reads `starting` until its shell shows its first prompt. A
command given to `terminal_execute` then waits for that prompt. A terminal
restored from the last session reads `dormant` until something starts it, and
one whose shell could not start reads `failed` with the reason;
`terminal_execute` starts either and runs the command once its prompt shows.
`terminal_read` leaves a dormant terminal asleep and answers
`terminal_unavailable`, as it has no output yet.
`terminal_insert` refuses, and `terminal_interrupt` sends no Ctrl+C, since one
that early can end the shell; try again once `terminal_list` shows it idle.
A command that never went out ends `dispatch_failed`, and `dispatchError`
says why, such as every live terminal buffer in use (47 by default, 16 to 48
with the scrollback setting, shared by all workspaces; each live agent holds
one). When it says nothing was sent, act on it, then run the command again.
A line the shell reads as unfinished, such as one with an open quote or
bracket, ends `dispatch_failed` too: Anbo cancels it with Ctrl+C rather than
leave the shell waiting for more, so correct it and run it again.
`terminal_wait` keeps the exit code, completion reason and output of one
`executionId`, so a later command cannot overwrite the answer you were
waiting for. A long burst of output can lose its start in the terminal itself;
`reset: true` then says the output does not start at the command. Each call
cuts that output to its own `maxChars`, keeping the start and the latest part
around a note of what was left out (under 400 characters, only the latest);
`terminal_read` from `omittedCursor` reads that part. `durationMs` counts
from when the command was typed, and `queuedMs` is the wait for the shell
before that. One call waits at most 50 s; call again for a longer job. `terminal_interrupt` cancels a specific execution, including one still
queued, or sends Ctrl+C when you omit the `executionId`. On Windows a program
the shell starts just as the Ctrl+C arrives can miss it; Anbo then sends one
more (at most two more, and never to a program that was already running when
one came), and `terminal_wait` reports `interruptResent`. A program can catch
Ctrl+C and run on, so `terminal_wait` says `interrupted` only when the command
ended within 3 s of the last Ctrl+C, and otherwise `exited` with
`endedAfterInterruptMs`. The exit code is the one its shell reported: a
native program a Ctrl+C reached usually gives its own code, such as
-1073741510 (0xC000013A) for ping, while a stopped PowerShell command, or the
same program stopped twice in a row, reads 1. Go by `interrupted`, not the
code. When none of the command's programs has been left for 2 s and its shell
has marked no end 5 s after the Ctrl+C, the execution ends with
`endUnconfirmed: true` and no exit code (`exited` when one of its programs
still ran 3 s after the Ctrl+C, else `interrupted`), and the terminal is yours
again; `terminal_read` shows what happened. `outputStalled: true` on a wait means
Anbo is fetching that terminal's latest output again: wait again. A Windows
batch file asks "Terminate batch job (Y/N)?" after a
Ctrl+C, where another Ctrl+C means no and the batch runs its next step;
`terminal_interrupt` answers yes for you. A pager such as less ignores Ctrl+C;
`terminal_interrupt` quits it with q (`quitPager`). Run git with `--no-pager`.

`terminal_read` returns a redacted bounded increment; reuse its cursor to
receive only newer output. Read `hasMore` for unread output, `historyTruncated`
for omitted history, and `reset` or `replayed` for a repainted buffer, rather
than assuming the text in front of you is the whole story. `terminal_insert`
types one line without pressing Enter, which is how you stage input for the
user to review, or answer a prompt that is not a shell command.

## Other agents

`agent_list` shows the agents in a workspace and whether each is idle. An
agent restored from the last session whose workspace has not resumed yet, or
one in a workspace the user paused, lists as `dormant`, and as `resuming`
while its CLI comes back; `agent_send`, `agent_read` and `agent_wait` resume a
dormant one, so never start another in its place.
`agent_send` gives one an instruction; it waits for the agent to be ready
rather than typing over a running task. On a busy machine an agent can take a
long message in more slowly than your timeout: the result then says
`delivery: "typing"`, and Anbo finishes typing it and presses Enter itself, so
do not send it again. `agent_spawn` starts a new one; with `worktree: true` it
works in its own git worktree, a branch `anbo/<its name>` in a folder beside
the repository, so agents changing the same repository do not overwrite each
other (`agent_list` shows each one's `worktree`; uncommitted changes in the
workspace do not go with it, and its commits stay on its branch for the user
to merge). Once a CLI you spawned
has ended, its terminal stays in `terminal_list` as yours and `terminal_close`
closes it. One stuck at a question of its own, such as an update or trust
prompt, never takes `/exit`: `terminal_close` with `force: true` on its
terminal ends it. Never end an agent by killing its process. Some CLIs are
capped: OpenCode allows two at once, so a third
`agent_spawn` is refused rather than risking an out-of-memory crash. Short of
memory, Anbo refuses new terminals, agents and tabs with `resource_exhausted`
(a Chrome or Edge tab asks the least); close what you no longer need before
you retry, not in a loop.
On a memory-constrained machine, test one CLI and one heavy browser tab at a
time. Finish and exit the test CLI, verify cleanup, then start the next one.
Treat `agent_wait` as a coordination signal; confirm the requested final output
and artifacts before declaring the task complete.

`agent_status` gives one agent's callsign, CLI, working or waiting state, tab,
and discovered resume session. Agent ids are readable and workspace scoped,
such as `lucian-claude:14` or `claude:14`, and `agent_list` also returns the
name each one goes by, which is what to use when addressing it. `agent_read`
returns a redacted bounded increment of an agent's terminal without consuming
it; reuse the cursor for newer output, and treat `reset` as a sign that history
changed rather than as new work.

There is no agent close tool, deliberately. Ending another agent's session
stays the user's call, so deliver your instruction and leave the tab alone.

## Scheduled tasks

Scheduled tasks send a prompt later or on a schedule, as the user's own
Scheduled tasks in Anbo do. `schedule_create {workspace, prompt, schedule}`
makes one: `schedule` is `{type:"once", at:"2026-12-19T09:30"}` (local time),
`{type:"daily", time:"09:30", weekdays:[1,2,3,4,5]}` (0 is Sunday; omit
`weekdays` for every day) or `{type:"interval", everyMinutes:360}`. Called from
an agent in that workspace, each run continues your own conversation by
default: the prompt arrives as a new message to you, so write it as the
instruction you will want then, not as a note to yourself. `freshSession: true`
starts each later run in a fresh session of your CLI in the same tab. With
`bindToCurrentThread: false` every run starts a new agent from the workspace's
launcher (`agent` as `agent_spawn` takes it, `worktree: true` for a worktree of
its own). `sendMode: "queue"` (the default) waits until the agent is idle;
`"auto"` joins a turn already running.

Runs happen only while Anbo is open; one missed while it was closed runs once
when it opens again. A run still going when the next is due makes that one
skip. The user sees every task in Scheduled tasks, is told when an agent made
one, and may change or delete it, so call `schedule_list` before
`schedule_update` or `schedule_delete`, and only change tasks you were asked to
or made yourself. Do not schedule work the user did not ask for.

## Skills

`skills_list` gives every skill in this workspace with a one-line description
and, for skills read on demand, their section titles. `skills_read` returns a
skill in full, or its essentials plus a section index for one that reads on
demand, or one section when you pass `section`. Check the list before solving
something from first principles; a project's own procedures live there, and
following them matters more than being clever.

To add one, create `.anbo/skills/<name>/SKILL.md` with frontmatter carrying a
`name` and a `description`, then the instructions. Names are lowercase letters,
digits and single hyphens. Add `sections: on-demand` to the frontmatter to have
a long skill read as essentials plus sections. A workspace skill replaces an
Anbo built-in of the same name, so this page can be corrected for a project
that works differently.
