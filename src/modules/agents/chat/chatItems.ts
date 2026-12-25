/** What an edit carries for its row: its file and the first of its diff lines. */
export type EditMeta = {
  kind: "edit";
  file: string;
  added: number;
  removed: number;
  /** Each starts with "+", "-" or " ". */
  lines: string[];
  /** Diff lines left out after `lines`. */
  more: number;
};

/** A subagent the agent started; the totals come when it finishes. */
export type SubagentMeta = {
  kind: "subagent";
  description: string;
  agentType: string;
  agentId?: string;
  /** Started in the background: its call returned at once and the row
   *  stays running until Claude Code says it ended. */
  background?: boolean;
  durationMs?: number;
  toolUses?: number;
  tokens?: number;
};

export type TodoMeta = {
  kind: "todos";
  todos: { text: string; status: "pending" | "in_progress" | "completed" }[];
};

export type QuestionMeta = {
  kind: "question";
  questions: {
    question: string;
    header: string;
    multiSelect: boolean;
    options: { label: string; description: string }[];
  }[];
};

/** The plan Claude proposed in plan mode, as Markdown. */
export type PlanMeta = { kind: "plan"; plan: string };

/** A note that only marks its turn: the user stopped it. */
export type StoppedMeta = { kind: "stopped" };

/** A message typed while the agent worked, read before its turn ended. */
export type SteerMeta = { kind: "steer" };

/** Claude Code's own message about a failed request. */
export type ErrorMeta = {
  kind: "error";
  error: string;
  status?: number | null;
};

/** The session moved to another git branch. */
export type BranchMeta = { kind: "branch"; from: string; to: string };

/** A command started in the background: it runs until its notification. */
/** A command left running in the background; moved: Claude Code moved it
 * there to read a message the user sent while it ran. */
export type BackgroundMeta = { kind: "background"; moved?: boolean };

/** A /goal a check found met. */
export type GoalMeta = { kind: "goal"; condition: string; reason?: string };

export type ChatMeta =
  | EditMeta
  | SubagentMeta
  | TodoMeta
  | QuestionMeta
  | PlanMeta
  | StoppedMeta
  | SteerMeta
  | ErrorMeta
  | BranchMeta
  | BackgroundMeta
  | GoalMeta;

/** One entry of an agent's chat, as the Rust transcript reader sends it. */
export type ChatItem = {
  id: string;
  kind: "user" | "assistant" | "tool" | "note";
  text: string;
  tool?: string;
  status?: "running" | "done" | "error";
  /** A failed call's error, or a command's output. */
  detail?: string;
  at?: number;
  meta?: ChatMeta;
  /** Images a tool call returned or the user pasted, for `anbo_chat_image`. */
  images?: string[];
  /** An MCP tool's arguments, as indented JSON. */
  input?: string;
  /** Where its record begins in the transcript file. */
  pos?: number;
};

/** What the transcript says about the session as a whole. */
export type ThreadInfo = {
  title?: string;
  branch?: string;
  prs: { number: number; url: string }[];
  derivedFrom: { id: string; via: string }[];
  /** Messages typed while Claude worked that it has not read yet. */
  queued: string[];
  /** The session's /goal as its last check left it. */
  goal?: {
    condition: string;
    met: boolean;
    reason?: string;
    iterations?: number;
  };
};

export type ChatBatch = {
  reset: boolean;
  truncated: boolean;
  items: ChatItem[];
  model?: string;
  effort?: string;
  mode?: string;
  info?: ThreadInfo;
};

export type ChatList = {
  items: ChatItem[];
  /** Older items exist than the first one held. */
  truncated: boolean;
  /** The model the session last answered with. */
  model?: string;
  /** Codex's reasoning effort. */
  effort?: string;
  /** What the agent may do without asking, as its transcript last said. */
  mode?: string;
  info?: ThreadInfo;
  /** Where the earlier messages to load next end, once some were loaded. */
  before?: number;
  /** Items to hold, once earlier messages were loaded on top. */
  keep?: number;
};

/** Items the view holds at most; the oldest go first. */
export const CHAT_KEEP = 600;
/** The same for an agent whose session comes whole (OpenCode, Antigravity):
 *  its items have no place in a file to load earlier ones from. */
export const WHOLE_KEEP = 5_000;

/** How many items go from the front so at most `keep` stay. The items of one
 *  record go together: the first one's place is where earlier ones end. */
function overflow(items: ChatItem[], keep?: number): number {
  const most = keep ?? (items[0]?.pos === undefined ? WHOLE_KEEP : CHAT_KEEP);
  let drop = Math.max(0, items.length - most);
  const gone = items[drop - 1]?.pos;
  while (gone !== undefined && items[drop]?.pos === gone) drop += 1;
  return drop;
}

/** A page of messages from before the ones a thread holds. */
export type EarlierPage = { items: ChatItem[]; before: number; more: boolean };

/** Where the messages before the ones held end; null when none can load. */
export function earlierFrom(list: ChatList): number | null {
  if (!list.truncated) return null;
  return list.before ?? list.items[0]?.pos ?? null;
}

/** Puts a page of earlier messages on top. They stay while the thread goes
 *  on: the list may hold that many more. */
export function prependEarlier(list: ChatList, page: EarlierPage): ChatList {
  const known = new Set(list.items.map((item) => item.id));
  const items = [
    ...page.items.filter((item) => !known.has(item.id)),
    ...list.items,
  ];
  return {
    ...list,
    items,
    truncated: page.more,
    before: page.before,
    keep: items.length + CHAT_KEEP,
  };
}

/**
 * Applies a batch: a reset replaces the list, otherwise an item replaces the
 * one with the same id or joins the end. Unchanged items keep their identity,
 * so their rendered rows are not redrawn.
 */
export function applyBatch(list: ChatList, batch: ChatBatch): ChatList {
  const model = batch.model ?? (batch.reset ? undefined : list.model);
  const effort = batch.effort ?? (batch.reset ? undefined : list.effort);
  const mode = batch.mode ?? (batch.reset ? undefined : list.mode);
  const info = batch.info ?? (batch.reset ? undefined : list.info);
  if (batch.reset) {
    const items = batch.items.slice(overflow(batch.items));
    return {
      items,
      truncated: batch.truncated || items.length < batch.items.length,
      model,
      effort,
      mode,
      info,
    };
  }
  if (batch.items.length === 0) {
    return model === list.model &&
      effort === list.effort &&
      mode === list.mode &&
      info === list.info
      ? list
      : { ...list, model, effort, mode, info };
  }
  const items = list.items.slice();
  const index = new Map(items.map((item, at) => [item.id, at]));
  for (const item of batch.items) {
    const at = index.get(item.id);
    if (at === undefined) {
      index.set(item.id, items.length);
      items.push(item);
    } else {
      items[at] = item;
    }
  }
  const dropped = overflow(items, list.keep);
  return {
    items: dropped ? items.slice(dropped) : items,
    truncated: list.truncated || dropped > 0,
    model,
    effort,
    mode,
    info,
    before: dropped ? undefined : list.before,
    keep: list.keep,
  };
}

/**
 * A tool call's summary with the workspace folder taken off its paths:
 * `D:\repo\app\x.js` reads `app\x.js` and the folder itself reads `.`.
 * Either slash matches, and letter case does not matter on Windows.
 */
export function relativeSummary(text: string, cwd: string | null): string {
  const root = cwd?.replace(/[\\/]+$/, "");
  if (!root || root.length < 3) return text;
  const body = root
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]+");
  const flags = /^[A-Za-z]:/.test(root) ? "gi" : "g";
  return text
    .replace(new RegExp(`${body}[\\\\/]+`, flags), "")
    .replace(new RegExp(`${body}(?![\\w.-])`, flags), ".");
}

export type ChatRow =
  | { kind: "message"; item: ChatItem }
  | { kind: "tools"; id: string; items: ChatItem[] };

/** Messages stay rows of their own; tool calls in a row become one group. */
export function groupRows(items: ChatItem[]): ChatRow[] {
  const rows: ChatRow[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      rows.push({ kind: "message", item });
      continue;
    }
    const last = rows[rows.length - 1];
    if (last?.kind === "tools") last.items.push(item);
    else rows.push({ kind: "tools", id: `tools:${item.id}`, items: [item] });
  }
  return rows;
}

/** What a tool call does, for grouping and for its group's title. */
export type ToolKind =
  | "read"
  | "search"
  | "edit"
  | "command"
  | "web"
  | "browser"
  | "subagent"
  | "todos"
  | "question"
  | "plan"
  | "mcp"
  | "other";

/** An MCP tool's server and name, from its "mcp__server__tool" name. */
export function mcpTool(
  tool: string | undefined,
): { server: string; name: string } | null {
  const match = /^mcp__(.+?)__(.+)$/.exec(tool ?? "");
  return match ? { server: match[1], name: match[2] } : null;
}

export function toolKind(item: ChatItem): ToolKind {
  if (item.meta?.kind === "subagent") return "subagent";
  if (item.meta?.kind === "todos") return "todos";
  if (item.meta?.kind === "question") return "question";
  if (item.meta?.kind === "plan") return "plan";
  if (item.meta?.kind === "edit") return "edit";
  const tool = item.tool ?? "";
  const name = tool.toLowerCase();
  if (/^(read|notebookread|view_image)$/.test(name)) return "read";
  if (/^(grep|glob|ls|search|find|toolsearch)$/.test(name)) return "search";
  if (
    /^(bash|bashoutput|killshell|exec|shell|exec_command|local_shell)$/.test(
      name,
    )
  )
    return "command";
  if (/^(webfetch|websearch|web_search|web_fetch)$/.test(name)) return "web";
  if (name.includes("browser")) return "browser";
  if (mcpTool(tool)) return "mcp";
  return "other";
}

/** One entry of a turn's work: a run of tool calls of one kind, a subagent,
 *  or something the agent wrote between its calls. */
export type WorkEntry =
  | { kind: "group"; id: string; tool: ToolKind; items: ChatItem[] }
  | { kind: "subagent"; item: ChatItem }
  | { kind: "plan"; item: ChatItem }
  | { kind: "steer"; item: ChatItem }
  | { kind: "text"; item: ChatItem };

/** A prompt and what came of it. Notes stand alone. */
export type Turn =
  | {
      kind: "turn";
      id: string;
      /** None for the turn the held items start in the middle of. */
      user: ChatItem | null;
      /** Tool calls and what the agent wrote before its last call. */
      work: WorkEntry[];
      /** What the agent wrote after its last tool call. */
      answer: ChatItem[];
      startedAt?: number;
      endedAt?: number;
      tools: number;
      subagents: number;
      failed: number;
      /** The user stopped it. */
      stopped: boolean;
      /** Stopped, and the user's next message came right after. */
      cutOff?: boolean;
    }
  | { kind: "note"; item: ChatItem };

function groupWork(items: ChatItem[]): WorkEntry[] {
  const entries: WorkEntry[] = [];
  for (const item of items) {
    if (item.kind === "user") {
      entries.push({ kind: "steer", item });
      continue;
    }
    if (item.kind !== "tool") {
      entries.push({ kind: "text", item });
      continue;
    }
    const tool = toolKind(item);
    // The task list and questions have their own cards.
    if (tool === "todos") continue;
    if (tool === "subagent") {
      entries.push({ kind: "subagent", item });
      continue;
    }
    if (tool === "plan") {
      // One plan card per turn: the plan file Claude writes first and the
      // plan it then proposes are the same plan, so the later one stays.
      const earlier = entries.findIndex((entry) => entry.kind === "plan");
      if (earlier >= 0) entries.splice(earlier, 1);
      entries.push({ kind: "plan", item });
      continue;
    }
    const last = entries[entries.length - 1];
    if (last?.kind === "group" && last.tool === tool) last.items.push(item);
    else
      entries.push({ kind: "group", id: `g:${item.id}`, tool, items: [item] });
  }
  return entries;
}

/** Splits the items into turns: each user message starts one. */
export function buildTurns(items: ChatItem[]): Turn[] {
  const turns: Turn[] = [];
  let user: ChatItem | null = null;
  let body: ChatItem[] = [];
  let started = false;
  let stopped = false;
  let later: ChatItem[] = [];
  const close = () => {
    if (!started) {
      for (const item of later) turns.push({ kind: "note", item });
      later = [];
      return;
    }
    let lastTool = -1;
    for (let at = body.length - 1; at >= 0; at -= 1) {
      if (body[at].kind === "tool" || body[at].kind === "user") {
        lastTool = at;
        break;
      }
    }
    const work = body.slice(0, lastTool + 1);
    const answer = body.slice(lastTool + 1);
    const tools = work.filter((item) => item.kind === "tool");
    const times = [user, ...body]
      .map((item) => item?.at)
      .filter((at): at is number => typeof at === "number");
    turns.push({
      kind: "turn",
      id: user ? `turn:${user.id}` : `turn:${body[0]?.id ?? turns.length}`,
      user,
      work: groupWork(work),
      answer,
      startedAt: times.length ? Math.min(...times) : undefined,
      endedAt: times.length ? Math.max(...times) : undefined,
      tools: tools.length,
      subagents: tools.filter((item) => item.meta?.kind === "subagent").length,
      failed: tools.filter((item) => item.status === "error").length,
      stopped,
    });
    stopped = false;
    for (const item of later) turns.push({ kind: "note", item });
    later = [];
  };
  for (const item of items) {
    if (item.meta?.kind === "stopped") {
      if (started) {
        stopped = true;
        close();
        started = false;
        user = null;
        body = [];
      }
      continue;
    }
    if (item.kind === "note" && item.meta?.kind === "branch" && started) {
      later.push(item);
      continue;
    }
    if (item.kind === "note") {
      close();
      started = false;
      user = null;
      body = [];
      turns.push({ kind: "note", item });
      continue;
    }
    // A steer read in the middle of a turn belongs to that turn.
    if (item.kind === "user" && item.meta?.kind === "steer" && started) {
      body.push(item);
      continue;
    }
    if (item.kind === "user") {
      close();
      user = item;
      body = [];
      started = true;
      continue;
    }
    started = true;
    body.push(item);
  }
  close();
  // A stop followed at once by the user's next message: the message cut it off.
  for (let at = 0; at < turns.length - 1; at += 1) {
    const turn = turns[at];
    const next = turns[at + 1];
    if (
      turn.kind === "turn" &&
      turn.stopped &&
      next.kind === "turn" &&
      next.user?.at !== undefined &&
      turn.endedAt !== undefined &&
      next.user.at - turn.endedAt < CUT_OFF_MS
    )
      turn.cutOff = true;
  }
  return turns;
}

/** How soon after a stop a new message counts as cutting the turn off. */
const CUT_OFF_MS = 20_000;

const GROUP_WORDS: Record<ToolKind, [string, string, string]> = {
  read: ["Read", "file", "files"],
  search: ["Searched", "time", "times"],
  edit: ["Edited", "file", "files"],
  command: ["Ran", "command", "commands"],
  web: ["Looked up", "page", "pages"],
  browser: ["Used the browser", "step", "steps"],
  subagent: ["Started", "subagent", "subagents"],
  todos: ["Updated", "task list", "task lists"],
  question: ["Asked", "question", "questions"],
  plan: ["Proposed", "plan", "plans"],
  mcp: ["Called", "MCP tool", "MCP tools"],
  other: ["Used", "tool", "tools"],
};

/** "Read 4 files", "Ran 1 command". An edit group counts distinct files. */
export function groupTitle(tool: ToolKind, items: ChatItem[]): string {
  const [verb, one, many] = GROUP_WORDS[tool];
  let count = items.length;
  if (tool === "edit") {
    count = new Set(
      items.map((item) =>
        item.meta?.kind === "edit" ? item.meta.file : item.text,
      ),
    ).size;
  }
  if (tool === "browser")
    return `${verb}: ${count} ${count === 1 ? one : many}`;
  return `${verb} ${count} ${count === 1 ? one : many}`;
}

/** "8s", "2m 13s", "1h 4m". */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The task list the agent wrote last, if any. */
export function latestTodos(items: ChatItem[]): TodoMeta | null {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const meta = items[at].meta;
    if (meta?.kind === "todos") return meta;
  }
  return null;
}

/** The question the agent is still waiting on: its last AskUserQuestion,
 *  while that call has no answer. */
export function pendingQuestion(
  items: ChatItem[],
): { item: ChatItem; meta: QuestionMeta } | null {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (item.kind === "user") return null;
    if (item.meta?.kind === "question")
      return item.status === "running" ? { item, meta: item.meta } : null;
  }
  return null;
}

/** "claude-opus-5-5" reads "Opus 5.5"; other names stay as they are. */
export function modelLabel(model: string | undefined): string | null {
  if (!model) return null;
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?(?:-\d{8})?(\[1m\])?$/.exec(
    model,
  );
  if (claude) {
    const family = claude[1][0].toUpperCase() + claude[1].slice(1);
    const version = claude[3] ? `${claude[2]}.${claude[3]}` : claude[2];
    return `${family} ${version}${claude[4] ? " 1M" : ""}`;
  }
  return model;
}

/**
 * What a turn did, in a few words: "Read 3 files, ran 2 commands". The kinds
 * come in the order the turn first did them.
 */
export function workSummary(work: WorkEntry[]): string {
  const byKind = new Map<ToolKind, ChatItem[]>();
  for (const entry of work) {
    if (entry.kind !== "group") continue;
    byKind.set(entry.tool, [...(byKind.get(entry.tool) ?? []), ...entry.items]);
  }
  const parts = [...byKind].map(([tool, items]) => groupTitle(tool, items));
  if (!parts.length) return "";
  const shown = parts
    .slice(0, 3)
    .map((part, at) =>
      at ? part.charAt(0).toLowerCase() + part.slice(1) : part,
    );
  const rest = parts.length - shown.length;
  return `${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** "Today", "Yesterday" or the date, for the day a message was sent. */
export function dayLabel(at: number, now = Date.now()): string {
  const day = new Date(at);
  const today = new Date(now);
  const start = (date: Date) =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((start(today) - start(day)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return day.toLocaleDateString([], {
    weekday: days < 7 ? "long" : undefined,
    day: "numeric",
    month: "long",
    year: day.getFullYear() === today.getFullYear() ? undefined : "numeric",
  });
}
