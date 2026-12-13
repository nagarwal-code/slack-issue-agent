import { z } from "zod";
import { buildIssueBody, type createGitHub } from "../github/index.js";
import type { Registry } from "../registry.js";
import type { Store, Item } from "../store/store.js";
import { TriageFailed } from "../triage/triage.js";
import type { Triager } from "../triage/types.js";
import { validateTriage } from "../triage/validate.js";
import type { SlackApi } from "./api.js";
import type { Settings } from "./settings.js";
import { proposalText } from "./text.js";

type Log = { info(o: Record<string, unknown>, m?: string): void; warn(o: Record<string, unknown>, m?: string): void; error(o: Record<string, unknown>, m?: string): void };

export type Deps = {
  store: Store;
  slack: SlackApi;
  triage: Triager;
  github: Pick<ReturnType<typeof createGitHub>, "createIssue">;
  registry: Registry;
  settings: Settings;
  botUserId: string;
  log: Log;
  now?: () => number;
};

// Work that runs AFTER the event has been acked. Everything before it is synchronous and already persisted.
export type Job = () => Promise<void>;

const Envelope = z.object({ event_id: z.string().min(1), team_id: z.string().min(1), event: z.looseObject({ type: z.string() }) });
const Message = z.looseObject({
  channel: z.string(), ts: z.string(), user: z.string().optional(), text: z.string().optional(), subtype: z.string().optional(),
  bot_id: z.string().optional(), thread_ts: z.string().optional(), deleted_ts: z.string().optional(),
});
const Reaction = z.looseObject({ user: z.string(), reaction: z.string(), item: z.looseObject({ type: z.string(), channel: z.string().optional(), ts: z.string().optional() }) });

// A fixed map: nothing from Slack or the model reaches a label.
const LABEL = { bug: "bug", feature: "enhancement", task: "task" } as const;

/**
 * Everything that must be durable before Slack is acked. Synchronous on purpose: one SQLite transaction per event.
 * Returns the post-ack job, or undefined when there is nothing more to do. Throws only on a storage failure,
 * in which case the caller must NOT ack so Slack redelivers.
 */
export function persist(d: Deps, body: unknown): Job | undefined {
  const env = Envelope.safeParse(body);
  if (!env.success) return void d.log.warn({ reason: "malformed_envelope" });
  const { event_id: eventId, team_id: teamId, event } = env.data;
  if (event.type === "message") return persistMessage(d, { eventId, teamId, type: "message" }, event);
  if (event.type === "reaction_added") return persistReaction(d, { eventId, teamId, type: "reaction_added" }, event);
  return void d.log.info({ reason: "ignored_event_type", type: event.type });
}

function persistMessage(d: Deps, meta: { eventId: string; teamId: string; type: string }, raw: unknown): Job | undefined {
  const m = Message.safeParse(raw);
  if (!m.success) return void d.log.warn({ reason: "malformed_message" });
  const e = m.data;
  // Dropped before any write, and the text is never logged.
  if (!d.settings.channels.includes(e.channel)) return void d.log.info({ reason: "channel_not_allowed", channel: e.channel });

  if (e.subtype === "message_changed") return void d.log.info({ reason: "source_changed" });
  if (e.subtype === "message_deleted") return persistDeleted(d, meta, e.channel, e.deleted_ts);

  if (e.subtype || e.bot_id || !e.user || e.user === d.botUserId || !e.text) return void d.log.info({ reason: "not_a_user_message" });

  const r = d.store.ingest({ ...meta, channelId: e.channel, messageTs: e.ts, threadTs: e.thread_ts, author: e.user, text: e.text });
  if (r.kind === "thread_reply") return void d.log.info({ reason: "reply_in_known_thread" });
  if (r.kind !== "new") return void d.log.info({ reason: r.kind });
  return () => processItem(d, r.item.id);
}

function persistDeleted(d: Deps, meta: { eventId: string; teamId: string; type: string }, channel: string, deletedTs: string | undefined): Job | undefined {
  const item = deletedTs ? d.store.getByMessage(channel, deletedTs) : undefined;
  // Only before the issue is being created. After that the issue exists (or may exist) and is not ours to cancel.
  // An item still being triaged is cancelled too: processItem's next CAS then loses, so nothing is proposed.
  const cancellable = ["received", "classified", "proposal_posting", "proposed", "approved"];
  if (!item || !cancellable.includes(item.state)) return void d.log.info({ reason: "deleted_no_effect" });
  const res = d.store.transition({ id: item.id, from: item.state as "received", to: "ignored", patch: { last_error: "source_deleted" }, event: meta });
  if (res !== "applied") return void d.log.info({ reason: res });
  return () => note(d, item, "The source message was deleted, so this proposal is cancelled.");
}

function persistReaction(d: Deps, meta: { eventId: string; teamId: string; type: string }, raw: unknown): Job | undefined {
  const r = Reaction.safeParse(raw);
  if (!r.success) return void d.log.warn({ reason: "malformed_reaction" });
  const { user, reaction, item: target } = r.data;
  if (!target.channel || !target.ts || target.type !== "message") return void d.log.info({ reason: "unknown_target" });
  if (!d.settings.channels.includes(target.channel)) return void d.log.info({ reason: "channel_not_allowed", channel: target.channel });
  if (reaction !== "white_check_mark") return void d.log.info({ reason: "wrong_emoji" });
  const item = d.store.getByProposal(target.channel, target.ts);
  if (!item) return void d.log.info({ reason: "unknown_target" });
  if (!d.settings.approvers.includes(user)) return void d.log.info({ reason: "unauthorised", user });
  if (item.state !== "proposed") return void d.log.info({ reason: item.state === "expired" ? "expired_proposal" : "not_proposed", state: item.state });
  // The approval and its event are stored in one transaction. Authorisation was checked first, so an unauthorised
  // reaction never consumes its event id.
  const res = d.store.transition({ id: item.id, from: "proposed", to: "approved", patch: { approved_by: user }, event: meta });
  if (res !== "applied") return void d.log.info({ reason: res });
  return () => fileIssue(d, item.id);
}

const threadOf = (i: Item) => i.thread_ts ?? i.message_ts;

async function note(d: Deps, item: Item, text: string): Promise<void> {
  try {
    await d.slack.postMessage({ channel: item.channel_id, thread_ts: threadOf(item), text });
  } catch (e) {
    d.log.error({ reason: "slack_post_failed", itemId: item.id, err: String(e) });
  }
}

// Post-ack: triage a received item, then propose, ignore or park it. Every step is a CAS, so a duplicate run is harmless.
export async function processItem(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "received") return;

  let raw: unknown;
  try {
    raw = await d.triage({ text: item.text });
  } catch (e) {
    if (e instanceof TriageFailed && !e.transient && e.reason !== "api_error") return failTriage(d, item, e.reason);
    // Transient, or a config fault: the item stays `received` for the sweeper (step 7) or an operator.
    return void d.log.error({ reason: "triage_unavailable", itemId: id, why: e instanceof TriageFailed ? e.reason : "unexpected" });
  }

  const v = validateTriage(raw, Object.keys(d.registry));
  if (!v.ok) return failTriage(d, item, v.reason);
  const o = v.output;
  const triage_json = JSON.stringify(o);

  if (o.decision !== "actionable") {
    if (d.store.transition({ id, from: "received", to: "classified", patch: { triage_json } }) !== "applied") return;
    d.store.transition({ id, from: "classified", to: o.decision === "ignore" ? "ignored" : "needs_info" });
    return;
  }

  const project = d.registry[o.project!]!;
  const issue_body = buildIssueBody({ channel: item.channel_id, ts: item.message_ts, original: item.text, summary: o.summary });
  const patch = { triage_json, project: o.project!, kind: o.kind!, issue_title: o.title, issue_body };
  if (d.store.transition({ id, from: "received", to: "classified", patch }) !== "applied") return;
  if (d.store.transition({ id, from: "classified", to: "proposal_posting" }) !== "applied") return;
  try {
    const { ts } = await d.slack.postMessage({
      channel: item.channel_id,
      thread_ts: threadOf(item),
      text: proposalText({ owner: project.owner, repo: project.repo, kind: o.kind!, title: o.title, summary: o.summary, original: item.text }),
    });
    d.store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: ts } });
  } catch (e) {
    // Left in proposal_posting: the proposal may or may not exist in Slack, so step 7's recovery decides.
    d.log.error({ reason: "proposal_post_failed", itemId: id, err: String(e) });
  }
}

async function failTriage(d: Deps, item: Item, reason: string): Promise<void> {
  if (d.store.transition({ id: item.id, from: "received", to: "triage_failed", patch: { last_error: reason } }) !== "applied") return;
  await note(d, item, "I couldn't triage this message automatically, so a human should take a look.");
}

// Post-ack: file the issue. Only the caller whose approved -> issue_creating CAS changed the row may call GitHub.
export async function fileIssue(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "approved") return;
  if (d.store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: (d.now ?? Date.now)() } }) !== "applied") return;

  const project = item.project && Object.hasOwn(d.registry, item.project) ? d.registry[item.project] : undefined;
  const label = item.kind && Object.hasOwn(LABEL, item.kind) ? LABEL[item.kind as keyof typeof LABEL] : undefined;
  if (!project || !label || !item.issue_title || !item.issue_body) {
    // Cannot happen for an item we proposed. Never guess a repo.
    d.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "incomplete_item" } });
    return note(d, item, "I couldn't file this issue because its stored details were incomplete. A human needs to look.");
  }

  let outcome;
  try {
    outcome = await d.github.createIssue({ owner: project.owner, repo: project.repo, title: item.issue_title, body: item.issue_body, labels: [label], assignee: project.assignee });
  } catch (e) {
    d.log.error({ reason: "create_threw", itemId: id, err: String(e) });
    outcome = { kind: "ambiguous" as const }; // the POST may have gone out; never retried blindly
  }

  if (outcome.kind === "created") {
    d.store.transition({ id, from: "issue_creating", to: "issue_created", patch: { issue_number: outcome.number, issue_url: outcome.url } });
    try {
      const { ts } = await d.slack.postMessage({ channel: item.channel_id, thread_ts: threadOf(item), text: `Filed: ${outcome.url}` });
      d.store.transition({ id, from: "issue_created", to: "replied", patch: { reply_ts: ts } });
    } catch (e) {
      d.log.error({ reason: "reply_failed", itemId: id, err: String(e) }); // stays issue_created; a reply-only retry is step 7
    }
  } else if (outcome.kind === "failed") {
    d.store.transition({ id, from: "issue_creating", to: "failed", patch: { last_error: `github_${outcome.status}` } });
    await note(d, item, `GitHub refused to create the issue (HTTP ${outcome.status}). Nothing was created, and I won't retry.`);
  } else {
    d.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: outcome.kind } });
    await note(d, item, outcome.kind === "rate_limited"
      ? "GitHub rate limit hit, so the issue was not created. I won't retry automatically: a human should check and re-file."
      : "I couldn't confirm whether GitHub created the issue. I won't retry automatically: a human should check the repo first.");
  }
}
