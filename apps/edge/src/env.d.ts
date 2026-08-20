export {};

/**
 * The Worker's bindings, declared once.
 *
 * They go in the global `Cloudflare.Env` namespace rather than a plain exported interface
 * because that is the namespace `cloudflare:test` types its `env` against, and it is what
 * `wrangler types` generates. Declaring them anywhere else means the test suite's `env` and
 * the Worker's `env` are two unrelated types that happen to agree — until they do not.
 *
 * Everything here must match `wrangler.toml`, except CLICK_INGEST_TOKEN, which is a secret
 * and deliberately absent from it (see the comment there).
 */
declare global {
  namespace Cloudflare {
    interface Env {
      /** Short code -> EdgeEnvelope, written by `tools/kv-publish.mjs`. */
      LINKS: KVNamespace;

      /** Where anything the edge will not answer is sent. No trailing slash required. */
      ORIGIN_URL: string;

      /** Bearer token for POST /internal/clicks. A Worker secret in a real deployment. */
      CLICK_INGEST_TOKEN: string;

      /** 'false' disables click reporting entirely, for the latency A/B. */
      EDGE_CLICKS_ENABLED?: string;
    }
  }
}
