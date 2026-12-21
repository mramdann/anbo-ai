import { buttonsOf } from "@/modules/terminal/lib/markChoice";

/**
 * A menu an agent CLI shows in its terminal and waits on: a tool permission,
 * a folder trust question, an update offer, a model picker, a question with
 * its answers. The thread shows it and answers it without the terminal. The
 * shapes read here were recorded from the CLIs (round 192): a numbered list,
 * a plain one, a checklist, and OpenCode's buttons side by side.
 */
export type PromptOption = {
  /** Position in the menu, from 0. */
  index: number;
  label: string;
  /** Lines under the option that explain it. */
  detail: string;
  /** Ticked or not, in a checklist. */
  checked?: boolean;
  /** Takes an answer the user types: "Type something else". */
  own?: boolean;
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
  /** The options stand side by side: left and right move the marker. */
  across?: boolean;
  /** The key that ticks an option of a checklist. */
  tick?: " " | "\r";
  /** Enter opens the marked option's text field first. */
  opens?: boolean;
  /** One of several questions: Tab goes on to the next. */
  tabs?: boolean;
};

/** Rows from the bottom of the screen a menu may start in. */
const SEARCH_ROWS = 40;
/** Text rows a live menu leaves under itself: a footer, a box edge. A
 *  numbered list higher up, under which the agent went on, is history. */
const ROWS_BELOW = 6;
const MARKER = /^[❯›▶>]\s*/;
const OPTION = /^(?:[❯›▶>]\s*)?(\d{1,2})[.)]\s+(.+?)\s*$/;
const TICK = /^\[([ ✔✓xX])\]\s+/;
const BORDER = /^[─━═▔▁╭╮╰╯┌┐└┘├┤┬┴┼\s-]+$/;
/** The rule over a composer. */
const RULED = /^[─━]{8,}$/;
/** The dashed line Claude draws around a file it is about to write. */
const DASHES = /^[╌╍┄┅┈┉\s]+$/;
/** A row the CLI printed earlier: an error, a bullet, a message. */
const HISTORY = /^[■•●⏺⎿›❯]/;
/** The shell's own row, above a CLI that has just started. */
const SHELL = /^PS [A-Za-z]:.*>/;
/** The keys a plain list names under itself; without them "> text" is a
 *  composer. An offer that takes typing too, or a list of commands or of
 *  search results, is not a question. */
const PLAIN_KEYS =
  /\benter (?:to )?(?:confirm|select|submit|continue|choose)|\bspace to (?:select|toggle)/i;
const NOT_A_QUESTION =
  /type to |tab complete|to search|to filter|press a number/i;
const OWN = /^(?:type (?:something|your own)|write-in)\b/i;
/** What heads a question: the tabs of several ones, or a word for it. */
const HEADING = /^Ask(?: ·|\s{2})|^Questions$|\s{2}Submit$/;

function lastIndex(rows: string[], is: (row: string) => boolean): number {
  let at = rows.length - 1;
  while (at >= 0 && !is(rows[at])) at -= 1;
  return at;
}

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

/** The check before the value in use, which stands outside the column. */
const IN_USE = /^✔\s+/;

/** The most answers a menu may have: more is a list to look through. */
const MOST_OPTIONS = 20;

/** Where a row's parts stand: its text after the marker, and its label after
 *  a tick box too. */
function columnsOf(row: string) {
  const text = unframe(row);
  const start = row.indexOf(text);
  const marker = MARKER.exec(text)?.[0].length ?? 0;
  const number = /^\d{1,2}[.)]\s+/.exec(text.slice(marker))?.[0].length ?? 0;
  const rest = text.slice(marker + number);
  const box = TICK.exec(rest);
  const inUse = IN_USE.exec(rest)?.[0].length ?? 0;
  return {
    marked: marker > 0,
    at: start + marker + number + inUse,
    label: start + marker + number + (box?.[0].length ?? 0),
    ticked: box ? box[1] !== " " : undefined,
    text: box ? rest.slice(box[0].length) : rest,
    numbered: number > 0,
  };
}

const option = (
  index: number,
  text: string,
  detail = "",
  ticked?: boolean,
): PromptOption => ({
  index,
  label: text.slice(0, 200),
  detail,
  ...(ticked === undefined ? {} : { checked: ticked }),
  ...(OWN.test(text) ? { own: true } : {}),
});

/** What the keys under a menu say it takes. */
function keysOf(footer: string): Partial<TerminalPrompt> {
  return {
    ...(/space to (?:toggle|select)/i.test(footer)
      ? { tick: " " as const }
      : /enter toggle/i.test(footer)
        ? { tick: "\r" as const }
        : {}),
    ...(/enter (?:to )?(?:write-in|edit)\b/i.test(footer)
      ? { opens: true }
      : {}),
    ...(/⇆\s*tab\b/.test(footer) ? { tabs: true } : {}),
  };
}

const escapeOf = (footer: string) =>
  /\besc(?:ape)?\s+(?:to\s+)?([a-z]+)/i.exec(footer)?.[1]?.toLowerCase() ??
  null;

/** Up to the box's top edge or two blank rows: a box leaves single blank
 *  rows between its parts. */
function linesAbove(rows: string[], from: number, most: number): string[] {
  const lines: string[] = [];
  let blanks = 0;
  for (let at = from; at >= 0 && lines.length < most; at -= 1) {
    const row = unframe(rows[at]);
    if (BORDER.test(row) && row) break;
    if (!row) {
      blanks += 1;
      if (blanks >= 2 && lines.length) break;
      continue;
    }
    blanks = 0;
    if (SHELL.test(row) || HEADING.test(row)) break;
    if (DASHES.test(row)) continue;
    // Output the CLI printed before the menu, with the lines it wrapped
    // onto: not what the menu is about.
    if (HISTORY.test(row)) return [];
    lines.unshift(row.trim().slice(0, 200));
  }
  return lines;
}

/**
 * Reads the menu at the bottom of a terminal screen, or null when there is
 * none: options with one of them marked.
 */
export function parseTerminalPrompt(screen: string): TerminalPrompt | null {
  // The end of the text: a menu at the top of a tall terminal has empty rows
  // under it, or rows its CLI filled with spaces.
  const rows = screen.trimEnd().split("\n").slice(-SEARCH_ROWS);
  return (
    parseButtons(rows) ??
    parseSubmit(rows) ??
    parseNumbered(rows) ??
    parsePlain(rows)
  );
}

/** The row under a checklist that goes on: "Submit", "Next", "Enable
 *  selected". It stands between the boxes and their labels. */
function goesOn(
  row: ReturnType<typeof columnsOf>,
  item: { at: number; label: number } | null,
): boolean {
  return (
    !!item &&
    !row.numbered &&
    row.ticked === undefined &&
    row.at >= item.at &&
    row.at < item.label
  );
}

function parseNumbered(rows: string[]): TerminalPrompt | null {
  const isOption = (at: number) => OPTION.test(unframe(rows[at] ?? ""));
  // The last marked option row, then the options around it. In a checklist
  // the marker may stand on the row that goes on.
  let marked = -1;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (!MARKER.test(row)) continue;
    if (OPTION.test(row)) {
      marked = at;
      break;
    }
    if (isOption(at - 1)) {
      const item = columnsOf(rows[at - 1]);
      if (item.ticked !== undefined && goesOn(columnsOf(rows[at]), item)) {
        marked = at;
        break;
      }
    }
  }
  if (marked < 0) return null;

  let first = marked;
  // Walk up over options and their detail lines.
  for (let at = marked - 1; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (isOption(at)) first = at;
    else if (!row || BORDER.test(row)) break;
    else if (indentOf(rows[at]) <= indentOf(rows[first])) {
      // A line as far left as the options: the question, not a detail.
      break;
    }
  }

  // Right under a rule: a numbered draft in the composer. A question has its
  // words there.
  if (first > 0 && RULED.test(unframe(rows[first - 1]))) return null;

  const options: PromptOption[] = [];
  let selected = 0;
  let last = first;
  let end = rows.length;
  let item: { at: number; label: number } | null = null;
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
      const columns = columnsOf(rows[at]);
      if (columns.ticked !== undefined) item = columns;
      options.push(option(options.length, columns.text, "", columns.ticked));
      last = at;
      continue;
    }
    if (!row || BORDER.test(row) || !options.length) {
      end = at;
      break;
    }
    const columns = columnsOf(rows[at]);
    if (goesOn(columns, item)) {
      if (columns.marked) selected = options.length;
      options.push(option(options.length, columns.text));
      last = at;
      item = null;
      continue;
    }
    // An indented line under an option explains it; anything else ends the
    // menu (a footer such as "enter to continue").
    if (indentOf(rows[at]) > indentOf(rows[last]) || /^\s{4,}/.test(row)) {
      const under = options[options.length - 1];
      under.detail = `${under.detail} ${row.trim()}`.trim().slice(0, 300);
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
  // An offer above a composer that still works, such as Codex's at a limit.
  if (NOT_A_QUESTION.test(footer)) return null;

  // The question: the nearest text line above the options.
  let title = "";
  let at = first - 1;
  for (; at >= 0; at -= 1) {
    const row = unframe(rows[at]);
    if (!row || BORDER.test(row)) continue;
    title = row.trim();
    break;
  }
  // The rows a long question wrapped from.
  while (title.endsWith("?") && wrapsOnto(rows, at)) {
    at -= 1;
    title = `${unframe(rows[at]).trim()} ${title}`;
  }
  let context = linesAbove(rows, at - 1, 24);
  if (options[0].label === "Submit answers") {
    context.push(title);
    title = "Submit these answers?";
  }
  // Codex asks first and shows the command under it.
  const asked = title.endsWith("?")
    ? -1
    : context.findIndex((line) => /^[^:]+\?$/.test(line));
  if (asked >= 0) {
    const [question] = context.splice(asked, 1);
    context.push(title);
    title = question;
  }
  // Codex asks "Trust this folder?" at the head of a paragraph.
  const trust = [...context, title]
    .map((line) => /^[^?]*\btrust\b[^?]*\?/i.exec(line)?.[0])
    .find(Boolean);
  if (trust && trust !== title) {
    context = [...context, title];
    title = trust;
  }
  return {
    title: title.slice(0, 200),
    context,
    options,
    selected,
    escape: escapeOf(footer),
    ...keysOf(footer),
  };
}

/** Whether the row above `at` ran to the edge and went on in it. */
function wrapsOnto(rows: string[], at: number): boolean {
  const above = unframe(rows[at - 1] ?? "");
  if (!above || BORDER.test(above) || HISTORY.test(above)) return false;
  if (HEADING.test(above) || DASHES.test(above) || /[.:?!]$/.test(above))
    return false;
  const width = Math.max(...rows.map((row) => row.trimEnd().length));
  const word = unframe(rows[at]).trim().split(" ")[0];
  const end = rows[at - 1].indexOf(above) + above.length;
  return end + 1 + word.length > width - 8;
}

/** A list without numbers: a folder trust question, or a checklist of a
 *  project's MCP servers. */
function parsePlain(rows: string[]): TerminalPrompt | null {
  const text = (at: number) => unframe(rows[at] ?? "");
  const open = (at: number) => !!text(at) && !BORDER.test(text(at));
  let marked = rows.length - 1;
  for (; marked >= 0; marked -= 1) if (MARKER.test(text(marked))) break;
  if (marked < 0) return null;
  // Rules around the marked row: the composer.
  if (text(marked - 1) && !open(marked - 1)) return null;
  const base = columnsOf(rows[marked]);
  if (base.numbered || !base.text) return null;

  let first = marked;
  while (open(first - 1)) first -= 1;
  let end = marked + 1;
  while (end < rows.length && open(end)) end += 1;
  const block = rows.slice(first, end).map((row, at) => ({
    row: at + first,
    ...columnsOf(row),
  }));
  const boxes = block.filter((line) => line.ticked !== undefined);
  const item = boxes[0] ?? null;
  const options: PromptOption[] = [];
  let selected = -1;
  let top = marked;
  for (const line of block) {
    const own = item
      ? line.ticked !== undefined || goesOn(line, item)
      : line.at === base.at;
    if (own) {
      if (!options.length) top = line.row;
      if (line.marked) selected = options.length;
      options.push(option(options.length, line.text, "", line.ticked));
    } else if (options.length && line.at > base.at) {
      const under = options[options.length - 1];
      under.detail = `${under.detail} ${line.text}`.trim().slice(0, 300);
    }
  }
  if (selected < 0 || options.length < 2 || options.length > MOST_OPTIONS)
    return null;
  const footer = rows.slice(end).map(unframe).join(" ");
  if (rows.slice(end).filter((row) => unframe(row)).length > ROWS_BELOW)
    return null;
  if (!PLAIN_KEYS.test(footer) || NOT_A_QUESTION.test(footer)) return null;

  const lines = linesAbove(rows, top - 1, 12);
  const asked = lastIndex(lines, (line) => line.endsWith("?"));
  const [title = ""] = lines.splice(Math.max(0, asked), 1);
  return {
    title,
    context: lines,
    options,
    selected,
    escape: escapeOf(footer),
    ...keysOf(footer),
  };
}

/** OpenCode's permission: "❯Allow once   Always allow   Reject", its marker
 *  put there by markChoice. */
function parseButtons(rows: string[]): TerminalPrompt | null {
  const keysAt = lastIndex(rows, (row) => /⇆\s*select\b/.test(row));
  if (keysAt < 0 || keysAt < rows.length - ROWS_BELOW) return null;
  for (let at = keysAt; at >= Math.max(0, keysAt - 3); at -= 1) {
    const labels = unframe(buttonsOf(rows[at]))
      .split(/\s{2,}/)
      .filter(Boolean);
    if (labels.length < 2) continue;
    const selected = labels.findIndex((label) => MARKER.test(label));
    if (selected < 0) return null;
    // "△ Permission required" heads what is asked.
    const context: string[] = [];
    let title = "";
    for (let up = at - 1; up >= Math.max(0, at - 24); up -= 1) {
      const row = unframe(rows[up]).trim();
      if (!row) continue;
      if (row.startsWith("△")) {
        title = row.slice(1).trim();
        break;
      }
      context.unshift(row.slice(0, 200));
    }
    if (!title) return null;
    return {
      title,
      context: context.slice(0, 10),
      options: labels.map((label, index) =>
        option(index, label.replace(MARKER, "")),
      ),
      selected,
      escape: null,
      across: true,
    };
  }
  return null;
}

/** The last step of OpenCode's several questions: the answers, and Enter. */
function parseSubmit(rows: string[]): TerminalPrompt | null {
  const at = lastIndex(rows, (row) => !!unframe(row));
  const footer = unframe(rows[at] ?? "");
  if (!/enter submit\s+esc dismiss/i.test(footer) || /↑↓/.test(footer))
    return null;
  return {
    title: "Submit these answers?",
    context: linesAbove(rows, at - 1, 8),
    options: [option(0, "Submit")],
    selected: 0,
    escape: escapeOf(footer),
    ...keysOf(footer),
  };
}

/** Asked before the agent starts: whether to trust the folder, its MCP
 *  servers or the files it imports. A message never answers one, and Esc,
 *  which may quit the agent or refuse them for good, is not a way out. */
export function isStartupPrompt(prompt: TerminalPrompt): boolean {
  const startup = /\btrust\b|\bnew MCP servers?\b|\bexternal\b.+\bimports?\b/i;
  return (
    startup.test(prompt.title) ||
    prompt.options.some((option) => /\btrust\b/i.test(option.label))
  );
}

/** A permission question rather than any other menu. */
const PERMISSION =
  /proceed|allow|approve|permission|make this edit|(?:want|like) to (?:create|run|use|fetch|edit|write|delete|make|grant)/i;

export function isPermissionPrompt(prompt: TerminalPrompt): boolean {
  return (
    !isStartupPrompt(prompt) &&
    (PERMISSION.test(prompt.title) ||
      prompt.context.some((line) => PERMISSION.test(line)))
  );
}

/** The option that says no and lets the user say what to do instead. */
export function declineOption(prompt: TerminalPrompt) {
  return (
    prompt.options.find((option) =>
      /^no\b.*(tell|instead|different)/i.test(option.label),
    ) ??
    // OpenCode's buttons say "Reject".
    prompt.options.find((option) => /^(?:no|reject)\b/i.test(option.label)) ??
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

/** The same menu about the same thing: the next command an agent asks for
 *  has the same question and options. OpenCode's buttons each show a text of
 *  their own. */
export function sameAsk(a: TerminalPrompt, b: TerminalPrompt): boolean {
  return (
    samePrompt(a, b) &&
    ((a.across && a.selected !== b.selected) ||
      a.context.join("\n") === b.context.join("\n"))
  );
}

/** The same menu as it stood: its marker and its ticks too. */
export function sameState(a: TerminalPrompt, b: TerminalPrompt): boolean {
  return (
    sameAsk(a, b) &&
    a.selected === b.selected &&
    a.opens === b.opens &&
    a.options.every((option, at) => option.checked === b.options[at]?.checked)
  );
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
