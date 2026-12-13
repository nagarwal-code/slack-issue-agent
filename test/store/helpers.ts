import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";

// A throwaway DB file per test, so two connections can open the same database.
export function tempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "store-test-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "test.db");
}
const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

export const msg = (over: Partial<{ eventId: string; channelId: string; messageTs: string; threadTs: string; author: string; text: string }> = {}) => ({
  eventId: "Ev1",
  teamId: "T1",
  type: "message",
  channelId: "C0000001A",
  messageTs: "1700000000.000100",
  author: "U0000001A",
  text: "login is broken",
  ...over,
});
