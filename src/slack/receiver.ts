import type { Receiver } from "@slack/bolt";
import type { Job } from "./handlers.js";

type Ack = (response?: unknown) => Promise<void>;
type SlackEvent = { type: string; body: unknown; ack: Ack };
// The slice of SocketModeClient we use, so tests can stand in for it.
type SocketClient = { on(event: "slack_event", fn: (e: SlackEvent) => void): unknown; start(): Promise<unknown>; disconnect(): Promise<unknown> };
type Log = { error(o: Record<string, unknown>, m?: string): void };

/**
 * Bolt acks every Events API envelope BEFORE any listener runs (App.processEvent), so a Bolt listener cannot persist
 * first. This receiver does: persist (synchronous, one transaction), then ack, then run the job. If persisting
 * throws, there is no ack and Slack redelivers. Bolt's App is used only for its Web API client and lifecycle.
 */
export class PersistFirstReceiver implements Receiver {
  private jobs = new Set<Promise<void>>();
  private stopping = false;

  constructor(private o: { client: SocketClient; persist: (body: unknown) => Job | undefined | Promise<Job | undefined>; log: Log }) {
    o.client.on("slack_event", (e) => void this.handle(e));
  }

  private async handle({ type, body, ack }: SlackEvent): Promise<void> {
    const { log } = this.o;
    if (this.stopping) return; // neither persisted nor acked: Slack redelivers it to the next instance
    let job: Job | undefined;
    if (type === "events_api") {
      try {
        job = await this.o.persist(body);
      } catch (err) {
        return void log.error({ reason: "persist_failed", err: String(err) }); // no ack: Slack redelivers
      }
    }
    try {
      await ack();
    } catch (err) {
      // Slack will redeliver, and that copy is a duplicate event with no job. So run the job now: its CASes make a double run harmless.
      log.error({ reason: "ack_failed", err: String(err) });
    }
    if (!job) return;
    const running = job()
      .catch((err) => log.error({ reason: "job_failed", err: String(err) }))
      .finally(() => this.jobs.delete(running));
    this.jobs.add(running);
    await running;
  }

  // Waits for the post-ack jobs in flight. A job killed mid-createIssue would be reconciled on restart, but finishing is cleaner.
  async drain(): Promise<void> {
    while (this.jobs.size) await Promise.allSettled([...this.jobs]);
  }

  init(): void {}
  start() {
    return this.o.client.start();
  }
  async stop() {
    this.stopping = true;
    await this.o.client.disconnect();
    await this.drain();
  }
}
