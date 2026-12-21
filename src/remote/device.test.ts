import { beforeEach, describe, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({
  call: vi.fn(),
  onMessage: null as null | ((message: unknown) => void),
  relistenAll: vi.fn(async () => {}),
  reattachAll: vi.fn(),
  hostTabsArrived: vi.fn(),
}));
vi.mock("./connection", () => ({
  call: wire.call,
  connect: (onMessage: (message: unknown) => void) => {
    wire.onMessage = onMessage;
    return () => {};
  },
  me: vi.fn(async () => ({ paired: true })),
  RemoteError: class RemoteError extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
}));
vi.mock("./deviceEvents", async (original) => ({
  ...(await original<typeof import("./deviceEvents")>()),
  relistenAll: wire.relistenAll,
}));
vi.mock("./devicePty", () => ({ reattachAll: wire.reattachAll }));
vi.mock("./deviceTabs", () => ({
  hostTabsArrived: wire.hostTabsArrived,
  tabsSent: vi.fn(async () => {}),
}));

const shell = vi.hoisted(() => ({ error: null as string | null }));
const retryShell = vi.hoisted(() => vi.fn());
vi.mock("@/modules/terminal/lib/terminalBridge", () => ({
  retryShell,
  shellStartError: () => shell.error,
}));

const reload = vi.fn();
let boot: string;
let answers: boolean;
const settled = () => vi.advanceTimersByTimeAsync(20);
const hello = async () => {
  wire.onMessage?.({ type: "hello" });
  await settled();
};

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { reload } });
  boot = "one";
  answers = true;
  wire.call.mockImplementation(async (method: string) => {
    if (method !== "state.get") return {};
    if (!answers) throw new Error("Anbo is still starting");
    return { boot, tabs: [] };
  });
  const { startDevice } = await import("./device");
  await startDevice(() => {});
  await hello();
  expect(wire.hostTabsArrived).toHaveBeenCalledTimes(1);
  expect(wire.reattachAll).not.toHaveBeenCalled();
});

it("takes a shell that starts on the computer after it failed here", () => {
  const state = (ptyId: number | null) =>
    wire.onMessage?.({
      type: "state",
      state: { boot: "one", tabs: [], ptyIds: { 16: ptyId } },
    });
  shell.error = "Not enough system memory";
  state(null);
  expect(retryShell).not.toHaveBeenCalled();
  state(4);
  state(4);
  expect(retryShell).toHaveBeenCalledTimes(1);
  expect(retryShell).toHaveBeenCalledWith(16);
  state(5);
  expect(retryShell).toHaveBeenCalledTimes(2);
  shell.error = null;
  state(6);
  expect(retryShell).toHaveBeenCalledTimes(2);
});

describe("a page whose line to Anbo came back", () => {
  it("takes the state first, then its listeners and terminals", async () => {
    await hello();
    expect(wire.hostTabsArrived).toHaveBeenCalledTimes(2);
    expect(wire.relistenAll).toHaveBeenCalledTimes(1);
    expect(wire.reattachAll).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("starts over when Anbo was started again, and attaches nothing old", async () => {
    boot = "two";
    await hello();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(wire.hostTabsArrived).toHaveBeenCalledTimes(1);
    expect(wire.reattachAll).not.toHaveBeenCalled();
  });

  it("starts over on a state Anbo sends by itself too", async () => {
    wire.onMessage?.({ type: "state", state: { boot: "two", tabs: [] } });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks again until Anbo answers, once for the newest line", async () => {
    answers = false;
    await hello();
    await hello();
    expect(wire.reattachAll).not.toHaveBeenCalled();
    answers = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wire.reattachAll).toHaveBeenCalledTimes(1);
    expect(wire.hostTabsArrived).toHaveBeenCalledTimes(2);
  });
});
