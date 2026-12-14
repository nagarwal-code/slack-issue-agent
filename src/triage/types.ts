import { z } from "zod";

export const decisions = ["actionable", "ignore", "needs_info"] as const;
export const kinds = ["bug", "feature", "task"] as const;
// What a needs_info report lacks, so the bot can ask for exactly that. Fixed values: the question text is ours, never the model's.
export const missingFields = ["project", "problem", "expected", "steps"] as const;
export type MissingField = (typeof missingFields)[number];

export const TriageInput = z.object({ text: z.string(), threadText: z.string().optional() });
export type TriageInput = z.infer<typeof TriageInput>;

// project is checked against the registry key set by the caller (registry lands in step 4).
export const TriageOutput = z.object({
  decision: z.enum(decisions),
  kind: z.enum(kinds).nullable(),
  project: z.string().nullable(),
  title: z.string().max(120),
  summary: z.string().max(1000),
  // A repeated value is harmless, so it is collapsed rather than failing the triage. Default: triage stored before this field existed.
  missing: z.array(z.enum(missingFields)).max(20).transform((m) => [...new Set(m)]).default([]),
});
export type TriageOutput = z.infer<typeof TriageOutput>;

export type Triager = (input: TriageInput) => Promise<unknown>;
