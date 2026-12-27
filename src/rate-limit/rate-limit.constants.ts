/**
 * The shared ioredis client of the rate-limit Redis (never BullMQ's), for
 * single commands. Never WATCH on it: see RedisTransactionService.
 */
export const RATE_LIMIT_REDIS = 'RATE_LIMIT_REDIS';

/** The pool that lends each transaction a connection of its own. */
export const RATE_LIMIT_REDIS_POOL = 'RATE_LIMIT_REDIS_POOL';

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
 * Connecting, or a command, with no answer within this time fails: an
 * unreachable or slow Redis becomes an error, never a request that hangs.
 */
export const REDIS_CONNECT_TIMEOUT_MS = 300;
export const REDIS_COMMAND_TIMEOUT_MS = 300;

/** Transactions at once, per app instance; the next one waits for a free connection. */
export const REDIS_POOL_SIZE = 10;
export const REDIS_POOL_WAIT_MS = 1_000;

/**
 * A transaction that lost tries again after a random wait of up to 2, 4, 8 …
 * ms. Measured with 100 right sign-ins at once on one address: retrying at
 * once ran out of tries, because the losers kept colliding with each other.
 */
export const REDIS_TRANSACTION_MAX_TRIES = 20;
export const REDIS_TRANSACTION_MAX_WAIT_MS = 200;
