export class ConfigError extends Error {}

// Slack's token prefixes: a bot token and an app-level token are easy to swap, and the failure would be an opaque auth error.
const required = [
  { name: "GROQ_API_KEY", key: "groqApiKey" },
  { name: "GITHUB_TOKEN", key: "githubToken" },
  { name: "SLACK_BOT_TOKEN", key: "slackBotToken", prefix: "xoxb-" },
  { name: "SLACK_APP_TOKEN", key: "slackAppToken", prefix: "xapp-" },
] as const;

export type Config = { groqApiKey: string; githubToken: string; slackBotToken: string; slackAppToken: string };

// Errors name variables only. A value, even a wrong one, is a secret and is never put in a message.
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing: string[] = [];
  const malformed: string[] = [];
  const out: Record<string, string> = {};
  for (const v of required) {
    const value = env[v.name]?.trim();
    if (!value) missing.push(v.name);
    else if ("prefix" in v && !value.startsWith(v.prefix)) malformed.push(`${v.name} (should start with ${v.prefix})`);
    else out[v.key] = value;
  }
  if (missing.length || malformed.length) {
    const parts = [];
    if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
    if (malformed.length) parts.push(`wrong format: ${malformed.join(", ")}`);
    throw new ConfigError(`Invalid environment (${parts.join("; ")}). Copy .env.example to .env and fill in the values, or export them in your shell.`);
  }
  return out as Config;
}
