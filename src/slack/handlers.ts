import { z } from "zod";
import { buildIssueBody, type createGitHub } from "../github/index.js";
import type { Registry } from "../registry.js";
import { CLARIFY_CLOSED, MAX_QUESTIONS } from "../store/schema.js";
import type { State } from "../store/states.js";
import type { Store, Item } from "../store/store.js";
import { TriageFailed } from "../triage/triage.js";
import type { Triager } from "../triage/types.js";
import { validateFreshTriage, validateTriage } from "../triage/validate.js";
import type { SlackApi } from "./api.js";
import { helpText, mentionedUsers, mentionsBot, mentionsBroadcast, postAnswer, respond, staticAnswer, type AskDeps } from "./ask.js";
import type { Assistant } from "./assistant.js";
import type { Settings } from "./settings.js";
import { LEASE_MS } from "../recovery/config.js";
import { clarifyRefFor, clarifyText, closingText, DELAY_NOTICE, proposalText, refFor, replyRefFor } from "./text.js";

type Log = { info(o: Record<string, unknown>, m?: string): void; warn(o: Record<string, unknown>, m?: string): void; error(o: Record<string, unknown>, m?: string): void };

export type Deps = {
  store: Store;
  slack: SlackApi;
  triage: Triager;
  assistant: Assistant; // text-only model for @mention questions; no tools
  github: Pick<ReturnType<typeof createGitHub>, "createIssue" | "findByMarker" | "login" | "issueCounts">;
  registry: Registry;
  settings: Settings;
  botUserId: string;
  log: Log;
  now?: () => number;
  // Proposals whose approval check hit a transient Slack failure. The sweeper re-reads their reactions until it succeeds.
  recheck?: Set<number>;
};

// Work that runs AFTER the event has been acked. Everything before it is synchronous and already persisted.
export type Job = () => Promise<void>;

const Envelope = z.object({ event_id: z.string().min(1), team_id: z.string().min(1), event: z.looseObject({ type: z.string() }) });
const Message = z.looseObject({
  channel: z.string(), ts: z.string(), user: z.string().optional(), text: z.string().optional(), subtype: z.string().optional(),
  bot_id: z.string().optional(), thread_ts: z.string().optional(), deleted_ts: z.string().optional(), blocks: z.unknown().optional(),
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
  if (event.type === "reaction_added") return void d.log.warn({ reason: "reaction_not_verified" }); // only persistChecked may approve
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

  if (e.subtype || e.bot_id || !e.user || e.user === d.botUserId || e.user === "USLACKBOT" || !e.text) return void d.log.info({ reason: "not_a_user_message" });
  // Addressed to someone else: not ours to answer, triage or count as a clarification. Dropped before any write or model call.
  if ([...mentionedUsers(e.text, e.blocks)].some((id) => id !== d.botUserId)) return void d.log.info({ reason: "mentions_others" });
  // Our bot plus @channel/@here/a user group is a broadcast, not a message for us. A broadcast alone is still a normal message to triage.
  if (mentionsBot(e.text, d.botUserId) && mentionsBroadcast(e.text, e.blocks)) return void d.log.info({ reason: "mentions_broadcast" });

  const r = d.store.ingest({ ...meta, channelId: e.channel, messageTs: e.ts, threadTs: e.thread_ts, author: e.user, text: e.text });
  if (r.kind === "followup") return () => processItem(d, r.item.id); // the item is `received` again, with the reply stored
  if (r.kind === "thread_reply") {
    // A mention under one of the bot's threads. At most once: the event is already recorded (ingest), so a redelivery is a
    // duplicate_event and gets no job. A report here is not filed (it belongs to someone else's thread): say how to report.
    if (!mentionsBot(e.text, d.botUserId)) return void d.log.info({ reason: "reply_in_known_thread" });
    const thread_ts = r.root.thread_ts ?? r.root.message_ts, text = e.text;
    return async () => {
      const a = askDeps(d);
      const res = await respond(a, text);
      // Only the model's own "report" gets the how-to-report text. A fallback guess (small talk the model could not answer) gets the help text.
      const out = res.kind === "answer" ? res
        : res.unsure ? { text: helpText(a), source: "help" }
        : { text: staticAnswer("how_to_report", d.registry, ISSUE_LIMIT.max), source: "report_in_thread" };
      await postAnswer(a, { channel: e.channel, thread_ts, ...out });
    };
  }
  if (r.kind !== "new") return void d.log.info({ reason: r.kind });
  return () => processItem(d, r.item.id);
}

function persistDeleted(d: Deps, meta: { eventId: string; teamId: string; type: string }, channel: string, deletedTs: string | undefined): Job | undefined {
  const item = deletedTs ? d.store.getByMessage(channel, deletedTs) : undefined;
  // Only before the issue is being created. After that the issue exists (or may exist) and is not ours to cancel.
  // An item still being triaged is cancelled too: processItem's next CAS then loses, so nothing is proposed.
  const cancellable = ["received", "classified", "proposal_posting", "proposed", "approved", "needs_info"];
  if (!item || !cancellable.includes(item.state)) return void d.log.info({ reason: "deleted_no_effect" });
  const res = d.store.transition({ id: item.id, from: item.state as "received", to: "ignored", patch: { last_error: "source_deleted" }, event: meta });
  if (res !== "applied") return void d.log.info({ reason: res });
  return item.state === "needs_info" ? undefined : () => note(d, item, "The original message was deleted, so I've cancelled this proposal."); // nothing was proposed
}

// Everything about a ✅ that needs no Slack call. Returns the proposal it would approve and who reacted, or logs why not.
// persistChecked is the only caller that goes on to approve, so these rules exist once.
function screenReaction(d: Deps, raw: unknown): { item: Item; user: string } | undefined {
  const r = Reaction.safeParse(raw);
  if (!r.success) return void d.log.warn({ reason: "malformed_reaction" });
  const { user, reaction, item: target } = r.data;
  if (user === d.botUserId) return void d.log.info({ reason: "own_reaction" });
  if (!target.channel || !target.ts || target.type !== "message") return void d.log.info({ reason: "unknown_target" });
  if (!d.settings.channels.includes(target.channel)) return void d.log.info({ reason: "channel_not_allowed", channel: target.channel });
  if (reaction !== "white_check_mark") return void d.log.info({ reason: "wrong_emoji" });
  const item = d.store.getByProposal(target.channel, target.ts);
  if (!item) return void d.log.info({ reason: "unknown_target" });
  if (item.state !== "proposed") return void d.log.info({ reason: item.state === "expired" ? "expired_proposal" : "not_proposed", state: item.state });
  return { item, user };
}

/**
 * The receiver's entry point. Messages go through persist(). A reaction goes through here and nowhere else, because a
 * reaction event says who reacted but not whether that is a person, and a bot's ✅ must never approve: persist() alone
 * ignores reactions, so no caller can skip the check. It runs BEFORE the approval is stored and the ack (plan section 2 still
 * holds: the approval is durable before Slack is told), and it only runs for a ✅ that could approve a proposal, so a flood
 * of other reactions costs no Slack calls. The lookup has its own short deadline (api.ts), so it cannot hold the ack. A failed
 * lookup is thrown and the item is queued in `recheck`, so the sweeper re-reads the reactions even if Slack's redeliveries run
 * out; a permanent one (missing users:read) drops the reaction, which fails closed.
 */
export async function persistChecked(d: Deps, body: unknown): Promise<Job | undefined> {
  const env = Envelope.safeParse(body);
  if (!env.success || env.data.event.type !== "reaction_added") return persist(d, body);
  const screened = screenReaction(d, env.data.event);
  if (!screened) return;
  const { item, user } = screened;
  try {
    if (!(await d.slack.isHuman(user))) return void d.log.info({ reason: "not_a_human", user });
  } catch (e) {
    if (failureKind(e) === "outage") {
      d.recheck?.add(item.id);
      throw e;
    }
    return void d.log.error({ reason: "human_check_failed", user, err: String(e) });
  }
  // The approval and its event are stored in one transaction, and the CAS settles any race that happened during the lookup.
  // approved_by is the reactor, whoever the author was.
  const meta = { eventId: env.data.event_id, teamId: env.data.team_id, type: "reaction_added" };
  const res = d.store.transition({ id: item.id, from: "proposed", to: "approved", patch: { approved_by: user }, event: meta });
  if (res !== "applied") return void d.log.info({ reason: res });
  return () => fileIssue(d, item.id);
}

const threadOf = (i: Item) => i.thread_ts ?? i.message_ts;

// The ASK path gets only what it needs: Slack posting, GitHub reads and the text-only assistant. It cannot create an issue.
const askDeps = (d: Deps): AskDeps => ({
  slack: d.slack, github: { issueCounts: d.github.issueCounts }, registry: d.registry, issueLimit: ISSUE_LIMIT.max,
  assistant: d.assistant, botUserId: d.botUserId, log: d.log,
});

// Our own post in this thread carrying `ref`: hidden metadata now, or (`legacy`) the visible text older versions posted.
async function landedPost(d: Deps, channel: string, thread_ts: string, ref: string, legacy: (text: string) => boolean) {
  return (await d.slack.threadMessages({ channel, thread_ts })).find((m) => m.user === d.botUserId && (m.ref === ref || (m.text !== undefined && legacy(m.text))));
}
// What the issue and the proposal show as "the original": the message, plus the author's one follow-up if there was one.
const reportText = (i: Item): string => (i.followup_text === null ? i.text : `${i.text}\n\nFollow-up from the original poster:\n${i.followup_text}`);

export async function note(d: Deps, item: Item, text: string): Promise<void> {
  try {
    await d.slack.postMessage({ channel: item.channel_id, thread_ts: threadOf(item), text });
  } catch (e) {
    d.log.error({ reason: "slack_post_failed", itemId: item.id, err: String(e) });
  }
}

// Failure bookkeeping for the sweeper (plan section 9). `outage:` failures (Slack or Groq down, rate limited) do not count
// against the item; `error:` failures (the item or our config is at fault) do. Nothing here changes the state.
const PERMANENT_SLACK = new Set(["channel_not_found", "not_in_channel", "is_archived", "msg_too_long", "invalid_auth", "account_inactive", "missing_scope", "no_permission"]);
export function failureKind(e: unknown): "outage" | "error" {
  const slackError = (e as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof slackError === "string" && PERMANENT_SLACK.has(slackError) ? "error" : "outage";
}
function markFailure(d: Deps, id: number, state: State, kind: "outage" | "error", why: string): void {
  d.store.update({ id, state, patch: { last_error: `${kind}:${why}` } });
}

// Post-ack: triage a received item, then propose, ignore or park it. Every step is a CAS, so a duplicate run is harmless.
export async function processItem(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "received") return;

  // ASK: a message that mentions the bot and is a question is answered, never triaged, so it can never become a proposal.
  // The item is closed BEFORE posting, so a redelivery, the startup catch-up or the sweeper can never answer twice.
  // A mention that is a report falls through to triage like any other message.
  if (item.followup_count === 0 && mentionsBot(item.text, d.botUserId)) {
    const a = askDeps(d);
    const res = await respond(a, item.text);
    if (res.kind === "answer") {
      if (d.store.transition({ id, from: "received", to: "ignored", expect: { followup_count: 0 } }) !== "applied") return;
      return postAnswer(a, { channel: item.channel_id, thread_ts: threadOf(item), text: res.text, source: res.source });
    }
  }

  const input = item.followup_text === null ? { text: item.text } : { text: item.text, threadText: item.followup_text };
  let raw: unknown;
  try {
    raw = await d.triage(input);
  } catch (e) {
    if (e instanceof TriageFailed && !e.transient && e.reason !== "api_error") return failTriage(d, item, e.reason);
    // Transient, or a config fault: the item stays `received` and the sweeper retries it with backoff.
    const why = e instanceof TriageFailed ? e.reason : "unexpected";
    markFailure(d, id, "received", e instanceof TriageFailed && e.transient ? "outage" : "error", `triage_${why}`);
    d.log.error({ reason: "triage_unavailable", itemId: id, why });
    // Rate limits can last hours (daily token quota), so tell the poster once that the report is in. Retries are unchanged.
    if (why === "rate_limited" && d.store.claimDelayNotice(id)) await note(d, item, DELAY_NOTICE);
    return;
  }

  const v = validateFreshTriage(raw, Object.keys(d.registry), input);
  if (!v.ok) return failTriage(d, item, v.reason);
  const o = v.output;
  const triage_json = JSON.stringify(o);
  const fresh = { followup_count: item.followup_count }; // a reply that arrived during this triage wins: its own job re-runs it

  if (o.decision !== "actionable") {
    if (d.store.transition({ id, from: "received", to: "classified", patch: { triage_json }, expect: fresh }) !== "applied") return;
    if (d.store.transition({ id, from: "classified", to: o.decision === "ignore" ? "ignored" : "needs_info" }) !== "applied") return;
    if (o.decision === "needs_info") return void (await clarifyItem(d, id));
    // Mentioned, but neither a question we can answer nor an issue: say so, so a mention never meets silence.
    if (item.followup_count === 0 && mentionsBot(item.text, d.botUserId))
      await postAnswer(askDeps(d), { channel: item.channel_id, thread_ts: threadOf(item), text: helpText(askDeps(d)), source: "help" });
    return;
  }

  const patch = {
    triage_json, project: o.project!, kind: o.kind!, issue_title: o.title,
    issue_body: buildIssueBody({ channel: item.channel_id, ts: item.message_ts, original: reportText(item), summary: o.summary }),
  };
  if (d.store.transition({ id, from: "received", to: "classified", patch, expect: fresh }) !== "applied") return;
  await proposeItem(d, id);
}

// Asks the author for what triage says is missing: up to MAX_QUESTIONS rounds, then a closing note. Holds the item lease while it
// works, so the live job and the sweeper never both post; `held` is for the sweeper, which already leased the item. Each round's
// post is found by its ref before posting, so a crash between the post and the write cannot produce a second one.
// Returns the failure kind, or undefined when there is nothing to retry.
export async function clarifyItem(d: Deps, id: number, held = false): Promise<"outage" | "error" | undefined> {
  const now = (d.now ?? Date.now)();
  if (!held && !d.store.claim({ id, state: "needs_info", now, until: now + LEASE_MS })) return; // someone else holds it
  try {
    const item = d.store.getItem(id);
    if (!item || item.state !== "needs_info" || item.clarify_ts !== null || item.clarify_rounds >= CLARIFY_CLOSED) return;
    // The answer is matched to its item through thread_ts. A message that is itself a reply in someone else's thread has no
    // such match (its answer would become a new item), so it is never asked.
    if (item.thread_ts !== null && item.thread_ts !== item.message_ts) return;
    const thread_ts = threadOf(item);
    const round = item.clarify_rounds + 1;
    const stored = validateTriage(safeParse(item.triage_json), Object.keys(d.registry));
    const missing = stored.ok ? stored.output.missing : [];
    const repos = Object.values(d.registry).map((p) => p.repo);
    const text = round > MAX_QUESTIONS ? closingText({ missing, repos }) : clarifyText({ round, missing, repos });
    const ref = clarifyRefFor(item.channel_id, item.message_ts, round);
    const landed = await landedPost(d, item.channel_id, thread_ts, ref, (t) => round === 1 && t.includes(ref));
    const ts = landed ? landed.ts : (await d.slack.postMessage({ channel: item.channel_id, thread_ts, ref, text })).ts;
    d.store.setClarified({ id, ts, round, followupCount: item.followup_count });
  } catch (e) {
    d.log.error({ reason: "clarify_post_failed", itemId: id, err: String(e) });
    return (e as { data?: { error?: unknown } } | null)?.data?.error === "thread_not_found" ? "error" : failureKind(e); // the thread was deleted: retrying cannot help
  } finally {
    if (!held) d.store.release(id);
  }
}

// A `classified` item has its triage stored, so a crash after classification resumes here without calling the model again.
export async function proposeItem(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "classified") return;
  const out = validateTriage(safeParse(item.triage_json), Object.keys(d.registry));
  if (!out.ok || out.output.decision !== "actionable") {
    // The stored triage can't be trusted any more (for example the registry changed). A human decides.
    d.store.transition({ id, from: "classified", to: "needs_human", patch: { last_error: "stored_triage_invalid" } });
    return note(d, item, "Something went wrong on my side while preparing this issue, so I've flagged it for a teammate to review.");
  }
  if (d.store.transition({ id, from: "classified", to: "proposal_posting" }) !== "applied") return;
  await postProposal(d, id);
}

const safeParse = (s: string | null): unknown => {
  try {
    return s === null ? null : JSON.parse(s);
  } catch {
    return null;
  }
};

// Posts the proposal for an item in proposal_posting, then moves it to proposed. If our own post with this item's ref is
// already in the thread (the process died after posting), that post is adopted instead of posting twice.
export async function postProposal(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "proposal_posting" || !item.project || !item.kind || !item.issue_title) return;
  const project = Object.hasOwn(d.registry, item.project) ? d.registry[item.project] : undefined;
  const triage = validateTriage(safeParse(item.triage_json), Object.keys(d.registry));
  if (!project || !triage.ok) {
    d.store.transition({ id, from: "proposal_posting", to: "needs_human", patch: { last_error: "stored_triage_invalid" } });
    return note(d, item, "Something went wrong on my side while preparing this issue, so I've flagged it for a teammate to review.");
  }
  const thread_ts = threadOf(item);
  try {
    const ref = refFor(item.channel_id, item.message_ts);
    const landed = await landedPost(d, item.channel_id, thread_ts, ref, (t) => t.includes(ref));
    const ts = landed
      ? landed.ts
      : (await d.slack.postMessage({
          channel: item.channel_id, thread_ts, ref,
          text: proposalText({ owner: project.owner, repo: project.repo, kind: item.kind, title: item.issue_title, summary: triage.output.summary }),
        })).ts;
    if (d.store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: ts } }) !== "applied") return;
  } catch (e) {
    // The post may or may not exist in Slack: the next attempt looks for our ref before posting again.
    markFailure(d, id, "proposal_posting", failureKind(e), "proposal_post");
    return void d.log.error({ reason: "proposal_post_failed", itemId: id, err: String(e) });
  }
  await applyExistingApproval(d, id);
}

// A member may react after the proposal is posted but before its ts is stored; that reaction found no proposal and was
// dropped. Slack still has it, so look once (a failed read is logged; the sweeper does not re-read) and apply a person's ✅ through the same CAS as a live reaction.
export async function applyExistingApproval(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "proposed" || !item.proposal_ts) return;
  let reactions;
  try {
    reactions = await d.slack.reactionsOn({ channel: item.channel_id, ts: item.proposal_ts });
  } catch (e) {
    if (failureKind(e) === "outage") d.recheck?.add(id); // the sweeper tries again
    return void d.log.error({ reason: "reactions_read_failed", itemId: id, err: String(e) });
  }
  let approver: string | undefined;
  try {
    for (const u of reactions.find((r) => r.name === "white_check_mark")?.users ?? []) {
      if (u !== d.botUserId && (await d.slack.isHuman(u))) { approver = u; break; }
    }
  } catch (e) {
    if (failureKind(e) === "outage") d.recheck?.add(id); // fail closed, and try again
    return void d.log.error({ reason: "human_check_failed", itemId: id, err: String(e) });
  }
  if (!approver) return;
  const res = d.store.transition({
    id, from: "proposed", to: "approved", patch: { approved_by: approver },
    event: { eventId: `recovered-approval:${id}:${approver}`, teamId: "recovered", type: "reaction_added" },
  });
  if (res === "applied") await fileIssue(d, id);
}

async function failTriage(d: Deps, item: Item, reason: string): Promise<void> {
  // A reply that arrived during this triage wins (followup_count): its own job triages the newer text.
  if (d.store.transition({ id: item.id, from: "received", to: "triage_failed", patch: { last_error: reason }, expect: { followup_count: item.followup_count } }) !== "applied") return;
  await note(d, item, "I wasn't able to process this message automatically, so I've flagged it for a teammate to review.");
}

// Post-ack: file the issue. Only the caller whose approved -> issue_creating CAS changed the row may call GitHub.
// Per approving member, counted at issue creation only (not on submission or triage). See Quota in the store.
export const ISSUE_LIMIT = { max: 5, windowMs: 3_600_000 };

export async function fileIssue(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "approved") return;
  const project = item.project && Object.hasOwn(d.registry, item.project) ? d.registry[item.project] : undefined;
  // The listing must filter by the account that creates the issue, and that is recorded BEFORE the call so a rotated
  // token cannot change it. If the lookup fails nothing was started: the item stays approved for the sweeper.
  let creator: string;
  try {
    creator = await d.github.login();
  } catch (e) {
    markFailure(d, id, "approved", "outage", "login_lookup");
    return void d.log.error({ reason: "login_lookup_failed", itemId: id, err: String(e) });
  }
  const at = (d.now ?? Date.now)();
  // first_create_at is set once: reconciliation lists from the FIRST attempt, so a late first issue is never missed.
  // Creator, repo and listing start are fixed at the FIRST attempt: a rotated token or an edited registry must not
  // change where reconciliation looks for an earlier, ambiguous attempt.
  const target = item.target_repo ?? (project ? `${project.owner}/${project.repo}` : null);
  const patch = {
    creating_started_at: at, create_attempts: item.create_attempts + 1, first_create_at: item.first_create_at ?? at,
    creator_login: item.creator_login ?? creator, ...(target ? { target_repo: target } : {}),
  };
  // The quota is part of the licensed CAS: the count and the approved -> issue_creating write are one transaction, so concurrent
  // approvals cannot both take the last slot. A refused item stays `approved` and is retried by the sweeper's outage backoff
  // (it never counts as a failure), so it files itself once the hour allows. Nothing was started, so nothing needs reconciling.
  const started = d.store.transition({ id, from: "approved", to: "issue_creating", patch, quota: { user: item.approved_by, max: ISSUE_LIMIT.max, since: at - ISSUE_LIMIT.windowMs } });
  if (started === "rate_limited") {
    // outages doubles as "already told": the live job notes once, and the sweeper's retry must not note again before it has counted its own.
    const first = item.outages === 0;
    d.store.update({ id, state: "approved", patch: { last_error: "outage:user_rate_limited", ...(first ? { outages: 1 } : {}) } });
    d.log.warn({ reason: "user_rate_limited", itemId: id });
    if (first) await note(d, item, `This is approved, but the approver has reached the limit of ${ISSUE_LIMIT.max} issues filed in the last hour. I'll create it automatically once the hour allows.`);
    return;
  }
  if (started !== "applied") return;

  const label = item.kind && Object.hasOwn(LABEL, item.kind) ? LABEL[item.kind as keyof typeof LABEL] : undefined;
  if (!project || !target || !label || !item.issue_title || !item.issue_body) {
    // Cannot happen for an item we proposed. Never guess a repo.
    d.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "incomplete_item" } });
    return note(d, item, "I couldn't create this issue because some of its details are missing, so I've flagged it for a teammate to review.");
  }

  let outcome;
  try {
    outcome = await d.github.createIssue({ owner: target.split("/")[0]!, repo: target.split("/")[1]!, title: item.issue_title, body: item.issue_body, labels: [label], assignee: project.assignee });
  } catch (e) {
    d.log.error({ reason: "create_threw", itemId: id, err: String(e) });
    outcome = { kind: "ambiguous" as const }; // the POST may have gone out; never retried blindly
  }

  if (outcome.kind === "created") {
    if (d.store.transition({ id, from: "issue_creating", to: "issue_created", patch: { issue_number: outcome.number, issue_url: outcome.url } }) === "applied") await replyIssue(d, id);
  } else if (outcome.kind === "failed") {
    d.store.transition({ id, from: "issue_creating", to: "failed", patch: { last_error: `github_${outcome.status}` } });
    await note(d, item, "GitHub declined to create this issue, so nothing was created. I've flagged it for a teammate to review.");
  } else if (outcome.kind === "rate_limited") {
    d.store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "rate_limited" } });
    await note(d, item, "GitHub is limiting requests right now, so this issue wasn't created. I've flagged it for a teammate to review.");
  } else {
    // Ambiguous: the issue may exist. Never retried here; the sweeper reconciles through the marker (src/recovery/reconcile.ts).
    d.store.update({ id, state: "issue_creating", patch: { last_error: "ambiguous" } });
  }
}

// The reply step for an `issue_created` item. It never creates anything. It first looks for our own post with the
// issue URL in the thread (a reply that landed before a crash), so a retry cannot post twice (plan section 4).
export async function replyIssue(d: Deps, id: number): Promise<void> {
  const item = d.store.getItem(id);
  if (!item || item.state !== "issue_created" || !item.issue_url) return;
  const thread_ts = threadOf(item);
  try {
    const ref = replyRefFor(item.channel_id, item.message_ts);
    // Legacy: Slack may return the URL wrapped in <>, so those are stripped before the exact comparison.
    const existing = await landedPost(d, item.channel_id, thread_ts, ref, (t) => t.replace(/[<>]/g, "") === `Filed: ${item.issue_url}`);
    const ts = existing ? existing.ts : (await d.slack.postMessage({ channel: item.channel_id, thread_ts, ref, text: `Issue created: ${item.issue_url}` })).ts;
    d.store.transition({ id, from: "issue_created", to: "replied", patch: { reply_ts: ts } });
  } catch (e) {
    markFailure(d, id, "issue_created", failureKind(e), "reply");
    d.log.error({ reason: "reply_failed", itemId: id, err: String(e) }); // stays issue_created; the sweeper retries the reply only
  }
}
