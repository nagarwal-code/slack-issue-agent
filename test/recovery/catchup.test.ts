import { describe, expect, it } from "vitest";
import { catchUp } from "../../src/recovery/catchup.js";
import { CHANNEL, msgBody } from "../slack/fakes.js";
import { approved, world } from "./helpers.js";

const hist = (w: ReturnType<typeof world>, ts: string, o: Record<string, unknown> = {}) =>
  w.slack.channelHistory.push({ channel: CHANNEL, ts, user: "U0000AUT1", text: `message ${ts} on the web`, ...o });

describe("catchUp (startup, plan section 2)", () => {
  it("does not backfill an empty database: the first run must not triage a channel's whole history", async () => {
    const w = world();
    hist(w, "1700000001.000100");
    expect(await catchUp(w.deps, { max: 100 })).toEqual({ fed: 0, skipped: [CHANNEL] });
    expect(w.store.countItems()).toBe(0);
  });

  it("feeds messages newer than the last stored one through the normal path, once", async () => {
    const w = world();
    await approved(w, "1700000000.000100"); // a stored message: the starting point
    hist(w, "1700000000.000100"); // already stored: must not be duplicated
    hist(w, "1700000005.000100");
    hist(w, "1700000009.000100");
    expect((await catchUp(w.deps, { max: 100 })).fed).toBe(2);
    expect(w.store.countItems()).toBe(3);
    expect(w.store.getByMessage(CHANNEL, "1700000009.000100")?.state).toBe("proposed");
    expect((await catchUp(w.deps, { max: 100 })).fed).toBe(0); // a second run adds nothing
    expect(w.store.countItems()).toBe(3);
  });

  it("applies the same filters as live events: bots, subtypes and other channels", async () => {
    const w = world();
    await approved(w, "1700000000.000100");
    hist(w, "1700000005.000100", { bot_id: "B1" });
    hist(w, "1700000006.000100", { subtype: "file_share" });
    hist(w, "1700000007.000100", { user: undefined });
    expect(w.store.countItems()).toBe(1);
    await catchUp(w.deps, { max: 100 });
    expect(w.store.countItems()).toBe(1);
  });

  it("caps how many messages one run reads", async () => {
    const w = world();
    await approved(w, "1700000000.000100");
    for (let i = 1; i <= 5; i++) hist(w, `17000000${String(10 + i)}.000100`);
    expect((await catchUp(w.deps, { max: 3 })).fed).toBe(3);
  });

  it("reads everything missing and feeds the OLDEST first when over the cap, so the gap is contiguous", async () => {
    const w = world();
    await approved(w, "1700000000.000100");
    for (let i = 1; i <= 5; i++) hist(w, `17000000${String(10 + i)}.000100`);
    await catchUp(w.deps, { max: 3 });
    expect(w.store.getByMessage(CHANNEL, "1700000011.000100")).toBeDefined();
    expect(w.store.getByMessage(CHANNEL, "1700000013.000100")).toBeDefined();
    expect(w.store.getByMessage(CHANNEL, "1700000015.000100")).toBeUndefined();
    expect(w.log.lines.some((l) => l.o.reason === "catchup_capped")).toBe(true);
  });

  it("a failing history read is logged and does not stop startup", async () => {
    const w = world();
    await approved(w, "1700000000.000100");
    w.slack.history = async () => { throw new Error("slack down"); };
    await expect(catchUp(w.deps, { max: 100 })).resolves.toMatchObject({ fed: 0 });
    expect(w.log.lines.some((l) => l.level === "error")).toBe(true);
  });

  it("uses synthetic event ids that cannot collide with live ones", async () => {
    const w = world();
    await approved(w, "1700000000.000100");
    hist(w, "1700000005.000100");
    await catchUp(w.deps, { max: 100 });
    expect(w.store.recordEvent({ eventId: `catchup:${CHANNEL}:1700000005.000100`, teamId: "catchup", type: "message" })).toBe(false);
    void msgBody;
  });
});
