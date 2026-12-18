/**
 * A unified diff read into files, hunks and numbered lines, for the thread's
 * diff panel (round 177): unified or side by side, and lines to comment on.
 */

export type DiffLine = {
  kind: "context" | "add" | "del" | "note";
  text: string;
  /** Its number on the old side, for context and removed lines. */
  old?: number;
  /** Its number on the new side, for context and added lines. */
  new?: number;
};

export type DiffHunk = { header: string; lines: DiffLine[] };

export type DiffFile = {
  path: string;
  /** Its path before, for a rename. */
  oldPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  hunks: DiffHunk[];
  adds: number;
  dels: number;
};

const ESCAPES: Record<string, string> = {
  n: "\n",
  t: "\t",
  r: "\r",
  '"': '"',
  "\\": "\\",
  a: "\x07",
  b: "\b",
  f: "\f",
  v: "\v",
};

/** A path as git prints it: plain, or quoted C-style with octal bytes. */
export function unquotePath(raw: string): string {
  const text = raw.trim();
  if (!text.startsWith('"') || !text.endsWith('"') || text.length < 2)
    return text;
  const bytes: number[] = [];
  const body = text.slice(1, -1);
  for (let at = 0; at < body.length; at += 1) {
    const char = body[at];
    if (char !== "\\") {
      for (const byte of new TextEncoder().encode(char)) bytes.push(byte);
      continue;
    }
    const next = body[at + 1] ?? "";
    if (/[0-7]/.test(next)) {
      const octal = body.slice(at + 1, at + 4);
      bytes.push(Number.parseInt(octal, 8));
      at += 3;
      continue;
    }
    for (const byte of new TextEncoder().encode(ESCAPES[next] ?? next))
      bytes.push(byte);
    at += 1;
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function sidePath(raw: string, prefix: "a/" | "b/"): string | null {
  const path = unquotePath(raw.replace(/\t.*$/, ""));
  if (path === "/dev/null") return null;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** The two paths of a `diff --git a/x b/y` line, when they can be told. */
function gitLinePaths(line: string): { a: string; b: string } | null {
  const rest = line.slice("diff --git ".length);
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/);
  if (quoted)
    return {
      a: sidePath(quoted[1], "a/") ?? "",
      b: sidePath(quoted[2], "b/") ?? "",
    };
  // Same path on both sides: "a/<p> b/<p>".
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = rest.slice(0, half);
    const b = rest.slice(half + 1);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2))
      return { a: a.slice(2), b: b.slice(2) };
  }
  const split = rest.indexOf(" b/");
  if (rest.startsWith("a/") && split > 0)
    return { a: rest.slice(2, split), b: rest.slice(split + 3) };
  return null;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const paths = gitLinePaths(line);
      file = {
        path: paths?.b ?? "",
        oldPath: null,
        status: "modified",
        binary: false,
        hunks: [],
        adds: 0,
        dels: 0,
      };
      if (paths && paths.a !== paths.b) file.oldPath = paths.a;
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (line.startsWith("new file mode")) file.status = "added";
      else if (line.startsWith("deleted file mode")) file.status = "deleted";
      else if (line.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = unquotePath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        file.status = "renamed";
        file.path = unquotePath(line.slice("rename to ".length));
      } else if (line.startsWith("Binary files ")) file.binary = true;
      else if (line.startsWith("--- ")) {
        const old = sidePath(line.slice(4), "a/");
        if (old === null) file.status = "added";
        else if (!file.oldPath && old !== file.path && file.path)
          file.oldPath = old;
      } else if (line.startsWith("+++ ")) {
        const next = sidePath(line.slice(4), "b/");
        if (next === null) file.status = "deleted";
        else file.path = next;
      }
    }
    const head = line.match(HUNK);
    if (head) {
      hunk = { header: line, lines: [] };
      file.hunks.push(hunk);
      oldLine = Number(head[1]);
      newLine = Number(head[3]);
      continue;
    }
    if (!hunk) continue;
    const mark = line[0];
    const text = line.slice(1);
    if (mark === "+") {
      hunk.lines.push({ kind: "add", text, new: newLine });
      newLine += 1;
      file.adds += 1;
    } else if (mark === "-") {
      hunk.lines.push({ kind: "del", text, old: oldLine });
      oldLine += 1;
      file.dels += 1;
    } else if (mark === " ") {
      hunk.lines.push({ kind: "context", text, old: oldLine, new: newLine });
      oldLine += 1;
      newLine += 1;
    } else if (mark === "\\") {
      hunk.lines.push({ kind: "note", text: line.slice(2) });
    }
  }
  for (const each of files) {
    if (each.status === "deleted" && !each.path && each.oldPath) {
      each.path = each.oldPath;
      each.oldPath = null;
    }
    if (each.status !== "renamed" && each.oldPath === each.path)
      each.oldPath = null;
  }
  return files;
}

export type SplitRow = { left?: DiffLine; right?: DiffLine };

/** A hunk side by side: removed lines across from the lines that replace them. */
export function splitRows(hunk: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => {
    const count = Math.max(dels.length, adds.length);
    for (let at = 0; at < count; at += 1)
      rows.push({ left: dels[at], right: adds[at] });
    dels = [];
    adds = [];
  };
  for (const line of hunk.lines) {
    if (line.kind === "del") {
      if (adds.length) flush();
      dels.push(line);
    } else if (line.kind === "add") adds.push(line);
    else {
      flush();
      if (line.kind === "context") rows.push({ left: line, right: line });
    }
  }
  flush();
  return rows;
}

/** A line's place in a file's diff: hunk and row. */
export type LineRef = { hunk: number; row: number };

/** The lines from `a` to `b` (either order) of one file, in diff order. */
export function linesBetween(
  file: DiffFile,
  a: LineRef,
  b: LineRef,
): DiffLine[] {
  const [from, to] =
    a.hunk < b.hunk || (a.hunk === b.hunk && a.row <= b.row) ? [a, b] : [b, a];
  const picked: DiffLine[] = [];
  for (let h = from.hunk; h <= to.hunk; h += 1) {
    const lines = file.hunks[h]?.lines ?? [];
    const first = h === from.hunk ? from.row : 0;
    const last = h === to.hunk ? to.row : lines.length - 1;
    for (let r = first; r <= last; r += 1)
      if (lines[r] && lines[r].kind !== "note") picked.push(lines[r]);
  }
  return picked;
}

/** "12" or "12-18": the new side's numbers, else the old side's. */
export function lineSpan(lines: DiffLine[]): {
  side: "new" | "old";
  span: string;
} {
  const news = lines.flatMap((line) =>
    line.new !== undefined ? [line.new] : [],
  );
  const side = news.length ? "new" : "old";
  const numbers = news.length
    ? news
    : lines.flatMap((line) => (line.old !== undefined ? [line.old] : []));
  if (!numbers.length) return { side, span: "" };
  const first = Math.min(...numbers);
  const last = Math.max(...numbers);
  return { side, span: first === last ? `${first}` : `${first}-${last}` };
}

/** The lines as a diff excerpt: `+`, `-` or a space before each. */
export function excerptOf(lines: DiffLine[], max = 40): string {
  const marks = { add: "+", del: "-", context: " ", note: "\\" } as const;
  const shown = lines
    .slice(0, max)
    .map((line) => `${marks[line.kind]}${line.text}`);
  if (lines.length > max) shown.push(`… ${lines.length - max} more lines`);
  return shown.join("\n");
}
