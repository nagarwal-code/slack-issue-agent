import { afterEach, describe, expect, it, vi } from "vitest";
import { startSweeper } from "../../src/recovery/loop.js";
import { fakeLog } from "../slack/fakes.js";

afterEach(() => vi.useRealTimers());

describe("startSweeper", () => {
  it("never runs two passes at once, even when a pass outlasts the interval", async () => {
    vi.useFakeTimers();
    let running = 0, max = 0, runs = 0;
    let release!: () => void;
    const s = startSweeper(async () => {
      running++; runs++; max = Math.max(max, running);
      await new Promise<void>((r) => (release = r));
      running--;
    }, 1000, fakeLog());
    await vi.advanceTimersByTimeAsync(5000); // five ticks while the first pass is still running
    expect(runs).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(runs).toBe(2);
    expect(max).toBe(1);
    release();
    await s.stop();
  });

  it("a failing pass is logged and the next tick still runs", async () => {
    vi.useFakeTimers();
    const log = fakeLog();
    let runs = 0;
    const s = startSweeper(async () => { if (runs++ === 0) throw new Error("boom"); }, 1000, log);
    await vi.advanceTimersByTimeAsync(2500);
    expect(runs).toBe(2);
    expect(log.lines.some((l) => l.level === "error")).toBe(true);
    await s.stop();
  });

  it("stop waits for a pass in flight and then no more passes start", async () => {
    vi.useFakeTimers();
    let finished = false, runs = 0;
    const s = startSweeper(async () => { runs++; await new Promise((r) => setTimeout(r, 500)); finished = true; }, 1000, fakeLog());
    await vi.advanceTimersByTimeAsync(1100);
    const stopped = s.stop();
    await vi.advanceTimersByTimeAsync(600);
    await stopped;
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(runs).toBe(1);
  });
});
