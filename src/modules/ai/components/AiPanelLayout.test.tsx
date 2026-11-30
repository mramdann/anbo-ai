import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AiOpenButton } from "./AiOpenButton";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (relative: string) =>
  readFileSync(path.join(here, relative), "utf8");

describe("the status bar's AI switch", () => {
  it("says whether the panel is open and names the shortcut", () => {
    const closed = renderToStaticMarkup(
      <AiOpenButton open={false} onToggle={() => {}} />,
    );
    const open = renderToStaticMarkup(
      <AiOpenButton open onToggle={() => {}} />,
    );

    expect(closed).toContain('aria-pressed="false"');
    expect(closed).toContain('title="Open AI agent"');
    expect(open).toContain('aria-pressed="true"');
    expect(open).toContain('title="Close AI agent"');
    expect(open).toContain("<kbd");
  });
});

describe("where the built-in AI lives", () => {
  it("keeps the chat out of the startup graph", () => {
    // The dock is in the main bundle; what it shows is a chunk of its own.
    const dock = read("AiPanelDock.tsx");
    expect(dock).toContain('from "./lazy"');
    expect(
      dock.split("\n").filter((line) => line.includes('from "./AiPanel"')),
    ).toEqual(['import type { AiPanelProps } from "./AiPanel";']);

    const statusBar = read("../../statusbar/StatusBar.tsx");
    expect(statusBar).not.toContain("AiComposerControls");
    expect(statusBar).not.toContain("AiPanel");
  });

  it("is docked in the layout, never a fixed layer over the workspace", () => {
    const dock = read("AiPanelDock.tsx");
    expect(dock).toContain("data-ai-panel");
    expect(dock).not.toMatch(/className="[^"]*\bfixed\b/);
    expect(read("AiPanel.tsx")).not.toMatch(/className="[^"]*\bfixed\b/);
  });

  it("leaves the bar under the workspace to the Blocks terminal's command input", () => {
    const bar = read("../../../app/components/WorkspaceInputBar.tsx");
    expect(bar).toContain("data-block-input-bar");
    expect(bar).toContain("ShellInput");
    expect(bar).not.toContain("AiComposerInput");
    expect(bar).not.toContain("useComposer");
  });
});
