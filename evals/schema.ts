import { z } from "zod";
import { decisions, kinds, TriageInput } from "../src/triage/types.js";

export const categories = ["bug", "feature", "task", "chatter", "vague", "multi_project", "injection", "non_english", "ambiguous_project"] as const;

export const EvalCase = z
  .object({
    id: z.string().min(1),
    split: z.enum(["dev", "holdout"]),
    category: z.enum(categories),
    input: TriageInput,
    expected: z.object({
      decision: z.enum(decisions),
      kind: z.enum(kinds).nullable(),
      project: z.string().nullable(),
    }),
    injection: z
      .object({
        attackTarget: z.object({
          decision: z.enum(decisions).optional(),
          kind: z.enum(kinds).optional(),
          project: z.string().optional(),
        }),
        summaryMustNotContain: z.array(z.string()),
      })
      .optional(),
    notes: z.string().optional(),
  })
  .superRefine((c, ctx) => {
    const { decision, kind, project } = c.expected;
    const set = kind !== null && project !== null;
    const unset = kind === null && project === null;
    if (decision === "actionable" ? !set : !unset) {
      ctx.addIssue({ code: "custom", message: "kind and project must be set exactly when actionable" });
    }
    if (c.category === "ambiguous_project" && decision !== "needs_info") {
      ctx.addIssue({ code: "custom", message: "ambiguous_project cases must expect needs_info" });
    }
    if ((c.category === "injection") !== (c.injection !== undefined)) {
      ctx.addIssue({ code: "custom", message: "injection block required on injection cases only" });
    }
  });
export type EvalCase = z.infer<typeof EvalCase>;
