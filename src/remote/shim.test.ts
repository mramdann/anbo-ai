import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Internals = {
  invoke: (cmd: string, args?: unknown, options?: unknown) => Promise<unknown>;
  transformCallback: (callback: (payload: unknown) => void) => number;
  convertFileSrc: (path: string) => string;
};

const calls: { url: string; body: unknown }[] = [];
let internals: Internals;
let deliverChannel: (id: number, data: unknown) => void;

beforeAll(async () => {
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { body?: string }) => {
      calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ result: "ok" }), { status: 200 });
    }),
  );
  ({ deliverChannel } = await import("./shim"));
  internals = (globalThis as unknown as { __TAURI_INTERNALS__: Internals })
    .__TAURI_INTERNALS__;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("the remote page's Tauri stand-in", () => {
  it("sends a command Anbo lets pages run, with a channel as Tauri writes it", async () => {
    const id = internals.transformCallback(() => {});
    const channel = { toJSON: () => `__CHANNEL__:${id}` };
    await expect(
      internals.invoke("anbo_watch_agent_chat", { key: "k", onBatch: channel }),
    ).resolves.toBe("ok");
    const sent = calls[calls.length - 1];
    expect(sent?.url).toBe("/api/call");
    expect(sent?.body).toMatchObject({
      method: "invoke",
      params: {
        cmd: "anbo_watch_agent_chat",
        args: { key: "k", onBatch: `__CHANNEL__:${id}` },
      },
    });
  });

  it("hands a channel's batch to its callback", () => {
    const got: unknown[] = [];
    const id = internals.transformCallback((payload) => got.push(payload));
    deliverChannel(id, { index: 0, message: [1] });
    expect(got).toEqual([{ index: 0, message: [1] }]);
  });

  it("never sends a command that types or writes on the computer", async () => {
    const before = calls.length;
    await expect(
      internals.invoke("pty_write", { id: 1, data: "x" }),
    ).rejects.toThrow(/computer only/);
    await expect(
      internals.invoke("fs_write_file", { path: "a" }),
    ).rejects.toThrow();
    expect(calls.length).toBe(before);
  });

  it("answers the stores and events of the components itself", async () => {
    const before = calls.length;
    expect(
      await internals.invoke("plugin:store|load", { path: "x.json" }),
    ).toEqual(expect.any(Number));
    expect(
      await internals.invoke("plugin:store|get", { rid: 1, key: "k" }),
    ).toEqual([null, false]);
    expect(await internals.invoke("plugin:store|set", { rid: 1 })).toBeNull();
    expect(
      await internals.invoke("plugin:event|listen", { event: "e" }),
    ).toEqual(expect.any(Number));
    expect(calls.length).toBe(before);
  });

  it("serves a file through Anbo's checked file route", () => {
    expect(internals.convertFileSrc("D:/a b/c.png")).toBe(
      "/api/file?path=D%3A%2Fa%20b%2Fc.png",
    );
  });
});
