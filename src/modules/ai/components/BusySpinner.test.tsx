import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BusySpinner } from "./BusySpinner";

const here = path.dirname(fileURLToPath(import.meta.url));

describe("the working agent's spinner", () => {
  it("draws eight spokes that differ, so a step of an eighth shows", () => {
    const markup = renderToStaticMarkup(<BusySpinner className="size-3" />);
    const spokes = [...markup.matchAll(/<path[^>]*>/g)].map((hit) => hit[0]);

    expect(spokes).toHaveLength(8);
    const opacities = spokes.map(
      (spoke) => spoke.match(/opacity="([^"]+)"/)?.[1],
    );
    expect(new Set(opacities).size).toBe(8);
    const angles = spokes.map(
      (spoke) => spoke.match(/transform="rotate\((-?\d+) 12 12\)"/)?.[1],
    );
    expect(angles).toEqual([
      "0",
      "-45",
      "-90",
      "-135",
      "-180",
      "-225",
      "-270",
      "-315",
    ]);
    expect(markup).toContain('role="status"');
    expect(markup).toContain("anbo-turn");
    expect(markup).toContain("size-3");
    expect(markup).not.toContain("animate-spin");
  });

  // These stand for as long as the agent works: minutes. A smooth rotation
  // there draws the window at the display rate the whole time.
  it("is what the agent's long-standing indicators use, not a rotating icon", () => {
    const longStanding = [
      "AiPanel.tsx",
      "AiChat.tsx",
      "TodoStrip.tsx",
      "AiOpenButton.tsx",
    ];
    for (const name of longStanding) {
      const source = readFileSync(path.join(here, name), "utf8");
      expect(source, name).toContain("BusySpinner");
      expect(source, name).not.toMatch(/<Spinner\b/);
      expect(source, name).not.toContain("animate-spin");
    }
  });

  // A pending approval waits for the user and a background command's card
  // stays in the conversation: their dots beat with the app's one beat.
  it("leaves no pulse without end on what waits for the user", () => {
    for (const file of [
      path.join(here, "AiToolApproval.tsx"),
      path.join(here, "../../../components/ai-elements/tool.tsx"),
    ]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("anbo-beat");
      expect(source, file).toContain("joinBeat");
      expect(source, file).not.toContain("animate-pulse");
    }
  });
});
