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

  // The grip reaches a little into the panel. The plan review lay over that
  // half, the middle of the handle included: a drag from there did nothing.
  it("keeps its resize handle above whatever lies over the panel", () => {
    const level = (source: string, mark: RegExp) => {
      const classes = mark.exec(source)?.[1] ?? "";
      return Number(/\bz-(\d+)\b/.exec(classes)?.[1] ?? "0");
    };
    const handle = level(
      read("AiPanelDock.tsx"),
      /role="separator"[\s\S]*?className="([^"]*)"/,
    );
    const review = level(
      read("PlanDiffReview.tsx"),
      /className="(absolute inset-0[^"]*)"/,
    );
    expect(review).toBeGreaterThan(0);
    expect(handle).toBeGreaterThan(review);
  });

  it("leaves the bar under the workspace to the Blocks terminal's command input", () => {
    const bar = read("../../../app/components/WorkspaceInputBar.tsx");
    expect(bar).toContain("data-block-input-bar");
    expect(bar).toContain("ShellInput");
    expect(bar).not.toContain("AiComposerInput");
    expect(bar).not.toContain("useComposer");
  });
});

describe("the panel's typing box", () => {
  // Text on the panel's own background did not read as a place to type.
  it("is a field that shows at rest, with its controls inside", () => {
    const input = read("AiComposerInput.tsx");
    const field = input.match(
      /<div\s+data-ai-composer-field\s+className="([^"]+)"/,
    );
    expect(field).not.toBeNull();
    const classes = field?.[1].split(" ") ?? [];
    expect(classes).toEqual(
      expect.arrayContaining(["border", "border-border", "bg-input/50"]),
    );
    expect(input).toContain('"placeholder:text-muted-foreground"');
    expect(read("AiPanel.tsx")).toMatch(
      /<AiComposerInput>\s*<AiComposerControls \/>\s*<\/AiComposerInput>/,
    );
  });

  it("wears a ring while the typing lands in it, not while a button of its row is used", () => {
    const input = read("AiComposerInput.tsx");
    expect(input).toContain("has-[textarea:focus]:border-ring");
    expect(input).toContain("has-[textarea:focus]:ring-3");
    expect(input).not.toMatch(/data-ai-composer-field[^>]*focus-within/);
  });

  // Anchored to the text inside it, a picker's list lay over the field's edge.
  it("anchors its pickers to the field", () => {
    expect(read("AiComposerInput.tsx")).toMatch(
      /<PopoverAnchor asChild>\s*<div\s+data-ai-composer-field/,
    );
  });
});
