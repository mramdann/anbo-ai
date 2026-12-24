import { beforeEach, describe, expect, it, vi } from "vitest";

const { toast, shortcutLabel, playAttentionSound } = vi.hoisted(() => ({
  toast: Object.assign(vi.fn(), { dismiss: vi.fn() }),
  shortcutLabel: vi.fn(() => "Ctrl+Shift+A"),
  playAttentionSound: vi.fn(),
}));

vi.mock("sonner", () => ({ toast }));
vi.mock("@/modules/shortcuts", () => ({ shortcutLabel }));
vi.mock("../lib/attentionSoundPlayer", () => ({ playAttentionSound }));

import { renderToStaticMarkup } from "react-dom/server";
import { endAgentToast, showAgentToast } from "./AgentToast";

describe("showAgentToast", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("identifies the agent below the alert title", async () => {
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      onActivate: vi.fn(),
    });

    const description = toast.mock.calls[0]?.[1]?.description;
    expect(renderToStaticMarkup(description)).toContain("Claude Code");
    await vi.waitFor(() => expect(playAttentionSound).toHaveBeenCalledTimes(1));
  });

  it("plays the alert sound it is given", async () => {
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      sound: "pop",
      onActivate: vi.fn(),
    });

    await vi.waitFor(() =>
      expect(playAttentionSound).toHaveBeenCalledWith("pop"),
    );
  });

  it("keeps the shortcut alongside a real description", () => {
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      body: "Workspace task",
      onActivate: vi.fn(),
    });

    const options = toast.mock.calls[0]?.[1];
    expect(options?.description).toBeTruthy();
    expect(options?.duration).toBe(30_000);
  });

  it("shows the agent before the originating workspace", () => {
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      workspace: "notaris-surat",
      onActivate: vi.fn(),
    });

    const description = toast.mock.calls[0]?.[1]?.description;
    expect(renderToStaticMarkup(description)).toContain(
      "Claude Code · notaris-surat",
    );
  });

  it("can be dismissed without activating the agent", () => {
    const onActivate = vi.fn();
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      onActivate,
    });

    const options = toast.mock.calls[0]?.[1];
    expect(options?.closeButton).toBe(true);
    // Trailing corner, not the text-direction start Sonner defaults to.
    // Custom properties inherit, so the start must be auto: unset would
    // inherit the 0 Sonner sets on the html element and stay on the left.
    expect(options?.style?.["--toast-close-button-end"]).toBe("0");
    expect(options?.style?.["--toast-close-button-start"]).toBe("auto");
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("ends an agent's alert once, and its old one when a new one comes", () => {
    const alert = (id: string, leafId?: number) => {
      toast.mockReturnValueOnce(id);
      showAgentToast({
        agent: "claude",
        title: id,
        leafId,
        onActivate: vi.fn(),
      });
    };
    alert("asks", 7);
    alert("other agent", 8);
    alert("no pane");
    expect(toast.dismiss).not.toHaveBeenCalled();
    alert("finished", 7);
    expect(toast.dismiss.mock.calls).toEqual([["asks"]]);
    endAgentToast(7);
    endAgentToast(7);
    endAgentToast(9);
    expect(toast.dismiss.mock.calls).toEqual([["asks"], ["finished"]]);
  });

  it("opens the agent and lets the alert close", () => {
    const onActivate = vi.fn();
    showAgentToast({
      agent: "claude",
      title: "Aurelia needs your input",
      onActivate,
    });

    const action = toast.mock.calls[0]?.[1]?.action;
    expect(action?.label).toBe("Open");
    const preventDefault = vi.fn();
    action?.onClick?.({ preventDefault } as unknown as React.MouseEvent);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onActivate).toHaveBeenCalledTimes(1);
  });
});
