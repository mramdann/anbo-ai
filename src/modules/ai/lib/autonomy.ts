/** How much a conversation's agent does without asking first. */
export type Autonomy = "ask" | "files" | "yolo";

export const AUTONOMY: Record<Autonomy, { label: string; hint: string }> = {
  ask: { label: "Ask", hint: "Asks before every change" },
  files: {
    label: "Auto files",
    hint: "Asks for everything but workspace files",
  },
  yolo: { label: "Yolo", hint: "Never asks, shell commands included" },
};

const NOTES: Record<Autonomy, string | null> = {
  ask: null,
  files: `## AUTO FILES: ACTIVE
The user turned approvals off for file changes inside the workspace folder: write_file, edit, multi_edit and create_directory run at once there, with no approval card to catch a mistake. Everything else still asks. Be sure of a change before you make it.`,
  yolo: `## YOLO: ACTIVE
The user turned approvals off: every tool call runs at once, shell commands too, with no approval card to catch a mistake. Do what was asked and no more, and be sure before anything that cannot be undone (deleting, overwriting, resetting).`,
};

/**
 * What the model is told at a level where calls run unasked: its standing
 * prompt says the approval card is the confirmation, and there is none.
 */
export const autonomyNote = (level: Autonomy) => NOTES[level];

export const ASKS_OUTSIDE = "outside the workspace folder";
export const ASKS_HOME = "the workspace folder is your home folder or above it";
export const ASKS_HIDDEN = "a hidden file or folder (its name starts with a dot)";
export const ASKS_PLAN = "plan mode is on";

type Canonicalize = (path: string) => Promise<string>;

const trimmed = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/** True when `path` is `folder` or below it. Both are canonical. */
function below(path: string, folder: string): boolean {
  const base = trimmed(folder);
  const at = trimmed(path);
  return at === base || at.startsWith(`${base}/`);
}

/**
 * Why a file change still asks at the "files" level, null when it may run by
 * itself. It has to land inside the run's workspace folder: the nearest
 * folder that exists on the way to the target, links followed, is the root or
 * below it. A folder on the way that may not be read, a path that still
 * climbs with `..`, and a root that is the user's home folder or above it (a
 * workspace with no folder of its own falls back to it) all ask. So does a
 * name below the root that starts with a dot: those hold what other tools run
 * by themselves (an agent's hooks, an editor's tasks, a workflow).
 */
export async function fileAskReason(
  target: string,
  root: string | null,
  home: string | null,
  canonicalize: Canonicalize,
): Promise<string | null> {
  // The path made canonical, null when nothing is there, false when it is
  // there and refused.
  const real = async (path: string) => {
    try {
      return await canonicalize(path);
    } catch (error) {
      return /not accessible/.test(String(error)) ? null : false;
    }
  };
  const base = root ? await real(root) : null;
  if (!base) return ASKS_OUTSIDE;
  const user = home ? await real(home) : null;
  if (user && below(user, base)) return ASKS_HOME;

  const parts = target.replace(/\\/g, "/").split("/");
  if (parts.includes("..")) return ASKS_OUTSIDE;
  // Never the bare drive or the bare root: "D:" is the drive's current
  // folder, not its top.
  for (let keep = parts.length; keep > 1; keep -= 1) {
    const head = parts.slice(0, keep).join("/");
    if (!/[^/]/.test(head)) break;
    const at = await real(head);
    if (at === null) continue;
    if (!at || !below(at, base)) return ASKS_OUTSIDE;
    const inside = [
      ...trimmed(at).slice(trimmed(base).length).split("/"),
      ...parts.slice(keep),
    ];
    return inside.some((name) => name.startsWith(".")) ? ASKS_HIDDEN : null;
  }
  return ASKS_OUTSIDE;
}
