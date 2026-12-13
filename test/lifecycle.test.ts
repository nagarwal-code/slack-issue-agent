import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireLock } from "../src/lifecycle/lock.js";

const dirs: string[] = [];
const lockPath = () => { const d = mkdtempSync(join(tmpdir(), "lock-")); dirs.push(d); return join(d, "agent.lock"); };
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe("acquireLock (single instance, plan section 9)", () => {
  it("creates the lock holding our pid and removes it on release", () => {
    const p = lockPath();
    const lock = acquireLock(p, { pid: 111, isAlive: () => false });
    expect(readFileSync(p, "utf8").trim()).toBe("111");
    lock.release();
    expect(existsSync(p)).toBe(false);
  });

  it("refuses a second instance while the first is alive, and leaves its lock alone", () => {
    const p = lockPath();
    acquireLock(p, { pid: 111, isAlive: () => true });
    expect(() => acquireLock(p, { pid: 222, isAlive: (pid) => pid === 111 })).toThrow(/already running.*111/);
    expect(readFileSync(p, "utf8").trim()).toBe("111");
  });

  it("replaces a stale lock whose process is dead", () => {
    const p = lockPath();
    writeFileSync(p, "999\n");
    const lock = acquireLock(p, { pid: 222, isAlive: () => false });
    expect(readFileSync(p, "utf8").trim()).toBe("222");
    lock.release();
  });

  it("never leaves a half-written lock: the file appears with its pid already in it", () => {
    const p = lockPath();
    acquireLock(p, { pid: 111, isAlive: () => true });
    // a second starter reading at any moment sees a whole pid, so an empty file is never mistaken for a stale one
    expect(readFileSync(p, "utf8")).toBe("111\n");
    expect(() => acquireLock(p, { pid: 222, isAlive: () => true })).toThrow(/already running/);
    expect(readFileSync(p, "utf8")).toBe("111\n");
  });

  it("a lock naming our own pid is a leftover of a crashed run (containers reuse pid 1), not a second instance", () => {
    const p = lockPath();
    writeFileSync(p, "111\n");
    const lock = acquireLock(p, { pid: 111, isAlive: () => true });
    expect(readFileSync(p, "utf8").trim()).toBe("111");
    lock.release();
    expect(existsSync(p)).toBe(false);
  });

  it("leaves no temp files behind", () => {
    const p = lockPath();
    const lock = acquireLock(p, { pid: 111, isAlive: () => false });
    lock.release();
    expect(readdirSync(dirname(p))).toEqual([]);
  });

  it("replaces an unreadable lock file rather than refusing forever", () => {
    const p = lockPath();
    writeFileSync(p, "not a pid");
    expect(() => acquireLock(p, { pid: 222, isAlive: () => false })).not.toThrow();
  });

  it("release never removes a lock that belongs to someone else now", () => {
    const p = lockPath();
    const lock = acquireLock(p, { pid: 111, isAlive: () => false });
    writeFileSync(p, "333\n");
    lock.release();
    expect(readFileSync(p, "utf8").trim()).toBe("333");
  });
});
