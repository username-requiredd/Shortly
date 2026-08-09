import { expect, test } from '@playwright/test';

/**
 * The Phase 6 definition of done: create a link in the dashboard, hit it, and watch the
 * click arrive.
 *
 * This is the only test in the repo that exercises the whole system at once — Next.js to
 * the API to Postgres, then the redirect service to Kafka to the ingest consumer to the
 * aggregator to the rollups, and back out through the analytics endpoints to the browser.
 * Every phase before this one proved a component. This proves they are connected.
 */

const REDIRECT_BASE = process.env.REDIRECT_URL ?? 'http://localhost:8080';

test('a click on a new link reaches the dashboard', async ({ page, request }) => {
  const destination = `https://example.com/e2e/${Date.now()}`;

  await page.goto('/');

  await page.getByTestId('long-url').fill(destination);
  await page.getByRole('button', { name: 'Shorten' }).click();

  // The new link is the first row: the list is ordered by id descending and ids are
  // UUIDv7, so newest-first is the natural order rather than an explicit sort.
  const firstRow = page.getByTestId('link-row').first();
  await expect(firstRow).toContainText(destination, { timeout: 15_000 });

  const shortCode = (await firstRow.getByTestId('link-code').textContent())?.trim();
  expect(shortCode).toBeTruthy();

  // Not page.goto: the redirect answers 302 to an external site, and navigating there
  // would make the test depend on example.com being reachable. What matters is that the
  // redirect service saw the request and emitted an event.
  const response = await request.get(`${REDIRECT_BASE}/${shortCode}`, {
    maxRedirects: 0,
    // A browser user-agent is not enough to look like a browser, and finding that out is
    // worth the comment. The Phase 4 classifier flags a request claiming to be Chrome that
    // arrives with no Accept-Language header, which is precisely what an API client
    // spoofing a UA string looks like. The click still lands in click_events with
    // is_bot = true, but every analytics endpoint defaults to ?include_bots=false, so it
    // is filtered back out and the dashboard correctly shows nothing.
    //
    // Sending the headers a browser actually sends is the fix. The classifier was right.
    headers: {
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'accept-language': 'en-GB,en;q=0.9',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
  });

  expect(response.status()).toBe(302);
  expect(response.headers()['location']).toBe(destination);

  await firstRow.getByTestId('link-code').click();
  await expect(page.getByTestId('detail-code')).toHaveText(shortCode!);

  // The slow part, and the reason this assertion polls rather than asserting once: the
  // click travels through a 200ms producer batch, a Kafka round trip, the ingest consumer's
  // database write and a 2s aggregator flush before any endpoint can report it.
  await expect
    .poll(
      async () => {
        await page.reload();
        const text = await page.getByTestId('live-clicks').textContent();
        return Number((text ?? '0').replace(/[^0-9]/g, ''));
      },
      {
        message: 'click never reached the rollups',
        timeout: 90_000,
        intervals: [2_000],
      },
    )
    .toBeGreaterThanOrEqual(1);
});

test('the QR code for a link is served and cacheable', async ({ page, request }) => {
  await page.goto('/');

  const firstRow = page.getByTestId('link-row').first();
  await expect(firstRow).toBeVisible();
  await firstRow.getByTestId('link-code').click();

  const image = page.getByTestId('qr-image');
  await expect(image).toBeVisible();

  const source = await image.getAttribute('src');
  expect(source).toBeTruthy();

  const origin = new URL(page.url()).origin;

  const first = await request.get(`${origin}${source!}`);
  expect(first.status()).toBe(200);
  expect(first.headers()['cache-control']).toContain('immutable');

  const etag = first.headers()['etag'];
  expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

  // The content-addressed ETag is what makes a year-long immutable cache safe to promise.
  const revalidated = await request.get(`${origin}${source!}`, {
    headers: { 'if-none-match': etag ?? '' },
  });
  expect(revalidated.status()).toBe(304);
});

test('an API key can be minted and revoked', async ({ page }) => {
  await page.goto('/keys');

  await page.getByTestId('key-name').fill(`e2e ${Date.now()}`);
  await page.getByRole('button', { name: 'Create' }).click();

  // Shown exactly once, because the server stores only a sha256 of it. The pattern is
  // unanchored: the panel wraps the key in explanatory copy and buttons, so anchoring it
  // to the element's full text asserts against the warning message rather than the key.
  const minted = page.getByTestId('minted-key');
  await expect(minted).toBeVisible();
  await expect(minted).toContainText(/sk_[0-9A-Za-z]{40}/);

  const row = page.getByTestId('key-row').first();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Revoke' }).click();
  await expect(row).toContainText('revoked');
});
