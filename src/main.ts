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
import { newLookupClient, slackApiFrom } from "./slack/api.js";
import { assertPrivateChannels } from "./slack/privacy.js";
import { ISSUE_LIMIT, persistChecked, type Deps } from "./slack/handlers.js";
import { PersistFirstReceiver } from "./slack/receiver.js";
import { loadSettings } from "./slack/settings.js";
import { dbPath, openStore } from "./store/store.js";
import { createTriager, MODEL, newClient } from "./triage/triage.js";
import { assistantFacts, createAssistant } from "./slack/assistant.js";

const STARTUP_LOOKUP_MS = 10_000;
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

  // eslint-disable-next-line prefer-const -- read by the receiver callbacks below, assigned once the receiver exists
  let deps: Deps;
  const receiver = new PersistFirstReceiver({
    client: new SocketModeClient({ appToken: config.slackAppToken }),
    persist: (body) => persistChecked(deps, body),
    log: logger,
  });
  const app = new App({ token: config.slackBotToken, receiver });
  const { user_id: botUserId } = await app.client.auth.test();
  if (!botUserId) throw new Error("auth.test returned no user_id");

  const slack = slackApiFrom(app.client, newLookupClient(config.slackBotToken));
  // Any member can approve, which is only safe in a private channel: refuse to start unless Slack confirms every one is.
  // Its own, longer timeout: the 1.5 s one protects the ack path, and one slow answer here would otherwise refuse a good start.
  try {
    await assertPrivateChannels(slackApiFrom(app.client, newLookupClient(config.slackBotToken, { timeout: STARTUP_LOOKUP_MS })), settings.channels);
  } catch (e) {
    console.error((e as Error).message); // readable lines, not one escaped JSON string; names channels and ids only, never a token
    store.close();
    lock.release();
    process.exit(1);
  }

  deps = {
    store, registry, settings, botUserId, log: logger,
    slack,
    recheck: new Set<number>(),
    triage: createTriager({ client: newClient(), registry: registryDescriptions(registry) }),
    // maxRetries 0: an asker is waiting, and the fixed fallback answer is better than a long retry-after sleep.
    assistant: createAssistant({ client: newClient(0), deadlineMs: 30_000, facts: assistantFacts({ registry, model: MODEL, issueLimit: ISSUE_LIMIT.max }) }),
    github: createGitHub({ token: config.githubToken }),
  };
  const startupBefore = Date.now(); // items older than this predate the process: no live handler holds them
  // eslint-disable-next-line prefer-const -- read by shutdown() below, assigned once the sweeper starts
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
  logger.info({ channels: settings.channels.length, caughtUp: caught.fed }, "slack agent running");
}

main().catch((e) => {
  logger.error({ err: String(e) }, "fatal");
  process.exit(1);
});
