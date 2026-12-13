export type SlackRef = { channel: string; ts: string };

const CHANNEL = /^[CGD][A-Z0-9]{8,}$/;
const TS = /^\d{10}\.\d{6}$/;
const MARKER = /^<!-- slack-ref:([CGD][A-Z0-9]{8,}):(\d{10}\.\d{6}) -->$/;

// Built only from a Slack channel id and ts, so nothing a user typed can end up inside the marker.
export function markerFor({ channel, ts }: SlackRef): string {
  if (!CHANNEL.test(channel) || !TS.test(ts)) throw new Error("invalid Slack ref");
  return `<!-- slack-ref:${channel}:${ts} -->`;
}

// Reads the marker from the LAST line only. The original text and the summary come before it,
// so a marker typed into a Slack message can never be mistaken for ours.
export function parseMarker(body: string): SlackRef | null {
  const last = body.trimEnd().split(/\r?\n/).at(-1)?.trim() ?? "";
  const m = MARKER.exec(last);
  return m ? { channel: m[1]!, ts: m[2]! } : null;
}

const MAX_ORIGINAL = 50_000; // keeps the whole body under GitHub's 65,536 character limit
const MAX_SUMMARY = 5_000;

// GitHub's limits count UTF-16 units, so cut there (not by code point) and never leave half a surrogate pair.
export function truncate(t: string, max: number, suffix = ""): string {
  if (t.length <= max) return t;
  let cut = t.slice(0, max - suffix.length);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut + suffix;
}
const clip = (t: string, max: number) => truncate(t, max, "\n... [truncated]");

// A fence longer than any backtick run in the text cannot be closed from inside it. Fenced text renders
// literally: no @mention or #ref notifications, no links, images or HTML.
// A run of backticks is broken up every 15 with a zero-width space, so a hostile message of 50,000 backticks
// cannot make the fence (and the body) blow past GitHub's size limit and turn into a permanent 422.
function fenced(raw: string): string[] {
  const t = raw.replace(/`{16,}/g, (run) => run.replace(/`{15}/g, "$&\u200b"));
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((s) => s.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [fence, t, fence];
}

export function buildIssueBody(a: SlackRef & { original: string; summary: string }): string {
  const marker = markerFor(a); // throws first, before any text is assembled
  return [
    "**Original Slack message**",
    "",
    ...fenced(clip(a.original, MAX_ORIGINAL)),
    "",
    "**AI summary** (model-generated; check against the original above)",
    "",
    ...fenced(clip(a.summary, MAX_SUMMARY)), // model output derived from Slack text: just as untrusted
    "",
    marker,
  ].join("\n");
}
