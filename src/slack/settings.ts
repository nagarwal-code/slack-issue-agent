import { readFileSync } from "node:fs";
import { z } from "zod";

// Slack ids only (never names), so a typo cannot silently widen the allowlist. Public (C) and private (G) channels.
const Settings = z.strictObject({
  channels: z.array(z.string().regex(/^[CG][A-Z0-9]{8,}$/)).min(1),
  approvers: z.array(z.string().regex(/^[UW][A-Z0-9]{8,}$/)).min(1),
});
export type Settings = z.infer<typeof Settings>;

export const parseSettings = (raw: unknown): Settings => Settings.parse(raw);
export const loadSettings = (path: string): Settings => parseSettings(JSON.parse(readFileSync(path, "utf8")));
