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
  let held = false;
  try {
    for (let attempt = 0; attempt < 3 && !held; attempt++) {
      try {
        linkSync(tmp, path);
        held = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let text: string;
        try {
          text = readFileSync(path, "utf8");
        } catch {
          continue; // the holder released between our link and our read: try the link again
        }
        const holder = Number.parseInt(text, 10);
        // A lock naming our own pid is a leftover of a previous run (containers reuse pid 1), never a second instance.
        // eslint-disable-next-line preserve-caught-error -- the EEXIST from link() is not the cause of "already running"
        if (Number.isInteger(holder) && holder > 0 && holder !== pid && isAlive(holder)) throw new Error(`already running (pid ${holder}); lock file ${path}`);
        // Dead pid or junk: replace it, once. Only if it is still the same file we judged stale (a narrow race remains
        // between this check and the removal; the single-instance guarantee is best effort against two simultaneous starts).
        try {
          if (readFileSync(path, "utf8") === text) rmSync(path, { force: true });
        } catch {
          // gone already
        }
      }
    }
    if (!held) throw new Error(`could not take the lock file ${path}; try again`);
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
