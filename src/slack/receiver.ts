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
  constructor(private o: { client: SocketClient; persist: (body: unknown) => Job | undefined; log: Log }) {
    o.client.on("slack_event", (e) => void this.handle(e));
  }

  private async handle({ type, body, ack }: SlackEvent): Promise<void> {
    const { log } = this.o;
    let job: Job | undefined;
    if (type === "events_api") {
      try {
        job = this.o.persist(body);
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
    try {
      await job?.();
    } catch (err) {
      log.error({ reason: "job_failed", err: String(err) });
    }
  }

  init(): void {}
  start() {
    return this.o.client.start();
  }
  stop() {
    return this.o.client.disconnect();
  }
}
