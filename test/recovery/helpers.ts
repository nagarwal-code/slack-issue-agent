import { loadRegistry } from "../../src/registry.js";
import type { Deps } from "../../src/slack/handlers.js";
import { openStore } from "../../src/store/store.js";
import { tempDbPath } from "../store/helpers.js";
import { fakeAssistant, APPROVER, BOT, CHANNEL, fakeGitHub, fakeLog, fakeSlack, msgBody, output, reactionBody } from "../slack/fakes.js";
import { persist, persistChecked } from "../../src/slack/handlers.js";

export const registry = loadRegistry("registry.json");
export const MIN = 60_000;

// A world with a movable clock. `t` is the current time in ms.
export function world(o: { path?: string; github?: ReturnType<typeof fakeGitHub>; slack?: ReturnType<typeof fakeSlack> } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const store = openStore(o.path ?? tempDbPath(), { now: () => clock.t });
  const github = o.github ?? fakeGitHub();
  const slack = o.slack ?? fakeSlack();
  const log = fakeLog();
  const deps: Deps = {
    store, slack, github, registry, log, assistant: fakeAssistant(), botUserId: BOT, now: () => clock.t, recheck: new Set<number>(),
    settings: { channels: [CHANNEL] },
    triage: async () => output(),
  };
  return { clock, store, github, slack, log, deps };
}
export type World = ReturnType<typeof world>;

// Takes a message all the way to `approved` without running any post-ack job, so tests choose what happens next.
export async function approved(w: World, ts = "1700000000.000100") {
  const run = persist(w.deps, msgBody({ ts }));
  await run!();
  const item = w.store.getByMessage(CHANNEL, ts)!;
  const proposalTs = w.store.getItem(item.id)!.proposal_ts!;
  await persistChecked(w.deps, reactionBody({ ts: proposalTs })); // approved; the filing job is deliberately not run
  return { id: item.id, ts, proposalTs };
}
