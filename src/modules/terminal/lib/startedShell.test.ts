import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startedShell } from "./startedShell";
import { setTerminalBridge, shellStartError } from "./terminalBridge";

const REFUSED = "resource_exhausted: Not enough system memory. Retry.";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a shell an agent's resume waits for", () => {
  it("is there at once when it already runs", async () => {
    const state = () => ({ ready: true });
    await startedShell({ state, retry: () => {}, timeoutMs: 15_000 });
  });

  it("is started again when it could not start", async () => {
    let state = { ready: false, spawnFailed: true, spawnError: REFUSED };
    const retry = vi.fn(() => {
      state = { ready: false, spawnFailed: false, spawnError: "" };
      setTimeout(() => {
        state = { ...state, ready: true };
      }, 700);
    });
    const done = vi.fn();
    void startedShell({ state: () => state, retry, timeoutMs: 15_000 }).then(
      done,
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("says why when it is refused again", async () => {
    const state = () => ({
      ready: false,
      spawnFailed: true,
      spawnError: REFUSED,
    });
    await expect(
      startedShell({ state, retry: () => {}, timeoutMs: 15_000 }),
    ).rejects.toThrow(REFUSED);
  });

  it("leaves one that never answers to its caller", async () => {
    const done = vi.fn();
    void startedShell({
      state: () => null,
      retry: () => {},
      timeoutMs: 1_000,
    }).then(done);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(done).toHaveBeenCalled();
  });
});

it("a thread reads the reason as a sentence", () => {
  const errors: Record<number, string> = {
    1: `Error: ${REFUSED}`,
    2: "The terminal has not started in Anbo",
  };
  setTerminalBridge({
    readTerminalScreen: () => null,
    readPromptGhost: () => null,
    writeToSession: () => false,
    ptyIdForLeaf: () => null,
    spawnError: (leafId) => errors[leafId] ?? null,
    retryShellStart: () => false,
    terminalUsedHere: () => {},
  });
  expect(shellStartError(1)).toBe("Not enough system memory. Retry.");
  expect(shellStartError(2)).toBe("The terminal has not started in Anbo");
  expect(shellStartError(3)).toBeNull();
});
