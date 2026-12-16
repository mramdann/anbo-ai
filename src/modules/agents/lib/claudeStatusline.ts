import { invoke } from "@tauri-apps/api/core";

/**
 * The settings file whose statusline hands Claude's plan limits to Anbo before
 * running the user's own statusline, or null when Anbo cannot chain it
 * exactly. Claude then starts as before, without the limits.
 */
export function claudeStatuslineSettings(
  workspaceRoot: string,
  accountDir?: string,
): Promise<string | null> {
  return invoke<string | null>("anbo_claude_statusline", {
    workspaceRoot,
    accountDir: accountDir ?? null,
  }).catch((error) => {
    console.warn("[anbo] Claude plan limits are unavailable:", error);
    return null;
  });
}
