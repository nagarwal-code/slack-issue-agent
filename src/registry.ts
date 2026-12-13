import { readFileSync } from "node:fs";
import { z } from "zod";

// GitHub login rules: alphanumeric or single hyphens (no "--"), not at either end, at most 39 chars.
const login = z.string().regex(/^(?!.*--)[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/);
const repoName = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).refine((s) => s !== "." && s !== "..");

const Project = z.strictObject({ owner: login, repo: repoName, assignee: login, description: z.string().min(1).max(300).regex(/^[^\r\n]+$/) });

export type Project = z.infer<typeof Project>;
export type Registry = Record<string, Project>;

const RegistrySchema = z
  .record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/).refine((k) => !(k in Object.prototype), "reserved name"), Project)
  .refine((r) => Object.keys(r).length > 0, "registry is empty")
  .refine((r) => {
    const repos = Object.values(r).map((p) => `${p.owner}/${p.repo}`.toLowerCase());
    return new Set(repos).size === repos.length;
  }, "two projects point at the same repo");

// The only place an assignee, owner or repo comes from. The model returns a key and nothing else.
export const parseRegistry = (raw: unknown): Registry => RegistrySchema.parse(raw);

export const loadRegistry = (path: string): Registry => parseRegistry(JSON.parse(readFileSync(path, "utf8")));

// What the triager sees: key -> description, never owner, repo or assignee.
export const registryDescriptions = (r: Registry): Record<string, string> =>
  Object.fromEntries(Object.entries(r).map(([k, p]) => [k, p.description]));
