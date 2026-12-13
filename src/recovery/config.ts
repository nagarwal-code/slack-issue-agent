// Timing for recovery, in one place (plan sections 4 and 9). Milliseconds.
export const SETTLE_MS = 2 * 60_000; // an ambiguous create is not listed until this long after it started
export const SPACING_MS = 2 * 60_000; // the two clean listings that allow one more create are at least this far apart
export const MAX_CREATE_ATTEMPTS = 2; // the original create plus one more after clean reconciliation
