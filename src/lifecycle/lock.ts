import { linkSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, but not ours to signal
  }
};

// A lock file holding the pid. A second instance would double every post-ack job, so it is refused. The file is written
// whole to a temp name and then hard-linked into place: the link is atomic and fails if the lock exists, so nobody can
// ever read a half-written lock and mistake it for a stale one.
export function acquireLock(path: string, { pid = process.pid, isAlive = alive }: { pid?: number; isAlive?: (pid: number) => boolean } = {}) {
  const tmp = `${path}.${pid}.tmp`;
  writeFileSync(tmp, `${pid}\n`, { mode: 0o600 });
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        linkSync(tmp, path);
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw e;
        const text = readFileSync(path, "utf8");
        const holder = Number.parseInt(text, 10);
        if (Number.isInteger(holder) && holder > 0 && isAlive(holder)) throw new Error(`already running (pid ${holder}); lock file ${path}`);
        // Dead pid or junk: replace it, once. Only if it is still the same file we judged stale (a narrow race remains
        // between this check and the removal; the single-instance guarantee is best effort against two simultaneous starts).
        if (readFileSync(path, "utf8") === text) rmSync(path, { force: true });
      }
    }
  } finally {
    rmSync(tmp, { force: true });
  }
  return {
    release() {
      try {
        if (Number.parseInt(readFileSync(path, "utf8"), 10) === pid) rmSync(path, { force: true });
      } catch {
        // already gone
      }
    },
  };
}
