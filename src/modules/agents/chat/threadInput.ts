import type { ThreadAgentId } from "@/modules/terminal/lib/leafView";
import {
  readTerminalScreen,
  terminalUsedHere,
  writeToSession,
} from "@/modules/terminal/lib/terminalBridge";
import { requestTerminalAutomation } from "@/modules/terminal/lib/terminalAutomationBridge";
import { useAgentStore } from "@/modules/agents/store/agentStore";
import { remoteForward } from "@/modules/remote/forward";
import { invoke } from "@tauri-apps/api/core";
import {
  type ClaudeMode,
  claudeScreenMode,
  cliFooterModel,
  parseTerminalPrompt,
  sameAsk,
  samePrompt,
  type TerminalPrompt,
} from "./terminalPrompt";

export type ThreadAgent = ThreadAgentId;

/** A file going with the next message: the agent reads it by its path. */
export type Attachment = { path: string; name: string; image: boolean };

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|heic|svg)$/i;
export const IMAGE_LIMIT = 10 * 1024 * 1024;
export const FILE_LIMIT = 50 * 1024 * 1024;
/** Pasted text this long goes as a file instead. */
export const LONG_PASTE = 32 * 1024;

export function attachmentFor(path: string): Attachment {
  const name = path.split(/[\\/]/).pop() || path;
  return { path, name, image: IMAGE.test(name) };
}

/** Saves a pasted file (a screenshot, long text) where the agent can read it. */
export async function saveAttachment(
  file: Blob,
  name: string,
): Promise<Attachment> {
  const limit = IMAGE.test(name) ? IMAGE_LIMIT : FILE_LIMIT;
  if (file.size > limit) {
    throw new Error(
      `${name} is larger than ${Math.round(limit / 1024 / 1024)} MB`,
    );
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const path = await invoke<string>("anbo_chat_save_attachment", bytes, {
    headers: { "x-name": encodeURIComponent(name) },
  });
  return { ...attachmentFor(path), name };
}

function quotePath(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

/** The message as typed into the CLI: the text, then the attached paths. */
export function composeMessage(
  text: string,
  attachments: Attachment[],
): string {
  const body = text.trim();
  if (!attachments.length) return body;
  const paths = attachments.map((file) => quotePath(file.path)).join(" ");
  return body ? `${body} ${paths}` : paths;
}

// One path at the end of a message: quoted, or without spaces. A drive path,
// or any path in a folder named attachments (where pasted files are kept).
const TRAILING_PATH =
  /\s*(?:"((?:[A-Za-z]:[\\/]|\/)[^"]+)"|((?:[A-Za-z]:[\\/]|\/)\S+))$/;
const SAVED_PREFIX = /^[0-9a-f]{8}-/;

/**
 * Splits the paths `composeMessage` put at the end of a message from its
 * text, so a sent message shows its files as files. A path at the end that
 * the user typed is shown the same way.
 */
export function splitAttachments(message: string): {
  text: string;
  files: Attachment[];
} {
  const files: Attachment[] = [];
  let text = message.trimEnd();
  for (
    let found = TRAILING_PATH.exec(text);
    found;
    found = TRAILING_PATH.exec(text)
  ) {
    const path = found[1] ?? found[2];
    if (!/^[A-Za-z]:/.test(path) && !/[\\/]attachments[\\/]/i.test(path)) break;
    const file = attachmentFor(path);
    files.unshift({ ...file, name: file.name.replace(SAVED_PREFIX, "") });
    text = text.slice(0, found.index).trimEnd();
  }
  return { text, files };
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends a message to the agent the way the user would type it. One line goes
 * through agent_send, which waits for the CLI to show what was typed before
 * pressing Enter. More lines go as one bracketed paste, which Claude Code and
 * Codex both take as a single message, then Enter.
 *
 * A steer, sent while the agent works, goes as a paste too: agent_send waits
 * for a quiet screen, and a working CLI's spinner never stops, so the steer
 * would only land once the turn had ended. The CLI queues what is pasted and
 * reads it at its next step.
 *
 * `here`: the user sends it from this window, not a page or a schedule.
 */
export async function sendThreadMessage(
  spaceId: string,
  leafId: number,
  message: string,
  { steer = false, here = true }: { steer?: boolean; here?: boolean } = {},
): Promise<void> {
  const remote = remoteForward();
  if (remote) {
    await remote("thread.send", [spaceId, leafId, message, { steer }]);
    return;
  }
  if (here) terminalUsedHere(leafId);
  if (!steer && !message.includes("\n")) {
    const response = await requestTerminalAutomation("agent_send", {
      workspace: spaceId,
      agentId: `agent:${encodeURIComponent(spaceId)}:${leafId}`,
      message,
    });
    if (response.error) throw new Error(response.error.message);
    return;
  }
  // A shell would take the paste for commands once the agent has quit.
  const session = useAgentStore.getState().sessions[leafId];
  if (!session) throw new Error("The agent is not running in this tab");
  // OpenCode shows its input before it takes an Enter (agent_send waits for
  // the same row).
  if (!steer && session.agent === "opencode")
    await screenUntil(leafId, (s) => !!cliFooterModel(s, "opencode"), 10_000);
  const text = message.replace(/\r\n?/g, "\n");
  if (!writeToSession(leafId, `\x1b[200~${text}\x1b[201~`, "user")) {
    throw new Error("The agent's terminal is closed");
  }
  // Let the CLI take the paste before Enter, or Enter lands inside it.
  await delay(Math.min(1_200, 250 + text.length / 40));
  if (!writeToSession(leafId, "\r", "user")) {
    throw new Error("The agent's terminal is closed");
  }
}

/** Stops the agent's current turn: Esc, as in its terminal. */
export function interruptAgent(leafId: number): boolean {
  const remote = remoteForward();
  if (remote) return fire(remote, "thread.interrupt", [leafId]);
  return writeToSession(leafId, "\x1b", "user");
}

/** Ctrl+C, for an agent that goes on after Esc. */
export function forceStopAgent(leafId: number): boolean {
  const remote = remoteForward();
  if (remote) return fire(remote, "thread.forceStop", [leafId]);
  return writeToSession(leafId, "\x03", "user");
}

/** A key sent from the remote page: Anbo presses it; the page goes on. */
function fire(
  remote: NonNullable<ReturnType<typeof remoteForward>>,
  method: string,
  args: unknown[],
): boolean {
  void remote(method, args).catch(() => {});
  return true;
}

const squash = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Picks option `index` of the question the agent shows in its terminal: moves
 * down to it and presses Enter. It only presses keys when the terminal shows
 * that question and that option, so a key never lands in another dialog.
 */
export async function answerQuestion(
  leafId: number,
  question: string,
  options: string[],
  index: number,
): Promise<boolean> {
  const remote = remoteForward();
  if (remote) {
    return (
      (await remote("thread.answerQuestion", [
        leafId,
        question,
        options,
        index,
      ])) === true
    );
  }
  const screen = squash(readTerminalScreen(leafId, 64) ?? "");
  const asked = squash(question).slice(0, 48);
  const option = squash(options[index] ?? "");
  if (!asked || !option || !screen.includes(asked) || !screen.includes(option))
    return false;
  for (let step = 0; step < index; step += 1) {
    if (!writeToSession(leafId, "\x1b[B", "user")) return false;
    await delay(40);
  }
  await delay(60);
  return writeToSession(leafId, "\r", "user");
}

/** The menu the agent's terminal shows now, if any. */
export function terminalPromptOf(leafId: number): TerminalPrompt | null {
  return parseTerminalPrompt(readTerminalScreen(leafId, 64) ?? "");
}

/** In place of an option: go on to the next of several questions. */
export const NEXT_QUESTION = -1;

/**
 * Picks option `index` of a menu the agent shows in its terminal, such as a
 * permission prompt: only while the terminal still shows that menu, and Enter
 * only once the marker stands on that option, so a key never lands in
 * another screen. In a checklist it ticks the option; `own` is the answer for
 * an option that takes one.
 */
export async function answerTerminalPrompt(
  leafId: number,
  prompt: TerminalPrompt,
  index: number,
  own?: string,
): Promise<boolean> {
  const remote = remoteForward();
  if (remote) {
    const args = own === undefined ? [] : [own];
    return (
      (await remote("thread.answerPrompt", [
        leafId,
        prompt,
        index,
        ...args,
      ])) === true
    );
  }
  const now = terminalPromptOf(leafId);
  if (!now || !sameAsk(now, prompt)) return false;
  if (index === NEXT_QUESTION)
    return !!now.tabs && writeToSession(leafId, "\t", "user");
  if (!now.options[index]) return false;
  const steps = index - now.selected;
  const [back, on] = now.across ? ["\x1b[D", "\x1b[C"] : ["\x1b[A", "\x1b[B"];
  for (let step = 0; step < Math.abs(steps); step += 1) {
    if (!writeToSession(leafId, steps > 0 ? on : back, "user")) return false;
    await delay(40);
  }
  // The CLI redraws the menu after each key; wait until it shows the marker
  // on the option before Enter.
  for (let wait = 0; wait < 15; wait += 1) {
    const moved = terminalPromptOf(leafId);
    if (!moved || !samePrompt(moved, prompt)) return false;
    if (moved.selected === index) {
      if (own !== undefined) return typeOwnAnswer(leafId, moved, own);
      const ticks = moved.options[index].checked !== undefined && moved.tick;
      return writeToSession(leafId, ticks || "\r", "user");
    }
    await delay(60);
  }
  return false;
}

/** Types an answer of the user's own on the marked option, and presses Enter
 *  once the terminal shows it. */
async function typeOwnAnswer(
  leafId: number,
  prompt: TerminalPrompt,
  own: string,
): Promise<boolean> {
  const text = plainLine(own);
  if (!text || !prompt.options[prompt.selected]?.own) return false;
  if (prompt.opens) {
    // Its field opens with Enter; until then a letter could be a key.
    if (!writeToSession(leafId, "\r", "user")) return false;
    if (!(await screenUntil(leafId, () => !opensOf(leafId), 2_000)))
      return false;
  }
  if (!writeToSession(leafId, text, "user")) return false;
  // A long answer wraps in its field, under a box edge.
  const bare = (value: string) => value.replace(/[\s│┃║|]+/g, "");
  const typed = bare(text).slice(-40);
  if (!(await screenUntil(leafId, (s) => bare(s).includes(typed), 3_000)))
    return false;
  await delay(120);
  return writeToSession(leafId, "\r", "user");
}

const opensOf = (leafId: number) => !!terminalPromptOf(leafId)?.opens;

/** One line without control characters: what a field of a menu takes. */
const plainLine = (text: string) =>
  text.replace(/[\x00-\x1f\x7f]+/g, " ").trim();

/** The keys a screen the thread cannot read is answered with. */
export const SCREEN_KEYS = {
  up: "\x1b[A",
  down: "\x1b[B",
  left: "\x1b[D",
  right: "\x1b[C",
  tab: "\t",
  space: " ",
  enter: "\r",
  esc: "\x1b",
} as const;

export type ScreenKey = keyof typeof SCREEN_KEYS;

/** Presses one key in the agent's terminal, or types `text` there. */
export async function pressScreenKey(
  leafId: number,
  key: ScreenKey | null,
  text = "",
): Promise<boolean> {
  const remote = remoteForward();
  if (remote)
    return (await remote("thread.screenKey", [leafId, key, text])) === true;
  // A shell would run the text once the agent has quit.
  if (!useAgentStore.getState().sessions[leafId]) return false;
  const data = key ? SCREEN_KEYS[key] : plainLine(text);
  return !!data && writeToSession(leafId, data, "user");
}

/**
 * Closes the menu the agent shows with Esc, as its footer offers. It presses
 * Esc only while the terminal still shows that menu, then waits for it to go.
 */
export async function cancelTerminalPrompt(
  leafId: number,
  prompt: TerminalPrompt,
): Promise<boolean> {
  const remote = remoteForward();
  if (remote) {
    return (await remote("thread.cancelPrompt", [leafId, prompt])) === true;
  }
  const now = terminalPromptOf(leafId);
  if (!now || !sameAsk(now, prompt) || !now.escape) return false;
  if (!writeToSession(leafId, "\x1b", "user")) return false;
  for (let wait = 0; wait < 15; wait += 1) {
    await delay(60);
    const left = terminalPromptOf(leafId);
    if (!left || !samePrompt(left, prompt)) return true;
  }
  return false;
}

/** Waits until `ok` holds for the terminal's screen, up to `ms`. */
async function screenUntil(
  leafId: number,
  ok: (screen: string) => boolean,
  ms: number,
): Promise<boolean> {
  for (let waited = 0; waited <= ms; waited += 60) {
    if (ok(readTerminalScreen(leafId, 64) ?? "")) return true;
    await delay(60);
  }
  return false;
}

/** OpenCode's model dialog: its search row under the title. */
const OPENCODE_MODELS = /^\s*(?:Search|Select model)\b/m;
/** The variant list OpenCode opens after a model that has variants. */
const OPENCODE_VARIANT = /^\s*Select variant\b/m;

/**
 * Switches OpenCode's model as a person would: `/models`, the model's name in
 * the dialog's search, Enter. OpenCode takes no model name after `/models`
 * (it would go to the model as a message), so each key waits until the
 * screen shows what it expects, and nothing is pressed unless OpenCode's
 * footer shows it idle at its input.
 */
export async function pickOpencodeModel(
  leafId: number,
  label: string,
): Promise<boolean> {
  const remote = remoteForward();
  if (remote) {
    return (await remote("thread.pickModel", [leafId, label])) === true;
  }
  const name = label.trim();
  if (!name || /[\x00-\x1f]/.test(name)) return false;
  const footer = () =>
    cliFooterModel(readTerminalScreen(leafId, 64) ?? "", "opencode");
  if (!footer()) return false;
  // A dialog left open (a model list, a variant list) takes keys first.
  const screen = readTerminalScreen(leafId, 64) ?? "";
  if (OPENCODE_MODELS.test(screen) || OPENCODE_VARIANT.test(screen))
    return false;
  if (footer()?.model.startsWith(`${name} `)) return true;
  if (!writeToSession(leafId, "/models", "user")) return false;
  // The command list shows /models first once it is typed.
  if (
    !(await screenUntil(
      leafId,
      (s) => /\/models\s+Switch model/.test(s),
      1_500,
    ))
  ) {
    // Take the typed command back out of OpenCode's input (Ctrl+U).
    writeToSession(leafId, "\x15", "user");
    return false;
  }
  if (!writeToSession(leafId, "\r", "user")) return false;
  if (!(await screenUntil(leafId, (s) => OPENCODE_MODELS.test(s), 3_000)))
    return false;
  if (!writeToSession(leafId, name, "user")) return false;
  const lower = name.toLowerCase();
  // The highlighted result: "┃ ▪ Big Pickle" (the search row holds the
  // typed name too, without the bar).
  const listed = await screenUntil(
    leafId,
    (s) =>
      s.split("\n").some((row) => {
        const bar = /┃\s*(?:▪\s*)?(.+)$/.exec(row);
        return !!bar && bar[1].trimEnd().toLowerCase().startsWith(lower);
      }),
    2_000,
  );
  if (!listed) {
    // Not in OpenCode's list: close the dialog, change nothing.
    writeToSession(leafId, "\x1b", "user");
    return false;
  }
  await delay(150);
  if (!writeToSession(leafId, "\r", "user")) return false;
  // A model with variants opens "Select variant" next: Enter keeps the one
  // OpenCode marks (its default).
  let variant = false;
  return screenUntil(
    leafId,
    (s) => {
      if (!variant && OPENCODE_VARIANT.test(s)) {
        variant = true;
        writeToSession(leafId, "\r", "user");
        return false;
      }
      return (
        !OPENCODE_VARIANT.test(s) &&
        !!cliFooterModel(s, "opencode")?.model.startsWith(`${name} `)
      );
    },
    4_000,
  );
}

/** The permission mode Claude's footer shows now, if it is on screen. */
export function claudeModeOf(leafId: number): ClaudeMode | null {
  return claudeScreenMode(readTerminalScreen(leafId, 64) ?? "");
}

/**
 * Steps Claude Code's permission mode with Shift+Tab, as a person would, until
 * its footer shows `target`. It presses nothing unless the footer is on
 * screen, and gives up after one full round, so a mode this session does not
 * offer (Full access without the launch flag) leaves the mode where it was
 * found.
 */
export async function setClaudeMode(
  leafId: number,
  target: ClaudeMode,
): Promise<boolean> {
  const remote = remoteForward();
  if (remote)
    return (await remote("thread.setMode", [leafId, target])) === true;
  const start = claudeModeOf(leafId);
  if (!start) return false;
  if (start === target) return true;
  // Claude Code 2.1.35x cycles manual, accept edits, plan, then bypass and
  // auto when the session offers them: five at most.
  for (let press = 0; press < 6; press += 1) {
    const before = claudeModeOf(leafId);
    if (!writeToSession(leafId, "\x1b[Z", "user")) return false;
    // Claude takes up to a second or so to redraw its footer, more while a
    // hidden terminal catches up: a short wait would press again too soon
    // and pass the mode asked for (round 169).
    let now: ClaudeMode | null = before;
    for (let wait = 0; wait < 50 && now === before; wait += 1) {
      await delay(50);
      now = claudeModeOf(leafId);
    }
    if (now === target) return true;
    if (!now) return false;
    if (now === start) break;
  }
  return false;
}

export type SlashCommand = { name: string; hint: string };

/** Commands each CLI takes, as offered when the message starts with "/". */
export const SLASH_COMMANDS: Record<ThreadAgent, SlashCommand[]> = {
  claude: [
    { name: "/model", hint: "Choose the model and effort" },
    { name: "/compact", hint: "Summarize the conversation to free context" },
    { name: "/clear", hint: "Start a new conversation" },
    { name: "/context", hint: "Show what fills the context" },
    { name: "/usage", hint: "Show plan usage and limits" },
    { name: "/review", hint: "Review a pull request" },
    { name: "/init", hint: "Write a CLAUDE.md for this project" },
    { name: "/memory", hint: "Edit memory files" },
    { name: "/agents", hint: "Manage subagents" },
    { name: "/mcp", hint: "Manage MCP servers" },
    { name: "/permissions", hint: "Allow or deny tools" },
    { name: "/resume", hint: "Resume an earlier conversation" },
    { name: "/help", hint: "Show all commands" },
  ],
  codex: [
    { name: "/model", hint: "Choose the model and reasoning effort" },
    { name: "/compact", hint: "Summarize the conversation to free context" },
    { name: "/new", hint: "Start a new conversation" },
    { name: "/status", hint: "Show the session's settings and usage" },
    { name: "/diff", hint: "Show the changes in this folder" },
    { name: "/review", hint: "Review the current changes" },
    { name: "/approvals", hint: "Choose what needs your approval" },
    { name: "/init", hint: "Write an AGENTS.md for this project" },
    { name: "/mcp", hint: "List MCP tools" },
    { name: "/mention", hint: "Mention a file" },
  ],
  // OpenCode 2.6's own list. Dialogs (/agents, /sessions, /themes) open in
  // its terminal; /models opens the thread's model picker.
  opencode: [
    { name: "/models", hint: "Choose the model" },
    { name: "/new", hint: "Start a new session" },
    {
      name: "/variants",
      hint: "Choose the model variant (opens in the terminal)",
    },
    { name: "/review", hint: "Review changes [commit|branch|pr]" },
    { name: "/goal", hint: "Keep working until an objective is met" },
    { name: "/btw", hint: "One-shot answer from the session's context" },
    { name: "/init", hint: "Guided AGENTS.md setup" },
    { name: "/diff", hint: "Open the diff viewer (in the terminal)" },
    { name: "/agents", hint: "Switch agent (opens in the terminal)" },
    { name: "/sessions", hint: "Switch session (opens in the terminal)" },
    { name: "/mcps", hint: "MCP servers (opens in the terminal)" },
    { name: "/status", hint: "View status" },
    { name: "/usage", hint: "View usage" },
    { name: "/help", hint: "Help" },
  ],
  // Antigravity CLI 1.6's own list, the commands that make sense from here.
  antigravity: [
    { name: "/model", hint: "Choose the model and effort" },
    {
      name: "/effort",
      hint: "Set the reasoning effort: /effort low|medium|high|xhigh",
    },
    { name: "/clear", hint: "Start a new conversation" },
    { name: "/compact", hint: "Summarize the conversation to free context" },
    { name: "/plan", hint: "Plan carefully before executing a task" },
    { name: "/goal", hint: "Run until the goal is completely finished" },
    { name: "/btw", hint: "Ask a side question without interrupting" },
    { name: "/rewind", hint: "Rewind to a previous message (in the terminal)" },
    { name: "/fork", hint: "Branch the conversation at this point" },
    { name: "/rename", hint: "Rename the conversation" },
    { name: "/diff", hint: "View uncommitted changes (in the terminal)" },
    { name: "/context", hint: "Show what fills the context" },
    { name: "/usage", hint: "View model quota usage" },
    { name: "/skills", hint: "List available skills" },
    { name: "/mcp", hint: "Manage MCP servers (in the terminal)" },
    { name: "/permissions", hint: "Manage tool permissions (in the terminal)" },
    { name: "/help", hint: "Show commands and keybindings" },
  ],
};
