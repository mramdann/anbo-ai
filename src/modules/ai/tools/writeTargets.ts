import { fileAskReason } from "../lib/autonomy";
import { native } from "../lib/native";
import { checkWritableCanonical } from "../lib/security";
import { resolvePath, type ToolContext } from "./context";

/**
 * Write targets for one tool set, each path checked once. The approval check
 * and execute share them, so the target the user approves is the one written.
 */
export function writeTargets(ctx: ToolContext) {
  const canonicalize = (path: string) =>
    native.canonicalize(path, ctx.getWorkspaceEnv());
  const checked = new Map<string, ReturnType<typeof checkWritableCanonical>>();
  const resolve = (path: string) => {
    const reqPath = resolvePath(path, ctx.getCwd());
    let target = checked.get(path);
    if (!target) {
      target = checkWritableCanonical(reqPath, canonicalize);
      checked.set(path, target);
    }
    return { reqPath, target };
  };
  /**
   * Approval for a tool that writes `path`: resolve it, then ask the user,
   * unless the conversation's autonomy lets it run: every write at "yolo", one
   * that lands inside the workspace folder at "auto". A target the guard
   * refuses is never asked about, at any level: the tool refuses it by itself,
   * and its card was approved only to be refused.
   */
  const approve = async ({ path }: { path: string }) => {
    const safety = await resolve(path).target;
    const level = ctx.getAutonomy?.() ?? "ask";
    if (!safety.ok || level === "yolo") return undefined;
    if (level === "ask") return "user-approval" as const;
    const reason = await fileAskReason(
      safety.canonical,
      ctx.getWorkspaceRoot(),
      ctx.getHome?.() ?? null,
      canonicalize,
    );
    return reason ? { type: "user-approval" as const, reason } : undefined;
  };
  return { resolve, approve };
}
