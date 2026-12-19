import { describe, expect, it } from "bun:test";
import { trackInFlight } from "./drain.js";

function gated() {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  return { gate, open };
}

describe("trackInFlight", () => {
  it("should let a slow request finish before drain resolves", async () => {
    const g = gated();
    const t = trackInFlight(async (_req: Request) => {
      await g.gate;
      return new Response("done");
    });
    const res = t.fetch(new Request("http://x/"));
    expect(t.inFlight()).toBe(1);
    const drained = t.drain(1000);
    g.open();
    expect(await (await res).text()).toBe("done");
    expect(await drained).toBe(true);
    expect(t.inFlight()).toBe(0);
  });

  it("should give up after the budget", async () => {
    const g = gated();
    const t = trackInFlight(async (_req: Request) => {
      await g.gate;
      return new Response("late");
    });
    void t.fetch(new Request("http://x/"));
    expect(await t.drain(10)).toBe(false);
    g.open();
  });

  it("should resolve at once when idle, and count failed requests out", async () => {
    const t = trackInFlight(async (_req: Request) => {
      throw new Error("boom");
    });
    expect(await t.drain(0)).toBe(true);
    await expect(t.fetch(new Request("http://x/"))).rejects.toThrow("boom");
    expect(t.inFlight()).toBe(0);
  });
});
