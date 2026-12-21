/**
 * A menu an agent CLI shows in its terminal and waits on: a tool permission,
 * a folder trust question, an update offer, a model picker. They all draw a
 * numbered list with a marker on the chosen row, so one reader serves them,
 * and the thread can show the menu and answer it without the terminal.
 */
export type PromptOption = {
  /** Position in the menu, from 0. */
  index: number;
  label: string;
  /** Lines under the option that explain it. */
  detail: string;
};

export type TerminalPrompt = {
  /** The question above the options, such as "Do you want to proceed?". */
  title: string;
  /** What the menu is about: the lines above the question. */
  context: string[];
  options: PromptOption[];
  /** The option the marker is on now. */
  selected: number;
  /** What Esc does, when the menu's footer says ("esc back", "Esc to
   *  cancel", "esc skip"): the word after "esc", or null. */
  escape: string | null;
};

/** Rows from the bottom of the screen a menu may start in. */
const SEARCH_ROWS = 40;
/** Text rows a live menu leaves under itself: a footer, a box edge. A
 *  numbered list higher up, under which the agent went on, is history. */
const ROWS_BELOW = 6;
const MARKER = /^[❯›▶>]\s*/;
const OPTION = /^(?:[❯›▶>]\s*)?(\d{1,2})[.)]\s+(.+?)\s*$/;
const BORDER = /^[─━═╭╮╰╯┌┐└┘├┤┬┴┼\s-]+$/;
/** A row the CLI printed earlier: an error, a bullet, a message. */
const HISTORY = /^[■•●⏺⎿›❯]/;

/** A screen row without its box frame. */
function unframe(row: string): string {
  return row
    .replace(/^[\s│┃║|]+/, "")
    .replace(/[\s│┃║|]+$/, "")
    .trimEnd();
}

function indentOf(row: string): number {
  const framed = row.replace(/^[\s]*[│┃║|]/, "");
  return framed.length - framed.trimStart().length;
}

/**
 * Reads the menu at the bottom of a terminal screen, or null when there is
 * none: at least two numbered options in a row, one of them marked.
 */
export function parseTerminalPrompt(screen: string): TerminalPrompt | null {
  const rows = screen.split("\n").slice(-SEARCH_ROWS);
  // The last marked option row, then the options around it.
  let marked = -1;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (MARKER.test(row) && OPTION.test(row)) {
      marked = at;
      break;
    }
  }
  if (marked < 0) return null;

  const isOption = (at: number) => OPTION.test(unframe(rows[at] ?? ""));
  let first = marked;
  // Walk up over options and their detail lines.
  for (let at = marked - 1; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (isOption(at)) first = at;
    else if (!row || BORDER.test(row)) break;
    else if (indentOf(rows[at]) <= indentOf(rows[first]) && !isOption(at)) {
      // A line as far left as the options: the question, not a detail.
      break;
    }
  }

  const options: PromptOption[] = [];
  let selected = 0;
  let last = first;
  let end = rows.length;
  for (let at = first; at < rows.length; at += 1) {
    const row = unframe(rows[at]);
    const match = OPTION.exec(row);
    if (match) {
      const number = Number(match[1]);
      if (options.length && number !== options.length + 1) {
        end = at;
        break;
      }
      if (!options.length && number !== 1) return null;
      if (MARKER.test(row)) selected = options.length;
      options.push({ index: options.length, label: match[2], detail: "" });
      last = at;
      continue;
    }
    if (!row || BORDER.test(row) || !options.length) {
      end = at;
      break;
    }
    // An indented line under an option explains it; anything else ends the
    // menu (a footer such as "enter to continue").
    if (indentOf(rows[at]) > indentOf(rows[last]) || /^\s{4,}/.test(row)) {
      const option = options[options.length - 1];
      option.detail = `${option.detail} ${row.trim()}`.trim().slice(0, 300);
      continue;
    }
    end = at;
    break;
  }
  if (options.length < 2 || options.length > 12) return null;
  const below = rows
    .slice(end)
    .map(unframe)
    .filter((row) => row && !BORDER.test(row)).length;
  if (below > ROWS_BELOW) return null;
  const footer = rows.slice(end).map(unframe).join(" ");
  const escWord =
    /\besc(?:ape)?\s+(?:to\s+)?([a-z]+)/i.exec(footer)?.[1]?.toLowerCase() ??
    null;

  // The question: the nearest text line above the options.
  let title = "";
  const context: string[] = [];
  let at = first - 1;
  for (; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (!row || BORDER.test(row)) continue;
    title = row.trim();
    break;
  }
  // Up to the box's top edge or two blank rows: a box leaves single blank
  // rows between its parts.
  let blanks = 0;
  for (at -= 1; at >= 0 && context.length < 8; at -= 1) {
    const row = unframe(rows[at]);
    if (BORDER.test(row) && row) break;
    if (!row) {
      blanks += 1;
      if (blanks >= 2 && context.length) break;
      continue;
    }
    blanks = 0;
    // Output the CLI printed before the menu, with the lines it wrapped
    // onto: not what the menu is about.
    if (HISTORY.test(row)) {
      context.length = 0;
      break;
    }
    context.unshift(row.trim());
  }
  return {
    title: title.slice(0, 200),
    context: context.map((line) => line.slice(0, 200)),
    options: options.map((option) => ({
      ...option,
      label: option.label.slice(0, 200),
    })),
    selected,
    escape: escWord,
  };
}

/** A permission question rather than any other menu. */
const PERMISSION =
  /proceed|allow|approve|permission|make this edit|want to (?:create|run|use|fetch|edit|write|delete)/i;

export function isPermissionPrompt(prompt: TerminalPrompt): boolean {
  return (
    PERMISSION.test(prompt.title) ||
    prompt.context.some((line) => PERMISSION.test(line))
  );
}

/** The option that says no and lets the user say what to do instead. */
export function declineOption(prompt: TerminalPrompt) {
  return (
    prompt.options.find((option) =>
      /^no\b.*(tell|instead|different)/i.test(option.label),
    ) ??
    prompt.options.find((option) => /^no\b/i.test(option.label)) ??
    // Claude's plan approval: "Tell Claude what to change".
    prompt.options.find((option) =>
      /^(tell|keep planning)\b.*(change|instead|differently)?/i.test(
        option.label,
      ),
    ) ??
    null
  );
}

/**
 * A digit typed to pick an option of a card: 1 to 9, not while the user
 * types somewhere, except in the thread's own empty composer.
 */
export function optionKey(event: KeyboardEvent): number | null {
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
    return null;
  if (!/^[1-9]$/.test(event.key)) return null;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.("[data-thread-composer]")) {
    if ((target as HTMLTextAreaElement).value) return null;
  } else if (
    target &&
    (target.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  ) {
    return null;
  }
  return Number(event.key) - 1;
}

/**
 * Esc typed to close the menu of a card: no modifier, and not while the user
 * types somewhere, except in the thread's own empty composer.
 */
export function cancelKey(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented) return false;
  if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
    return false;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.("[data-thread-composer]"))
    return !(target as HTMLTextAreaElement).value;
  return !(
    target &&
    (target.isContentEditable ||
      /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
  );
}

/** A menu that picks a model, such as Codex's "Select Model and Effort". */
export function isModelPrompt(prompt: TerminalPrompt): boolean {
  return /\bmodel\b/i.test(prompt.title) && !isPermissionPrompt(prompt);
}

/** The same menu, still on screen: its question and options are unchanged. */
export function samePrompt(a: TerminalPrompt, b: TerminalPrompt): boolean {
  return (
    a.title === b.title &&
    a.options.length === b.options.length &&
    a.options.every((option, at) => option.label === b.options[at]?.label)
  );
}

/** Claude Code's permission modes, in the order Shift+Tab steps through them. */
export type ClaudeMode =
  | "default"
  | "acceptEdits"
  | "plan"
  | "bypassPermissions"
  | "auto";

const MODE_MARKS: [ClaudeMode, RegExp][] = [
  // Claude Code 2.1.35x names its default mode "manual" in the footer.
  ["default", /manual mode on/i],
  ["acceptEdits", /accept edits? (?:mode )?on/i],
  ["plan", /plan mode on/i],
  ["bypassPermissions", /bypass permissions on/i],
  ["auto", /auto(?:-accept)? mode on/i],
];

/**
 * The permission mode Claude Code's footer shows, or null when the footer is
 * not on screen. The default mode has no mark of its own: it is read only
 * from the footer's shortcuts hint.
 */
export function claudeScreenMode(screen: string): ClaudeMode | null {
  const footer = screen.split("\n").slice(-8).join("\n");
  for (const [mode, mark] of MODE_MARKS) if (mark.test(footer)) return mode;
  if (/\? for shortcuts/i.test(footer)) return "default";
  return null;
}

const AGY_FOOTER =
  /\s{2,}([A-Za-z][^·]*?)\s·\s(none|low|medium|high|xhigh|max)\s*$/;
// "Build · ...", or "Build auto · ..." in auto mode.
const CODEX_FOOTER =
  /^\s{2}([A-Za-z][\w.-]*) (none|minimal|low|medium|high|xhigh|max|default)(?: \w+)? · (?:[A-Za-z]:\\|[~/])/;
const OPENCODE_FOOTER = /^[\s┃│]*[A-Z][\w-]*(?: [a-z][\w-]*)?\s·\s(\S.*?)\s*$/;

/**
 * The model (and effort) the CLI's own footer shows: Antigravity's
 * "Gemini Neon · high" at the right of its last row, OpenCode's
 * "Build · Big Pickle OpenCode" under its input (agent, model, provider),
 * Codex's "GPT-6-Luna high · D:\\app", named as its transcript names it.
 */
export function cliFooterModel(
  screen: string,
  agent: "opencode" | "antigravity" | "codex",
): { model: string; effort?: string } | null {
  // From the bottom up: OpenCode draws its input high on a tall or freshly
  // resized screen, with blank rows under it, and older messages above.
  const rows = screen.split("\n");
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at].trimEnd();
    if (!row) continue;
    if (agent === "antigravity") {
      const found = AGY_FOOTER.exec(row);
      if (found) return { model: found[1].trim(), effort: found[2] };
    } else if (agent === "codex") {
      const found = CODEX_FOOTER.exec(row);
      if (found)
        return {
          model: found[1].toLowerCase(),
          ...(found[2] === "default" ? {} : { effort: found[2] }),
        };
    } else {
      const found = OPENCODE_FOOTER.exec(row);
      if (found) return { model: found[1] };
    }
  }
  return null;
}
