import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { PrismaClient } from '@shortly/db';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor(@Inject(ENV) env: Env) {
    super({ datasourceUrl: env.DATABASE_URL });
  }

  async onModuleInit(): Promise<void> {
    // Boot is not blocked on the database being reachable. A pod that cannot reach
    // Postgres should come up and report itself un-ready, not crash-loop — the readiness
    // probe is the thing that keeps it out of the load balancer.
    try {
      await this.$connect();
      this.logger.log('Connected to Postgres');
    } catch (error) {
      this.logger.error(
        `Postgres unreachable at startup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }

  /** Cheap liveness probe for the readiness check. */
  async ping(): Promise<void> {
    await this.$queryRaw`SELECT 1`;
  }
}
