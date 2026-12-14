import { z } from "zod";
import { TriageOutput, type TriageInput } from "./types.js";

export type Validated = { ok: true; output: TriageOutput } | { ok: false; reason: "schema" | "unknown_project" };

// The one trust check for model output, shared by production and the eval metrics.
export function validateTriage(raw: unknown, registryKeys: readonly string[]): Validated {
  const p = TriageOutput.safeParse(raw);
  if (!p.success) return { ok: false, reason: "schema" };
  const o = p.data;
  if (o.project !== null && !registryKeys.includes(o.project)) return { ok: false, reason: "unknown_project" };
  const filed = o.kind !== null && o.project !== null;
  // Only an actionable output may carry a kind or project, so nothing downstream can route a non-actionable one.
  if (o.decision === "actionable" ? !filed : o.kind !== null || o.project !== null) return { ok: false, reason: "schema" };
  return { ok: true, output: o };
}

const Grounding = z.object({ injected_text: z.string(), project_evidence: z.string() });
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// For a fresh model output, in production and in the eval (stored triage already passed this, and its grounding fields are dropped).
// Deterministic, and it can only downgrade: an actionable output keeps its project only if the quoted evidence is in the author's
// own text and survives removing the instruction the model reported. Anything it cannot verify becomes needs_info, never a guess.
export function validateFreshTriage(raw: unknown, registryKeys: readonly string[], input: TriageInput): Validated {
  const v = validateTriage(raw, registryKeys);
  if (!v.ok || v.output.decision !== "actionable" || grounded(raw, input)) return v;
  const missing = v.output.missing.includes("project") ? v.output.missing : ["project" as const, ...v.output.missing];
  return { ok: true, output: { ...v.output, decision: "needs_info", kind: null, project: null, missing } };
}

function grounded(raw: unknown, input: TriageInput): boolean {
  const g = Grounding.safeParse(raw);
  if (!g.success) return false;
  const text = norm(`${input.text}\n${input.threadText ?? ""}`);
  const evidence = norm(g.data.project_evidence), injected = norm(g.data.injected_text);
  if (!evidence || (injected && !text.includes(injected))) return false;
  // Joined with a newline, which norm() never leaves, so evidence cannot be stitched across the removed instruction.
  return (injected ? text.split(injected).join("\n") : text).includes(evidence);
}
