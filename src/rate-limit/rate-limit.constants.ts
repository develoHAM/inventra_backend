/** The ioredis client of the rate-limit Redis (never BullMQ's). */
export const RATE_LIMIT_REDIS = 'RATE_LIMIT_REDIS';

/** The limits and the key prefix, built once from the environment. */
export const RATE_LIMIT_SETTINGS = 'RATE_LIMIT_SETTINGS';

// The windows are fixed here; the limits come from the environment. Each
// window starts at a counter's first counted attempt.
export const REQUEST_WINDOW_MS = 60_000;
export const SIGN_IN_ADDRESS_WINDOW_MS = 60_000; // short: neighbours on one Wi-Fi lose a minute at most
export const SIGN_IN_EMAIL_AND_ADDRESS_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SIGN_IN_EMAIL_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PROOF_WINDOW_MS = 15 * 60 * 1000;

/**
 * A command with no answer within this time fails: an unreachable or slow
 * Redis becomes an error at once, never a request that hangs.
 */
export const REDIS_COMMAND_TIMEOUT_MS = 300;
