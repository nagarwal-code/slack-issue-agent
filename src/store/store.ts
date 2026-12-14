import { DatabaseSync, type StatementSync } from "node:sqlite";
import { CLARIFY_CLOSED, LATER_COLUMNS, MAX_FOLLOWUPS, SCHEMA } from "./schema.js";
import { canTransition, type State } from "./states.js";

export type Item = {
  id: number;
  channel_id: string;
  message_ts: string;
  thread_ts: string | null;
  author: string;
  text: string;
  state: State;
  triage_json: string | null;
  project: string | null;
  kind: string | null;
  issue_title: string | null;
  issue_body: string | null;
  proposal_ts: string | null;
  approved_by: string | null;
  creating_started_at: number | null;
  issue_number: number | null;
  issue_url: string | null;
  reply_ts: string | null;
  attempts: number;
  last_error: string | null;
  next_attempt_at: number | null;
  lease_until: number | null;
  create_attempts: number;
  reconcile_clean: number;
  last_reconcile_at: number | null;
  creator_login: string | null;
  first_create_at: number | null;
  target_repo: string | null;
  outages: number;
  clarify_ts: string | null;
  followup_text: string | null;
  clarify_rounds: number;
  followup_count: number;
  delay_notice_at: number | null;
  created_at: number;
  updated_at: number;
};

export type ResolveResult = { ok: true } | { ok: false; reason: "not_found" | "not_needs_human" | "issue_number_stored" | "confirm_absent_already_used" | "actor_and_reason_required" | "bad_issue_number" | "never_approved" | "duplicate_exists" };
export type AuditRow = { id: number; item_id: number; actor: string; action: string; reason: string; from_state: string; to_state: string; at: number };
export type EventMeta = { eventId: string; teamId: string; type: string };
export type MessageEvent = EventMeta & { channelId: string; messageTs: string; threadTs?: string; author: string; text: string };

export type TransitionResult = "applied" | "event_seen" | "cas_lost" | "rate_limited";
// A per-user cap on creations, checked inside the transition's own transaction. A slot is held by every item of that approver
// that started creating since `since` and could have produced an issue: in flight, created, replied, or parked after starting
// (an ambiguous create may exist). A definite GitHub refusal (`failed`) frees its slot.
export type Quota = { user: string | null; max: number; since: number };

export type IngestResult =
  | { kind: "new"; item: Item }
  | { kind: "duplicate_event" }
  | { kind: "duplicate_message" }
  | { kind: "thread_reply"; root: Item }
  | { kind: "followup"; item: Item }; // the original author's reply to a needs_info item: the root is back in `received`

// The only columns a transition may write besides `state`. Fixed here, so a column name never comes from a caller's data.
const PATCHABLE = [
  "triage_json", "project", "kind", "issue_title", "issue_body", "proposal_ts", "approved_by", "creating_started_at",
  "issue_number", "issue_url", "reply_ts", "attempts", "last_error", "next_attempt_at", "lease_until",
  "create_attempts", "reconcile_clean", "last_reconcile_at", "creator_login", "first_create_at", "target_repo", "outages", "created_at", "clarify_ts",
] as const;
// Extra conditions a CAS can carry: the counters its caller decided on. A caller working from a stale read loses.
export type Expect = Partial<Pick<Item, "create_attempts" | "reconcile_clean" | "followup_count">>;
const EXPECTABLE = ["create_attempts", "reconcile_clean", "followup_count"] as const;
export type Patch = Partial<Pick<Item, (typeof PATCHABLE)[number]>>;

export const dbPath = (): string => process.env.DB_PATH ?? "agent.db";

export function openStore(path: string, { now = Date.now }: { now?: () => number } = {}) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;"); // timeout first: switching to WAL takes a lock
  db.exec(SCHEMA);
  const have = new Set((db.prepare("PRAGMA table_info(items)").all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of LATER_COLUMNS) {
    if (have.has(name)) continue;
    try {
      db.exec(`ALTER TABLE items ADD COLUMN ${name} ${type}`); // names are fixed constants
      // Items parked before clarification existed are not asked about retroactively (a restart would post a question under
      // every old thread). Runs only in the process that adds the column, so later needs_info items are unaffected.
      if (name === "clarify_ts") db.exec("UPDATE items SET clarify_ts = 'legacy' WHERE state = 'needs_info'");
      // Same for the one-question flow: a thread it already handled is closed, so the upgrade posts nothing into it.
      if (name === "clarify_rounds") db.exec(`UPDATE items SET clarify_rounds = ${CLARIFY_CLOSED} WHERE state = 'needs_info' OR followup_text IS NOT NULL`);
    } catch (e) {
      if (!/duplicate column/i.test(String(e))) throw e; // another process migrated the same file first
    }
  }

  // BEGIN IMMEDIATE takes the write lock up front, so two connections (or processes) serialise here.
  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (e) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // A failed COMMIT can already have ended the transaction. The original error is the one worth reporting.
      }
      throw e;
    }
  }

  const cache = new Map<string, StatementSync>();
  const prepared = (sql: string) => cache.get(sql) ?? (cache.set(sql, db.prepare(sql)), cache.get(sql)!);

  const insertEvent = db.prepare("INSERT INTO events (event_id, team_id, type, received_at) VALUES (:eventId, :teamId, :type, :at) ON CONFLICT DO NOTHING");
  const recordInTx = (e: EventMeta) => Number(insertEvent.run({ eventId: e.eventId, teamId: e.teamId, type: e.type, at: now() }).changes) === 1;

  const selectById = db.prepare("SELECT * FROM items WHERE id = :id");
  const selectByMessage = db.prepare("SELECT * FROM items WHERE channel_id = :channelId AND message_ts = :ts");
  const selectByProposal = db.prepare("SELECT * FROM items WHERE channel_id = :channelId AND proposal_ts = :ts");
  const insertItem = db.prepare(
    `INSERT INTO items (channel_id, message_ts, thread_ts, author, text, state, created_at, updated_at)
     VALUES (:channelId, :messageTs, :threadTs, :author, :text, 'received', :at, :at) ON CONFLICT DO NOTHING`,
  );

  const getItem = (id: number) => selectById.get({ id }) as Item | undefined;
  // The author's reply answers the open question (clarify_ts cleared) and is appended to the earlier ones. Also taken while a
  // re-triage is running (`received` after a reply): that triage then loses its CAS on followup_count, and this reply's job re-runs it.
  const takeFollowup = db.prepare(
    `UPDATE items SET state = 'received', followup_text = COALESCE(followup_text || char(10) || char(10), '') || :text,
       followup_count = followup_count + 1, clarify_ts = NULL, updated_at = :at, attempts = 0, outages = 0, next_attempt_at = NULL, last_error = NULL
     WHERE id = :id AND clarify_rounds < ${CLARIFY_CLOSED} AND followup_count < ${MAX_FOLLOWUPS}
       AND (state = 'needs_info' OR (state = 'received' AND followup_count > 0))`,
  );
  const getByMessage = (channelId: string, ts: string) => selectByMessage.get({ channelId, ts }) as Item | undefined;

  return {
    // Section 2: persist the event and the item in one transaction, before anything is acked.
    // A message with no author or text (a bot or file subtype) throws and stores nothing. The caller filters those
    // out first; they must never be recorded as a "duplicate".
    ingest(e: MessageEvent): IngestResult {
      return tx(() => {
        if (!recordInTx(e)) return { kind: "duplicate_event" };
        const threadTs = e.threadTs || undefined; // Slack never sends "", but an empty string must not look like a thread
        if (threadTs && threadTs !== e.messageTs) {
          const root = getByMessage(e.channelId, threadTs);
          if (root) {
            // Plan section 9: the original author's replies to a parked item re-run triage, until the closing note. Same transaction
            // as the event, so a reply is never "received but lost". Anyone else's reply is an ordinary thread reply.
            const accepted =
              root.author === e.author && e.text.trim() !== "" && Number(takeFollowup.run({ id: root.id, text: e.text, at: now() }).changes) === 1;
            return accepted ? { kind: "followup", item: getItem(root.id)! } : { kind: "thread_reply", root };
          }
        }
        const res = insertItem.run({ channelId: e.channelId, messageTs: e.messageTs, threadTs: threadTs ?? null, author: e.author, text: e.text, at: now() });
        if (Number(res.changes) === 0) return { kind: "duplicate_message" };
        return { kind: "new", item: getItem(Number(res.lastInsertRowid))! };
      });
    },

    // For events that are not messages (reactions): persisted too, so they are never lost or double-handled.
    recordEvent: (e: EventMeta): boolean => tx(() => recordInTx(e)),

    // Compare-and-swap (plan section 3). True only for the one caller whose UPDATE changed the row.
    // With `event`, the event is stored in the same transaction, and an already-seen event changes nothing.
    // A lost CAS still leaves the event recorded (it was received and handled, as "nothing to do"); only a new
    // event can win, so a redelivery never applies twice. Callers check authorisation BEFORE passing an event.
    // "applied" is the only result that licenses the caller's next step. A thrown error (SQLITE_BUSY) means not applied.
    transition(a: { id: number; from: State; to: State; patch?: Patch; event?: EventMeta; expect?: Expect; quota?: Quota }): TransitionResult {
      if (!canTransition(a.from, a.to)) throw new Error(`illegal transition ${a.from} -> ${a.to}`);
      if (a.from === "needs_human") throw new Error("needs_human is left only through store.resolve (the operator command)");
      const cols = PATCHABLE.filter((c) => a.patch?.[c] !== undefined);
      // A state change is progress: retry bookkeeping from the old state must not count against the next one.
      const reset = (["next_attempt_at", "attempts", "outages", "last_error"] as const).filter((c) => !cols.includes(c));
      const exp = EXPECTABLE.filter((c) => a.expect?.[c] !== undefined);
      const sql = `UPDATE items SET state = :to, updated_at = :at${cols.map((c) => `, ${c} = :${c}`).join("")}${reset.map((c) => `, ${c} = ${c === "attempts" || c === "outages" ? "0" : "NULL"}`).join("")} WHERE id = :id AND state = :from${exp.map((c) => ` AND ${c} = :x_${c}`).join("")}`;
      return tx(() => {
        if (a.event && !recordInTx(a.event)) return "event_seen";
        // Count and write in ONE BEGIN IMMEDIATE transaction: two connections (or processes) cannot both see room for the last slot.
        if (a.quota) {
          const held = prepared(
            `SELECT COUNT(*) AS n FROM items WHERE approved_by IS :user AND id != :id AND first_create_at > :since
             AND state IN ('issue_creating','issue_created','replied','needs_human')`,
          ).get({ user: a.quota.user, id: a.id, since: a.quota.since }) as { n: number };
          if (held.n >= a.quota.max) return "rate_limited";
        }
        const params: Record<string, string | number | null> = { to: a.to, at: now(), id: a.id, from: a.from };
        for (const c of cols) params[c] = a.patch![c] as string | number | null;
        for (const c of exp) params[`x_${c}`] = a.expect![c]!;
        return Number(prepared(sql).run(params).changes) === 1 ? "applied" : "cas_lost";
      });
    },

    // A guarded in-place write: the patch lands only while the item is still in `state`, and the state never changes.
    // Used for bookkeeping (attempts, reconciliation counters) that must not race a transition.
    update(a: { id: number; state: State; patch: Patch }): boolean {
      const cols = PATCHABLE.filter((c) => a.patch[c] !== undefined);
      if (cols.length === 0) return false;
      const sql = `UPDATE items SET updated_at = :at${cols.map((c) => `, ${c} = :${c}`).join("")} WHERE id = :id AND state = :state`;
      const params: Record<string, string | number | null> = { at: now(), id: a.id, state: a.state };
      for (const c of cols) params[c] = a.patch[c] as string | number | null;
      return tx(() => Number(prepared(sql).run(params).changes) === 1);
    },

    // At most once per item: the caller posts the delay notice only if this claim changed the row, so concurrent runs,
    // retries and restarts can never post a second one (a lost post is not retried; the notice is only a courtesy).
    claimDelayNotice: (id: number): boolean =>
      tx(() => Number(prepared("UPDATE items SET delay_notice_at = :at WHERE id = :id AND state = 'received' AND delay_notice_at IS NULL").run({ id, at: now() }).changes) === 1),

    // Clarification post `round` landed: remember it once. The second writer loses, and so does one working from a read taken
    // before another reply arrived (followup_count) or another round was stored.
    setClarified: (a: { id: number; ts: string; round: number; followupCount: number }): boolean =>
      tx(() => Number(prepared(
        `UPDATE items SET clarify_ts = :ts, clarify_rounds = :round, updated_at = :at
         WHERE id = :id AND state = 'needs_info' AND clarify_ts IS NULL AND clarify_rounds = :round - 1 AND followup_count = :followupCount`,
      ).run({ ...a, at: now() }).changes) === 1),

    // Lease (plan section 3): a CAS on lease_until, so a sweeper never works on an item another worker holds.
    claim(a: { id: number; state: State; now: number; until: number }): boolean {
      const res = prepared("UPDATE items SET lease_until = :until WHERE id = :id AND state = :state AND (lease_until IS NULL OR lease_until < :now)").run(a);
      return Number(res.changes) === 1;
    },
    release: (id: number) => void prepared("UPDATE items SET lease_until = NULL WHERE id = :id").run({ id }),
    releaseAllLeases: () => void db.exec("UPDATE items SET lease_until = NULL"),
    // Items a sweeper may look at: live states, due, and not leased.
    listSweepable: (now: number) =>
      prepared(
        `SELECT * FROM items WHERE (state IN ('received','classified','proposal_posting','proposed','approved','issue_creating','issue_created')
         OR (state = 'needs_info' AND clarify_ts IS NULL AND clarify_rounds < ${CLARIFY_CLOSED} AND (thread_ts IS NULL OR thread_ts = message_ts)))
         AND (lease_until IS NULL OR lease_until < :now) AND (next_attempt_at IS NULL OR next_attempt_at <= :now) ORDER BY id`,
      ).all({ now }) as Item[],
    maxMessageTs: (channelId: string) =>
      ((prepared("SELECT MAX(message_ts) AS ts FROM items WHERE channel_id = :channelId").get({ channelId }) as { ts: string | null }).ts) ?? undefined,

    // The operator command's exit from needs_human (plan section 4): one transaction with an audit row. Nothing else leaves
    // needs_human. `confirm_absent` asserts the issue does not exist, so it is refused when a number is stored and allowed once.
    resolve(a: { id: number; action: "adopt" | "confirm_absent" | "drop"; actor: string; reason: string; issueNumber?: number; issueUrl?: string }): ResolveResult {
      const actor = a.actor.trim().slice(0, 80);
      const reason = a.reason.trim().slice(0, 500);
      if (!actor || !reason) return { ok: false, reason: "actor_and_reason_required" };
      if (a.action === "adopt" && !(Number.isInteger(a.issueNumber) && a.issueNumber! > 0 && a.issueUrl)) return { ok: false, reason: "bad_issue_number" };
      return tx(() => {
        const item = getItem(a.id);
        if (!item) return { ok: false as const, reason: "not_found" as const };
        if (item.state !== "needs_human") return { ok: false as const, reason: "not_needs_human" as const };
        let to: State;
        let patch: Patch = {};
        if (a.action === "adopt") {
          to = "issue_created";
          patch = { issue_number: a.issueNumber!, issue_url: a.issueUrl!, attempts: 0, outages: 0, next_attempt_at: null, last_error: null };
        } else if (a.action === "drop") {
          to = "ignored";
        } else {
          if (item.issue_number !== null) return { ok: false as const, reason: "issue_number_stored" as const };
          // Only an item an approver approved may be filed again, and never when we already know a duplicate exists.
          if (item.approved_by === null) return { ok: false as const, reason: "never_approved" as const };
          if (item.last_error === "duplicate_marker") return { ok: false as const, reason: "duplicate_exists" as const };
          const used = prepared("SELECT COUNT(*) AS n FROM audit WHERE item_id = :id AND action = 'confirm_absent'").get({ id: a.id }) as { n: number };
          if (Number(used.n) > 0) return { ok: false as const, reason: "confirm_absent_already_used" as const };
          to = "approved";
          // The operator restarts the item: failure accounting and the 24h clock start again, or it would be parked at once.
          patch = { approved_by: `operator:${actor}`, reconcile_clean: 0, last_reconcile_at: null, next_attempt_at: null, attempts: 0, outages: 0, created_at: now() };
        }
        const cols = PATCHABLE.filter((c) => patch[c] !== undefined);
        const sql = `UPDATE items SET state = :to, updated_at = :at${cols.map((c) => `, ${c} = :${c}`).join("")} WHERE id = :id AND state = 'needs_human'`;
        const params: Record<string, string | number | null> = { to, at: now(), id: a.id };
        for (const c of cols) params[c] = patch[c] as string | number | null;
        if (Number(prepared(sql).run(params).changes) !== 1) return { ok: false as const, reason: "not_needs_human" as const };
        prepared("INSERT INTO audit (item_id, actor, action, reason, from_state, to_state, at) VALUES (:id, :actor, :action, :reason, 'needs_human', :to, :at)").run({ id: a.id, actor, action: a.action, reason, to, at: now() });
        return { ok: true as const };
      });
    },
    audit: (itemId: number) => prepared("SELECT * FROM audit WHERE item_id = :id ORDER BY id").all({ id: itemId }) as AuditRow[],
    listParked: () => prepared("SELECT * FROM items WHERE state = 'needs_human' ORDER BY id").all() as Item[],

    getItem,
    getByMessage,
    getByProposal: (channelId: string, ts: string) => selectByProposal.get({ channelId, ts }) as Item | undefined,
    countItems: () => Number((db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n),
    close: () => db.close(),
  };
}
export type Store = ReturnType<typeof openStore>;
