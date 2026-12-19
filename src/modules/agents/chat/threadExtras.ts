import type { ChatItem } from "./chatItems";

/** Words that only set up a command: the program comes after them. */
const WRAPPERS = new Set([
  "sudo",
  "env",
  "time",
  "nice",
  "nohup",
  "exec",
  "command",
  "builtin",
  "call",
  "start",
  "&",
]);

/** Commands that only move around or set something before the real one. */
const SETUP = /^(cd|pushd|popd|set|export|setlocal|chcp|\$env:\S+|source|\.)$/i;

/** Shells that run the command given after a flag. */
const SHELLS = /^(bash|sh|zsh|pwsh|powershell|cmd)$/i;

function programName(word: string): string {
  const base =
    word
      .replace(/^["']|["']$/g, "")
      .split(/[\\/]/)
      .pop() ?? word;
  return base.replace(/\.(exe|cmd|bat|ps1|com)$/i, "");
}

function splitWords(text: string): string[] {
  return text.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
}

/**
 * The program a command runs, as T3 names its rows: `npm` for
 * `cd app && npm test`, `node` for `timeout 30 node x.js`, `git` for
 * `powershell -Command "git status"`.
 */
export function commandProgram(command: string, depth = 0): string {
  const line = command.split(/\r?\n/).find((part) => part.trim()) ?? "";
  const segments = line.split(/&&|\|\||;|\|/);
  for (const segment of segments) {
    const words = splitWords(segment.trim());
    let at = 0;
    while (at < words.length) {
      const word = words[at];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || WRAPPERS.has(word)) {
        at += 1;
        continue;
      }
      if (word === "timeout") {
        at += /^\d/.test(words[at + 1] ?? "") ? 2 : 1;
        continue;
      }
      break;
    }
    const first = words[at];
    if (!first || SETUP.test(first)) continue;
    const name = programName(first);
    if (SHELLS.test(name) && depth < 2) {
      const flag = words.findIndex(
        (word, index) =>
          index > at &&
          /^(-c|-lc|-ic|\/c|\/k|-command|-c?command)$/i.test(word),
      );
      const script = flag >= 0 ? words.slice(flag + 1).join(" ") : "";
      const inner = script.replace(/^["']|["']$/g, "");
      if (inner) return commandProgram(inner, depth + 1);
    }
    return name;
  }
  return programName(splitWords(line)[0] ?? "");
}

/** The exit code a failed command reported, as Claude Code writes it. */
export function exitCodeOf(detail: string | undefined): number | null {
  const match = /^(?:Error: )?Exit code (-?\d+)/m.exec(detail ?? "");
  return match ? Number(match[1]) : null;
}

/** A file's lines as Claude Code's Read returns them: "  12\ttext". */
export function numberedLines(
  output: string,
): { n: number; text: string }[] | null {
  const lines = output.split(/\r?\n/);
  const rows: { n: number; text: string }[] = [];
  for (const line of lines) {
    const match = /^\s*(\d+)(?:\t|→)(.*)$/.exec(line);
    if (match) rows.push({ n: Number(match[1]), text: match[2] });
  }
  return rows.length >= 2 && rows.length >= lines.length * 0.6 ? rows : null;
}

export type SearchGroup = {
  file: string;
  lines: { n: number | null; text: string }[];
};

/**
 * A search's output by file: "path:12:text" lines, or one path per line.
 * Null when the output is neither.
 */
export function searchGroups(output: string): SearchGroup[] | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  if (!lines.length) return null;
  const groups = new Map<string, SearchGroup>();
  let matched = 0;
  for (const line of lines) {
    const hit = /^((?:[A-Za-z]:)?[^:\n]+?):(\d+)[:-](.*)$/.exec(line);
    if (hit) {
      matched += 1;
      const group = groups.get(hit[1]) ?? { file: hit[1], lines: [] };
      group.lines.push({ n: Number(hit[2]), text: hit[3] });
      groups.set(hit[1], group);
    }
  }
  if (matched >= lines.length * 0.6) return [...groups.values()].slice(0, 40);
  const paths = lines.filter((line) =>
    /^(?:[A-Za-z]:)?[\w.\\/ @()[\]-]+\.\w+$|^(?:[A-Za-z]:)?[\w.\\/-]+[\\/][\w.-]+$/.test(
      line,
    ),
  );
  if (paths.length >= 2 && paths.length >= lines.length * 0.8)
    return paths.slice(0, 40).map((file) => ({ file, lines: [] }));
  return null;
}

/** A usage limit Claude Code reported, and when it says the limit resets. */
export type UsageLimit = {
  /** Unix milliseconds, when the reset time could be read. */
  resetsAt: number | null;
  /** The reset as Claude wrote it, such as "5pm (Asia/Jakarta)". */
  resets: string | null;
};

const MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

/**
 * The time in "resets 5pm", "resets 5:30pm (Asia/Jakarta)", "resets 17:00"
 * or "resets Dec 18, 9am", as the next such moment in local time.
 */
export function resetTime(text: string, now = Date.now()): number | null {
  const match =
    /(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(
      text,
    );
  if (!match) return null;
  let hour = Number(match[3]);
  const minute = Number(match[4] ?? 0);
  const half = match[5]?.toLowerCase();
  if (!half && !match[4]) return null;
  if (half === "pm" && hour < 12) hour += 12;
  if (half === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  const base = new Date(now);
  const at = new Date(
    base.getFullYear(),
    match[1] ? MONTHS.indexOf(match[1].toLowerCase()) : base.getMonth(),
    match[2] ? Number(match[2]) : base.getDate(),
    hour,
    minute,
  );
  if (!match[1] && at.getTime() <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** The usage limit an error note reports, or null. */
export function usageLimitOf(
  item: ChatItem,
  now = Date.now(),
): UsageLimit | null {
  if (item.meta?.kind !== "error") return null;
  const text = item.text;
  const limit =
    item.meta.error === "rate_limit" ||
    /hit your (?:\w+ )?limit|usage limit|limit reached|limit · resets/i.test(
      text,
    );
  if (!limit) return null;
  const resets = /resets?\s+(?:at\s+|on\s+)?([^·\n]+?)\s*(?:·|$)/i.exec(text);
  return {
    resets: resets ? resets[1].trim() : null,
    resetsAt: resets ? resetTime(resets[1], now) : null,
  };
}

/** The agent's sign-in ended or was refused. */
export function isSignInError(item: ChatItem): boolean {
  if (item.meta?.kind !== "error") return false;
  return (
    /^(authentication_failed|oauth_)/.test(item.meta.error) ||
    /run \/login|not logged in|sign in again|log in again/i.test(item.text)
  );
}

/** What the agent's terminal says is wrong before it can work at all. */
export type CliProblem = "missing" | "signin";

/** Reads a terminal screen for a CLI that is not installed or not signed in. */
export function cliProblemOf(
  screen: string | null,
  agent: string,
): CliProblem | null {
  if (!screen) return null;
  const tail = screen.split("\n").slice(-24).join("\n");
  const name =
    agent === "antigravity"
      ? "agy"
      : agent === "codex" || agent === "opencode"
        ? agent
        : "claude";
  if (
    new RegExp(
      `(${name}\\S*)['"]? is not recognized as (the name of )?a cmdlet|${name}: (command )?not found|CommandNotFoundException.*${name}`,
      "i",
    ).test(tail)
  )
    return "missing";
  if (
    /please run \/login|not logged in · |invalid api key|run \/login to|sign in with chatgpt|login reached its time limit/i.test(
      tail,
    )
  )
    return "signin";
  return null;
}

/**
 * What the agent's terminal shows of its work right now: the spinner line
 * (what it is doing, for how long) and the last lines above the input box.
 * Claude's box, footer and status line are left out.
 */
export function liveTailOf(screen: string | null): {
  status: string | null;
  lines: string[];
} {
  if (!screen) return { status: null, lines: [] };
  const rows = screen.split("\n").map((row) => row.replace(/\s+$/, ""));
  const rule = (row: string) => /^\s*[╭┌]─|^\s*[─━]{8,}/.test(row);
  // Everything from the input box down is chrome. Claude Code draws the box
  // as a rule above and a rule below the prompt, so the upper rule, a few
  // rows above the lowest, is where the chrome starts.
  let end = rows.length;
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    if (rule(rows[at])) {
      end = at;
      break;
    }
  }
  for (let at = end - 1; at >= Math.max(0, end - 8); at -= 1) {
    if (rule(rows[at])) {
      end = at;
      break;
    }
  }
  let status: string | null = null;
  const lines: string[] = [];
  for (let at = end - 1; at >= 0 && lines.length < 6; at -= 1) {
    const row = rows[at];
    if (!row.trim()) {
      if (lines.length) break;
      continue;
    }
    // Box edges and a bare prompt say nothing.
    if (/^[\s─━│╭╮╰╯┌┐└┘>❯›]*$/.test(row)) continue;
    if (!status && /esc to interrupt|\(\d+s\b|· \d+s\b/i.test(row)) {
      status = row
        .replace(/^[\s✻✽✶✳✢·*●◐◑◒◓⠁-⣿]+/u, "")
        .replace(/\s*\((?:[^)]*esc to interrupt[^)]*)\)\s*$/i, "")
        .trim();
      continue;
    }
    lines.unshift(row);
  }
  return { status, lines: lines.slice(-4) };
}
