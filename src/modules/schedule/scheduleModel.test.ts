import { describe, expect, it } from "vitest";
import {
  badgeOf,
  describeSchedule,
  launcherPermission,
  nextRunAt,
  promptTitle,
  relativeTime,
  scheduleFromInput,
  taskCommand,
  taskProblem,
  type TaskRun,
} from "./scheduleModel";

const at = (text: string) => new Date(text).getTime();

describe("nextRunAt", () => {
  it("runs a once task only while its time is ahead", () => {
    const runAt = at("2026-12-19T09:30:00");
    expect(nextRunAt({ type: "once", runAt }, at("2026-12-18T10:00:00"))).toBe(
      runAt,
    );
    expect(nextRunAt({ type: "once", runAt }, runAt)).toBeNull();
  });

  it("finds the next matching day and time", () => {
    // Friday 18 Dec 2026, 10:00.
    const from = at("2026-12-18T10:00:00");
    const daily = { type: "daily" as const, time: "09:30", weekdays: [] };
    expect(nextRunAt(daily, from)).toBe(at("2026-12-19T09:30:00"));
    expect(nextRunAt({ ...daily, time: "10:30" }, from)).toBe(
      at("2026-12-18T10:30:00"),
    );
    // Weekdays only: Saturday and Sunday are passed over.
    const weekdays = { ...daily, weekdays: [1, 2, 3, 4, 5] };
    expect(nextRunAt(weekdays, from)).toBe(at("2026-12-21T09:30:00"));
    // All seven days is every day.
    expect(nextRunAt({ ...daily, weekdays: [0, 1, 2, 3, 4, 5, 6] }, from)).toBe(
      at("2026-12-19T09:30:00"),
    );
    expect(nextRunAt({ ...daily, time: "25:00" }, from)).toBeNull();
  });

  it("counts an interval from the slot that was due, skipping passed ones", () => {
    const every = { type: "interval" as const, everyMinutes: 60 };
    const from = at("2026-12-18T10:00:00");
    expect(nextRunAt(every, from)).toBe(at("2026-12-18T11:00:00"));
    // A tick 5 min late keeps the hour.
    expect(
      nextRunAt(every, at("2026-12-18T11:05:00"), at("2026-12-18T11:00:00")),
    ).toBe(at("2026-12-18T12:00:00"));
    // Asleep for 3 h 20: the next slot, not three in a row.
    expect(
      nextRunAt(every, at("2026-12-18T14:20:00"), at("2026-12-18T11:00:00")),
    ).toBe(at("2026-12-18T15:00:00"));
  });
});

describe("describeSchedule", () => {
  it("reads as a person would say it", () => {
    expect(
      describeSchedule({ type: "daily", time: "09:30", weekdays: [] }),
    ).toBe("Every day at 09:30");
    expect(
      describeSchedule({
        type: "daily",
        time: "09:30",
        weekdays: [5, 1, 2, 3, 4],
      }),
    ).toBe("Weekdays at 09:30");
    expect(
      describeSchedule({ type: "daily", time: "08:00", weekdays: [0, 6] }),
    ).toBe("Weekends at 08:00");
    expect(
      describeSchedule({ type: "daily", time: "08:00", weekdays: [3, 1] }),
    ).toBe("Mon, Wed at 08:00");
    expect(describeSchedule({ type: "interval", everyMinutes: 360 })).toBe(
      "Every 6 hours",
    );
    expect(describeSchedule({ type: "interval", everyMinutes: 60 })).toBe(
      "Every hour",
    );
    expect(describeSchedule({ type: "interval", everyMinutes: 1440 })).toBe(
      "Every day",
    );
    expect(describeSchedule({ type: "interval", everyMinutes: 45 })).toBe(
      "Every 45 minutes",
    );
    expect(
      describeSchedule({ type: "once", runAt: at("2026-12-19T09:30:00") }),
    ).toBe("Once, Sat 19 Dec, 09:30");
  });
});

describe("relativeTime", () => {
  const now = at("2026-12-18T10:00:00");
  it("says when, near and far", () => {
    expect(relativeTime(now + 5 * 60_000, now)).toBe("in 5 min");
    expect(relativeTime(now + 130 * 60_000, now)).toBe("in 2 h 10 min");
    expect(relativeTime(at("2026-12-19T09:30:00"), now)).toBe(
      "tomorrow at 09:30",
    );
    expect(relativeTime(now - 3 * 60_000, now)).toBe("3 min ago");
    expect(relativeTime(at("2026-12-22T09:30:00"), now)).toBe(
      "Tue 22 Dec, 09:30",
    );
  });
});

describe("taskCommand", () => {
  it("puts the task's model, effort and permission on Claude's command", () => {
    expect(
      taskCommand(
        "claude --model opus --dangerously-skip-permissions",
        "claude",
        {
          model: "sonnet",
          effort: "high",
          permission: "acceptEdits",
        },
      ),
    ).toBe("claude --model sonnet --effort high --permission-mode acceptEdits");
    // Nothing set: the launcher's own command.
    expect(taskCommand("claude --verbose", "claude", {})).toBe(
      "claude --verbose",
    );
  });

  it("uses Codex's own flags and leaves other CLIs alone", () => {
    expect(
      taskCommand("codex -m gpt-5.4", "codex", {
        model: "gpt-5.5",
        effort: "high",
      }),
    ).toBe("codex -m gpt-5.5 -c model_reasoning_effort=high");
    expect(taskCommand("pi", "other", { model: "x" })).toBe("pi");
  });

  it("refuses values that could carry another argument", () => {
    expect(
      taskCommand("claude", "claude", {
        model: "opus --dangerously-skip-permissions",
      }),
    ).toBe("claude");
    expect(taskCommand("claude", "claude", { permission: "everything" })).toBe(
      "claude",
    );
  });
});

describe("launcherPermission", () => {
  it("names what the launcher lets the agent do", () => {
    expect(
      launcherPermission("claude --dangerously-skip-permissions", "claude"),
    ).toEqual({
      label: "Bypass permissions",
      risky: true,
    });
    expect(
      launcherPermission("claude --permission-mode plan", "claude").label,
    ).toBe("Plan only");
    expect(launcherPermission("claude", "claude").risky).toBe(false);
    expect(launcherPermission("codex --yolo", "codex").risky).toBe(true);
  });
});

describe("taskProblem and inputs", () => {
  const base = {
    title: "",
    prompt: "check",
    spaceId: "s1",
    agent: "claude",
    schedule: { type: "daily" as const, time: "09:30", weekdays: [] },
  };
  it("says what is missing", () => {
    expect(taskProblem(base, 0)).toBeNull();
    expect(taskProblem({ ...base, prompt: " " }, 0)).toMatch(/prompt/);
    expect(
      taskProblem({ ...base, schedule: { type: "once", runAt: 5 } }, 10),
    ).toMatch(/passed/);
    expect(
      taskProblem(
        { ...base, schedule: { type: "interval", everyMinutes: 0 } },
        0,
      ),
    ).toMatch(/interval/);
  });

  it("reads a schedule an agent sent", () => {
    expect(
      scheduleFromInput({
        type: "daily",
        time: "9:05",
        weekdays: [5, 1, 1, 9],
      }),
    ).toEqual({
      type: "daily",
      time: "9:05",
      weekdays: [1, 5],
    });
    expect(scheduleFromInput({ type: "interval", everyMinutes: 30 })).toEqual({
      type: "interval",
      everyMinutes: 30,
    });
    expect(scheduleFromInput({ type: "once", at: "2026-12-19T09:30" })).toEqual(
      {
        type: "once",
        runAt: at("2026-12-19T09:30:00"),
      },
    );
    expect(typeof scheduleFromInput({ type: "weekly" })).toBe("string");
    expect(
      typeof scheduleFromInput({ type: "interval", everyMinutes: 1.5 }),
    ).toBe("string");
  });

  it("titles a task by its prompt's first line", () => {
    expect(promptTitle("Check the build\nand more")).toBe("Check the build");
    expect(promptTitle("x".repeat(80)).length).toBe(58);
  });
});

describe("badgeOf", () => {
  const run = (status: TaskRun["status"], at: number, endedAt?: number) => ({
    status,
    at,
    endedAt,
  });
  const task = (
    enabled: boolean,
    nextRunAt: number | null,
    runs: TaskRun[] = [],
  ) => ({ enabled, nextRunAt, runs });

  it("counts only tasks that are on with a run still ahead", () => {
    const badge = badgeOf(
      [task(true, 100), task(false, null), task(true, null), task(true, 200)],
      0,
    );
    expect(badge).toEqual({ scheduled: 2, running: 0, attention: 0 });
  });

  it("counts what runs or waits behind a turn", () => {
    const badge = badgeOf(
      [
        task(true, 100, [run("running", 10)]),
        task(true, 100, [run("succeeded", 5, 6), run("queued", 20)]),
      ],
      0,
    );
    expect(badge.running).toBe(2);
  });

  it("asks for the user only about what failed or waits since the list was seen", () => {
    const tasks = [
      task(true, 100, [run("failed", 10, 12)]),
      task(true, 100, [run("needs_input", 30, 40)]),
      task(true, 100, [run("failed", 10, 11), run("succeeded", 50, 55)]),
    ];
    expect(badgeOf(tasks, 0).attention).toBe(2);
    expect(badgeOf(tasks, 20).attention).toBe(1);
    expect(badgeOf(tasks, 40).attention).toBe(0);
  });
});
