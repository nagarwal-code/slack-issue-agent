type Log = { error(o: Record<string, unknown>, m?: string): void };

// A single-flight timer: a pass that outlasts the interval is never overlapped, and stop() waits for the one in flight.
export function startSweeper(pass: (stopped: () => boolean) => Promise<void>, intervalMs: number, log: Log) {
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  const timer = setInterval(() => {
    if (inFlight || stopped) return;
    inFlight = pass(() => stopped)
      .catch((e) => log.error({ reason: "sweep_failed", err: String(e) }))
      .finally(() => { inFlight = undefined; });
  }, intervalMs);
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
    },
  };
}
