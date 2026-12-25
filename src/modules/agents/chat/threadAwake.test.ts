import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(path.join(here, name), "utf8");

describe("a thread nobody sees rests", () => {
  // The threads of the other workspaces stay mounted: a timer without the
  // check runs for every one of them, for days.
  it("has no repeating timer that does not ask whether it is seen", () => {
    const resting = readdirSync(here).filter(
      (name) =>
        /\.tsx?$/.test(name) &&
        !name.includes(".test.") &&
        /setInterval\(|POLL_MS\)/.test(read(name)),
    );
    expect(resting).toContain("AgentChatView.tsx");
    for (const name of resting)
      expect(read(name), name).toContain("useThreadAwake()");
  });

  it("is told whether its pane shows, and draws nothing out of sight", () => {
    const pane = readFileSync(
      path.join(here, "../../terminal/PaneTreeView.tsx"),
      "utf8",
    );
    expect(pane).toMatch(/<AgentChatView[^>]*visible=\{tabVisible\}/);
    expect(read("AgentChatView.tsx")).toContain('contentVisibility: "hidden"');
    // Nor does the terminal a thread covers.
    expect(pane).toContain("[&_.xterm]:[content-visibility:hidden]");
  });

  // A working agent's marks stand for as long as it works: an animation that
  // never ends draws the whole window at the display rate meanwhile.
  it("shows work with the app's shared beat, not with endless animations", () => {
    for (const name of [
      "ThreadCards.tsx",
      "ThreadRows.tsx",
      "ThreadTimeline.tsx",
    ])
      expect(read(name), name).not.toMatch(/animate-(?:spin|pulse)/);
    for (const name of ["AgentsPanel.tsx", "NotificationBell.tsx"]) {
      const source = readFileSync(
        path.join(here, "../components", name),
        "utf8",
      );
      expect(source, name).toContain("joinBeat");
      expect(source, name).not.toMatch(/animate-(?:spin|pulse)/);
    }
    const shimmer = readFileSync(
      path.join(here, "../../../components/ai-elements/shimmer.tsx"),
      "utf8",
    );
    expect(shimmer).toContain("passesEvery(");
    const css = readFileSync(
      path.join(here, "../../../styles/globals.css"),
      "utf8",
    );
    expect(css).not.toMatch(/anbo-shimmer[^;]*infinite/);
  });
});
