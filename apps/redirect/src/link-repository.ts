import { Pool } from 'pg';

export interface ResolvedLink {
  id: string;
  longUrl: string;
  isActive: boolean;
}

/**
 * Raw SQL, and a single query.
 *
 * There is no Prisma client anywhere in this service. Prisma's query builder is a fine
 * tool for the control plane, but on this path the cost that matters is per-request
 * overhead, and the query is a primary-key-shaped lookup that never changes shape. What
 * is wanted here is exactly one index probe and nothing else between the socket and the
 * answer.
 *
 * SELECT list note: only the columns the response actually needs. Phase 7 adds a
 * covering index so this becomes an index-only scan, which only works if the select
 * list stays this narrow.
 */
const RESOLVE_SQL = `
  SELECT id, long_url, is_active
  FROM links
  WHERE short_code = $1
    AND deleted_at IS NULL
  LIMIT 1
`;

export class LinkRepository {
  constructor(private readonly pool: Pool) {}

  async resolve(shortCode: string): Promise<ResolvedLink | null> {
    const result = await this.pool.query<{ id: string; long_url: string; is_active: boolean }>(
      RESOLVE_SQL,
      [shortCode],
    );

    const row = result.rows[0];

    if (row === undefined) {
      return null;
    }

    return { id: row.id, longUrl: row.long_url, isActive: row.is_active };
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export function createPool(databaseUrl: string, max: number): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max,
    // A redirect that has been waiting two seconds for a connection is already a failed
    // redirect. Fail fast and let the error surface rather than queueing indefinitely.
    connectionTimeoutMillis: 2_000,
    idleTimeoutMillis: 30_000,
  });
}
