import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Inject, Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  readonly client: Redis;

  constructor(@Inject(ENV) env: Env) {
    this.client = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      // Fail requests immediately when the connection is down instead of queueing them.
      // Silent queueing turns a Redis outage into unbounded latency on the hot path;
      // this project's stated policy is to fail open to Postgres instead (PLAN.md D-fail-open).
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      retryStrategy: (attempt) => Math.min(attempt * 200, 5_000),
    });

    // ioredis emits 'error' on every failed reconnect. Without a listener those become
    // unhandled events and take the process down — which would defeat the entire
    // fail-open design.
    this.client.on('error', (error: Error) => {
      this.logger.warn(`Redis error: ${error.message}`);
    });
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.client.connect();
      this.logger.log('Connected to Redis');
    } catch (error) {
      this.logger.error(
        `Redis unreachable at startup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    // quit() drains in-flight commands before closing, unlike disconnect() which drops
    // the socket immediately. Phase 4's shutdown drain depends on this being graceful.
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }
}
