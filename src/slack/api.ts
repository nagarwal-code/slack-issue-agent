import type { App } from "@slack/bolt";

// The only Slack call the handlers make. A seam, so tests use an in-memory fake and never a network.
export type SlackApi = { postMessage(a: { channel: string; thread_ts: string; text: string }): Promise<{ ts: string }> };

export const slackApiFrom = (client: App["client"]): SlackApi => ({
  async postMessage({ channel, thread_ts, text }) {
    // link_names off: no @name expansion. Callers also escape anything user-derived (escapeSlack).
    const res = await client.chat.postMessage({ channel, thread_ts, text, link_names: false, unfurl_links: false, unfurl_media: false });
    if (!res.ok || !res.ts) throw new Error("chat.postMessage returned no ts");
    return { ts: res.ts };
  },
});
