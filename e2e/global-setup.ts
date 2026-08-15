import { request } from '@playwright/test';

/**
 * Refuses to start the suite until the click pipeline is actually delivering.
 *
 * This exists because of three failures in Phase 7b and 7c that were all the same failure.
 * The lifecycle spec polls for ninety seconds waiting for a click to reach the rollups, and
 * it timed out three times against a system with nothing wrong with it: once while the
 * aggregator was draining an 88,000-event backlog a benchmark had just produced, and twice
 * because the suite was started seconds after an aggregator restart, which costs a
 * consumer-group rebalance plus a nineteen-second `refresh_workspace_windows()` pass before
 * the first flush can happen.
 *
 * Each time the diagnosis was "not a code fault, re-run it". A test that fails for
 * infrastructure reasons and reports it as a product assertion is worse than a slow test:
 * it teaches people that a red suite might be fine.
 *
 * So the wait happens once, here, and says what it is waiting for. A genuinely broken
 * pipeline still fails the run -- just with a message about the pipeline rather than a
 * ninety-second timeout on `live-clicks`.
 */

const WEB_URL = process.env.WEB_URL ?? 'http://localhost:3002';
const REDIRECT_URL = process.env.REDIRECT_URL ?? 'http://localhost:8080';

/** Long enough for a cold consumer group, short enough to be a wait rather than a hang. */
const READY_TIMEOUT_MS = Number(process.env.E2E_READY_TIMEOUT_MS ?? 240_000);
const POLL_MS = 3_000;

/**
 * A browser user-agent is not enough to look like a browser. The Phase 4 classifier flags a
 * request claiming to be Chrome that arrives with no Accept-Language, which is what an API
 * client spoofing a UA string looks like -- and every analytics endpoint defaults to
 * excluding bots, so the probe click would be written, filtered, and never seen.
 *
 * Both the Playwright suite (Phase 6) and the Kubernetes drain test (Phase 7c) learned this
 * the same way.
 */
const BROWSERISH = {
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept-language': 'en-GB,en;q=0.9',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

async function globalSetup(): Promise<void> {
  const api = await request.newContext({ baseURL: WEB_URL, timeout: 30_000 });
  const startedAt = Date.now();
  const deadline = startedAt + READY_TIMEOUT_MS;

  const elapsed = (): string => `${Math.round((Date.now() - startedAt) / 1000)}s`;

  // 1. The three HTTP surfaces answer at all.
  process.stdout.write('e2e: waiting for the stack to answer\n');
  for (;;) {
    try {
      const [web, health] = await Promise.all([
        api.get('/'),
        api.get(`${REDIRECT_URL}/health/ready`),
      ]);
      if (web.ok() && health.ok()) break;
    } catch {
      // Connection refused while a container is still starting.
    }
    if (Date.now() > deadline) {
      throw new Error(
        `e2e: the stack did not answer within ${elapsed()}. ` +
          `Is \`docker compose up -d\` finished? WEB_URL=${WEB_URL} REDIRECT_URL=${REDIRECT_URL}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  // 2. A probe click makes it all the way to the rollups.
  //
  // Deliberately end to end rather than a health check on each component. Every component
  // can be individually healthy while the group is mid-rebalance, which is exactly the
  // state that produced the three failures this gate exists for.
  process.stdout.write('e2e: waiting for a probe click to reach the rollups\n');

  const created = await api.post('/api/v1/links', {
    data: { longUrl: `https://example.com/e2e-readiness/${Date.now()}` },
  });
  if (!created.ok()) {
    throw new Error(
      `e2e: could not create the probe link (HTTP ${created.status()}). ` +
        'A 429 here means the per-IP create limit is still holding from a previous run.',
    );
  }
  const link = (await created.json()) as { id: string; shortCode: string };

  const hit = await api.get(`${REDIRECT_URL}/${link.shortCode}`, {
    headers: BROWSERISH,
    maxRedirects: 0,
  });
  if (hit.status() !== 302) {
    throw new Error(`e2e: the probe redirect returned ${hit.status()}, expected 302`);
  }

  for (;;) {
    const stats = await api.get(`/api/v1/links/${link.id}/stats`);
    if (stats.ok()) {
      const body = (await stats.json()) as { totalClicks?: number };
      if ((body.totalClicks ?? 0) >= 1) {
        process.stdout.write(`e2e: pipeline delivering after ${elapsed()}\n`);
        break;
      }
    }

    if (Date.now() > deadline) {
      throw new Error(
        `e2e: a probe click did not reach the rollups within ${elapsed()}.\n` +
          '  The suite would fail on the lifecycle spec for infrastructure reasons.\n' +
          '  Check consumer lag (shortly_consumer_lag_messages) and the aggregator:\n' +
          '    docker compose logs --tail=50 aggregator\n' +
          '  A recent benchmark can leave tens of thousands of events queued.',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }

  await api.dispose();
}

export default globalSetup;
