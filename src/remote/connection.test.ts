import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "anbo-remote-client";
let storage: Map<string, string>;
let page: EventTarget;

/** The page's module as a browser tab loads it, with that tab's storage. */
async function load(): Promise<string> {
  vi.resetModules();
  page = new EventTarget();
  vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
  return (await import("./connection")).clientId;
}

beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("clientId", () => {
  it("stays the same when the page is loaded again", async () => {
    const first = await load();
    page.dispatchEvent(new Event("pagehide"));
    expect(await load()).toBe(first);
  });

  it("is another one in a duplicated tab, which copies an open page's storage", async () => {
    const first = await load();
    expect(storage.has(KEY)).toBe(false);
    expect(await load()).not.toBe(first);
  });

  it("is taken back when the page returns from the back-forward cache", async () => {
    await load();
    page.dispatchEvent(new Event("pagehide"));
    expect(storage.has(KEY)).toBe(true);
    page.dispatchEvent(new Event("pageshow"));
    expect(storage.has(KEY)).toBe(false);
  });

  it("ignores a stored value that is no id", async () => {
    storage.set(KEY, "../x");
    expect(await load()).toMatch(/^p[0-9a-f]{24}$/);
  });
});

describe("connect", () => {
  /** What the page opened, as the browser would hold it. */
  class Stream {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    static all: Stream[] = [];
    readyState = 0;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() {
      Stream.all.push(this);
    }
    close() {
      this.readyState = Stream.CLOSED;
    }
    up() {
      this.readyState = Stream.OPEN;
      this.onopen?.();
    }
    down() {
      this.readyState = Stream.CLOSED;
      this.onerror?.();
    }
  }
  let screen: EventTarget & { visibilityState: string };

  beforeEach(() => {
    vi.useFakeTimers();
    Stream.all = [];
    vi.stubGlobal("EventSource", Stream);
    screen = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("document", screen);
  });
  afterEach(() => vi.useRealTimers());

  async function connected(states: string[]) {
    await load();
    vi.stubGlobal(
      "window",
      Object.assign(page, { setTimeout, clearTimeout }) as unknown,
    );
    const { connect } = await import("./connection");
    const stop = connect(
      () => {},
      (state) => states.push(state),
    );
    Stream.all[0].up();
    return stop;
  }

  it("opens a new line a little after the old one closed", async () => {
    const states: string[] = [];
    const stop = await connected(states);
    Stream.all[0].down();
    expect(Stream.all).toHaveLength(1);
    vi.advanceTimersByTime(3000);
    expect(Stream.all).toHaveLength(2);
    Stream.all[1].up();
    expect(states).toEqual([
      "connecting",
      "open",
      "lost",
      "connecting",
      "open",
    ]);
    stop();
  });

  it("does not wait once the page is seen again or the network is back", async () => {
    const stop = await connected([]);
    Stream.all[0].down();
    screen.visibilityState = "hidden";
    screen.dispatchEvent(new Event("visibilitychange"));
    expect(Stream.all).toHaveLength(1);
    screen.visibilityState = "visible";
    screen.dispatchEvent(new Event("visibilitychange"));
    expect(Stream.all).toHaveLength(2);
    Stream.all[1].down();
    page.dispatchEvent(new Event("online"));
    expect(Stream.all).toHaveLength(3);
    // The waits of the lines that closed are over with them.
    vi.advanceTimersByTime(10_000);
    expect(Stream.all).toHaveLength(3);
    stop();
  });

  it("leaves a line that is up alone, and stays closed once stopped", async () => {
    const stop = await connected([]);
    page.dispatchEvent(new Event("online"));
    expect(Stream.all).toHaveLength(1);
    stop();
    page.dispatchEvent(new Event("online"));
    vi.advanceTimersByTime(10_000);
    expect(Stream.all).toHaveLength(1);
  });
});
