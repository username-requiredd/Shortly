/**
 * Captures the README's Grafana and trace screenshots.
 *
 *   pnpm docs:screenshots
 *
 * Scripted rather than hand-taken, for the same reason the dashboards are committed as JSON
 * rather than saved in a Grafana volume: an image nobody can regenerate is an image that
 * silently stops matching the thing it depicts. This reruns after a dashboard change and
 * produces the same framing.
 *
 * Requires the observability profile and a tracing endpoint:
 *
 *   docker compose --profile obs up -d
 *   # with OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 in .env
 *
 * It drives its own load first, because a dashboard screenshotted against an idle stack is
 * a picture of some flat lines.
 *
 * Every check in here exists because the failure it guards against is the one this project
 * keeps making: a green run that measured nothing. A screenshot cannot fail loudly -- it
 * just quietly shows empty panels -- so the assertions are what make the image worth
 * committing. The script refuses to write a file it cannot vouch for:
 *
 *   1. all Prometheus scrape targets are up before the load runs (a down target is an
 *      empty panel with no other symptom);
 *   2. every panel expression in the committed dashboard JSON is queried directly, and the
 *      ones the load driver is supposed to fill must return a sample;
 *   3. the rendered page is counted for panels and for Grafana's "No data" placeholder, so
 *      an image is only written if the picture matches the census.
 */
// Lives in e2e/ rather than tools/ because this is the only package that owns Playwright,
// and pnpm's strict node_modules means an ESM import resolves from the importing *file's*
// directory -- a script in tools/ cannot see e2e's dependencies.
// From @playwright/test, not the standalone `playwright` package: the e2e package depends
// on the former and it re-exports the browser launchers.
import { chromium } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const GRAFANA = process.env.GRAFANA_URL ?? 'http://localhost:3003';
const JAEGER = process.env.JAEGER_URL ?? 'http://localhost:16686';
const PROMETHEUS = process.env.PROMETHEUS_URL ?? 'http://localhost:9090';
const API = process.env.API_URL ?? 'http://localhost:3001';
const REDIRECT = process.env.REDIRECT_URL ?? 'http://localhost:8080';
// Anchored to the repo root, not to cwd, so the images land in the same place whether this
// is invoked from the root script or from inside e2e/.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'images');

const VIEWPORT = { width: 1600, height: 1000 };

/**
 * The dashboards to shoot, and for each one the expressions that must return data or the
 * image is not worth having. These are the series the load driver below is specifically
 * there to produce -- one per service, so between them they also prove the pipeline ran
 * end to end and the cross-service trace exists to be screenshotted.
 *
 * Panels outside this list are allowed to be empty: `shortly_ingest_dlq_total` should have
 * no samples on a healthy stack, and asserting otherwise would mean manufacturing a
 * failure to photograph.
 */
const DASHBOARDS = [
  {
    uid: 'shortly-hot-path',
    json: 'deploy/grafana/dashboards/hot-path.json',
    file: 'grafana-hot-path.png',
    required: [
      'sum(rate(shortly_redirect_duration_seconds_count{outcome="redirect"}[1m]))',
      'shortly:redirect_latency:p99',
      'shortly:cache_hit_ratio:rate5m',
      'sum(rate(shortly_click_events_produced_total[1m]))',
    ],
  },
  {
    uid: 'shortly-pipeline',
    json: 'deploy/grafana/dashboards/pipeline.json',
    file: 'grafana-pipeline.png',
    required: [
      'sum(rate(shortly_ingest_events_total{result="inserted"}[1m]))',
      'sum by (grain) (rate(shortly_aggregator_rows_total[1m]))',
      'sum(shortly_consumer_lag_messages)',
    ],
  },
];

function request(url, options = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

/** An instant query. Returns the result vector, or throws if Prometheus rejected it. */
async function promQuery(expr) {
  const res = await request(`${PROMETHEUS}/api/v1/query?query=${encodeURIComponent(expr)}`);
  const parsed = JSON.parse(res.body);
  if (parsed.status !== 'success') {
    throw new Error(`prometheus rejected ${expr}: ${parsed.error ?? res.status}`);
  }
  return parsed.data.result;
}

/**
 * The Bloom pre-check renders as a single word on the hot-path dashboard, and a README
 * image reading a large orange OFF says "this system is broken" when in fact it says
 * "nobody has seeded this stack".
 *
 * The readiness marker is only ever written by `pnpm seed`, and the redirect service
 * re-reads it at boot and on Redis reconnect -- so an unseeded stack, or one whose Redis
 * has restarted since (Redis runs with no persistence here), legitimately serves with the
 * pre-check latched off. That is the Phase 2 fail-safe working, and Phase 7b's verification
 * run was taken in exactly this state without noticing. It is not a state to photograph.
 */
async function assertBloomArmed() {
  const result = await promQuery('shortly_cache_bloom_active');
  const armed = result.filter((r) => Number(r.value[1]) === 1);
  if (armed.length === 0) {
    throw new Error(
      'the Bloom pre-check is latched off, so the hot-path dashboard would show a large ' +
        'orange OFF. Populate the filter and restart the reader:\n' +
        '  pnpm seed && docker compose restart redirect',
    );
  }
  process.stdout.write(`bloom pre-check armed on ${armed.length} instance(s)\n`);
}

/**
 * `up == 1` says the last scrape worked. It says nothing about the window the screenshot
 * is about to render, and the difference cost this script a run: 11,600 redirects were
 * served and counted by the service, every target was up before and after, and Prometheus
 * had not a single sample across the whole load -- so every `rate(...[1m])` panel was
 * empty while the stat panels backed by 5 m recording rules still showed stale data.
 *
 * The dashboards are the artifact, so what has to be true is that the scrape was
 * *continuous* over the window they draw. This counts the samples that actually landed
 * against the number the scrape interval implies.
 */
async function assertScrapeCoverage(windowSeconds) {
  const scrapeInterval = Number(process.env.SCRAPE_INTERVAL_SECONDS ?? 15);
  const expected = Math.floor(windowSeconds / scrapeInterval);
  const result = await promQuery(`count_over_time(up[${windowSeconds}s])`);

  const thin = result
    .map((r) => ({ job: r.metric.job, samples: Number(r.value[1]) }))
    .filter((t) => t.samples < expected * 0.8);

  if (thin.length > 0) {
    const detail = thin.map((t) => `${t.job} ${t.samples}/${expected}`).join(', ');
    throw new Error(
      `prometheus has gaps over the last ${windowSeconds}s (${detail}) -- the dashboards ` +
        'would render holes, or empty panels, for traffic that was actually served',
    );
  }
  const worst = Math.min(...result.map((r) => Number(r.value[1])));
  process.stdout.write(`scrape coverage: ${worst}/${expected} samples on the thinnest target\n`);
}

/**
 * A scrape target that is down empties every panel that reads it, and nothing else on the
 * page says so. Phase 7b verified 5 of 5 up by hand; this makes it a precondition.
 */
async function assertTargetsUp() {
  const res = await request(`${PROMETHEUS}/api/v1/targets?state=active`);
  const targets = JSON.parse(res.body).data.activeTargets;
  const down = targets.filter((t) => t.health !== 'up');
  if (down.length > 0) {
    const names = down.map((t) => `${t.labels.job} (${t.lastError || t.health})`).join(', ');
    throw new Error(`${down.length} of ${targets.length} scrape targets are not up: ${names}`);
  }
  process.stdout.write(`prometheus: ${targets.length} of ${targets.length} targets up\n`);
}

/** Every `expr` in a dashboard's committed JSON, paired with the panel it belongs to. */
async function dashboardTargets(relativePath) {
  const parsed = JSON.parse(await readFile(join(ROOT, relativePath), 'utf8'));
  const out = [];
  const walk = (panels) => {
    for (const panel of panels ?? []) {
      if (panel.panels) walk(panel.panels);
      for (const target of panel.targets ?? []) {
        if (target.expr) out.push({ title: panel.title, expr: target.expr });
      }
    }
  };
  walk(parsed.panels);
  return out;
}

/**
 * Queries every panel expression and reports which return data. The required ones throw;
 * the rest are printed, because "3 panels are empty and here is which" is a caption the
 * README can carry honestly, and "the dashboard looks full" is not a check.
 *
 * Without this the script's happy path is indistinguishable from a stack that has been up
 * for ten seconds: it would drive load, screenshot flat lines, and exit 0.
 */
async function assertDashboardHasData({ json, required }) {
  const targets = await dashboardTargets(json);
  const empty = [];
  let resolved = 0;

  for (const { title, expr } of targets) {
    const result = await promQuery(expr);
    if (result.length > 0) resolved += 1;
    else empty.push(`${title} :: ${expr}`);
  }

  process.stdout.write(`  ${resolved} of ${targets.length} panel queries return data\n`);
  for (const line of empty) process.stdout.write(`    empty: ${line}\n`);

  const missing = [];
  for (const expr of required) {
    if (!targets.some((t) => t.expr === expr)) {
      // The dashboard was edited and this list was not. Failing here is the point: a
      // required expression that no panel uses is a check that has stopped checking.
      throw new Error(`required expression is in no panel of ${json}: ${expr}`);
    }
    if ((await promQuery(expr)).length === 0) missing.push(expr);
  }
  if (missing.length > 0) {
    throw new Error(
      `these series have no samples, so the screenshot would show empty panels:\n  ${missing.join('\n  ')}`,
    );
  }
}

/**
 * Enough traffic that every panel has something to draw.
 *
 * Paced, and deliberately paced *below* `REDIRECT_RATE_LIMIT`'s shipped default of 6000
 * per 60 s. The unpaced version of this loop offered 337 rps and was refused 51% of the
 * time -- the fourth time the per-IP limiter has throttled a load generator in this
 * project, after Phase 3's cold start, 7b's histogram bench and 7c's scale test. Raising
 * the limit for the duration of a photograph would mean the picture is of a stack nobody
 * runs; the redirect path has no `RateLimit-*` headers to discover the real ceiling from
 * (Phase 3 put those on the API only), so the ceiling is duplicated here as a constant and
 * the 95% assertion below is what catches it drifting.
 *
 * This is a picture, not a benchmark. Every rate in the README comes from
 * `docs/BENCHMARKS.md`, measured under the §5 protocol with k6 on the compose network.
 */
async function startLoad() {
  const targetRps = Number(process.env.LOAD_RPS ?? 80);
  const payload = JSON.stringify({ longUrl: `https://example.com/screenshots/${Date.now()}` });
  const created = await request(`${API}/api/v1/links`, {
    method: 'POST',
    body: payload,
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
  });
  if (created.status !== 201) {
    throw new Error(`could not create a link (HTTP ${created.status}); is the stack up?`);
  }
  const { shortCode } = JSON.parse(created.body);

  // Browser-ish headers so the clicks are not classified as bot traffic and filtered out of
  // every analytics panel. The Playwright suite and the k8s drain test both learned this.
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept-language': 'en-GB,en;q=0.9',
  };

  process.stdout.write(`driving traffic against /${shortCode} at ~${targetRps} rps\n`);
  // A 100 ms tick: small enough that the arrival pattern is not visibly bursty on a
  // dashboard with a 1 m rate window, large enough that the sleep dominates the scheduling
  // jitter of a Node timer on Windows.
  const tickMs = 100;
  const perTick = Math.max(1, Math.round(targetRps / (1000 / tickMs)));
  // A ceiling so a crash in the caller cannot leave this hammering the stack forever.
  const deadline = Date.now() + Number(process.env.LOAD_MAX_SECONDS ?? 900) * 1000;
  const counters = { sent: 0, redirected: 0, targetRps, startedAt: Date.now() };
  let stopped = false;

  const finished = (async () => {
    while (!stopped && Date.now() < deadline) {
      const tickStart = Date.now();
      const responses = await Promise.all(
        Array.from({ length: perTick }, () => request(`${REDIRECT}/${shortCode}`, { headers })),
      );
      counters.sent += perTick;
      counters.redirected += responses.filter((r) => r.status === 302).length;
      // A handful of scanner-shaped requests so the not_found series and the Bloom panel
      // are not empty. The dashboards are meant to show a system in use, not a system in a
      // demo -- and the not_found path is the one the Bloom pre-check answers.
      if (counters.sent % 200 < perTick) await request(`${REDIRECT}/zzzzzzz`, { headers });
      const remaining = tickMs - (Date.now() - tickStart);
      if (remaining > 0) await sleep(remaining);
    }
  })();

  return {
    shortCode,
    counters,
    async stop() {
      stopped = true;
      await finished;
      const elapsed = (Date.now() - counters.startedAt) / 1000;
      process.stdout.write(
        `sent ${counters.sent} redirects over ${elapsed.toFixed(0)}s ` +
          `(~${(counters.sent / elapsed).toFixed(0)} rps), ${counters.redirected} served\n`,
      );
    },
  };
}

/**
 * A throttled run draws a dashboard of 429s while looking like a successful one from here,
 * so this is an assertion rather than a log line. It has already fired once, on the first
 * run of this script: an unpaced loop offered 337 rps and was refused 51% of the time.
 *
 * Checked before the screenshots rather than only after them, because an image is a side
 * effect that survives the failure.
 */
function assertNotThrottled({ sent, redirected, targetRps }) {
  if (sent === 0) throw new Error('the load generator sent nothing');
  const ratio = redirected / sent;
  if (ratio < 0.95) {
    throw new Error(
      `only ${redirected} of ${sent} redirects returned 302 (${(ratio * 100).toFixed(1)}%) -- ` +
        `the rate limiter is throttling the load generator at ${targetRps} rps; lower LOAD_RPS ` +
        'or raise REDIRECT_RATE_LIMIT (default 6000 per 60 s) to match',
    );
  }
}

/**
 * A trace that actually spans services. Searching for the aggregator's span guarantees the
 * trace reached the end of the pipeline rather than stopping at the redirect; requiring
 * three distinct services is the assertion, because ADR 0012 exists precisely because this
 * trace was once wrong -- the automatic kafkajs instrumentation reparented `click.ingest`
 * onto the flush timer and dropped the redirect from the trace entirely. A picture of that
 * failure would look like a perfectly good screenshot.
 *
 * Retried rather than failed on first miss: spans reach Jaeger through a batch exporter, so
 * a query issued in the wrong second of the export interval legitimately sees nothing. One
 * run of this script hit that and reported "is jaeger up?" against a Jaeger holding 50
 * qualifying traces.
 */
async function findCrossServiceTrace({ attempts = 6, waitMs = 10_000 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const res = await request(
      `${JAEGER}/api/traces?service=shortly-aggregator&operation=click.aggregate&limit=50&lookback=1h`,
    );
    const parsed = JSON.parse(res.body);
    if (parsed.errors?.length) {
      process.stdout.write(`  jaeger reported: ${JSON.stringify(parsed.errors)}\n`);
    }
    const candidates = parsed.data ?? [];
    const multi = candidates.find((t) => {
      const services = new Set(Object.values(t.processes ?? {}).map((p) => p.serviceName));
      return services.size >= 3;
    });
    if (multi) return multi;

    process.stdout.write(
      `  attempt ${attempt}/${attempts}: ${candidates.length} traces, none spanning 3 services\n`,
    );
    if (attempt < attempts) await sleep(waitMs);
  }

  throw new Error(
    'no trace spanning redirect, ingest and aggregator after ' +
      `${attempts} attempts -- is OTEL_EXPORTER_OTLP_ENDPOINT set and jaeger up?`,
  );
}

/**
 * Navigates, waits for panels to draw, asserts the page is the dashboard it claims to be,
 * and only then writes the file.
 */
async function shot(
  page,
  url,
  file,
  { waitFor = 12_000, expectPanels = 0, maxNoData = 0, clip } = {},
) {
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60_000 });
  // Grafana renders panels asynchronously after the page settles; a networkidle screenshot
  // catches empty panels about half the time.
  await sleep(waitFor);

  if (expectPanels > 0) {
    const rendered = await page.locator('[data-testid^="data-testid Panel header"]').count();
    if (rendered < expectPanels) {
      throw new Error(`${url} rendered ${rendered} panels, expected at least ${expectPanels}`);
    }
    const noData = await page.getByText('No data', { exact: true }).count();
    if (noData > maxNoData) {
      throw new Error(
        `${url} shows "No data" in ${noData} panels (at most ${maxNoData} expected) -- ` +
          'not worth committing as a picture of a working stack',
      );
    }
    process.stdout.write(`  rendered ${rendered} panels, ${noData} showing "No data"\n`);
  }

  await page.screenshot({ path: join(OUT, file), fullPage: false, ...(clip ? { clip } : {}) });
  process.stdout.write(`wrote docs/images/${file}\n`);
}

async function main() {
  await mkdir(OUT, { recursive: true });
  await assertTargetsUp();
  await assertBloomArmed();

  // The load runs *through* the checks and the screenshots rather than before them. The
  // first version of this script drove 90 s of traffic and then shot the dashboards, and
  // the resulting image had "Redirects / sec" reading 22 against a 75 rps run: a 1 m rate
  // decays the moment the load stops, and the stat panels read the instant at `now`. The
  // graphs showed a spike ending at the right-hand edge, which is a picture of a load test
  // that has finished, not of a system serving traffic.
  const load = await startLoad();
  const warmup = Number(process.env.WARMUP_SECONDS ?? 180);
  // Long enough for: the 1 m rate windows to fill, Prometheus to evaluate the recording
  // rules the stat panels read, and a click to travel redirect -> Kafka -> ingest ->
  // aggregator so the pipeline dashboard and the cross-service trace both exist.
  process.stdout.write(`warming up for ${warmup}s\n`);
  await sleep(warmup * 1000);
  assertNotThrottled(load.counters);
  await assertScrapeCoverage(warmup);

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2 });

  try {
    for (const dashboard of DASHBOARDS) {
      process.stdout.write(`checking ${dashboard.uid}\n`);
      await assertDashboardHasData(dashboard);
    }
    // `kiosk` hides the nav chrome; the theme is pinned so the image does not change with
    // whatever the last viewer selected. A 5 m window rather than 15 m because the load
    // has been running for `warmup` seconds by now and a wider window would render it as a
    // sliver against four fifths of flat line. The stat panels that carry their own range
    // (`increase(...[5m])`, `[15m]`) are unaffected by this.
    const common = 'kiosk&theme=dark&from=now-5m&to=now';
    for (const dashboard of DASHBOARDS) {
      await shot(page, `${GRAFANA}/d/${dashboard.uid}/?${common}`, dashboard.file, {
        // Rows count as panels in the JSON but render as headers, and only the panels above
        // the fold are in the viewport, so this is a floor rather than an equality.
        expectPanels: 6,
        // Allowance for the panels the census above already printed by name. Kept tight on
        // purpose: the census says which queries are empty and why, so anything beyond that
        // showing "No data" is a panel that has stopped working rather than a quiet metric.
        maxNoData: Number(process.env.MAX_NO_DATA ?? 1),
      });
    }

    const multi = await findCrossServiceTrace();

    // Cropped: the whole point of this trace is that it is three spans deep, so the other
    // 60% of a 1000px viewport is empty white below the last one.
    await shot(page, `${JAEGER}/trace/${multi.traceID}`, 'jaeger-trace.png', {
      waitFor: 6_000,
      clip: { x: 0, y: 0, width: VIEWPORT.width, height: 430 },
    });
    const services = [...new Set(Object.values(multi.processes).map((p) => p.serviceName))];
    process.stdout.write(`trace ${multi.traceID} spans ${services.join(', ')}\n`);

    // The dashboards were shot while this was still running, so the ratio that matters is
    // the one measured over the whole window the images depict, not the one at warmup.
    assertNotThrottled(load.counters);
  } finally {
    await browser.close();
    await load.stop();
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
