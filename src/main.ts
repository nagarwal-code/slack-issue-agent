import { App } from "@slack/bolt";
import { SocketModeClient } from "@slack/socket-mode";
import { ConfigError, loadConfig } from "./config.js";
import { createGitHub } from "./github/index.js";
import { logger } from "./logger.js";
import { loadRegistry, registryDescriptions } from "./registry.js";
import { slackApiFrom } from "./slack/api.js";
import { persist, type Deps } from "./slack/handlers.js";
import { PersistFirstReceiver } from "./slack/receiver.js";
import { loadSettings } from "./slack/settings.js";
import { openStore } from "./store/store.js";
import { createTriager, newClient } from "./triage/triage.js";

async function main() {
  process.umask(0o077); // the database holds message text: owner-only files
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error(e.message); // names variables only, never values
      process.exit(1);
    }
    throw e;
  }
  const registry = loadRegistry("registry.json");
  const settings = loadSettings("config.json"); // fails loudly on a missing, empty or invalid allowlist
  const store = openStore(process.env.DB_PATH ?? "agent.db");

  let deps: Deps;
  const receiver = new PersistFirstReceiver({
    client: new SocketModeClient({ appToken: config.slackAppToken }),
    persist: (body) => persist(deps, body),
    log: logger,
  });
  const app = new App({ token: config.slackBotToken, receiver });
  const { user_id: botUserId } = await app.client.auth.test();
  if (!botUserId) throw new Error("auth.test returned no user_id");

  deps = {
    store, registry, settings, botUserId, log: logger,
    slack: slackApiFrom(app.client),
    triage: createTriager({ client: newClient(), registry: registryDescriptions(registry) }),
    github: createGitHub({ token: config.githubToken }),
  };
  await app.start();
  logger.info({ channels: settings.channels.length, approvers: settings.approvers.length }, "slack agent running");
}

main().catch((e) => {
  logger.error({ err: String(e) }, "fatal");
  process.exit(1);
});
