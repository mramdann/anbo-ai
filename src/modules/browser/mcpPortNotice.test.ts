import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listeners: [] as ((event: { payload: unknown }) => void)[],
  toast: {
    warning: vi.fn(),
    success: vi.fn(),
    info: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (_event: string, handler: (event: { payload: unknown }) => void) => {
      mocks.listeners.push(handler);
      return () => {};
    },
  ),
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));

import {
  describeMcpFailure,
  describeMcpMove,
  type McpStatus,
  watchMcpPort,
} from "./mcpPortNotice";

const url = "http://127.0.0.1:7331/mcp";
const fallbackUrl = "http://127.0.0.1:17331/mcp";
const failed: McpStatus = {
  state: "failed",
  url,
  usualUrl: url,
  error: "Only one usage of each socket address is normally permitted.",
  inUse: true,
  holder: { pid: 5688, name: "zeron.exe" },
};
const listening: McpStatus = {
  state: "listening",
  url,
  usualUrl: url,
  error: null,
  inUse: false,
  holder: null,
};
const moved: McpStatus = { ...failed, state: "listening", url: fallbackUrl };

describe("MCP port notice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listeners.length = 0;
  });

  it("names the app that holds the port", () => {
    expect(describeMcpFailure(failed)).toBe(
      "Port 7331 is in use by zeron.exe (PID 5688), so agents cannot reach Anbo's browser. Close it, then retry.",
    );
    expect(describeMcpFailure({ ...failed, holder: null })).toContain(
      "in use by another app",
    );
    expect(
      describeMcpFailure({
        ...failed,
        inUse: false,
        holder: null,
        error: "access denied",
      }),
    ).toBe(
      "Anbo could not open port 7331 for its browser tools (access denied).",
    );
  });

  it("says where the endpoint moved and why", () => {
    expect(describeMcpMove(moved)).toBe(
      "Port 7331 is in use by zeron.exe (PID 5688). Agents started from Anbo use the new port automatically; one you set up by hand needs http://127.0.0.1:17331/mcp.",
    );
    expect(describeMcpMove({ ...moved, holder: null })).toContain(
      "Port 7331 is in use by another app. ",
    );
    expect(
      describeMcpMove({
        ...moved,
        inUse: false,
        holder: null,
        error: "access denied",
      }),
    ).toContain("Anbo could not open port 7331 (access denied). ");
    // Back on the port of earlier in this run, the usual one free again.
    expect(
      describeMcpMove({ ...moved, inUse: false, holder: null, error: null }),
    ).toBe(
      "Agents started from Anbo use the new port automatically; one you set up by hand needs http://127.0.0.1:17331/mcp.",
    );
  });

  it("stays silent while the endpoint holds its port", async () => {
    mocks.invoke.mockResolvedValueOnce(listening);
    const stop = watchMcpPort();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("browser_mcp_status"),
    );
    await Promise.resolve();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.info).not.toHaveBeenCalled();
    stop();
  });

  it("says once that the endpoint listens on another port", async () => {
    mocks.invoke.mockResolvedValueOnce(moved);
    const stop = watchMcpPort();
    await vi.waitFor(() => expect(mocks.toast.info).toHaveBeenCalledTimes(1));
    expect(mocks.toast.info).toHaveBeenCalledWith(
      "Browser tools are on port 17331",
      expect.objectContaining({
        description: describeMcpMove(moved),
        duration: 12_000,
        action: undefined,
      }),
    );
    expect(mocks.toast.warning).not.toHaveBeenCalled();

    // The event of the same bind, after the read that already told of it.
    mocks.listeners[0]({ payload: moved });
    expect(mocks.toast.info).toHaveBeenCalledTimes(1);

    // Turned off and on again: it is said anew, since the user changed it.
    mocks.listeners[0]({ payload: { ...listening, state: "off" } });
    expect(mocks.toast.dismiss).not.toHaveBeenCalled();
    mocks.listeners[0]({ payload: { ...moved, state: "starting" } });
    mocks.listeners[0]({ payload: moved });
    expect(mocks.toast.info).toHaveBeenCalledTimes(2);
    stop();
  });

  it("keeps warning until a retry gets the port back", async () => {
    mocks.invoke.mockResolvedValueOnce(failed);
    const stop = watchMcpPort();
    await vi.waitFor(() =>
      expect(mocks.toast.warning).toHaveBeenCalledTimes(1),
    );
    const options = mocks.toast.warning.mock.calls[0][1];
    expect(options.duration).toBe(Number.POSITIVE_INFINITY);

    // Still held: the click must not close the warning, which is shown
    // again under the same id.
    const click = { preventDefault: vi.fn() };
    mocks.invoke.mockResolvedValueOnce(failed);
    options.action.onClick(click);
    expect(click.preventDefault).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(mocks.toast.warning).toHaveBeenCalledTimes(2),
    );
    expect(mocks.toast.warning.mock.calls[1][1].id).toBe(options.id);

    mocks.invoke.mockResolvedValueOnce(listening);
    options.action.onClick({ preventDefault: vi.fn() });
    await vi.waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "Browser tools are back",
        // The success replaces the warning in place, so it must not keep the
        // warning's Retry or its endless duration.
        expect.objectContaining({
          id: options.id,
          action: undefined,
          duration: 4_000,
        }),
      ),
    );
    expect(mocks.invoke).toHaveBeenLastCalledWith("browser_mcp_retry");
    stop();
  });

  it("replaces the warning when a retry finds another port", async () => {
    mocks.invoke.mockResolvedValueOnce(failed);
    const stop = watchMcpPort();
    await vi.waitFor(() =>
      expect(mocks.toast.warning).toHaveBeenCalledTimes(1),
    );
    const options = mocks.toast.warning.mock.calls[0][1];

    mocks.invoke.mockResolvedValueOnce(moved);
    options.action.onClick({ preventDefault: vi.fn() });
    await vi.waitFor(() =>
      expect(mocks.toast.info).toHaveBeenCalledWith(
        "Browser tools are on port 17331",
        expect.objectContaining({
          id: options.id,
          action: undefined,
          duration: 12_000,
        }),
      ),
    );
    expect(mocks.toast.success).not.toHaveBeenCalled();
    stop();
  });

  it("hears a failure that comes after the first read", async () => {
    mocks.invoke.mockResolvedValueOnce({ ...listening, state: "starting" });
    const stop = watchMcpPort();
    await vi.waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("browser_mcp_status"),
    );
    expect(mocks.listeners).toHaveLength(1);
    mocks.listeners[0]({ payload: failed });
    expect(mocks.toast.warning).toHaveBeenCalledTimes(1);
    stop();
  });
});
