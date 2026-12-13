import { z } from "zod";

export const decisions = ["actionable", "ignore", "needs_info"] as const;
export const kinds = ["bug", "feature", "task"] as const;

export const TriageInput = z.object({ text: z.string(), threadText: z.string().optional() });
export type TriageInput = z.infer<typeof TriageInput>;

// project is checked against the registry key set by the caller (registry lands in step 4).
export const TriageOutput = z.object({
  decision: z.enum(decisions),
  kind: z.enum(kinds).nullable(),
  project: z.string().nullable(),
  title: z.string().max(120),
  summary: z.string().max(1000),
});
export type TriageOutput = z.infer<typeof TriageOutput>;

export type Triager = (input: TriageInput) => Promise<unknown>;
