import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Internals = {
  invoke: (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
  transformCallback: (callback: (payload: unknown) => void) => number;
  convertFileSrc: (path: string) => string;
};

const calls: { url: string; body: Record<string, unknown> | null }[] = [];
let internals: Internals;
let deliverChannel: (id: number, data: unknown) => void;
let deliverEvent: (id: number, event: string, payload: unknown) => void;
let setHostSpaces: (spaces: unknown[]) => void;
let onSpacesWritten: (write: (spaces: unknown[]) => void) => void;

beforeAll(async () => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("addEventListener", vi.fn());
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ result: 7 }), { status: 200 });
    }),
  );
  ({ deliverChannel } = await import("./shim"));
  ({ deliverEvent } = await import("./deviceEvents"));
  ({ setHostSpaces, onSpacesWritten } = (await import(
    "./deviceStore"
  )) as unknown as {
    setHostSpaces: typeof setHostSpaces;
    onSpacesWritten: typeof onSpacesWritten;
  });
  internals = (globalThis as unknown as { __TAURI_INTERNALS__: Internals })
    .__TAURI_INTERNALS__;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const last = () => calls[calls.length - 1];

describe("a paired device's Tauri stand-in", () => {
  it("sends Anbo's commands, a channel as Tauri writes it", async () => {
    const id = internals.transformCallback(() => {});
    const channel = { toJSON: () => `__CHANNEL__:${id}` };
    await expect(
      internals.invoke("pty_open", { cols: 80, rows: 24, onData: channel }),
    ).resolves.toBe(7);
    expect(last()?.url).toBe("/api/call");
    expect(last()?.body).toMatchObject({
      method: "invoke",
      params: {
        cmd: "pty_open",
        args: { cols: 80, rows: 24, onData: `__CHANNEL__:${id}` },
      },
    });
  });

  it("sends a terminal's keys as base64, with their header", async () => {
    await internals.invoke("pty_write", new TextEncoder().encode("ls\r"), {
      headers: { "x-pty-id": "3" },
    });
    expect(last()?.body).toMatchObject({
      method: "invoke",
      params: {
        cmd: "pty_write",
        bytes: btoa("ls\r"),
        headers: { "x-pty-id": "3" },
      },
    });
  });

  it("hands a channel's batch to its callback", () => {
    const got: unknown[] = [];
    const id = internals.transformCallback((payload) => got.push(payload));
    deliverChannel(id, { index: 0, message: "AAE=" });
    expect(got).toEqual([{ index: 0, message: "AAE=" }]);
  });

  it("never sends what acts on the computer's own screen or terminals", async () => {
    const before = calls.length;
    for (const cmd of [
      "pty_page_start",
      "pty_close_left",
      "global_voice_status",
      "browser_embed_navigate",
      "anbo_snapshot_window",
      "remote_revoke",
      "ui_reply",
    ]) {
      await expect(internals.invoke(cmd, {})).rejects.toThrow(/computer only/);
    }
    expect(await internals.invoke("plugin:window|is_maximized", {})).toBe(
      false,
    );
    expect(calls.length).toBe(before);
  });

  it("keeps the device's own files, and shares settings with Anbo", async () => {
    const before = calls.length;
    const rid = (await internals.invoke("plugin:store|load", {
      path: "C:/data/anbo-workspace-layouts.json",
    })) as number;
    await internals.invoke("plugin:store|set", { rid, key: "k", value: 1 });
    expect(
      await internals.invoke("plugin:store|get", { rid, key: "k" }),
    ).toEqual([1, true]);
    expect(calls.length).toBe(before);
    await internals.invoke("plugin:store|load", {
      path: "C:/data/anbo-settings.json",
    });
    expect(last()?.body).toMatchObject({
      params: { cmd: "plugin:store|load" },
    });
  });

  it("takes the computer's workspaces and sends a change of them", async () => {
    const written: unknown[][] = [];
    onSpacesWritten((spaces) => written.push(spaces));
    setHostSpaces([{ id: "a", name: "A" }]);
    const rid = (await internals.invoke("plugin:store|load", {
      path: "C:/data/anbo-spaces.json",
    })) as number;
    expect(
      await internals.invoke("plugin:store|get", { rid, key: "spaces" }),
    ).toEqual([[{ id: "a", name: "A" }], true]);
    await internals.invoke("plugin:store|set", {
      rid,
      key: "spaces",
      value: [{ id: "a", name: "B" }],
    });
    expect(written).toEqual([[{ id: "a", name: "B" }]]);
  });

  it("hears Anbo's events and keeps its own emits", async () => {
    const got: unknown[] = [];
    const handler = internals.transformCallback((e) => got.push(e));
    const id = (await internals.invoke("plugin:event|listen", {
      event: "anbo:agent-signal",
      handler,
    })) as number;
    expect(last()?.body).toMatchObject({
      method: "event.listen",
      params: { id, event: "anbo:agent-signal" },
    });
    deliverEvent(id, "anbo:agent-signal", { id: 3 });
    expect(got).toEqual([
      { event: "anbo:agent-signal", id, payload: { id: 3 } },
    ]);

    const before = calls.length;
    const local = internals.transformCallback((e) => got.push(e));
    await internals.invoke("plugin:event|listen", {
      event: "anbo:run-in-terminal",
      handler: local,
    });
    await internals.invoke("plugin:event|emit", {
      event: "anbo:run-in-terminal",
      payload: { command: "ls" },
    });
    expect(got[got.length - 1]).toMatchObject({ payload: { command: "ls" } });
    // The listen went to Anbo; the emit stayed in the page.
    expect(calls.length).toBe(before + 1);
  });

  it("keeps its own zoom and Code or Threads, and shares other settings", async () => {
    const onComputer = (entries: [string, unknown][]) =>
      vi
        .mocked(fetch)
        .mockImplementationOnce(
          async () =>
            new Response(JSON.stringify({ result: entries }), { status: 200 }),
        );
    const rid = await internals.invoke("plugin:store|load", {
      path: "C:/data/anbo-settings.json",
    });
    const read = async (entries: [string, unknown][]) => {
      onComputer(entries);
      return Object.fromEntries(
        (await internals.invoke("plugin:store|entries", { rid })) as [
          string,
          unknown,
        ][],
      );
    };
    // The first time it takes the computer's, one never set there included.
    expect(await read([["zoomLevel", 1.1]])).toEqual({
      zoomLevel: 1.1,
      agentView: null,
    });
    const later: [string, unknown][] = [
      ["zoomLevel", 2],
      ["agentView", "threads"],
      ["vimMode", true],
    ];
    expect(await read(later)).toEqual({
      zoomLevel: 1.1,
      agentView: null,
      vimMode: true,
    });

    const got: unknown[] = [];
    const id = (await internals.invoke("plugin:event|listen", {
      event: "anbo://prefs-changed",
      handler: internals.transformCallback((e) =>
        got.push((e as { payload: unknown }).payload),
      ),
    })) as number;
    const change = async (key: string, value: unknown) => {
      const before = calls.length;
      await internals.invoke("plugin:store|set", { rid, key, value });
      await internals.invoke("plugin:event|emit", {
        event: "anbo://prefs-changed",
        payload: { key, value },
      });
      return calls.length - before;
    };
    // Its own: nothing goes to the computer, and the page hears it at once.
    expect(await change("agentView", "threads")).toBe(0);
    expect(got).toEqual([{ key: "agentView", value: "threads" }]);
    // Shared: the computer writes it, and its echo is what the page hears.
    expect(await change("vimMode", false)).toBe(2);
    expect(got).toHaveLength(1);
    deliverEvent(id, "anbo://prefs-changed", { key: "zoomLevel", value: 2 });
    expect(got).toHaveLength(1);
    deliverEvent(id, "anbo://prefs-changed", { key: "vimMode", value: false });
    expect(got).toHaveLength(2);
    expect(await read(later)).toMatchObject({
      zoomLevel: 1.1,
      agentView: "threads",
    });
  });

  it("never asks Anbo for the computer's window events", async () => {
    const before = calls.length;
    await internals.invoke("plugin:event|listen", {
      event: "tauri://close-requested",
      handler: internals.transformCallback(() => {}),
    });
    expect(calls.length).toBe(before);
  });

  it("serves a file through Anbo's file route", () => {
    expect(internals.convertFileSrc("D:/a b/c.png")).toBe(
      "/api/file?path=D%3A%2Fa%20b%2Fc.png",
    );
  });
});
