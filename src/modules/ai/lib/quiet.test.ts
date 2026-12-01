import type { UIMessage } from "ai";
import { describe, expect, it } from "vitest";
import {
  busyLabel,
  QUIET_AFTER_MS,
  quietMinutes,
  waitsOnProvider,
} from "./quiet";

const user = { id: "u", role: "user", parts: [{ type: "text", text: "go" }] };
const answer = (...parts: unknown[]) => ({ id: "a", role: "assistant", parts });
const text = { type: "text", text: "Some of the answer" };
const call = (state: string) => ({ type: "tool-bash_run", state });
const run = (...messages: unknown[]) => messages as UIMessage[];

describe("whether a run waits on its provider", () => {
  it("does while a request is out and nothing of ours is at work", () => {
    expect(waitsOnProvider("submitted", run(user))).toBe(true);
    expect(waitsOnProvider("streaming", run(user, answer(text)))).toBe(true);
    // The provider is still writing the call's input.
    expect(
      waitsOnProvider("streaming", run(user, answer(call("input-streaming")))),
    ).toBe(true);
    // The call is done: the next step is the provider's.
    expect(
      waitsOnProvider("streaming", run(user, answer(call("output-available")))),
    ).toBe(true);
  });

  // A shell command of three minutes is ours, not a silent provider.
  it("does not while a tool call of the run is at work", () => {
    expect(
      waitsOnProvider("streaming", run(user, answer(call("input-available")))),
    ).toBe(false);
    expect(
      waitsOnProvider(
        "submitted",
        run(user, answer(call("approval-responded"))),
      ),
    ).toBe(false);
    expect(
      waitsOnProvider(
        "streaming",
        run(
          user,
          answer(call("output-available"), {
            type: "dynamic-tool",
            state: "input-available",
          }),
        ),
      ),
    ).toBe(false);
  });

  it("does not at rest, at an error or at an ask", () => {
    expect(waitsOnProvider("ready", run(user, answer(text)))).toBe(false);
    expect(waitsOnProvider("error", run(user))).toBe(false);
    expect(
      waitsOnProvider("ready", run(user, answer(call("approval-requested")))),
    ).toBe(false);
  });
});

describe("how long a provider has been silent", () => {
  it("is nothing to tell under a minute", () => {
    expect(quietMinutes(1_000, 1_000)).toBeNull();
    expect(quietMinutes(1_000, 1_000 + QUIET_AFTER_MS - 1)).toBeNull();
    // A clock set back does not make a silence.
    expect(quietMinutes(90_000, 1_000)).toBeNull();
  });

  it("is told in whole minutes from the first on", () => {
    expect(quietMinutes(1_000, 1_000 + QUIET_AFTER_MS)).toBe(1);
    expect(quietMinutes(0, 125_000)).toBe(2);
    expect(quietMinutes(0, 600_000)).toBe(10);
  });
});

describe("what a run at work is called", () => {
  it("is its step, or thinking", () => {
    expect(busyLabel(null, null)).toBe("Thinking…");
    expect(busyLabel("Writing notes.txt", null)).toBe("Writing notes.txt");
  });

  // The step named is one that is over: what counts is the silence after it.
  it("is the silence once the provider says nothing", () => {
    expect(busyLabel("Writing notes.txt", 1)).toBe("No data for 1 min");
    expect(busyLabel(null, 12)).toBe("No data for 12 min");
  });
});
