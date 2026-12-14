import { persist, type Deps } from "../slack/handlers.js";

/**
 * Startup catch-up (plan section 2): Socket Mode does not replay events that arrived while the process was down, so read
 * each allowlisted channel's history from the newest message we already have and feed the rest through the same persist
 * path as live events. The unique (channel, ts) key deduplicates. A channel with no stored message is skipped, otherwise
 * the first run would triage the channel's whole history.
 */
export async function catchUp(d: Deps, { max }: { max: number }): Promise<{ fed: number; skipped: string[] }> {
  let fed = 0;
  const skipped: string[] = [];
  for (const channel of d.settings.channels) {
    const oldest = d.store.maxMessageTs(channel);
    if (!oldest) {
      skipped.push(channel);
      d.log.info({ reason: "catchup_skipped_empty", channel });
      continue;
    }
    let messages;
    try {
      messages = await d.slack.history({ channel, oldest });
    } catch (e) {
      d.log.error({ reason: "catchup_failed", channel, err: String(e) });
      continue;
    }
    // Oldest first, so what is fed is contiguous with what we had. The rest is left behind and logged, never silently.
    if (messages.length > max) {
      d.log.info({ reason: "catchup_capped", channel, max, dropped: messages.length - max });
      messages = messages.slice(0, max);
    }
    for (const m of messages) {
      const job = persist(d, {
        event_id: `catchup:${channel}:${m.ts}`,
        team_id: "catchup",
        event: { type: "message", channel, ts: m.ts, user: m.user, text: m.text, thread_ts: m.thread_ts, subtype: m.subtype, bot_id: m.bot_id, blocks: m.blocks },
      });
      if (!job) continue;
      fed++;
      await job().catch((e) => d.log.error({ reason: "catchup_job_failed", err: String(e) }));
    }
  }
  return { fed, skipped };
}
