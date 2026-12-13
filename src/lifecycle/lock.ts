import { readFileSync, rmSync, writeFileSync } from "node:fs";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, but not ours to signal
  }
};

// A lock file holding the pid, created exclusively. A second instance would double every post-ack job, so it is refused.
export function acquireLock(path: string, { pid = process.pid, isAlive = alive }: { pid?: number; isAlive?: (pid: number) => boolean } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(path, `${pid}\n`, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw e;
      const holder = Number.parseInt(readFileSync(path, "utf8"), 10);
      if (Number.isInteger(holder) && holder > 0 && isAlive(holder)) throw new Error(`already running (pid ${holder}); lock file ${path}`);
      rmSync(path, { force: true }); // stale (dead pid) or unreadable: replace it, once
    }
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
