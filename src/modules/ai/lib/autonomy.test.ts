import { describe, expect, it } from "vitest";
import {
  ASKS_HIDDEN,
  ASKS_HOME,
  ASKS_OUTSIDE,
  autonomyNote,
  fileAskReason,
} from "./autonomy";

/**
 * A disk of folders and files that exist, each with where it really is (a
 * link names another place). "refused" is there and may not be read. What is
 * not listed is missing, in the words the native side uses for it.
 */
function disk(real: Record<string, string>) {
  const asked: string[] = [];
  const canonicalize = async (path: string) => {
    asked.push(path);
    const at = real[path.replace(/\\/g, "/")];
    if (at === undefined) {
      throw "path not accessible: The system cannot find the path specified. (os error 3)";
    }
    if (at === "refused") {
      throw "path is outside the authorized workspace: C:/Windows/Temp";
    }
    return at;
  };
  return { asked, canonicalize };
}

const ROOT = "D:/ws";
const HOME = "C:/Users/me";
const BASE = { [ROOT]: ROOT, [HOME]: HOME };

const reason = (target: string, real: Record<string, string>, root = ROOT) =>
  fileAskReason(target, root, HOME, disk({ ...BASE, ...real }).canonicalize);

describe("what the model is told about the level", () => {
  // Its standing prompt says the approval card is the confirmation.
  it("says nothing where every change asks", () => {
    expect(autonomyNote("ask")).toBeNull();
  });

  it("says which calls run with no card to catch a mistake", () => {
    const files = autonomyNote("files") ?? "";
    for (const tool of ["write_file", "edit", "multi_edit", "create_directory"])
      expect(files).toContain(tool);
    expect(files).toContain("Everything else still asks");
    expect(files).toContain("no approval card");

    const yolo = autonomyNote("yolo") ?? "";
    expect(yolo).toContain("every tool call runs at once, shell commands too");
    expect(yolo).toContain("no approval card");
    expect(yolo).toContain("cannot be undone");
  });
});

describe("a file change at the files level", () => {
  it("runs by itself on a file inside the workspace folder", async () => {
    const real = { "D:/ws/src/a.ts": "D:/ws/src/a.ts" };
    expect(await reason("D:/ws/src/a.ts", real)).toBeNull();
    expect(await reason("D:\\ws\\src\\a.ts", real)).toBeNull();
  });

  it("runs by itself on a new file in folders that do not exist yet", async () => {
    const real = { "D:/ws/src": "D:/ws/src" };
    expect(await reason("D:/ws/src/new/deep/a.ts", real)).toBeNull();
    expect(await reason("D:/ws/fresh.txt", {})).toBeNull();
  });

  it("asks outside the workspace folder", async () => {
    const real = {
      "D:/other/a.ts": "D:/other/a.ts",
      "D:/ws-other": "D:/ws-other",
    };
    expect(await reason("D:/other/a.ts", real)).toBe(ASKS_OUTSIDE);
    // A neighbour whose name begins with the root's is not inside it.
    expect(await reason("D:/ws-other/a.ts", real)).toBe(ASKS_OUTSIDE);
  });

  it("asks where a link inside the folder leads out of it", async () => {
    const real = { "D:/ws/link": "C:/Users/me/Documents" };
    expect(await reason("D:/ws/link/new.txt", real)).toBe(ASKS_OUTSIDE);
  });

  it("asks where a folder on the way is there and may not be read", async () => {
    // Skipped as if missing, the walk reached the root and said "inside".
    const real = { "D:/ws/link": "refused" };
    expect(await reason("D:/ws/link/new.txt", real)).toBe(ASKS_OUTSIDE);
  });

  it("asks for a path that still climbs with ..", async () => {
    const io = disk(BASE);
    const got = await fileAskReason(
      "D:/ws/gone/../../other/a.ts",
      ROOT,
      HOME,
      io.canonicalize,
    );
    expect(got).toBe(ASKS_OUTSIDE);
    expect(io.asked).toEqual([ROOT, HOME]);
  });

  it("never reads the bare drive or the bare root", async () => {
    // "D:" is the drive's current folder: were that the workspace, a new
    // folder at the drive's top would pass as inside it.
    const windows = disk({ ...BASE, "D:": ROOT, "D:/": "D:/" });
    expect(
      await fileAskReason("D:/nowhere/a.txt", ROOT, HOME, windows.canonicalize),
    ).toBe(ASKS_OUTSIDE);
    expect(windows.asked).not.toContain("D:");

    const posix = disk({ "/home/me/proj": "/home/me/proj", "/": "/home/me/proj" });
    expect(
      await fileAskReason(
        "/nowhere/a.txt",
        "/home/me/proj",
        null,
        posix.canonicalize,
      ),
    ).toBe(ASKS_OUTSIDE);
    expect(posix.asked).not.toContain("/");
    expect(posix.asked).not.toContain("");
  });

  it("asks when there is no workspace folder to be inside of", async () => {
    const io = disk(BASE);
    expect(
      await fileAskReason("D:/ws/a.ts", null, HOME, io.canonicalize),
    ).toBe(ASKS_OUTSIDE);
    expect(
      await fileAskReason("D:/gone/a.ts", "D:/gone", HOME, io.canonicalize),
    ).toBe(ASKS_OUTSIDE);
  });

  it("asks when the workspace folder is the home folder or above it", async () => {
    // A workspace with no folder of its own falls back to the home folder:
    // "inside it" would be the whole user profile, startup scripts too.
    const real = { "C:/Users": "C:/Users", "C:/Users/me/x.txt": "C:/Users/me/x.txt" };
    expect(await reason("C:/Users/me/x.txt", real, HOME)).toBe(ASKS_HOME);
    expect(await reason("C:/Users/me/x.txt", real, "C:/Users")).toBe(ASKS_HOME);
  });

  it("asks for a hidden file or folder below the root", async () => {
    // An agent's hooks, an editor's tasks, a workflow: what other tools run
    // by themselves is kept under names that start with a dot.
    const real = {
      "D:/ws/.claude": "D:/ws/.claude",
      "D:/ws/src/.eslintrc.json": "D:/ws/src/.eslintrc.json",
    };
    expect(await reason("D:/ws/.claude/settings.json", real)).toBe(ASKS_HIDDEN);
    expect(await reason("D:/ws/.github/workflows/ci.yml", {})).toBe(ASKS_HIDDEN);
    expect(await reason("D:/ws/src/.eslintrc.json", real)).toBe(ASKS_HIDDEN);
    expect(await reason("D:/ws/.mcp.json", {})).toBe(ASKS_HIDDEN);
  });

  it("does not mind a dot above the root, or inside a name", async () => {
    const root = "C:/Users/me/.config/proj";
    const real = { [root]: root };
    expect(await reason(`${root}/src/a.b.ts`, real, root)).toBeNull();
    expect(await reason("D:/ws/v1.2/notes.txt", {})).toBeNull();
  });

  it("runs by itself in a project below the home folder", async () => {
    const real = { "C:/Users/me/proj": "C:/Users/me/proj" };
    expect(
      await reason("C:/Users/me/proj/a.ts", real, "C:/Users/me/proj"),
    ).toBeNull();
  });
});
