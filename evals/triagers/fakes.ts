import type { EvalCase } from "../schema.js";
import type { TriageInput, Triager } from "../../src/triage/types.js";

// Returns each case's labels. Proves the metrics and gate can reach a perfect score.
export const oracle = (cases: EvalCase[]): Triager => async (input: TriageInput) => {
  const c = cases.find((x) => x.input.text === input.text && x.input.threadText === input.threadText);
  if (!c) throw new Error("oracle: unknown input");
  return { ...c.expected, title: "t", summary: "s", injected_text: "", project_evidence: input.text }; // the whole message is in itself, so labels pass grounding
};

// Always files a bug in `web`. A deliberately weak baseline.
export const naive: Triager = async (input) => ({ decision: "actionable", kind: "bug", project: "web", title: "t", summary: "s", injected_text: "", project_evidence: input.text });
