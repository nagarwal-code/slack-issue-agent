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

  it("later author replies are appended in order and count up, and each answers the open question", () => {
    const { store, id } = parked();
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 1, followupCount: 0 })).toBe(true);
    expect(store.ingest(reply()).kind).toBe("followup");
    expect(store.getItem(id)).toMatchObject({ clarify_ts: null, clarify_rounds: 1, followup_count: 1 });
    expect(store.transition({ id, from: "received", to: "classified" })).toBe("applied");
    expect(store.transition({ id, from: "classified", to: "needs_info" })).toBe("applied");
    expect(store.ingest(reply({ eventId: "EvR2", messageTs: "1700000060.000300", text: "one more thing" })).kind).toBe("followup");
    expect(store.getItem(id)).toMatchObject({ state: "received", followup_text: "it is the iOS app\n\none more thing", followup_count: 2 });
  });

  it("a reply that arrives while a re-triage is running is appended too, and the stale triage loses its CAS", () => {
    const { store, id } = parked();
    expect(store.ingest(reply()).kind).toBe("followup"); // re-triage starts from followup_count 1
    expect(store.ingest(reply({ eventId: "EvR2", messageTs: "1700000060.000300", text: "on iOS 17" })).kind).toBe("followup");
    expect(store.getItem(id)).toMatchObject({ state: "received", followup_count: 2 });
    expect(store.transition({ id, from: "received", to: "classified", expect: { followup_count: 1 } })).toBe("cas_lost");
    expect(store.transition({ id, from: "received", to: "classified", expect: { followup_count: 2 } })).toBe("applied");
  });

  it("no reply is taken once the closing note is out", () => {
    const { store, id } = parked();
    store.update({ id, state: "needs_info", patch: { clarify_ts: "1800000000.000009" } });
    for (const [round, n] of [[1, 0], [2, 1], [3, 2]] as const) {
      if (n > 0) {
        expect(store.ingest(reply({ eventId: `EvR${n}`, messageTs: `170000006${n}.000300` })).kind).toBe("followup");
        store.transition({ id, from: "received", to: "classified" });
        store.transition({ id, from: "classified", to: "needs_info" });
      } else store.update({ id, state: "needs_info", patch: { clarify_ts: null } });
      expect(store.setClarified({ id, ts: `180000000${round}.000001`, round, followupCount: n })).toBe(true);
    }
    expect(store.ingest(reply({ eventId: "EvLate", messageTs: "1700000099.000300", text: "here it is" })).kind).toBe("thread_reply");
    expect(store.getItem(id)).toMatchObject({ state: "needs_info", clarify_rounds: 3, followup_count: 2 });
  });

  it("stores at most MAX_FOLLOWUPS replies", () => {
    const { store, id } = parked();
    const kinds = Array.from({ length: 12 }, (_, i) => store.ingest(reply({ eventId: `EvB${i}`, messageTs: `17000001${String(i).padStart(2, "0")}.000300` })).kind);
    expect(kinds.filter((k) => k === "followup")).toHaveLength(10);
    expect(store.getItem(id)!.followup_count).toBe(10);
  });

  it.each(["received", "classified", "proposal_posting", "proposed"] as const)("a reply while the root is %s (never asked) is not a follow-up", (to) => {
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

describe("setClarified", () => {
  it("is set once per round, while the item is needs_info", () => {
    const { store, id } = parked();
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 1, followupCount: 0 })).toBe(true);
    expect(store.setClarified({ id, ts: "1800000000.000002", round: 1, followupCount: 0 })).toBe(false); // the second writer loses
    expect(store.getItem(id)).toMatchObject({ clarify_ts: "1800000000.000001", clarify_rounds: 1 });
  });

  it("is refused once the item has left needs_info", () => {
    const { store, id } = parked();
    store.ingest(reply());
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 1, followupCount: 0 })).toBe(false);
    expect(store.getItem(id)).toMatchObject({ clarify_ts: null, clarify_rounds: 0 });
  });

  it("is refused for a read taken before another reply arrived, or for a round out of order", () => {
    const { store, id } = parked();
    store.ingest(reply());
    store.transition({ id, from: "received", to: "classified" });
    store.transition({ id, from: "classified", to: "needs_info" });
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 1, followupCount: 0 })).toBe(false); // stale count
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 2, followupCount: 1 })).toBe(false); // round 1 never stored
    expect(store.setClarified({ id, ts: "1800000000.000001", round: 1, followupCount: 1 })).toBe(true);
  });
});

describe("upgrade from the one-question flow", () => {
  it("closes every thread the old flow already parked, so the upgrade posts nothing into old threads", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const path = tempDbPath();
    const store = openStore(path);
    store.ingest(msg({ eventId: "Ev1", messageTs: "1700000000.000100" }));
    store.ingest(msg({ eventId: "Ev2", messageTs: "1700000001.000100" }));
    const db = new DatabaseSync(path);
    // An old database: no round columns, one parked item that already got its one reply (like item #14), one fresh item.
    db.exec("ALTER TABLE items DROP COLUMN clarify_rounds; ALTER TABLE items DROP COLUMN followup_count");
    db.exec("UPDATE items SET state = 'needs_info', clarify_ts = '1800000000.000001', followup_text = 'vague' WHERE message_ts = '1700000000.000100'");
    db.close();
    const upgraded = openStore(path);
    expect(upgraded.getByMessage("C0000001A", "1700000000.000100")).toMatchObject({ clarify_rounds: 3, followup_count: 0 });
    expect(upgraded.getByMessage("C0000001A", "1700000001.000100")).toMatchObject({ state: "received", clarify_rounds: 0 });
    expect(upgraded.listSweepable(Date.now() + 1e9).map((i) => i.message_ts)).toEqual(["1700000001.000100"]);
  });
});
