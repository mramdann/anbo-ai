/**
 * Markdown in the thread's message box (round 178), as T3's composer has it:
 * lists and quotes go on with Shift+Enter, Tab moves a list item in and out,
 * and the text is coloured as Markdown while it is typed. The box stays a
 * plain textarea; the colours are drawn behind it, so they may change colour
 * and background only, never a letter's width.
 */

export type BlockEdit = {
  /** Where the text to replace starts and ends. */
  from: number;
  to: number;
  insert: string;
  /** The caret after the edit. */
  caret: number;
};

const LIST = /^(\s*)(?:([-*+])|(\d+)([.)]))([ \t]+)(\[[ xX]\][ \t]+)?/;
const QUOTE = /^(\s*>[ \t]?)/;
const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})[\w+#.-]*\s*$/;

function lineAround(value: string, at: number) {
  const start = value.lastIndexOf("\n", at - 1) + 1;
  const newline = value.indexOf("\n", at);
  const end = newline === -1 ? value.length : newline;
  return { start, end, text: value.slice(start, end) };
}

/** Fences opened before `at`, so a fence line there opens or closes one. */
function insideFence(value: string, at: number): boolean {
  let open: string | null = null;
  for (const line of value.slice(0, at).split("\n").slice(0, -1)) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (!fence) continue;
    if (!open) open = fence;
    else if (fence.startsWith(open[0]) && fence.length >= open.length)
      open = null;
  }
  return open !== null;
}

/**
 * Shift+Enter at the end of a list item, a quote or an opening fence: the
 * next line starts the same way, a numbered item counts on, and a fence gets
 * its closing line. On an empty item the marker goes instead, ending the
 * list. Null where a plain new line is right.
 */
export function continueBlock(
  value: string,
  start: number,
  end: number,
): BlockEdit | null {
  if (start !== end) return null;
  const line = lineAround(value, start);
  const before = value.slice(line.start, start);
  const after = value.slice(start, line.end);
  const fence = FENCE_OPEN.exec(line.text);
  if (fence && !after.trim() && !insideFence(value, line.start)) {
    const close = fence[1];
    return {
      from: start,
      to: start,
      insert: `\n\n${close}`,
      caret: start + 1,
    };
  }
  const list = LIST.exec(before);
  if (list) {
    const marker = list[0];
    if (!before.slice(marker.length).trim() && !after.trim()) {
      // An empty item: the list ends here.
      return {
        from: line.start,
        to: line.end,
        insert: "",
        caret: line.start,
      };
    }
    const bullet = list[2] ?? `${Number(list[3]) + 1}${list[4]}`;
    const next = `${list[1]}${bullet} ${list[6] ? "[ ] " : ""}`;
    return {
      from: start,
      to: start,
      insert: `\n${next}`,
      caret: start + 1 + next.length,
    };
  }
  const quote = QUOTE.exec(before);
  if (quote) {
    if (!before.slice(quote[0].length).trim() && !after.trim()) {
      return { from: line.start, to: line.end, insert: "", caret: line.start };
    }
    const next = quote[1].endsWith(" ") ? quote[1] : `${quote[1]} `;
    return {
      from: start,
      to: start,
      insert: `\n${next}`,
      caret: start + 1 + next.length,
    };
  }
  return null;
}

/** Tab and Shift+Tab on a list item: two spaces in or out. */
export function indentListItem(
  value: string,
  start: number,
  end: number,
  out: boolean,
): BlockEdit | null {
  const line = lineAround(value, start);
  if (end > line.end) return null;
  if (!LIST.test(line.text)) return null;
  if (out) {
    const spaces = /^ {1,2}/.exec(line.text)?.[0].length ?? 0;
    if (!spaces) return null;
    return {
      from: line.start,
      to: line.start + spaces,
      insert: "",
      caret: Math.max(line.start, start - spaces),
    };
  }
  return { from: line.start, to: line.start, insert: "  ", caret: start + 2 };
}

export type Mark =
  | "plain"
  | "marker"
  | "heading"
  | "strong"
  | "em"
  | "code"
  | "link"
  | "mention"
  | "quote";

export type Segment = { text: string; mark: Mark };

const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\s\n][^*\n]*\*|_[^_\s\n][^_\n]*_)|(\[[^\]\n]+\]\([^)\s]+\))|((?:^|(?<=\s))@[^\s@]+)|((?:^|(?<=\s))#\d+\b)/g;

function inline(text: string, base: Mark, push: (t: string, m: Mark) => void) {
  let at = 0;
  for (const match of text.matchAll(INLINE)) {
    const index = match.index ?? 0;
    push(text.slice(at, index), base);
    const token = match[0];
    if (match[1]) {
      push("`", "marker");
      push(token.slice(1, -1), "code");
      push("`", "marker");
    } else if (match[2]) {
      push(token.slice(0, 2), "marker");
      push(token.slice(2, -2), "strong");
      push(token.slice(-2), "marker");
    } else if (match[3]) {
      push(token.slice(0, 1), "marker");
      push(token.slice(1, -1), "em");
      push(token.slice(-1), "marker");
    } else if (match[4]) {
      const split = token.indexOf("](");
      push("[", "marker");
      push(token.slice(1, split), "link");
      push(token.slice(split), "marker");
    } else {
      push(token, "mention");
    }
    at = index + token.length;
  }
  push(text.slice(at), base);
}

/** The text cut into runs, each with how it is coloured. Joined, the runs
 *  are the text exactly. */
export function markdownMarks(text: string): Segment[] {
  const out: Segment[] = [];
  const push = (part: string, mark: Mark) => {
    if (!part) return;
    const last = out[out.length - 1];
    if (last && last.mark === mark) last.text += part;
    else out.push({ text: part, mark });
  };
  const lines = text.split("\n");
  let fence: string | null = null;
  lines.forEach((line, index) => {
    const newline = index < lines.length - 1 ? "\n" : "";
    const fenceMark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      const closes =
        !!fenceMark &&
        fenceMark.startsWith(fence[0]) &&
        fenceMark.length >= fence.length;
      push(line, closes ? "marker" : "code");
      if (closes) fence = null;
      push(newline, "plain");
      return;
    }
    if (fenceMark) {
      fence = fenceMark;
      push(line, "marker");
      push(newline, "plain");
      return;
    }
    const heading = /^(\s{0,3}#{1,6}[ \t])(.*)$/.exec(line);
    const quote = /^(\s*>[ \t]?)(.*)$/.exec(line);
    const list = /^(\s*)([-*+]|\d+[.)])([ \t]+)(\[[ xX]\][ \t]+)?(.*)$/.exec(
      line,
    );
    if (heading) {
      push(heading[1], "marker");
      inline(heading[2], "heading", push);
    } else if (quote) {
      push(quote[1], "marker");
      inline(quote[2], "quote", push);
    } else if (list) {
      push(list[1], "plain");
      push(`${list[2]}${list[3]}${list[4] ?? ""}`, "marker");
      inline(list[5], "plain", push);
    } else {
      inline(line, "plain", push);
    }
    push(newline, "plain");
  });
  return out;
}
