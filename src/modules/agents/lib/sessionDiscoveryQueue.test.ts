import { describe, expect, it } from "vitest";
import { AgentSessionDiscoveryQueue } from "@/modules/agents/lib/sessionDiscoveryQueue";

describe("AgentSessionDiscoveryQueue", () => {
  it("starts the second Antigravity lookup while the first has no conversation", () => {
    const queue = new AgentSessionDiscoveryQueue();
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
    queue.request(2);
    expect(queue.begin(2, "antigravity")).toBe(true);
    expect(queue.begin(1, "antigravity")).toBe(false);
  });

  it("retains a new request received during an in-flight lookup", () => {
    const queue = new AgentSessionDiscoveryQueue();
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
    queue.request(1);
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(false);
    queue.finish(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
    queue.finish(1);
    expect(queue.begin(1, "antigravity")).toBe(false);
  });

  it("does not turn a completed or failed lookup into permanent polling", () => {
    const queue = new AgentSessionDiscoveryQueue();
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
    queue.finish(1);
    expect(queue.begin(1, "antigravity")).toBe(false);
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
  });

  it("looks for one Pi session at a time without dropping the queued request", () => {
    const queue = new AgentSessionDiscoveryQueue();
    for (const id of [1, 2, 3]) queue.request(id);
    expect(queue.begin(1, "pi")).toBe(true);
    expect(queue.begin(2, "pi")).toBe(false);
    expect(queue.begin(3, "antigravity")).toBe(true);
    queue.finish(1);
    expect(queue.begin(2, "pi")).toBe(true);
  });

  it("holds none back that is found by its own tab while others wait for their first message", () => {
    const queue = new AgentSessionDiscoveryQueue();
    const clis = ["claude", "codex", "codex", "kimi", "kimi", "opencode"];
    clis.push("opencode", "antigravity", "claude");
    clis.forEach((cli, id) => {
      queue.request(id);
      expect(queue.begin(id, cli)).toBe(true);
    });
  });

  it("cancels stale requests without releasing a still-running lookup", () => {
    const queue = new AgentSessionDiscoveryQueue();
    queue.request(1);
    expect(queue.begin(1, "claude")).toBe(true);
    queue.cancel(1);
    queue.request(1);
    expect(queue.begin(1, "antigravity")).toBe(false);
    queue.finish(1);
    expect(queue.begin(1, "antigravity")).toBe(true);
    queue.cancel(1);
    queue.finish(1);
    expect(queue.begin(1, "antigravity")).toBe(false);
  });

  it("drops requests for closed or already-pinned leaves", () => {
    const queue = new AgentSessionDiscoveryQueue();
    queue.request(1);
    queue.request(2);
    queue.retain(new Set([2]));
    expect(queue.begin(1, "antigravity")).toBe(false);
    expect(queue.begin(2, "antigravity")).toBe(true);
  });
});
