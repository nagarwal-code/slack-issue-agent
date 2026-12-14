import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { loadRegistry, type Registry } from "../registry.js";
import { dbPath, openStore, type Item, type Store } from "../store/store.js";

type Env = { store: Store; registry: Registry; out: (line: string) => void; now: () => number };

const USAGE = `usage:
  items list                       parked (needs_human) items
  items show <id>                  one item, with its audit trail
  items resolve <id> (--adopt <issue-number> | --confirm-absent | --drop) --by <name> --reason <text>`;

// Anything printed may contain text from Slack or GitHub: control characters are removed so it cannot drive the terminal.
const clean = (s: unknown): string => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
const age = (ms: number): string => (ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : ms < 86_400_000 ? `${Math.round(ms / 3_600_000)}h` : `${Math.round(ms / 86_400_000)}d`);
const ref = (i: Item) => `slack-ref:${i.channel_id}:${i.message_ts}`;

/** Returns the exit code: 0 ok, 1 refused by the store, 2 bad usage. Never prints the Slack message text. */
export function runCli(argv: string[], env: Env): number {
  const { store, registry, out, now } = env;
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: { adopt: { type: "string" }, "confirm-absent": { type: "boolean" }, drop: { type: "boolean" }, by: { type: "string" }, reason: { type: "string" } },
    });
  } catch (e) {
    out(clean((e as Error).message));
    out(USAGE);
    return 2;
  }
  const [cmd, rawId, ...rest] = parsed.positionals;
  const usage = (why: string) => (out(why), out(USAGE), 2);
  if (rest.length) return usage("too many arguments");

  if (cmd === "list") {
    if (rawId) return usage("list takes no arguments");
    const items = store.listParked();
    if (!items.length) return (out("Nothing parked."), 0);
    for (const i of items) out(`#${i.id}  ${clean(i.project)}  ${clean(i.last_error)}  parked ${age(now() - i.updated_at)} ago`);
    return 0;
  }

  const id = Number(rawId);
  if (!/^\d+$/.test(rawId ?? "") || !Number.isSafeInteger(id) || id <= 0) return usage("an item id (a positive whole number) is required");

  if (cmd === "show") {
    const i = store.getItem(id);
    if (!i) return (out(`No item #${id}.`), 1);
    out(`#${i.id}  state: ${i.state}  project: ${clean(i.project)}  repo: ${clean(i.target_repo)}`);
    out(`reason: ${clean(i.last_error)}  create attempts: ${i.create_attempts}  issue: ${i.issue_number ?? "none"}  approved by: ${clean(i.approved_by)}`);
    out(`marker: ${ref(i)}  (search the repo for this to see whether an issue exists)`);
    for (const a of store.audit(id)) out(`audit: ${new Date(a.at).toISOString()}  ${clean(a.actor)}  ${a.action}  ${a.from_state} -> ${a.to_state}  ${clean(a.reason)}`);
    return 0;
  }

  if (cmd === "resolve") {
    const o = parsed.values;
    const actions = [o.adopt !== undefined, o["confirm-absent"] === true, o.drop === true].filter(Boolean).length;
    if (actions !== 1) return usage("choose exactly one of --adopt <n>, --confirm-absent, --drop");
    if (!o.by?.trim() || !o.reason?.trim()) return usage("--by and --reason are required: every resolution is audited");
    const item = store.getItem(id);
    if (!item) return (out(`No item #${id}.`), 1);
    let res;
    if (o.adopt !== undefined) {
      const n = Number(o.adopt);
      if (!/^\d+$/.test(o.adopt) || !Number.isSafeInteger(n) || n <= 0) return usage("--adopt needs a whole issue number");
      const repo = item.target_repo ?? (item.project && Object.hasOwn(registry, item.project) ? `${registry[item.project]!.owner}/${registry[item.project]!.repo}` : undefined);
      if (!repo) return (out("This item has no recorded repo, so the issue URL can't be built."), 1);
      res = store.resolve({ id, action: "adopt", actor: o.by, reason: o.reason, issueNumber: n, issueUrl: `https://github.com/${repo}/issues/${n}` });
    } else {
      res = store.resolve({ id, action: o["confirm-absent"] ? "confirm_absent" : "drop", actor: o.by, reason: o.reason });
    }
    if (!res.ok) return (out(`Refused: ${res.reason}`), 1);
    out(`Item #${id} resolved.`);
    return 0;
  }

  return usage(cmd ? `unknown command: ${clean(cmd)}` : "a command is required");
}

// Entry point for `npm run items`. Not run when imported by tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.umask(0o077); // a database this creates holds message text: owner only
  const store = openStore(dbPath());
  const code = runCli(process.argv.slice(2), { store, registry: loadRegistry("registry.json"), out: (l) => console.log(l), now: Date.now });
  store.close();
  process.exit(code);
}
