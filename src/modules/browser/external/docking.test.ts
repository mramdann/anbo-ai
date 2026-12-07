import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWindowFront, type WindowFront } from "@/lib/windowFront";
import {
  type AutoDockState,
  createDockHolders,
  createDockLayoutOwnership,
  createDockLayoutPublisher,
  createFrontRecheck,
  type DockLayout,
  type DockStatus,
  dockMutationAffectsLayout,
  followDock,
  givePageKeyboard,
  handoverFrom,
  orderedLayout,
  panelLayout,
  shouldAttachDock,
} from "@/modules/browser/external/docking";
import { describe, expect, it, vi } from "vitest";

describe("automatic docking", () => {
  const ready: AutoDockState = {
    visible: true,
    connected: true,
    focused: true,
    presented: true,
    checked: true,
    docked: false,
    busy: false,
    held: false,
    elsewhere: false,
    reading: false,
    turn: false,
  };

  it("docks a shown, connected tab by itself", () => {
    expect(shouldAttachDock(ready)).toBe(true);
  });

  it.each([
    ["hidden", { visible: false }],
    ["disconnected", { connected: false }],
    // A dock window opened while another app is in front would flash over it.
    ["Anbo not in front", { focused: false }],
    ["minimized or covered", { presented: false }],
    ["status unknown", { checked: false }],
    ["already docked", { docked: true }],
    ["attaching", { busy: true }],
    ["held after a failure or a move", { held: true }],
    // The page would jump to a panel that appears beside the one showing it.
    ["another tab's shown panel holds the page", { elsewhere: true }],
    // A dock move would stall the agent open's read of the new page.
    ["an agent's open still reads the new page", { reading: true }],
    // Taking the dock would move another agent's page out from under its click.
    ["another tab's agent pointer input holds the dock", { turn: true }],
  ] as const)("waits when %s", (_name, change) => {
    expect(shouldAttachDock({ ...ready, ...change })).toBe(false);
  });
});

describe("where the user is", () => {
  const unasked = () => Promise.reject(new Error("not asked"));

  it("keeps the newest word, whatever order it arrives in", () => {
    const onChange = vi.fn();
    const front = createWindowFront(onChange, unasked);
    // Nothing heard yet: no dock by itself.
    expect(front.current()).toBe(false);
    front.note({ front: true, seq: 3 });
    expect(front.current()).toBe(true);
    // A reply sent before that event, arriving after it.
    front.note({ front: false, seq: 2 });
    expect(front.current()).toBe(true);
    front.note({ front: false, seq: 4 });
    expect(front.current()).toBe(false);
    // The same news again changes nothing.
    front.note({ front: false, seq: 4 });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("takes every reply while the watch could not start", () => {
    const front = createWindowFront(() => {}, unasked);
    front.note({ front: true, seq: 0 });
    front.note({ front: false, seq: 0 });
    expect(front.current()).toBe(false);
  });

  it("answers an ask with Windows' word, unless newer news came first", async () => {
    // The watch said the user is in Anbo, but they left without an event,
    // as from a window Windows once refused to bring forward.
    const onChange = vi.fn();
    const request = vi.fn().mockResolvedValue({ front: false, seq: 5 });
    const front = createWindowFront(onChange, request);
    front.note({ front: true, seq: 4 });
    await expect(front.ask()).resolves.toBe(false);
    expect(front.current()).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
    // A reply that an event overtook.
    let answer: (next: WindowFront) => void = () => {};
    request.mockReturnValueOnce(
      new Promise<WindowFront>((resolve) => {
        answer = resolve;
      }),
    );
    const late = front.ask();
    front.note({ front: true, seq: 7 });
    answer({ front: false, seq: 6 });
    await expect(late).resolves.toBe(true);
  });

  it("keeps the last word when Windows cannot be asked", async () => {
    const front = createWindowFront(() => {}, unasked);
    front.note({ front: true, seq: 1 });
    await expect(front.ask()).resolves.toBe(true);
  });

  it("says each time the user's input goes into the page the dock shows", () => {
    // Round 103: a click inside a docked Chrome or Edge page reaches no
    // document of Anbo's; the watch's word is all that tells the user is on
    // that page, which keeps an agent's tab from taking its panel.
    const onChange = vi.fn();
    const onPage = vi.fn();
    const front = createWindowFront(onChange, unasked, onPage);
    expect(front.onPage()).toBe(false);
    front.note({ front: true, page: false, seq: 1 });
    expect(onPage).not.toHaveBeenCalled();
    // From Anbo's own window onto the page: the user stays "in Anbo".
    front.note({ front: true, page: true, seq: 2 });
    expect(onPage).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    // Asked while they are there: a tab their click on the page opened comes
    // into the dock with no news from Windows.
    expect(front.onPage()).toBe(true);
    // The same word again (an ask's reply) is no new press.
    front.note({ front: true, page: true, seq: 2 });
    expect(onPage).toHaveBeenCalledTimes(1);
    // Into a terminal and back onto the page.
    front.note({ front: true, page: false, seq: 3 });
    front.note({ front: true, page: true, seq: 4 });
    expect(onPage).toHaveBeenCalledTimes(2);
    // An older reply that arrives late does not count as leaving the page.
    front.note({ front: true, page: false, seq: 3 });
    front.note({ front: true, page: true, seq: 4 });
    expect(onPage).toHaveBeenCalledTimes(2);
    // From another app straight onto it; a watch older than `page` says none.
    front.note({ front: false, seq: 5 });
    front.note({ front: true, page: true, seq: 6 });
    expect(onPage).toHaveBeenCalledTimes(3);
    front.note({ front: true, seq: 7 });
    front.note({ front: true, seq: 8 });
    expect(onPage).toHaveBeenCalledTimes(3);
  });
});

// Round 157: an answer to an ask pressed from the page the dock shows left
// the user's keys in Anbo's own window. The page takes them back, and the
// watch says whether it did.
describe("the keyboard going back into the page the dock shows", () => {
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve));
  // The press on the answer brought Anbo's own window in front; `after` is
  // Windows' word once the page was handed the keyboard.
  const watch = (after: WindowFront) => {
    const request = vi.fn().mockResolvedValue(after);
    const front = createWindowFront(() => {}, request);
    front.note({ front: true, page: false, seq: after.seq - 1 });
    return { front, request };
  };

  it("leaves the user in the page that took it", async () => {
    const { front, request } = watch({ front: true, page: true, seq: 5 });
    const focus = vi.fn().mockResolvedValue({});
    const left = vi.fn();
    givePageKeyboard(focus, front, left)();
    await settled();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(left).not.toHaveBeenCalled();
  });

  // Windows refused the hand-over, or the dock was gone: the keyboard is in
  // Anbo's own window still, and so is the user.
  it("says the user left a page that did not take it", async () => {
    const { front } = watch({ front: true, page: false, seq: 5 });
    const left = vi.fn();
    givePageKeyboard(vi.fn().mockResolvedValue({}), front, left)();
    await settled();
    expect(left).toHaveBeenCalledTimes(1);
  });

  it("says so without the watch when the dock could not be asked", async () => {
    const { front, request } = watch({ front: true, page: true, seq: 5 });
    const left = vi.fn();
    givePageKeyboard(
      vi.fn().mockRejectedValue(new Error("Dock identity changed")),
      front,
      left,
    )();
    await settled();
    expect(request).not.toHaveBeenCalled();
    expect(left).toHaveBeenCalledTimes(1);
  });
});

// The dock shows its page within some ms of the attach's answer, and the
// answer to a status call is a fetch, slower than an event: the two cross.
// Round 157: an answer made while the dock still measured landed after the
// news that the page is shown, and the panel stayed on "Opening the page"
// under a page in full view (6 of 10 with the answer held 150 ms).
describe("following what a dock says of itself", () => {
  const RELEASED = "anbo:browser-dock-released";
  const STATE = "anbo:browser-dock-state";
  const settled = () => new Promise<void>((resolve) => setTimeout(resolve));
  const measuring: DockStatus = {
    dockId: "d1",
    live: false,
    reason: "measuring",
  };
  const shown: DockStatus = { dockId: "d1", live: true, reason: null };

  function follow() {
    const made: Array<{
      event: string;
      exist: () => void;
      fail: (cause: unknown) => void;
    }> = [];
    const gone: string[] = [];
    const say = new Map<string, (payload: unknown) => void>();
    const hear = <T>(event: string, heard: (payload: T) => void) =>
      new Promise<() => void>((resolve, reject) => {
        made.push({
          event,
          exist: () => {
            say.set(event, heard as (payload: unknown) => void);
            resolve(() => gone.push(event));
          },
          fail: reject,
        });
      });
    const answers: Array<(status: DockStatus) => void> = [];
    const status = vi.fn(
      () =>
        new Promise<DockStatus>((resolve) => {
          answers.push(resolve);
        }),
    );
    const sink = {
      state: vi.fn(),
      released: vi.fn(),
      status: vi.fn(),
      failed: vi.fn(),
    };
    const stop = followDock({ tabId: 7, dockId: "d1" }, { hear, status }, sink);
    const exist = async () => {
      for (const one of made) one.exist();
      await settled();
    };
    return { made, gone, say, status, answers, sink, stop, exist };
  }

  // A change between the answer and the first event heard would be lost.
  it("asks for the status only once both listeners exist", async () => {
    const dock = follow();
    await settled();
    expect(dock.made.map((one) => one.event)).toEqual([RELEASED, STATE]);
    expect(dock.status).not.toHaveBeenCalled();
    dock.made[0].exist();
    await settled();
    expect(dock.status).not.toHaveBeenCalled();
    dock.made[1].exist();
    await settled();
    expect(dock.status).toHaveBeenCalledTimes(1);
  });

  // The dock showed its page before the attach's answer told the panel which
  // dock it has: no listener heard that, and only the status says so.
  it("takes the answer for a page shown before the panel knew its dock", async () => {
    const dock = follow();
    await dock.exist();
    dock.answers[0](shown);
    await settled();
    expect(dock.sink.status).toHaveBeenCalledWith(shown);
    expect(dock.sink.state).not.toHaveBeenCalled();
  });

  it("keeps a page shown that an older answer says is still measured", async () => {
    const dock = follow();
    await dock.exist();
    dock.say.get(STATE)?.({
      tabId: 7,
      dockId: "d1",
      live: true,
      reason: null,
    });
    expect(dock.sink.state).toHaveBeenCalledWith(true, null);
    dock.answers[0](measuring);
    await settled();
    expect(dock.sink.status).not.toHaveBeenCalled();
  });

  it("keeps a dock released that an older answer says is held", async () => {
    const dock = follow();
    await dock.exist();
    dock.say.get(RELEASED)?.({ tabId: 7, dockId: "d1", takenOver: true });
    expect(dock.sink.released).toHaveBeenCalledWith(true);
    dock.answers[0](shown);
    await settled();
    expect(dock.sink.status).not.toHaveBeenCalled();

    const moved = follow();
    await moved.exist();
    moved.say.get(RELEASED)?.({ tabId: 7, dockId: "d1" });
    expect(moved.sink.released).toHaveBeenCalledWith(false);
  });

  // Another tab's dock, or the dock this tab had before, is no news of this
  // one: the answer still stands.
  it("hears its own tab and dock only", async () => {
    const dock = follow();
    await dock.exist();
    dock.say.get(STATE)?.({ tabId: 8, dockId: "d1", live: true, reason: null });
    dock.say.get(STATE)?.({ tabId: 7, dockId: "d0", live: true, reason: null });
    dock.say.get(RELEASED)?.({ tabId: 8, dockId: "d1" });
    expect(dock.sink.state).not.toHaveBeenCalled();
    expect(dock.sink.released).not.toHaveBeenCalled();
    dock.answers[0](measuring);
    await settled();
    expect(dock.sink.status).toHaveBeenCalledWith(measuring);

    const other = follow();
    await other.exist();
    other.answers[0]({ dockId: "d2", live: true, reason: null });
    await settled();
    expect(other.sink.status).not.toHaveBeenCalled();
  });

  it("says nothing once stopped, and lets its listeners go", async () => {
    const dock = follow();
    await dock.exist();
    dock.stop();
    await settled();
    expect([...dock.gone].sort()).toEqual([RELEASED, STATE]);
    dock.say.get(STATE)?.({
      tabId: 7,
      dockId: "d1",
      live: true,
      reason: null,
    });
    dock.say.get(RELEASED)?.({ tabId: 7, dockId: "d1" });
    dock.answers[0](shown);
    await settled();
    expect(dock.sink.state).not.toHaveBeenCalled();
    expect(dock.sink.released).not.toHaveBeenCalled();
    expect(dock.sink.status).not.toHaveBeenCalled();
  });

  it("lets go of listeners that come to exist after it stopped, and asks nothing", async () => {
    const dock = follow();
    dock.stop();
    await dock.exist();
    expect([...dock.gone].sort()).toEqual([RELEASED, STATE]);
    expect(dock.status).not.toHaveBeenCalled();
  });

  it("reports a listener that could not be set, and asks all the same", async () => {
    const dock = follow();
    dock.made[0].fail(new Error("no listener"));
    dock.made[1].exist();
    await settled();
    expect(dock.sink.failed).toHaveBeenCalledTimes(1);
    expect(dock.status).toHaveBeenCalledTimes(1);
    dock.answers[0](shown);
    await settled();
    expect(dock.sink.status).toHaveBeenCalledWith(shown);
  });

  it("leaves a status that could not be asked alone", async () => {
    const sink = {
      state: vi.fn(),
      released: vi.fn(),
      status: vi.fn(),
      failed: vi.fn(),
    };
    followDock(
      { tabId: 7, dockId: "d1" },
      {
        hear: () => Promise.resolve(() => {}),
        status: () => Promise.reject(new Error("Dock registry unavailable")),
      },
      sink,
    );
    await settled();
    expect(sink.status).not.toHaveBeenCalled();
    expect(sink.failed).not.toHaveBeenCalled();
  });

  // The panel's own effect is this and nothing beside it: a status answer
  // applied on its own there is the fault again.
  it("is how the panel follows its dock, and the only way", () => {
    const source = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), "docking.ts"),
      "utf8",
    );
    const hook = source.slice(
      source.indexOf("export function useBrowserDock("),
    );
    expect(hook.match(/followDock\(/g)).toHaveLength(1);
    expect(hook.match(/call\("status", null\)/g)).toHaveLength(2);
    expect(hook).toContain('status: () => call("status", null),');
    expect(hook.match(/listen</g)).toHaveLength(1);
  });
});

describe("asking again while a tab waits for the user", () => {
  it("asks at once, then each second, and only while a tab waits", async () => {
    vi.useFakeTimers();
    try {
      const ask = vi.fn().mockResolvedValue(false);
      const waitForUser = createFrontRecheck(ask, 1000);
      const first = waitForUser();
      expect(ask).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(ask).toHaveBeenCalledTimes(4);
      // A second waiting tab asks for itself once and shares the timer.
      const second = waitForUser();
      expect(ask).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(1);
      first();
      // A cleanup that runs twice must not stop the other tab's asks.
      first();
      await vi.advanceTimersByTimeAsync(1000);
      expect(ask).toHaveBeenCalledTimes(6);
      second();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ask).toHaveBeenCalledTimes(6);
      // A tab waiting again starts asking again.
      const third = waitForUser();
      await vi.advanceTimersByTimeAsync(1000);
      expect(ask).toHaveBeenCalledTimes(8);
      third();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells a waiting tab when its first ask is answered, not after it stops", async () => {
    let answer = () => {};
    const ask = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          answer = () => resolve();
        }),
    );
    const waitForUser = createFrontRecheck(ask, 1000);
    const answered = vi.fn();
    const stop = waitForUser(answered);
    await Promise.resolve();
    // Until Windows answers, the word kept may be stale: no "Show the page".
    expect(answered).not.toHaveBeenCalled();
    answer();
    await vi.waitFor(() => expect(answered).toHaveBeenCalledTimes(1));
    stop();
    // A tab that stopped waiting before the answer came hears nothing.
    const late = vi.fn();
    const gone = waitForUser(late);
    gone();
    answer();
    await Promise.resolve();
    await Promise.resolve();
    expect(late).not.toHaveBeenCalled();
  });

  it("still tells a waiting tab when the ask fails", async () => {
    vi.useFakeTimers();
    try {
      const ask = vi.fn().mockRejectedValue(new Error("no answer"));
      const answered = vi.fn();
      const stop = createFrontRecheck(ask, 1000)(answered);
      await vi.advanceTimersByTimeAsync(2000);
      // The panel then says it waits rather than staying on "Opening".
      expect(answered).toHaveBeenCalledTimes(1);
      expect(ask).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("dock holders", () => {
  const pane = (tabId: number, shown: boolean, connectionId = "chrome") => ({
    tabId,
    shown,
    connectionId,
    dockId: `dock-${tabId}`,
    release: async () => {},
  });

  it("counts only another tab's shown pane as holding the page", () => {
    const holders = createDockHolders();
    holders.add(pane(7, true));
    expect(holders.heldElsewhere(7)).toBe(false);
    const hidden = holders.add(pane(8, false));
    expect(holders.heldElsewhere(7)).toBe(false);
    hidden();
    holders.add(pane(8, true));
    expect(holders.heldElsewhere(7)).toBe(true);
  });

  it("keeps a tab holding the dock until its last pane goes", () => {
    // A tab hidden in its panel also has a pane in the background host, which
    // goes when the tab shows again while the panel's pane still holds.
    const holders = createDockHolders();
    const shown = pane(8, true);
    holders.add(shown);
    const background = holders.add(pane(8, false));
    background();
    expect(holders.others(7)).toEqual([shown]);
    expect(holders.others(7)[0]).toBe(shown);
    expect(holders.heldElsewhere(7)).toBe(true);
  });

  it("gives each other tab's dock up once", () => {
    const holders = createDockHolders();
    const first = pane(8, false);
    holders.add(first);
    holders.add(pane(8, true));
    holders.add(pane(7, true));
    expect(holders.others(7)).toHaveLength(1);
    expect(holders.others(7)[0]).toBe(first);
    expect(holders.others(8)).toHaveLength(1);
  });

  it("hands the dock window over only within one browser connection", () => {
    // The page gives way in the same window: no new window, no blank panel.
    expect(handoverFrom([pane(8, true)], "chrome")?.tabId).toBe(8);
    expect(handoverFrom([pane(8, false)], "chrome")?.dockId).toBe("dock-8");
    // Another profile's window cannot take this tab's page.
    expect(handoverFrom([pane(8, true, "edge")], "chrome")).toBeNull();
    expect(handoverFrom([pane(8, true)], undefined)).toBeNull();
    expect(handoverFrom([], "chrome")).toBeNull();
    // Two tabs holding at once is not a state to hand over from.
    expect(handoverFrom([pane(8, true), pane(9, true)], "chrome")).toBeNull();
  });

  it("tells subscribers when a pane comes or goes, once each", () => {
    const holders = createDockHolders();
    const changed = vi.fn();
    const unsubscribe = holders.subscribe(changed);
    const remove = holders.add(pane(8, true));
    remove();
    remove();
    expect(changed).toHaveBeenCalledTimes(2);
    unsubscribe();
    holders.add(pane(9, true));
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe("native dock panel layout", () => {
  it("prevents an old panel's late cleanup from hiding its active replacement", () => {
    const owners = createDockLayoutOwnership();
    const previous = owners.claim("dock-one");
    const current = owners.claim("dock-one");
    expect(previous.current()).toBe(false);
    expect(previous.release()).toBe(false);
    expect(current.current()).toBe(true);
    expect(current.release()).toBe(true);
    expect(current.current()).toBe(false);
    expect(current.release()).toBe(false);
  });

  it("keeps different docks independent and allows reveal after the last owner hides", () => {
    const owners = createDockLayoutOwnership();
    const first = owners.claim("dock-one");
    const other = owners.claim("dock-two");
    expect(first.release()).toBe(true);
    expect(other.current()).toBe(true);
    const revealed = owners.claim("dock-one");
    expect(first.current()).toBe(false);
    expect(first.release()).toBe(false);
    expect(revealed.current()).toBe(true);
    expect(other.release()).toBe(true);
    expect(revealed.release()).toBe(true);
  });

  it("orders an in-flight hide before a newer owner's visible layout", () => {
    const owners = createDockLayoutOwnership();
    const layout = panelLayout(
      { x: 672, y: 141, width: 1247, height: 771 },
      1,
      true,
    );
    const previous = owners.claim("dock-one");
    expect(previous.release()).toBe(true);
    const hidden = orderedLayout({ ...layout, visible: false });
    const current = owners.claim("dock-one");
    const shown = orderedLayout(layout);
    expect(shown.revision).toBeGreaterThan(hidden.revision);
    expect(previous.release()).toBe(false);
    expect(current.current()).toBe(true);
  });

  it("orders workspace changes when scheduled, even within one millisecond or after clock rollback", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const layout = panelLayout(
        { x: 0, y: 0, width: 800, height: 600 },
        1,
        true,
      );
      const first = orderedLayout(layout);
      const hidden = orderedLayout({ ...layout, visible: false });
      clock.mockReturnValue(1);
      const visible = orderedLayout(layout);
      expect(hidden.revision).toBeGreaterThan(first.revision);
      expect(visible.revision).toBeGreaterThan(hidden.revision);
    } finally {
      clock.mockRestore();
    }
  });
  it("converts the panel, not the whole Anbo window, to physical pixels", () => {
    expect(
      panelLayout({ x: 420, y: 90, width: 600, height: 450 }, 1.5, true),
    ).toEqual({
      x: 630,
      y: 135,
      width: 900,
      height: 675,
      visible: true,
      covered: false,
      cutouts: [],
    });
  });
  it("hides inactive panels and leaves the minimum size to the browser", () => {
    expect(
      panelLayout({ x: 20, y: 40, width: 800, height: 600 }, 1, false).visible,
    ).toBe(false);
    expect(
      panelLayout({ x: 20, y: 40, width: 200, height: 100 }, 1, true).visible,
    ).toBe(true);
  });
  it("hands Anbo menus the input and keeps floating panels above the page", () => {
    const layout = panelLayout(
      { x: 100, y: 50, width: 800, height: 600 },
      1.25,
      true,
      true,
      [
        { x: 700, y: 500, width: 400, height: 300 },
        { x: 0, y: 0, width: 50, height: 50 },
      ],
    );
    expect(layout.covered).toBe(true);
    expect(layout.cutouts).toEqual([
      { x: 875, y: 625, width: 250, height: 188 },
    ]);
    const many = panelLayout(
      { x: 0, y: 0, width: 800, height: 600 },
      1,
      true,
      false,
      Array.from({ length: 20 }, (_, index) => ({
        x: index * 10,
        y: 0,
        width: 5,
        height: 5,
      })),
    );
    // Four toasts with their close buttons and the voice orb's parts.
    expect(many.cutouts).toHaveLength(16);
  });
  it("rejects invalid or escaping geometry", () => {
    for (const ratio of [NaN, Infinity, 0, 9])
      expect(
        panelLayout({ x: 0, y: 0, width: 800, height: 600 }, ratio, true)
          .visible,
      ).toBe(false);
    expect(
      panelLayout({ x: -1, y: 0, width: 800, height: 600 }, 1, true).visible,
    ).toBe(false);
  });
});

const visibleLayout: DockLayout = {
  x: 672,
  y: 141,
  width: 1247,
  height: 771,
  visible: true,
  covered: false,
  cutouts: [],
};

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<Value>((accepted, refused) => {
    resolve = accepted;
    reject = refused;
  });
  return { promise, resolve, reject };
}

describe("native dock layout delivery", () => {
  it("coalesces resize bursts, hides on workspace departure and reveals with the same dock", async () => {
    const owners = createDockLayoutOwnership();
    const pending = deferred<{ dockId: string }>();
    const write = vi.fn().mockImplementationOnce(() => pending.promise);
    write.mockResolvedValue({ dockId: "dock" });
    const settled = vi.fn();
    const failed = vi.fn();
    const publisher = createDockLayoutPublisher(
      owners.claim("dock"),
      write,
      settled,
      failed,
    );
    const flight = publisher.publish(visibleLayout);
    void publisher.publish({ ...visibleLayout, width: 900 });
    void publisher.publish({ ...visibleLayout, width: 800 });
    const stopped = publisher.stop(visibleLayout);
    pending.resolve({ dockId: "dock" });
    await flight;
    await stopped;
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0]).toMatchObject({
      ...visibleLayout,
      visible: false,
    });
    expect(settled).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    const revealed = createDockLayoutPublisher(
      owners.claim("dock"),
      write,
      settled,
      failed,
    );
    await revealed.publish({ ...visibleLayout, width: 800 });
    expect(write.mock.calls[2][0]).toMatchObject({
      ...visibleLayout,
      width: 800,
    });
    expect(write.mock.calls[2][0].revision).toBeGreaterThan(
      write.mock.calls[1][0].revision,
    );
    expect(settled).toHaveBeenCalledWith({ dockId: "dock" });
    await revealed.stop(visibleLayout);
  });

  it("does not cache a failed delivery and still sends a queued hide after failure", async () => {
    const owners = createDockLayoutOwnership();
    const failure = new Error("IPC unavailable");
    const write = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValue({ dockId: "dock" });
    const failed = vi.fn();
    const publisher = createDockLayoutPublisher(
      owners.claim("dock"),
      write,
      vi.fn(),
      failed,
    );
    await publisher.publish(visibleLayout);
    expect(failed).toHaveBeenCalledWith(failure);
    await publisher.publish(visibleLayout);
    expect(write).toHaveBeenCalledTimes(2);
    const pending = deferred<{ dockId: string }>();
    write.mockImplementationOnce(() => pending.promise);
    const flight = publisher.publish({ ...visibleLayout, width: 800 });
    const stopped = publisher.stop(visibleLayout);
    pending.reject(failure);
    await flight;
    await stopped;
    expect(write).toHaveBeenCalledTimes(4);
    expect(write.mock.calls[3][0].visible).toBe(false);
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("drops a replaced presenter's queued resize, cleanup and late replies", async () => {
    const owners = createDockLayoutOwnership();
    const pending = deferred<DockStatus>();
    const oldWrite = vi.fn(() => pending.promise);
    const settled = vi.fn();
    const failed = vi.fn();
    const previous = createDockLayoutPublisher(
      owners.claim("dock"),
      oldWrite,
      settled,
      failed,
    );
    const flight = previous.publish(visibleLayout);
    void previous.publish({ ...visibleLayout, width: 900 });
    const newWrite = vi.fn().mockResolvedValue({ dockId: "dock" });
    const current = createDockLayoutPublisher(
      owners.claim("dock"),
      newWrite,
      vi.fn(),
      vi.fn(),
    );
    await current.publish({ ...visibleLayout, width: 800 });
    pending.resolve({ dockId: null, live: false, reason: null });
    await flight;
    await previous.stop(visibleLayout);
    await previous.publish(visibleLayout);
    expect(oldWrite).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(newWrite).toHaveBeenCalledTimes(1);
    await current.stop(visibleLayout);
  });

  it("deduplicates stable layouts without losing an update during promise completion", async () => {
    const owners = createDockLayoutOwnership();
    const write = vi.fn().mockResolvedValue({ dockId: "dock" });
    const publisher = createDockLayoutPublisher(
      owners.claim("dock"),
      write,
      vi.fn(),
      vi.fn(),
    );
    await publisher.publish(visibleLayout);
    const duplicate = publisher.publish(visibleLayout);
    const resized = publisher.publish({ ...visibleLayout, width: 800 });
    await duplicate;
    await resized;
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1][0].width).toBe(800);
    await publisher.stop(visibleLayout);
    await publisher.stop(visibleLayout);
    expect(write).toHaveBeenCalledTimes(3);
  });

  it("performs no polling, retries or duplicate IPC while an unchanged panel is idle", async () => {
    vi.useFakeTimers();
    try {
      const owners = createDockLayoutOwnership();
      const write = vi.fn().mockResolvedValue({ dockId: "dock" });
      const publisher = createDockLayoutPublisher(
        owners.claim("dock"),
        write,
        vi.fn(),
        vi.fn(),
      );
      await publisher.publish(visibleLayout);
      for (let index = 0; index < 100; index += 1)
        await publisher.publish(visibleLayout);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(write).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      await publisher.stop(visibleLayout);
    } finally {
      vi.useRealTimers();
    }
  });
});

function element(
  options: {
    containsSurface?: boolean;
    overlay?: boolean;
    insideOverlay?: boolean;
    nestedOverlay?: boolean;
  } = {},
) {
  return {
    nodeType: 1,
    contains: vi.fn(() => options.containsSurface ?? false),
    matches: vi.fn(() => options.overlay ?? false),
    closest: vi.fn(() => (options.insideOverlay ? {} : null)),
    querySelector: vi.fn(() => (options.nestedOverlay ? {} : null)),
  } as unknown as HTMLElement;
}

function mutation(
  target: Node,
  options: Partial<MutationRecord> = {},
): MutationRecord {
  return {
    target,
    type: "attributes",
    attributeName: "class",
    addedNodes: [],
    removedNodes: [],
    ...options,
  } as unknown as MutationRecord;
}

describe("native dock mutation filtering", () => {
  it("ignores terminal output and unrelated activity instead of measuring the panel", () => {
    const surface = element();
    const row = element();
    const output = element();
    const records = [
      mutation(row),
      mutation(row),
      mutation(output, { type: "childList" }),
    ];
    expect(dockMutationAffectsLayout(records, surface)).toBe(false);
    expect(row.querySelector).toHaveBeenCalledTimes(1);
  });

  it("detects panel ancestors, overlays, and overlay ancestors", () => {
    for (const target of [
      element({ containsSurface: true }),
      element({ overlay: true }),
      element({ insideOverlay: true }),
      element({ nestedOverlay: true }),
    ]) {
      expect(dockMutationAffectsLayout([mutation(target)], element())).toBe(
        true,
      );
    }
  });

  it("detects overlay removal and role removal that must reveal the native window", () => {
    const overlay = element({ overlay: true });
    expect(
      dockMutationAffectsLayout(
        [
          mutation(element(), {
            type: "childList",
            removedNodes: [overlay] as unknown as NodeList,
          }),
        ],
        element(),
      ),
    ).toBe(true);
    expect(
      dockMutationAffectsLayout(
        [mutation(element(), { attributeName: "role" })],
        element(),
      ),
    ).toBe(true);
  });
});
