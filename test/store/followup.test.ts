import { describe, expect, it } from "vitest";
import { canTransition } from "../../src/store/states.js";
import { openStore } from "../../src/store/store.js";
import { msg, tempDbPath } from "./helpers.js";

const ROOT = "1700000000.000100";

// A root message parked in needs_info, as triage leaves it.
function parked(author = "U0000001A") {
  const store = openStore(tempDbPath());
  const r = store.ingest(msg({ author }));
  if (r.kind !== "new") throw new Error("setup");
  expect(store.transition({ id: r.item.id, from: "received", to: "classified" })).toBe("applied");
  expect(store.transition({ id: r.item.id, from: "classified", to: "needs_info" })).toBe("applied");
  return { store, id: r.item.id };
}
const reply = (o: Partial<Parameters<typeof msg>[0]> = {}) => msg({ eventId: "EvR1", messageTs: "1700000050.000200", threadTs: ROOT, text: "it is the iOS app", ...o });

describe("follow-up from the original author (plan section 9)", () => {
  it("needs_info may go back to received", () => {
    expect(canTransition("needs_info", "received")).toBe(true);
  });

  it("the author's first reply stores its text and returns the root to received, in one step", () => {
    const { store, id } = parked();
    const r = store.ingest(reply());
    expect(r.kind).toBe("followup");
    expect(store.getItem(id)).toMatchObject({ state: "received", followup_text: "it is the iOS app" });
    expect(store.countItems()).toBe(1);
  });

  it("a reply from anyone else changes nothing", () => {
    const { store, id } = parked();
    expect(store.ingest(reply({ author: "U0000002B" })).kind).toBe("thread_reply");
    expect(store.getItem(id)).toMatchObject({ state: "needs_info", followup_text: null });
  });

  it("only the first author reply counts: a second one is an ordinary thread reply", () => {
    const { store, id } = parked();
    expect(store.ingest(reply()).kind).toBe("followup");
    expect(store.transition({ id, from: "received", to: "classified" })).toBe("applied");
    expect(store.transition({ id, from: "classified", to: "needs_info" })).toBe("applied");
    expect(store.ingest(reply({ eventId: "EvR2", messageTs: "1700000060.000300", text: "one more thing" })).kind).toBe("thread_reply");
    expect(store.getItem(id)).toMatchObject({ state: "needs_info", followup_text: "it is the iOS app" });
  });

  it.each(["received", "classified", "proposal_posting", "proposed"] as const)("a reply while the root is %s is not a follow-up", (to) => {
    const store = openStore(tempDbPath());
    const r = store.ingest(msg());
    if (r.kind !== "new") throw new Error("setup");
    const path: Record<string, ("classified" | "proposal_posting" | "proposed")[]> = { received: [], classified: ["classified"], proposal_posting: ["classified", "proposal_posting"], proposed: ["classified", "proposal_posting", "proposed"] };
    let from: "received" | "classified" | "proposal_posting" = "received";
    for (const step of path[to]!) {
      expect(store.transition({ id: r.item.id, from, to: step })).toBe("applied");
      from = step as typeof from;
    }
    expect(store.ingest(reply()).kind).toBe("thread_reply");
    expect(store.getItem(r.item.id)!.followup_text).toBeNull();
  });

  it("a redelivered reply event changes nothing the second time", () => {
    const { store, id } = parked();
    expect(store.ingest(reply()).kind).toBe("followup");
    expect(store.ingest(reply()).kind).toBe("duplicate_event");
    expect(store.getItem(id)!.state).toBe("received");
  });

  it("an empty reply is not a follow-up", () => {
    const { store, id } = parked();
    expect(store.ingest(reply({ text: "   " })).kind).toBe("thread_reply");
    expect(store.getItem(id)!.state).toBe("needs_info");
  });
});

describe("clarify_ts", () => {
  it("is set once, while the item is needs_info", () => {
    const { store, id } = parked();
    expect(store.setClarified(id, "1800000000.000001")).toBe(true);
    expect(store.setClarified(id, "1800000000.000002")).toBe(false); // the second writer loses
    expect(store.getItem(id)!.clarify_ts).toBe("1800000000.000001");
  });

  it("is refused once the item has left needs_info", () => {
    const { store, id } = parked();
    store.ingest(reply());
    expect(store.setClarified(id, "1800000000.000001")).toBe(false);
    expect(store.getItem(id)!.clarify_ts).toBeNull();
  });
});
