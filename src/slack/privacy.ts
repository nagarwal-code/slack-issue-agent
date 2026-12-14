import type { SlackApi } from "./api.js";

const code = (e: unknown): string | undefined => {
  const c = (e as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof c === "string" ? c : undefined;
};

// Any human in an allowlisted channel can submit and approve, and that is only a safe rule when the channel's membership is
// the audience: a private channel. In a public one, any workspace member who can see it could react. So startup verifies it with
// Slack instead of trusting documentation, and anything unverified is refused: a public channel, a missing scope, a channel the
// bot is not in, a timeout. Checked once at startup: converting a channel to public later needs a restart to be noticed.
export async function assertPrivateChannels(slack: Pick<SlackApi, "isPrivateChannel">, channels: readonly string[]): Promise<void> {
  if (channels.length === 0) throw new Error("no channels are configured, so there is nothing to verify as private");
  const problems: string[] = [];
  for (const channel of channels) {
    try {
      if (!(await slack.isPrivateChannel(channel))) problems.push(`${channel} is a public channel. This agent works in private channels only (any member can approve): make it private or remove it from config.json.`);
    } catch (e) {
      const c = code(e);
      if (c === "missing_scope") problems.push(`${channel}: could not verify it is private, because the bot token lacks the groups:read scope. Add groups:read to the app, reinstall it and update SLACK_BOT_TOKEN. (A public channel also fails this check.)`);
      else if (c === "channel_not_found") problems.push(`${channel}: could not verify it is private. Slack says it was not found, which for a private channel means the bot is not in it. Invite the bot to the channel, or fix the id in config.json.`);
      else if (c === "invalid_auth" || c === "not_authed" || c === "account_inactive" || c === "token_revoked") problems.push(`${channel}: could not verify it is private, because Slack rejected the bot token (${c}). Update SLACK_BOT_TOKEN.`);
      else problems.push(`${channel}: could not verify it is private (${c ?? String(e)}). Refusing to start with an unverified channel.`);
    }
  }
  if (problems.length > 0) throw new Error(`Refusing to start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}
