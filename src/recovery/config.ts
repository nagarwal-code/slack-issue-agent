// Timing for recovery, in one place (plan sections 4 and 9). Milliseconds.
export const SETTLE_MS = 2 * 60_000; // an ambiguous create is not listed until this long after it started
export const SPACING_MS = 2 * 60_000; // the two clean listings that allow one more create are at least this far apart
export const MAX_CREATE_ATTEMPTS = 2; // the original create plus one more after clean reconciliation

export const SWEEP_INTERVAL_MS = 30_000;
export const STALE_MS = 60_000; // an item untouched this long is no longer being worked by a live handler
export const LEASE_MS = 2 * 60_000; // longer than any HTTP timeout, so a live worker's item is never taken
export const EXPIRY_MS = 7 * 24 * 3_600_000; // a proposal nobody approved
export const MAX_COUNTED_FAILURES = 5;
export const GIVE_UP_MS = 24 * 3_600_000; // wall-clock since `received`: the only outage-driven way to needs_human
export const BACKOFF_BASE_MS = 30_000; // 30s, 1m, 2m, 5m... capped
export const BACKOFF_CAP_MS = 15 * 60_000;
