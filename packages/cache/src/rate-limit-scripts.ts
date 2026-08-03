/**
 * Rate-limiting Lua scripts.
 *
 * Both are single scripts on purpose. A read-modify-write done from the application —
 * GET the count, decide, SET it back — has a race between the GET and the SET, and under
 * concurrency that race is exactly when the limiter matters. Redis executes a script
 * atomically, so the decision and the state update cannot interleave.
 *
 * Both read the clock with redis.call('TIME') rather than taking a timestamp from the
 * caller. With several app instances sharing one limiter, client clock skew would let a
 * request be counted into the wrong window depending on which pod handled it. The server
 * clock is the only one all of them agree on.
 *
 * Each uses exactly one key, so both are Redis Cluster safe.
 */

/**
 * Token bucket.
 *
 * State is a hash of { tokens, ts }. Tokens refill continuously at `refillPerSecond`,
 * capped at `capacity`. A request costs `cost` tokens and is refused when there are not
 * enough.
 *
 * Returns: { allowed, remaining, retryAfterSeconds, resetSeconds }
 */
export const TOKEN_BUCKET_SCRIPT = `
local key       = KEYS[1]
local capacity  = tonumber(ARGV[1])
local refill    = tonumber(ARGV[2])
local cost      = tonumber(ARGV[3])

local time = redis.call('TIME')
local now  = tonumber(time[1]) + (tonumber(time[2]) / 1000000)

local state  = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts     = tonumber(state[2])

if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

-- Continuous refill. max(0, ...) guards against a backwards clock step.
local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsed * refill))

local allowed = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
end

redis.call('HSET', key, 'tokens', tokens, 'ts', now)

-- Expire once the bucket would have refilled completely: at that point its state is
-- indistinguishable from a fresh one, so keeping it wastes memory.
local ttl = math.ceil(capacity / refill) + 1
redis.call('EXPIRE', key, ttl)

local retry_after = 0
if allowed == 0 then
  retry_after = math.ceil((cost - tokens) / refill)
end

local reset = math.ceil((capacity - tokens) / refill)

return { allowed, math.floor(tokens), retry_after, reset }
`;

/**
 * Sliding window counter.
 *
 * Keeps the count for the current fixed window and the previous one in a single hash,
 * and estimates the rate over the trailing window by weighting the previous count by how
 * much of it still overlaps:
 *
 *   estimate = previous * (1 - elapsed_in_current / window) + current
 *
 * This is an approximation. It assumes requests were spread evenly through the previous
 * window, so a burst clustered at its end is under-counted. In exchange it costs two
 * integers per key instead of one entry per request, which is what a precise sorted-set
 * implementation would need.
 *
 * Returns: { allowed, remaining, retryAfterSeconds, resetSeconds }
 */
export const SLIDING_WINDOW_SCRIPT = `
local key    = KEYS[1]
local window = tonumber(ARGV[1])
local limit  = tonumber(ARGV[2])
local cost   = tonumber(ARGV[3])

local time = redis.call('TIME')
local now  = tonumber(time[1]) + (tonumber(time[2]) / 1000000)

local index   = math.floor(now / window)
local elapsed = now - (index * window)

local state    = redis.call('HMGET', key, 'index', 'current', 'previous')
local stored   = tonumber(state[1])
local current  = tonumber(state[2]) or 0
local previous = tonumber(state[3]) or 0

if stored == nil then
  current = 0
  previous = 0
elseif index == stored + 1 then
  previous = current
  current = 0
elseif index > stored then
  -- More than one window has passed; both are stale.
  previous = 0
  current = 0
end

local weight   = 1 - (elapsed / window)
local estimate = (previous * weight) + current

local allowed = 0
if estimate + cost <= limit then
  allowed = 1
  current = current + cost
end

redis.call('HSET', key, 'index', index, 'current', current, 'previous', previous)
redis.call('EXPIRE', key, math.ceil(window * 2) + 1)

local remaining = math.max(0, math.floor(limit - ((previous * weight) + current)))
local reset = math.ceil(window - elapsed)

local retry_after = 0
if allowed == 0 then
  retry_after = reset
end

return { allowed, remaining, retry_after, reset }
`;
