import { beforeEach, describe, expect, it, vi } from "vitest";

const nativeMock = vi.hoisted(() => ({
  shellSessionOpen: vi.fn(async () => 7),
  shellSessionClose: vi.fn(async () => undefined),
  shellSessionRun: vi.fn(),
  shellSessionStop: vi.fn(async (_run: string) => undefined),
}));

vi.mock("../lib/native", () => ({ native: nativeMock }));

import { releaseShellSessionsForChat } from "../lib/shellSessions";
import { buildShellTools } from "./shell";
import { makeToolContext, toolOptions } from "./tools.fixtures";

const done = {
  stdout: "ok",
  stderr: "",
  exit_code: 0,
  timed_out: false,
  stopped: false,
  truncated: false,
  cwd_after: "/workspace",
};

function bashRun(signal?: AbortSignal) {
  const { tools } = buildShellTools(
    makeToolContext({ getAbortSignal: () => signal }),
  );
  return tools.bash_run.execute?.({ command: "pnpm test" }, toolOptions);
}

beforeEach(() => {
  vi.clearAllMocks();
  releaseShellSessionsForChat("session");
});

describe("bash_run and the user's Stop", () => {
  it("ends the command that is at work, by the id it was started with", async () => {
    let finish: (value: unknown) => void = () => undefined;
    nativeMock.shellSessionRun.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const controller = new AbortController();
    const result = bashRun(controller.signal);
    await vi.waitFor(() =>
      expect(nativeMock.shellSessionRun).toHaveBeenCalledTimes(1),
    );
    expect(nativeMock.shellSessionStop).not.toHaveBeenCalled();
    controller.abort();
    const run = nativeMock.shellSessionRun.mock.calls[0][0];
    expect(nativeMock.shellSessionStop.mock.calls).toEqual([[run]]);
    finish({ ...done, stdout: "half", exit_code: null, stopped: true });
    await expect(result).resolves.toEqual({
      error: "stopped by the user",
      command: "pnpm test",
      stdout: "half",
    });
  });

  it("starts nothing once the run was stopped", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(bashRun(controller.signal)).resolves.toEqual({
      error: "stopped by the user",
    });
    expect(nativeMock.shellSessionRun).not.toHaveBeenCalled();
  });

  it("leaves a command that is over alone, and gives each its own id", async () => {
    nativeMock.shellSessionRun.mockResolvedValue(done);
    const controller = new AbortController();
    await expect(bashRun(controller.signal)).resolves.toMatchObject({
      exit_code: 0,
      stdout: "ok",
    });
    await bashRun(controller.signal);
    controller.abort();
    expect(nativeMock.shellSessionStop).not.toHaveBeenCalled();
    const [first, second] = nativeMock.shellSessionRun.mock.calls;
    expect(first[0]).not.toBe(second[0]);
  });
});
