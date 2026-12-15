import type { createGitHub } from "../github/index.js";
import type { Registry } from "../registry.js";
import type { SlackApi } from "./api.js";
import { AssistantReply, type Assistant } from "./assistant.js";
import { escapeSlack } from "./text.js";

// The ASK path: a message that @mentions the bot. The assistant model decides whether it is a question or a report and
// answers questions from a fixed fact sheet (assistant.ts). Issue numbers never come from the model: they are read from
// GitHub here. Read-only by construction: this module gets Slack posting, GitHub reads and a text-only model, nothing else.
// The fixed answers below are the fallback when the model is unavailable.

export type Topic = "capabilities" | "how_it_works" | "how_to_report" | "approval" | "issue_counts";
export type AskDeps = {
  slack: Pick<SlackApi, "postMessage">;
  github: Pick<ReturnType<typeof createGitHub>, "issueCounts">;
  registry: Registry;
  issueLimit: number;
  assistant: Assistant;
  botUserId: string;
  log: { info(o: Record<string, unknown>): void; error(o: Record<string, unknown>): void };
};

const mentionOf = (botId: string) => new RegExp(`<@${botId}(\\|[^>]*)?>`);
export const mentionsBot = (text: string, botId: string): boolean => mentionOf(botId).test(text);

// Every user id a message mentions: `user` elements in its rich_text blocks (Slack's structured form, at any nesting depth),
// plus <@ID> tokens in the text for messages without blocks. Both are Slack-encoded ids, never display names.
export function mentionedUsers(text: string, blocks: unknown): Set<string> {
  const ids = new Set([...text.matchAll(/<@([A-Z0-9]+)(\|[^>]*)?>/g)].map((m) => m[1]!));
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const o = n as { type?: unknown; user_id?: unknown; elements?: unknown };
    if (o.type === "user" && typeof o.user_id === "string") ids.add(o.user_id);
    walk(o.elements);
  };
  walk(blocks);
  return ids;
}
// @channel, @here, @everyone and user groups, as text tokens or structured block elements. Not a person, but it makes a
// message a broadcast rather than one addressed to our bot alone.
export function mentionsBroadcast(text: string, blocks: unknown): boolean {
  if (/<!(?:channel|here|everyone|subteam\^[A-Z0-9]+)/.test(text)) return true;
  const walk = (n: unknown): boolean => {
    if (Array.isArray(n)) return n.some(walk);
    if (!n || typeof n !== "object") return false;
    const o = n as { type?: unknown; elements?: unknown };
    return o.type === "broadcast" || o.type === "usergroup" || walk(o.elements);
  };
  return walk(blocks);
}

// Backstop for the prompt: the ask path has no way to file or look up an issue, so an answer that claims it did, or that
// carries a link or issue number, is made up. Live issue counts come from GitHub, never from this text.
const claimsAction = (t: string): boolean => /https?:\/\/|\bwww\.|\b(?:has|have|had|was|were|been|is now|already)\b[^.\n]{0,40}\b(?:created|filed|opened|submitted|logged|linked)\b|\bissue\s*#\d+|#\d{2,}/i.test(t);

const stripMentions = (text: string): string => text.replace(/<@[A-Z0-9]+(\|[^>]*)?>/g, " ").replace(/\s+/g, " ").trim();

export const readsAsQuestion = (text: string): boolean => QUESTION.test(stripMentions(text).toLowerCase());
const QUESTION = /\?\s*$|^(what|how|which|who|when|where|why|can|could|do|does|is|are|show|list|tell|give|help|explain|describe)\b/i;

// The topic of a mention that reads as a question, or undefined (a report, or a question we cannot answer: triage decides).
export function askTopic(text: string, botId: string): Topic | undefined {
  if (!mentionsBot(text, botId)) return undefined;
  const t = stripMentions(text).toLowerCase();
  if (!QUESTION.test(t)) return undefined; // "@bot checkout is broken on web" is a report
  if (/\bissues?\b/.test(t) && /\b(how many|counts?|number|total|open|closed|exist|most|stats?|statistics)\b/.test(t)) return "issue_counts";
  if (/\bapprov|✅|:white_check_mark:/.test(t)) return "approval";
  if (/\b(report|file|submit|raise|log|create|open)\b/.test(t) && /\b(bugs?|issues?|features?|tasks?|requests?|problems?)\b/.test(t)) return "how_to_report";
  if (/\bhow\b.*\bworks?\b|\bworkflow\b|\bprocess\b/.test(t)) return "how_it_works";
  if (/\b(what can you|what do you do|help|capabilit\w*|who are you|what are you)\b/.test(t)) return "capabilities";
  return undefined;
}

const repoList = (r: Registry) => {
  const names = Object.values(r).map((p) => escapeSlack(p.repo));
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
};

export function staticAnswer(topic: Exclude<Topic, "issue_counts">, registry: Registry, issueLimit: number): string {
  const repos = repoList(registry);
  switch (topic) {
    case "capabilities":
      return [
        "Here's what I can do:",
        "• Spot bug reports, feature requests and tasks posted in this channel, and draft a GitHub issue for each",
        "• Ask for any missing details when a report is unclear",
        "• Create the issue once someone approves my proposal with :white_check_mark:",
        `• Answer questions about issue counts in ${repos} (open, closed and total)`,
        "Mention me with a question, or just post a problem in the channel to report it.",
      ].join("\n");
    case "how_it_works":
      return [
        "Here's how it works:",
        "1. Post a bug, feature request or task in this channel.",
        "2. I reply in the thread with an issue proposal, or ask for details if something's missing.",
        "3. Anyone in the channel reacts with :white_check_mark: on the proposal to approve it.",
        "4. I create the GitHub issue and reply with the link.",
        "Nothing is created on GitHub without that approval.",
      ].join("\n");
    case "how_to_report":
      return [
        "To report something, post a message in this channel describing it. It helps to include:",
        `• Which project it affects (${repos})`,
        "• What's happening, or what you'd like changed",
        "• For bugs: steps to reproduce it and what you expected instead",
        "I'll reply with an issue proposal, and a :white_check_mark: reaction on it creates the issue.",
      ].join("\n");
    case "approval":
      return [
        "Approval works like this:",
        "• I post an issue proposal in the message's thread.",
        "• Any channel member can react with :white_check_mark: to approve it. Reactions from bots don't count.",
        "• The issue is created once, however many people approve.",
        `• Each person can approve up to ${issueLimit} issues per hour.`,
      ].join("\n");
  }
}

export function countsAnswer(counts: { repo: string; open: number; closed: number }[]): string {
  const total = (c: { open: number; closed: number }) => c.open + c.closed;
  const all = counts.reduce((a, c) => ({ open: a.open + c.open, closed: a.closed + c.closed }), { open: 0, closed: 0 });
  const top = Math.max(...counts.map(total));
  const most = counts.filter((c) => total(c) === top).map((c) => escapeSlack(c.repo));
  return [
    "*GitHub issues* (pull requests not included)",
    ...counts.map((c) => `• ${escapeSlack(c.repo)}: ${c.open} open · ${c.closed} closed · ${total(c)} total`),
    `*All projects:* ${all.open} open · ${all.closed} closed · ${total(all)} total`,
    top === 0 ? "No project has any issues yet." : `Most issues: ${most.join(", ")} (${top})`,
  ].join("\n");
}

export const GITHUB_UNAVAILABLE = "I couldn't reach GitHub just now, so I don't have issue numbers. Please try again in a few minutes.";
export const NOT_UNDERSTOOD = "I didn't find an issue to track in that message, and I'm not sure how to answer it.";
export const BUSY = "I can't answer questions in detail right now because I'm a little backed up. Please try again in a few minutes.";

// `unsure` marks a "report" that is only a fallback guess (the model gave nothing usable), not the model's own call.
export type Response = { kind: "report"; unsure?: true } | { kind: "answer"; text: string; source: string };

async function counts(d: AskDeps): Promise<Response> {
  try {
    const c = await d.github.issueCounts(Object.values(d.registry).map((p) => ({ owner: p.owner, repo: p.repo })));
    return { kind: "answer", text: countsAnswer(c), source: "github_counts" };
  } catch (e) {
    d.log.error({ reason: "issue_counts_failed", err: String(e) });
    return { kind: "answer", text: GITHUB_UNAVAILABLE, source: "github_unavailable" };
  }
}

// When the model can't help: a fixed answer if the topic is clear, a short "try again" if it reads as a question, and
// otherwise triage, so a report that mentions the bot is never lost.
function fallback(d: AskDeps, topic: Topic | undefined, text: string): Response {
  if (topic && topic !== "issue_counts") return { kind: "answer", text: staticAnswer(topic, d.registry, d.issueLimit), source: `fixed_${topic}` };
  if (readsAsQuestion(text)) return { kind: "answer", text: `${BUSY}\n\n${staticAnswer("capabilities", d.registry, d.issueLimit)}`, source: "busy" };
  return { kind: "report", unsure: true };
}

// What to do with a message that mentions the bot. Makes no write anywhere: the caller makes the answer at most once.
export async function respond(d: AskDeps, text: string): Promise<Response> {
  const topic = askTopic(text, d.botUserId);
  if (topic === "issue_counts") return counts(d); // live data is the whole answer: no model tokens needed
  let raw: unknown;
  try {
    raw = await d.assistant(stripMentions(text));
  } catch (e) {
    d.log.error({ reason: "assistant_unavailable", why: (e as { reason?: string }).reason ?? String(e) });
    return fallback(d, topic, text);
  }
  const r = AssistantReply.safeParse(raw);
  if (!r.success || (r.data.intent === "question" && !r.data.issue_counts && r.data.answer === "")) {
    d.log.error({ reason: "assistant_invalid" });
    return fallback(d, topic, text);
  }
  if (r.data.intent === "report") return { kind: "report" };
  if (r.data.issue_counts) return counts(d);
  if (claimsAction(r.data.answer)) {
    d.log.error({ reason: "assistant_claimed_action" });
    // Still a question, so never triaged: a fixed answer for its topic, else the standard "I could not answer that" help.
    return topic
      ? { kind: "answer", text: staticAnswer(topic, d.registry, d.issueLimit), source: `fixed_${topic}` }
      : { kind: "answer", text: helpText(d), source: "help" };
  }
  // Model text is escaped like any untrusted text: it cannot ping anyone or post a live link.
  return { kind: "answer", text: escapeSlack(r.data.answer), source: "assistant" };
}

export const helpText = (d: AskDeps): string => `${NOT_UNDERSTOOD}\n\n${staticAnswer("capabilities", d.registry, d.issueLimit)}`;

// Posts in the thread. Callers make it at most once (a CAS or the event's dedupe) BEFORE calling this.
export async function postAnswer(d: AskDeps, a: { channel: string; thread_ts: string; text: string; source: string }): Promise<void> {
  try {
    await d.slack.postMessage({ channel: a.channel, thread_ts: a.thread_ts, text: a.text });
    d.log.info({ reason: "question_answered", source: a.source });
  } catch (e) {
    d.log.error({ reason: "answer_post_failed", source: a.source, err: String(e) }); // at most once: the asker can ask again
  }
}
