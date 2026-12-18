import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
  invoke: vi.fn(() => new Promise(() => {})),
}));

import { ModelPicker } from "./ModelPicker";

describe("ModelPicker", () => {
  it("writes the effort in words beside the model, as T3 does", () => {
    const html = renderToStaticMarkup(
      <ModelPicker
        agent="claude"
        model="claude-opus-5-5"
        effort="xhigh"
        disabled={false}
        onCommand={() => {}}
      />,
    );
    expect(html).toContain("· Extra High");
    expect(html).not.toContain('role="img"');
  });

  it("writes no effort when the thread has none yet", () => {
    const html = renderToStaticMarkup(
      <ModelPicker
        agent="codex"
        model="gpt-5.5"
        disabled={false}
        onCommand={() => {}}
      />,
    );
    expect(html).not.toContain("·");
  });
});
