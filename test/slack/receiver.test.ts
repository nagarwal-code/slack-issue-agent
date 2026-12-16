import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { PersistFirstReceiver } from "../../src/slack/receiver.js";
import { fakeLog } from "./fakes.js";

// A stand-in for SocketModeClient: emits `slack_event` with an `ack` that records when it ran.
function harness(persist: (body: unknown) => (() => Promise<void>) | undefined | Promise<(() => Promise<void>) | undefined>) {
  const client = Object.assign(new EventEmitter(), { start: async () => {}, disconnect: async () => {} });
  const order: string[] = [];
  const log = fakeLog();
  const receiver = new PersistFirstReceiver({ client, persist: (b) => { order.push("persist"); return persist(b); }, log });
  const deliver = async (type = "events_api") => {
    const handled = new Promise<void>((resolve) => {
      client.emit("slack_event", { type, body: { event_id: "E1" }, ack: async () => { order.push("ack"); } });
      setTimeout(resolve, 20);
    });
    await handled;
  };
  return { receiver, deliver, order, log };
}

describe("PersistFirstReceiver (plan section 2: persist before ack)", () => {
  it("persists, then acks, then runs the after-ack job", async () => {
    const h = harness(() => async () => { h.order.push("job"); });
    await h.deliver();
    expect(h.order).toEqual(["persist", "ack", "job"]);
  });

  it("does NOT ack when persisting throws, so Slack redelivers", async () => {
    const h = harness(() => { throw new Error("disk full"); });
    await h.deliver();
    expect(h.order).toEqual(["persist"]);
    expect(h.log.lines.some((l) => l.level === "error")).toBe(true);
  });

  it("waits for an asynchronous persist before it acks (the reaction human check runs there)", async () => {
    let finish!: () => void;
    const h = harness(() => new Promise((r) => (finish = () => { h.order.push("persisted"); r(undefined); })));
    await h.deliver(); // 20 ms pass with persist still pending
    expect(h.order).toEqual(["persist"]);
    finish();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.order).toEqual(["persist", "persisted", "ack"]);
  });

  it("does NOT ack when an asynchronous persist rejects, so Slack redelivers", async () => {
    const h = harness(() => Promise.reject(new Error("users.info timed out")));
    await h.deliver();
    expect(h.order).toEqual(["persist"]);
    expect(h.log.lines.some((l) => l.level === "error")).toBe(true);
  });

  it("acks even when there is nothing to do", async () => {
    const h = harness(() => undefined);
    await h.deliver();
    expect(h.order).toEqual(["persist", "ack"]);
  });

  it("a failing job is logged and never stops later events", async () => {
    const h = harness(() => async () => { throw new Error("boom"); });
    await h.deliver();
    await h.deliver();
    expect(h.order.filter((o) => o === "ack")).toHaveLength(2);
    expect(h.log.lines.filter((l) => l.level === "error")).toHaveLength(2);
  });

  it("runs the job even if the ack fails, because the redelivery would be a duplicate with no job", async () => {
    const order: string[] = [];
    const client = Object.assign(new EventEmitter(), { start: async () => {}, disconnect: async () => {} });
    new PersistFirstReceiver({ client, persist: () => async () => { order.push("job"); }, log: fakeLog() });
    client.emit("slack_event", { type: "events_api", body: {}, ack: async () => { throw new Error("socket closed"); } });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["job"]);
  });

  it("acks non-event envelopes without persisting them", async () => {
    const h = harness(() => undefined);
    await h.deliver("interactive");
    expect(h.order).toEqual(["ack"]);
  });
});

describe("PersistFirstReceiver shutdown", () => {
  it("stop() disconnects and waits for in-flight jobs before resolving", async () => {
    const client = Object.assign(new EventEmitter(), { start: async () => {}, disconnect: async () => { order.push("disconnect"); } });
    const order: string[] = [];
    let finish!: () => void;
    const receiver = new PersistFirstReceiver({
      client, log: fakeLog(),
      persist: () => async () => { await new Promise<void>((r) => (finish = r)); order.push("job done"); },
    });
    client.emit("slack_event", { type: "events_api", body: {}, ack: async () => {} });
    await new Promise((r) => setTimeout(r, 10));
    let stopped = false;
    const stopping = receiver.stop().then(() => { stopped = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false); // still waiting on the job
    finish();
    await stopping;
    expect(order).toEqual(["disconnect", "job done"]);
  });

  it("after stop() begins, a late event is not acked, so Slack redelivers it to the next instance", async () => {
    const client = Object.assign(new EventEmitter(), { start: async () => {}, disconnect: async () => {} });
    const order: string[] = [];
    const receiver = new PersistFirstReceiver({ client, log: fakeLog(), persist: (_b) => { order.push("persist"); return undefined; } });
    await receiver.stop();
    client.emit("slack_event", { type: "events_api", body: {}, ack: async () => { order.push("ack"); } });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]);
  });
});
