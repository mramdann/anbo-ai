import { describe, expect, it } from "vitest";
import {
  excerptOf,
  lineSpan,
  linesBetween,
  parsePatch,
  splitRows,
  unquotePath,
} from "./diffParse";

const PATCH = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,4 +1,5 @@ export function app() {
 const a = 1;
-const b = 2;
+const b = 3;
+const c = 4;
 const d = 5;
 export {};
diff --git a/notes new.md b/notes new.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/notes new.md
@@ -0,0 +1,2 @@
+# Notes
+one
\\ No newline at end of file
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
index 4444444..0000000
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/old/name.ts b/new/name.ts
similarity 90%
rename from old/name.ts
rename to new/name.ts
index 5555555..6666666 100644
--- a/old/name.ts
+++ b/new/name.ts
@@ -2 +2 @@
-x
+y
diff --git a/logo.png b/logo.png
index 7777777..8888888 100644
Binary files a/logo.png and b/logo.png differ
`;

describe("parsePatch", () => {
  const files = parsePatch(PATCH);

  it("reads each file with its kind and counts", () => {
    expect(files.map((f) => [f.path, f.status, f.adds, f.dels])).toEqual([
      ["src/app.ts", "modified", 2, 1],
      ["notes new.md", "added", 2, 0],
      ["gone.txt", "deleted", 0, 1],
      ["new/name.ts", "renamed", 1, 1],
      ["logo.png", "modified", 0, 0],
    ]);
    expect(files[3].oldPath).toBe("old/name.ts");
    expect(files[4].binary).toBe(true);
    expect(files[0].oldPath).toBeNull();
  });

  it("numbers lines on both sides", () => {
    const lines = files[0].hunks[0].lines;
    expect(lines[0]).toEqual({
      kind: "context",
      text: "const a = 1;",
      old: 1,
      new: 1,
    });
    expect(lines[1]).toEqual({ kind: "del", text: "const b = 2;", old: 2 });
    expect(lines[2]).toEqual({ kind: "add", text: "const b = 3;", new: 2 });
    expect(lines[4]).toEqual({
      kind: "context",
      text: "const d = 5;",
      old: 3,
      new: 4,
    });
    expect(
      files[1].hunks[0].lines[files[1].hunks[0].lines.length - 1]?.kind,
    ).toBe("note");
  });

  it("pairs removed lines with the lines that replace them", () => {
    const rows = splitRows(files[0].hunks[0]);
    expect(
      rows.map((row) => [row.left?.text ?? null, row.right?.text ?? null]),
    ).toEqual([
      ["const a = 1;", "const a = 1;"],
      ["const b = 2;", "const b = 3;"],
      [null, "const c = 4;"],
      ["const d = 5;", "const d = 5;"],
      ["export {};", "export {};"],
    ]);
  });

  it("gives the lines picked for a comment, in either order", () => {
    const picked = linesBetween(
      files[0],
      { hunk: 0, row: 3 },
      { hunk: 0, row: 1 },
    );
    expect(picked.map((line) => line.text)).toEqual([
      "const b = 2;",
      "const b = 3;",
      "const c = 4;",
    ]);
    expect(lineSpan(picked)).toEqual({ side: "new", span: "2-3" });
    expect(lineSpan([files[2].hunks[0].lines[0]])).toEqual({
      side: "old",
      span: "1",
    });
    expect(excerptOf(picked)).toBe(
      "-const b = 2;\n+const b = 3;\n+const c = 4;",
    );
    expect(excerptOf(picked, 1)).toBe("-const b = 2;\n… 2 more lines");
  });

  it("reads quoted paths", () => {
    expect(unquotePath('"caf\\303\\251 \\"x\\".md"')).toBe('café "x".md');
    expect(unquotePath("plain.txt")).toBe("plain.txt");
    const quoted = parsePatch(
      'diff --git "a/t\\303\\251st.md" "b/t\\303\\251st.md"\n--- "a/t\\303\\251st.md"\n+++ "b/t\\303\\251st.md"\n@@ -1 +1 @@\n-a\n+b\n',
    );
    expect(quoted[0].path).toBe("tést.md");
  });

  it("reads nothing from nothing", () => {
    expect(parsePatch("")).toEqual([]);
  });
});
