/** One entry of an agent's chat, as the Rust transcript reader sends it. */
export type ChatItem = {
  id: string;
  kind: "user" | "assistant" | "tool" | "note";
  text: string;
  tool?: string;
  status?: "running" | "done" | "error";
  detail?: string;
  at?: number;
};

export type ChatBatch = {
  reset: boolean;
  truncated: boolean;
  items: ChatItem[];
};

export type ChatList = {
  items: ChatItem[];
  /** Older items exist than the first one held. */
  truncated: boolean;
};

/** Items the view holds at most; the oldest go first. */
export const CHAT_KEEP = 600;

/**
 * Applies a batch: a reset replaces the list, otherwise an item replaces the
 * one with the same id or joins the end. Unchanged items keep their identity,
 * so their rendered rows are not redrawn.
 */
export function applyBatch(list: ChatList, batch: ChatBatch): ChatList {
  if (batch.reset) {
    const items = batch.items.slice(-CHAT_KEEP);
    return {
      items,
      truncated: batch.truncated || items.length < batch.items.length,
    };
  }
  if (batch.items.length === 0) return list;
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
  const dropped = Math.max(0, items.length - CHAT_KEEP);
  return {
    items: dropped ? items.slice(dropped) : items,
    truncated: list.truncated || dropped > 0,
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
