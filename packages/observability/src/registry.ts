import { Gauge, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * D2: every metric this project defines is `shortly_*`. The brief's §18 says `snip_*`,
 * which followed from a different project name; the prefix follows the name.
 */
export const METRIC_PREFIX = 'shortly_';

export interface RegistryOptions {
  /** Ends up as a label on every series this process exports. */
  service: string;
  /**
   * Node's own process/runtime metrics. Deliberately *not* prefixed: `process_cpu_seconds_total`
   * and `nodejs_eventloop_lag_seconds` are conventional names that every off-the-shelf
   * dashboard and alert already knows. Renaming them to `shortly_process_*` would make the
   * repo internally consistent and externally illegible, which is the wrong trade.
   */
  defaultMetrics?: boolean;
}

export function createRegistry({ service, defaultMetrics = true }: RegistryOptions): Registry {
  const registry = new Registry();
  registry.setDefaultLabels({ service });

  if (defaultMetrics) {
    // The event loop lag histogram is the single most useful default metric for this
    // project: it is what "the redirect p99 got worse and the database did not" looks like.
    collectDefaultMetrics({ register: registry });
  }

  new Gauge({
    name: `${METRIC_PREFIX}build_info`,
    help: 'Always 1. Carries build and runtime identity as labels.',
    labelNames: ['service', 'node_version', 'commit'],
    registers: [registry],
  }).set(
    {
      service,
      node_version: process.version,
      commit: process.env.GIT_COMMIT ?? 'unknown',
    },
    1,
  );

  return registry;
}
