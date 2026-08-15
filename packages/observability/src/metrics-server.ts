import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Registry } from 'prom-client';

/**
 * Serves `/metrics` from a plain `node:http` server.
 *
 * The ingest and aggregator services already run a bare http server for health and their
 * stats JSON, and neither has a request path worth a framework. This returns true when it
 * handled the request so the existing handler can keep its shape:
 *
 *     if (await serveMetrics(registry, request, response)) return;
 */
export async function serveMetrics(
  registry: Registry,
  request: IncomingMessage,
  response: ServerResponse,
  /**
   * Runs immediately before the exposition is rendered. This is where counters owned by
   * something other than prom-client get bridged in.
   *
   * It is a parameter rather than a per-metric `collect()` hook because prom-client calls
   * those in registration order, so a hook hanging off one metric that updates another can
   * publish a value from the previous scrape. That is the kind of bug that shows up as a
   * dashboard being one scrape interval stale and is never traced back.
   */
  beforeCollect?: () => void,
): Promise<boolean> {
  if (request.url !== '/metrics') return false;

  try {
    beforeCollect?.();
    const body = await registry.metrics();
    response.writeHead(200, { 'content-type': registry.contentType });
    response.end(body);
  } catch (error) {
    // A scrape that 500s is visibly broken in Prometheus's `up` metric. A scrape that
    // returns a partial exposition is silently wrong, which is worse.
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end(error instanceof Error ? error.message : String(error));
  }

  return true;
}
