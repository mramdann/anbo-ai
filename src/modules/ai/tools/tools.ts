import { ASKS_PLAN } from "../lib/autonomy";
import { checkShellCommand } from "../lib/security";
import { usePlanStore } from "../store/planStore";
import { buildManagedAgentTools } from "./agent";
import { buildBrowserTools } from "./browser";
import { buildEditTools } from "./edit";
import { buildFsTools } from "./fs";
import { buildSearchTools } from "./search";
import { buildShellTools } from "./shell";
import { buildSubagentTools } from "./subagent";
import { buildTerminalTools } from "./terminal";
import { buildTodoTools } from "./todo";

export type { ToolContext } from "./context";

/** The input field each of these tools hands to `checkShellCommand` itself. */
const GUARDED_LINE: Record<string, string> = {
  bash_run: "command",
  bash_background: "command",
  terminal_execute: "text",
};

/**
 * AI tool definitions.
 *
 * Approval policy:
 *  - Read-only tools (`read_file`, `list_directory`, `grep`, `glob`)
 *    auto-execute, but go through the security guard which refuses obvious
 *    secret paths (.env*, .ssh/, credentials, etc.).
 *  - Mutating tools (`write_file`, `edit`, `multi_edit`, `create_directory`,
 *    shell, terminal, agent and tab-closing tools) require explicit user
 *    approval. Each builder lists them in its `approval` map, which the call
 *    passes as `toolApproval` (AI SDK 7 sets approval on the call, not on the
 *    tool); the SDK then pauses on the tool call and surfaces a
 *    `tool-approval-request` part that the UI renders as a confirmation card.
 *  - The conversation's autonomy (`ctx.getAutonomy`, read at each call) lets
 *    some of them run with no ask: file changes inside the workspace folder
 *    at "auto", every one of them at "yolo". The guard stays at every level,
 *    and what it will refuse is never asked about.
 *  - `edit` / `multi_edit` additionally enforce a read-before-edit invariant
 *    (the model must have called read_file on the path earlier in the
 *    session).
 *
 * The model sees absolute paths only after they are resolved against the
 * active terminal's cwd (provided via `getCwd`); it should not invent paths
 * outside that.
 */
export function buildTools(ctx: import("./context").ToolContext) {
  const fs = buildFsTools(ctx);
  const edit = buildEditTools(ctx);
  const shell = buildShellTools(ctx);
  const terminal = buildTerminalTools(ctx);
  const agents = buildManagedAgentTools(ctx);
  const browser = buildBrowserTools(ctx);
  // What is not a file change runs by itself at "yolo" alone, and never
  // under plan mode: it stages file changes and cannot stage these. A line
  // its tool's own guard refuses is never asked about: the tool refuses it by
  // itself, and its card was approved only to be refused.
  const ask = (name: string) => (input: Record<string, unknown>) => {
    const line = input[GUARDED_LINE[name]];
    if (typeof line === "string" && !checkShellCommand(line).ok)
      return undefined;
    if (ctx.getAutonomy?.() !== "yolo") return "user-approval" as const;
    if (!usePlanStore.getState().active) return undefined;
    return { type: "user-approval" as const, reason: ASKS_PLAN };
  };
  const asking = <K extends string>(names: Record<K, unknown>) =>
    Object.fromEntries(
      Object.keys(names).map((name) => [name, ask(name)]),
    ) as Record<K, ReturnType<typeof ask>>;
  return {
    tools: {
      ...fs.tools,
      ...edit.tools,
      ...buildSearchTools(ctx),
      ...shell.tools,
      ...buildSubagentTools(ctx),
      ...terminal.tools,
      ...buildTodoTools(ctx),
      ...agents.tools,
      ...browser.tools,
    },
    approval: {
      ...fs.approval,
      ...edit.approval,
      ...asking(shell.approval),
      ...asking(terminal.approval),
      ...asking(agents.approval),
      ...asking(browser.approval),
    },
  } as const;
}
