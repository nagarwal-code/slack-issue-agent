import { describe, expect, it } from "vitest";
import { openStore } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

describe("ingest (plan section 2)", () => {
  it("stores a new message as a received item", () => {
    const store = openStore(tempDbPath());
    const r = store.ingest(msg());
    expect(r.kind).toBe("new");
    if (r.kind !== "new") return;
    expect(r.item).toMatchObject({ state: "received", channel_id: "C0000001A", message_ts: "1700000000.000100", text: "login is broken", author: "U0000001A" });
    expect(store.getItem(r.item.id)).toEqual(r.item);
  });

  it("the same event_id twice gives one item (a redelivered envelope)", () => {
    const store = openStore(tempDbPath());
    expect(store.ingest(msg()).kind).toBe("new");
    expect(store.ingest(msg()).kind).toBe("duplicate_event");
    expect(store.countItems()).toBe(1);
  });

  it("the same channel+ts under a different event_id gives one item (message plus app_mention)", () => {
    const store = openStore(tempDbPath());
    const first = store.ingest(msg({ eventId: "Ev1" }));
    const second = store.ingest(msg({ eventId: "Ev2", text: "edited text must not replace the stored one" }));
    expect(second.kind).toBe("duplicate_message");
    expect(store.countItems()).toBe(1);
    if (first.kind === "new") expect(store.getItem(first.item.id)?.text).toBe("login is broken");
  });

  it("a reply in a tracked thread attaches to the root and creates no item", () => {
    const store = openStore(tempDbPath());
    const root = store.ingest(msg());
    const reply = store.ingest(msg({ eventId: "Ev2", messageTs: "1700000005.000200", threadTs: "1700000000.000100", text: "same here" }));
    expect(reply.kind).toBe("thread_reply");
    if (reply.kind === "thread_reply" && root.kind === "new") expect(reply.root.id).toBe(root.item.id);
    expect(store.countItems()).toBe(1);
  });

  it("a reply whose root was never tracked becomes its own item, keeping its thread_ts", () => {
    const store = openStore(tempDbPath());
    const r = store.ingest(msg({ messageTs: "1700000005.000200", threadTs: "1699999999.000001" }));
    expect(r.kind).toBe("new");
    if (r.kind === "new") expect(r.item.thread_ts).toBe("1699999999.000001");
  });

  it("a message that is its own thread root (thread_ts == ts) is a normal item", () => {
    const store = openStore(tempDbPath());
    expect(store.ingest(msg({ threadTs: "1700000000.000100" })).kind).toBe("new");
  });

  it("recordEvent dedupes non-message events such as reactions", () => {
    const store = openStore(tempDbPath());
    expect(store.recordEvent({ eventId: "EvR1", teamId: "T1", type: "reaction_added" })).toBe(true);
    expect(store.recordEvent({ eventId: "EvR1", teamId: "T1", type: "reaction_added" })).toBe(false);
  });

  it("a message with no author throws and stores nothing, never a silent 'duplicate'", () => {
    const store = openStore(tempDbPath());
    expect(() => store.ingest(msg({ author: undefined as unknown as string }))).toThrow();
    expect(store.countItems()).toBe(0);
    expect(store.recordEvent({ eventId: "Ev1", teamId: "T1", type: "message" })).toBe(true); // the event was rolled back too
  });

  it("an empty thread_ts is no thread, and thread_ts == ts is stored as given", () => {
    const store = openStore(tempDbPath());
    const a = store.ingest(msg({ threadTs: "" }));
    const b = store.ingest(msg({ eventId: "Ev2", messageTs: "1700000001.000100", threadTs: "1700000001.000100" }));
    if (a.kind !== "new" || b.kind !== "new") throw new Error("expected new");
    expect(a.item.thread_ts).toBeNull();
    expect(b.item.thread_ts).toBe("1700000001.000100");
  });

  it("a reply that arrives before its root stays its own item, and the root then becomes a second item", () => {
    const store = openStore(tempDbPath());
    expect(store.ingest(msg({ eventId: "Ev2", messageTs: "1700000005.000200", threadTs: "1700000000.000100" })).kind).toBe("new");
    expect(store.ingest(msg({ eventId: "Ev1" })).kind).toBe("new");
    expect(store.countItems()).toBe(2);
  });
});
