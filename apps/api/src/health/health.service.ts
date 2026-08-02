import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import type { DependencyCheck, LivenessReport, ReadinessReport } from './health.types';

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Liveness answers one question: is this process wedged? It must never touch a
   * dependency. A liveness probe that checks Postgres will restart every healthy pod
   * in the fleet the moment the database has a bad minute.
   */
  liveness(): LivenessReport {
    return { status: 'alive', uptimeSeconds: Math.round(process.uptime()) };
  }

  /**
   * Readiness answers a different question: can this process serve traffic right now?
   * That does mean checking dependencies, and a failure here pulls the pod out of the
   * load balancer without killing it.
   */
  async readiness(): Promise<ReadinessReport> {
    const [postgres, redis] = await Promise.all([
      timed(() => this.prisma.ping()),
      timed(() => this.redis.ping()),
    ]);

    const checks = { postgres, redis };
    const allUp = Object.values(checks).every((check) => check.status === 'up');

    return { status: allUp ? 'ready' : 'not_ready', checks };
  }
}

async function timed(probe: () => Promise<unknown>): Promise<DependencyCheck> {
  const startedAt = process.hrtime.bigint();

  try {
    await probe();
    return { status: 'up', latencyMs: elapsedMs(startedAt) };
  } catch (error) {
    return {
      status: 'down',
      latencyMs: elapsedMs(startedAt),
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function elapsedMs(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000;
}
