import { cloudflareTest } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

/**
 * Every test in this package runs inside workerd — the same runtime Cloudflare executes
 * Workers on — rather than in Node with the Workers API stubbed out.
 *
 * That is the whole reason this package uses vitest while the rest of the repo uses jest.
 * A Node-hosted mock of `KVNamespace` would let this suite pass while the deployed Worker
 * failed on any of the things Node and workerd genuinely disagree about: which globals
 * exist, that `Response` bodies are streams, that a proxied response's headers are
 * immutable, and that anything not awaited or handed to `waitUntil` is killed the moment
 * the response returns. Those are exactly the mistakes worth catching.
 *
 * Note for anyone following Cloudflare's older docs: as of pool 0.22 this is a Vite plugin.
 * The `defineWorkersConfig` helper and the `test.poolOptions.workers` block every tutorial
 * still shows were removed in the vitest 4 migration, and the package ships a codemod for
 * exactly that change.
 */
export default defineConfig({
  plugins: [
    cloudflareTest({
      // Real bindings from the real config, so the tests exercise the same KV namespace
      // declaration `wrangler dev` and a deployment would use.
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: {
          // wrangler.toml deliberately carries no token — see the comment there. The suite
          // supplies its own, which also means these tests cannot start passing because a
          // real secret leaked into the committed config.
          CLICK_INGEST_TOKEN: 'test-click-ingest-token-at-least-32-chars',
          ORIGIN_URL: 'http://origin.test',
        },
      },
    }),
  ],
  test: {
    include: ['src/**/*.spec.ts'],
  },
});
