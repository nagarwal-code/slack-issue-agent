import { TriageOutput } from "./types.js";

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
