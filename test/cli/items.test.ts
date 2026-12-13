import { describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/items.js";
import { loadRegistry } from "../../src/registry.js";
import { openStore, type Store } from "../../src/store/store.js";
import { msg, tempDbPath } from "../store/helpers.js";

const registry = loadRegistry("registry.json");

function parked(store: Store, o: { text?: string; extra?: Record<string, unknown> } = {}) {
  const r = store.ingest(msg({ text: o.text ?? "secret customer message" }));
  if (r.kind !== "new") throw new Error("expected new");
  const id = r.item.id;
  store.transition({ id, from: "received", to: "classified", patch: { project: "web", kind: "bug" } });
  store.transition({ id, from: "classified", to: "proposal_posting" });
  store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "p" } });
  store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1", target_repo: "saksham-ancilar/shopsy-web" } });
  store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 1, creator_login: "bot", create_attempts: 1 } });
  store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "duplicate_marker", ...o.extra } });
  return id;
}

function cli(store: Store, args: string[]) {
  const lines: string[] = [];
  const code = runCli(args, { store, registry, out: (l) => lines.push(l), now: () => 10_000_000 });
  return { code, text: lines.join("\n") };
}

describe("items list / show", () => {
  it("lists only parked items, with id, reason and age, and no message text", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    store.ingest(msg({ eventId: "E2", messageTs: "1700000009.000100" })); // not parked
    const r = cli(store, ["list"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain(`#${id}`);
    expect(r.text).toContain("duplicate_marker");
    expect(r.text).not.toContain("secret customer message");
    expect(r.text.split("\n").filter((l) => l.startsWith("#"))).toHaveLength(1);
  });

  it("says so when nothing is parked", () => {
    expect(cli(openStore(tempDbPath()), ["list"]).text).toMatch(/nothing parked/i);
  });

  it("show prints the state, repo, marker and audit trail, still without the message text", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    const r = cli(store, ["show", String(id)]);
    expect(r.text).toContain("needs_human");
    expect(r.text).toContain("saksham-ancilar/shopsy-web");
    expect(r.text).toContain("slack-ref:C0000001A:1700000000.000100");
    expect(r.text).not.toContain("secret customer message");
  });

  it("strips terminal control characters from anything it prints", () => {
    const store = openStore(tempDbPath());
    const id = parked(store, { extra: { last_error: "bad\u001b[31mred\u0007" } });
    expect(cli(store, ["show", String(id)]).text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });
});

describe("items resolve", () => {
  it("--adopt <n> builds the issue URL from the recorded repo, and audits it", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    const r = cli(store, ["resolve", String(id), "--adopt", "42", "--by", "nimisha", "--reason", "found it"]);
    expect(r.code).toBe(0);
    expect(store.getItem(id)).toMatchObject({ state: "issue_created", issue_number: 42, issue_url: "https://github.com/saksham-ancilar/shopsy-web/issues/42" });
    expect(store.audit(id)).toHaveLength(1);
  });

  it("--confirm-absent and --drop work, and exactly one action is required", () => {
    const store = openStore(tempDbPath());
    const a = parked(store, { extra: { last_error: "reconcile_incomplete" } });
    expect(cli(store, ["resolve", String(a), "--confirm-absent", "--by", "n", "--reason", "r"]).code).toBe(0);
    expect(store.getItem(a)?.state).toBe("approved");
    const b = (() => { const r = store.ingest(msg({ eventId: "E9", messageTs: "1700000009.000100" })); return r.kind === "new" ? parked2(store, r.item.id) : 0; })();
    expect(cli(store, ["resolve", String(b), "--drop", "--by", "n", "--reason", "r"]).code).toBe(0);
    expect(store.getItem(b)?.state).toBe("ignored");
    for (const args of [["resolve", String(b)], ["resolve", String(b), "--drop", "--confirm-absent", "--by", "n", "--reason", "r"]]) {
      expect(cli(store, args).code).toBe(2);
    }
  });

  it("refuses without --by and --reason, with a non-zero exit and nothing changed", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(cli(store, ["resolve", String(id), "--drop"]).code).toBe(2);
    expect(cli(store, ["resolve", String(id), "--drop", "--by", "me"]).code).toBe(2);
    expect(store.getItem(id)?.state).toBe("needs_human");
    expect(store.audit(id)).toHaveLength(0);
  });

  it("refuses --confirm-absent when a duplicate is known, and says why", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    const r = cli(store, ["resolve", String(id), "--confirm-absent", "--by", "n", "--reason", "r"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("duplicate_exists");
  });

  it("explains a refusal and exits 1", () => {
    const store = openStore(tempDbPath());
    const id = parked(store, { extra: { issue_number: 5, issue_url: "https://github.com/o/r/issues/5" } });
    const r = cli(store, ["resolve", String(id), "--confirm-absent", "--by", "n", "--reason", "r"]);
    expect(r.code).toBe(1);
    expect(r.text).toContain("issue_number_stored");
  });

  it.each([["abc"], ["0"], ["-3"], ["1.5"], ["0x10"], ["1e2"], [" 7"]])("rejects a bad item id %s", (bad) => {
    const store = openStore(tempDbPath());
    expect(cli(store, ["resolve", bad, "--drop", "--by", "n", "--reason", "r"]).code).toBe(2);
  });

  it("rejects --adopt that is not a whole positive number, and unknown commands and flags", () => {
    const store = openStore(tempDbPath());
    const id = parked(store);
    expect(cli(store, ["resolve", String(id), "--adopt", "x", "--by", "n", "--reason", "r"]).code).toBe(2);
    expect(cli(store, ["bogus"]).code).toBe(2);
    expect(cli(store, ["list", "--nope"]).code).toBe(2);
    expect(store.getItem(id)?.state).toBe("needs_human");
  });
});

// helper: park an already-ingested item
function parked2(store: Store, id: number) {
  store.transition({ id, from: "received", to: "classified", patch: { project: "web", kind: "bug" } });
  store.transition({ id, from: "classified", to: "proposal_posting" });
  store.transition({ id, from: "proposal_posting", to: "proposed", patch: { proposal_ts: "p2" } });
  store.transition({ id, from: "proposed", to: "approved", patch: { approved_by: "U1", target_repo: "saksham-ancilar/shopsy-web" } });
  store.transition({ id, from: "approved", to: "issue_creating", patch: { creating_started_at: 1, creator_login: "bot", create_attempts: 1 } });
  store.transition({ id, from: "issue_creating", to: "needs_human", patch: { last_error: "x" } });
  return id;
}
