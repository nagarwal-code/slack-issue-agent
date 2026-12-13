import { App } from "@slack/bolt";
import { SocketModeClient } from "@slack/socket-mode";
import { ConfigError, loadConfig } from "./config.js";
import { createGitHub } from "./github/index.js";
import { acquireLock } from "./lifecycle/lock.js";
import { logger } from "./logger.js";
import { catchUp } from "./recovery/catchup.js";
import { SWEEP_INTERVAL_MS } from "./recovery/config.js";
import { startSweeper } from "./recovery/loop.js";
import { sweepOnce } from "./recovery/sweep.js";
import { loadRegistry, registryDescriptions } from "./registry.js";
import { slackApiFrom } from "./slack/api.js";
import { persist, type Deps } from "./slack/handlers.js";
import { PersistFirstReceiver } from "./slack/receiver.js";
import { loadSettings } from "./slack/settings.js";
import { dbPath, openStore } from "./store/store.js";
import { createTriager, newClient } from "./triage/triage.js";

const CATCHUP_MAX = 1000; // messages per channel fed at startup; more is logged as dropped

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
  const lock = acquireLock(process.env.LOCK_PATH ?? "agent.lock"); // a second instance would double every job
  const store = openStore(dbPath());
  store.releaseAllLeases(); // only one instance can run, so a lease left in the file belongs to a dead process

  let deps: Deps;
  const receiver = new PersistFirstReceiver({
    client: new SocketModeClient({ appToken: config.slackAppToken }),
    persist: (body) => persist(deps, body),
    log: logger,
  });
  const app = new App({ token: config.slackBotToken, receiver });
  const { user_id: botUserId } = await app.client.auth.test();
  if (!botUserId) throw new Error("auth.test returned no user_id");
  if (settings.approvers.includes(botUserId)) throw new Error("the bot's own user id is listed in approvers");

  deps = {
    store, registry, settings, botUserId, log: logger,
    slack: slackApiFrom(app.client),
    triage: createTriager({ client: newClient(), registry: registryDescriptions(registry) }),
    github: createGitHub({ token: config.githubToken }),
  };
  const startupBefore = Date.now(); // items older than this predate the process: no live handler holds them
  let sweeper: ReturnType<typeof startSweeper> | undefined;
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, "shutting down");
    const force = setTimeout(() => process.exit(1), 25_000); // never hang on a stuck job
    try {
      await sweeper?.stop();
      await app.stop(); // disconnects the socket and waits for in-flight jobs
      store.close();
      lock.release();
      clearTimeout(force);
      process.exit(0);
    } catch (e) {
      logger.error({ err: String(e) }, "shutdown failed");
      process.exit(1);
    }
  };
  // Registered before catch-up, which can take a while after a long outage.
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  await app.start();

  // Startup order (plan section 9): catch up on what was missed, then recover stuck items, then sweep on a timer.
  const caught = await catchUp(deps, { max: CATCHUP_MAX });
  await sweepOnce(deps, { startupBefore });
  sweeper = startSweeper((stopped) => sweepOnce(deps, { stopped }), SWEEP_INTERVAL_MS, logger);
  logger.info({ channels: settings.channels.length, approvers: settings.approvers.length, caughtUp: caught.fed }, "slack agent running");
}

main().catch((e) => {
  logger.error({ err: String(e) }, "fatal");
  process.exit(1);
});
