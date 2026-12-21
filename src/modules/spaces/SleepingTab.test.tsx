import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SleepingTab } from "./SleepingTab";

describe("a saved tab in view that has not started", () => {
  it("names itself and is a button", () => {
    const html = renderToStaticMarkup(
      <SleepingTab title="127.0.0.1:7489" onOpen={() => {}} />,
    );
    expect(html).toContain("<button");
    expect(html).toContain("127.0.0.1:7489");
    expect(html).toContain("has not started yet");
  });
});
