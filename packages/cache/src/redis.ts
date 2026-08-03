import Redis from 'ioredis';
import { cacheKeys } from './keys';

export interface RedisFactoryOptions {
  url: string;
  onError?: (message: string) => void;
  /** Subscriber connections must not fail fast the way command connections do. */
  role?: 'command' | 'subscriber';
}

/**
 * Every Redis connection in this system is created here, with the same posture.
 *
 * enableOfflineQueue: false is the important one. ioredis defaults to queueing commands
 * while disconnected and replaying them on reconnect, which turns a Redis outage into
 * unbounded latency on the redirect path — requests pile up waiting for a cache that is
 * not coming back. Failing the command immediately lets the caller fall through to
 * Postgres, which is the entire fail-open design.
 */
export function createRedis({ url, onError, role = 'command' }: RedisFactoryOptions): Redis {
  const client = new Redis(url, {
    lazyConnect: true,
    enableOfflineQueue: role === 'subscriber',
    maxRetriesPerRequest: role === 'subscriber' ? null : 1,
    connectTimeout: 2_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
  });

  // Without a listener, ioredis' error events are unhandled and take the process down —
  // which would defeat the point of degrading gracefully.
  client.on('error', (error: Error) => {
    onError?.(error.message);
  });

  return client;
}

/**
 * Listens for links changed elsewhere and drops them from this process's L1.
 *
 * L1 is per-process and invisible to everyone else, so deleting the L2 key is not enough:
 * every other instance would keep serving its own copy for up to the L1 TTL. The pub/sub
 * message is what makes invalidation fleet-wide rather than local.
 *
 * Uses a dedicated connection because a subscribed ioredis client cannot issue ordinary
 * commands.
 */
export async function subscribeToInvalidations(
  subscriber: Redis,
  onInvalidate: (code: string) => void,
): Promise<void> {
  await subscriber.subscribe(cacheKeys.invalidationChannel);

  subscriber.on('message', (channel: string, message: string) => {
    if (channel === cacheKeys.invalidationChannel) {
      onInvalidate(message);
    }
  });
}
