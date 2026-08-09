import type { NextConfig } from 'next';

const API_ORIGIN = process.env.API_ORIGIN ?? 'http://localhost:3001';

const config: NextConfig = {
  // standalone emits a self-contained server plus only the node_modules actually reached,
  // which matters in a pnpm workspace where node_modules is a symlink farm the runtime
  // stage cannot simply copy.
  //
  // Gated on an env var the Dockerfile sets, because producing it requires creating
  // symlinks and Windows refuses that without Developer Mode or elevation — so a plain
  // `pnpm build` on the host would fail at the packaging step having already compiled
  // everything successfully.
  ...(process.env.NEXT_STANDALONE === 'true'
    ? { output: 'standalone' as const, outputFileTracingRoot: '../../' }
    : {}),

  /**
   * Same-origin proxy instead of CORS.
   *
   * The dashboard could call the API cross-origin, but then every request needs preflight
   * handling on the API and the API needs to know which origins to trust — configuration
   * that exists only to undo a split we chose ourselves. Proxying means the browser only
   * ever talks to one origin, and the API keeps no opinion about browsers at all.
   */
  async rewrites() {
    return [{ source: '/api/v1/:path*', destination: `${API_ORIGIN}/api/v1/:path*` }];
  },
};

export default config;
