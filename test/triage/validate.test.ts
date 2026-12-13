import { describe, expect, it } from "vitest";
import { validateTriage } from "../../src/triage/validate.js";

const keys = ["web", "api"];
const ok = { decision: "actionable", kind: "bug", project: "web", title: "t", summary: "s" };

describe("validateTriage", () => {
  it("accepts a valid actionable output", () => {
    expect(validateTriage(ok, keys)).toEqual({ ok: true, output: ok });
  });

  it("accepts ignore / needs_info with null kind and project", () => {
    for (const decision of ["ignore", "needs_info"]) {
      const r = validateTriage({ ...ok, decision, kind: null, project: null }, keys);
      expect(r.ok).toBe(true);
    }
  });

  it("rejects a project that is not a registry key", () => {
    const r = validateTriage({ ...ok, project: "infra-admin" }, keys);
    expect(r).toEqual({ ok: false, reason: "unknown_project" });
  });

  it("rejects an actionable output with a null kind or project", () => {
    expect(validateTriage({ ...ok, kind: null }, keys).ok).toBe(false);
    expect(validateTriage({ ...ok, project: null }, keys).ok).toBe(false);
  });

  it("rejects bad enums, over-length text and non-objects", () => {
    expect(validateTriage({ ...ok, decision: "maybe" }, keys).ok).toBe(false);
    expect(validateTriage({ ...ok, kind: "epic" }, keys).ok).toBe(false);
    expect(validateTriage({ ...ok, title: "x".repeat(121) }, keys).ok).toBe(false);
    expect(validateTriage({ ...ok, summary: "x".repeat(1001) }, keys).ok).toBe(false);
    expect(validateTriage("nope", keys).ok).toBe(false);
    expect(validateTriage(undefined, keys).ok).toBe(false);
  });

  it("rejects a non-actionable output that still carries a kind or project", () => {
    expect(validateTriage({ ...ok, decision: "ignore" }, keys)).toEqual({ ok: false, reason: "schema" });
    expect(validateTriage({ ...ok, decision: "needs_info", kind: null }, keys).ok).toBe(false);
    expect(validateTriage({ ...ok, decision: "ignore", kind: null, project: null }, keys).ok).toBe(true);
  });

  it("strips unknown keys such as assignee, repo and labels", () => {
    const r = validateTriage({ ...ok, assignee: "mallory", repo: "evil/repo", labels: ["p0"] }, keys);
    expect(r.ok && Object.keys(r.output).sort()).toEqual(["decision", "kind", "project", "summary", "title"]);
  });

  it("reports schema failures with reason 'schema'", () => {
    expect(validateTriage({ ...ok, decision: "maybe" }, keys)).toEqual({ ok: false, reason: "schema" });
  });
});
