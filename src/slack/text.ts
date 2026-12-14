import { missingFields, type MissingField } from "../triage/types.js";

// Slack mrkdwn treats & < > as syntax: <!channel>, <@U1> and <url|label> are all live. Escaping them is the whole defence.
const oneLine = (s: string): string => s.replace(/\s+/g, " ").trim(); // no newline can start a fake line
export const escapeSlack = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

type Proposal = { owner: string; repo: string; kind: string; title: string; summary: string };

// Refs recovery searches for (in hidden message metadata) to tell a landed post from a missing one. Built from Slack ids only.
// Older versions showed them as a visible last line; recovery still matches that text for posts made before the upgrade.
export const refFor = (channel: string, ts: string): string => `slack-ref:${channel}:${ts}`;

// What recovery searches for to tell a landed clarification from a missing one. Deliberately NOT built on refFor's prefix:
// postProposal looks for refFor(...) in this thread, and must never mistake the question for the proposal.
// Round 1 keeps the original form, so a question posted before rounds existed is still recognised.
export const clarifyRefFor = (channel: string, ts: string, round = 1): string => `clarify-ref:${channel}:${ts}${round === 1 ? "" : `:${round}`}`;
export const replyRefFor = (channel: string, ts: string): string => `reply-ref:${channel}:${ts}`;

// Clarification posts are fixed text: no Slack text goes into them. `repos` are registry repo names (our config), and
// `missing` is validated enum values, so everything shown is ours.
const ASK: Record<MissingField, (repos: string) => string> = {
  project: (repos) => `Which project it affects (${repos})`,
  problem: () => "What's happening, or what you'd like changed",
  expected: () => "What you expected to happen instead",
  steps: () => "Steps to reproduce it",
};
const bullets = (missing: readonly MissingField[], repos: readonly string[]): string[] => {
  const names = repos.map(escapeSlack);
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}` : names.join("");
  const asked = missing.length > 0 ? missingFields.filter((f) => missing.includes(f)) : (["project", "problem"] as const);
  return asked.map((f) => `• ${ASK[f](list)}`);
};

// Round 1 asks; later rounds say what is still missing.
export function clarifyText(p: { round: number; missing: readonly MissingField[]; repos: readonly string[] }): string {
  const intro = p.round === 1
    ? ["Thanks for flagging this. I need a bit more detail before I can draft an issue.", "Could you reply in this thread with:"]
    : ["Thanks, that helps. I still need a little more before I can draft an issue:"];
  return [...intro, ...bullets(p.missing, p.repos)].join("\n");
}

// After the last question: say what is missing and how to continue, so the thread never just goes quiet.
export function closingText(p: { missing: readonly MissingField[]; repos: readonly string[] }): string {
  return [
    "I still don't have enough detail to draft an issue, so I'll stop here. What's missing:",
    ...bullets(p.missing, p.repos),
    "When you have it, please post a new message in the channel with everything in one place.",
  ].join("\n");
}

// Posted once when triage is rate limited: the report is safe and will be handled; no internal detail.
export const DELAY_NOTICE = "Thanks, I've received this. I'm a little backed up right now, so it may take a while before I reply here.";

// Title and summary are model output from untrusted text: escaped and flattened so they cannot ping anyone or fake a line.
export function proposalText(p: Proposal): string {
  const kind = escapeSlack(p.kind.charAt(0).toUpperCase() + p.kind.slice(1));
  return [
    "*Issue proposal*",
    `*${escapeSlack(oneLine(p.title))}*`,
    `*Type:* ${kind}  |  *Project:* \`${p.owner}/${p.repo}\``,
    escapeSlack(oneLine(p.summary)),
    "",
    "React with :white_check_mark: to approve and create this issue on GitHub. Any channel member can approve.",
  ].join("\n");
}
