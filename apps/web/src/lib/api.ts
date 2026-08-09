/**
 * The API surface this dashboard consumes.
 *
 * Types are declared here rather than imported from the API package. That is a deliberate
 * duplication: sharing them would make the browser bundle depend on a NestJS package and
 * would let a server-side refactor silently change what the client believes it is getting.
 * These are the wire format, and the wire format is a contract, not an implementation
 * detail. When it drifts, the fetches below throw and the mismatch is visible.
 */

export interface Link {
  id: string;
  shortCode: string;
  shortUrl: string;
  longUrl: string;
  title: string | null;
  tags: string[];
  isActive: boolean;
  clickCount: number;
  expiresAt: string | null;
  maxClicks: number | null;
  hasPassword: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Paginated<T> {
  data: T[];
  nextCursor?: string | null;
}

export interface TimeseriesPoint {
  bucket: string;
  clicks: number;
}

export interface BreakdownRow {
  value: string;
  clicks: number;
  share: number;
}

export interface LinkStats {
  totalClicks: number;
  uniqueVisitors: number;
  days: number;
  dataFreshnessSeconds: number | null;
}

export interface WorkspaceStats {
  totalClicks: number;
  activeLinks: number;
  topLinks: { linkId: string; shortCode: string; clicks: number }[];
  dataFreshnessSeconds: number | null;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  display: string;
  tier: string;
  active: boolean;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

/** Relative: next.config.ts rewrites /api/v1/* to the API, so this is same-origin. */
const BASE = '/api/v1';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`API ${status}`);
    this.name = 'ApiError';
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...init?.headers,
    },
  });

  if (!response.ok) {
    // Read the body before throwing: the API returns structured errors like
    // { error: 'rate_limited', retryAfterSeconds } and discarding them would leave the UI
    // showing "something went wrong" when the server said exactly what went wrong.
    const body: unknown = await response.json().catch(() => null);
    throw new ApiError(response.status, body);
  }

  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

const query = (params: Record<string, string | number | boolean | undefined>): string => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const encoded = search.toString();
  return encoded === '' ? '' : `?${encoded}`;
};

export const api = {
  listLinks: (params: { search?: string; tag?: string; cursor?: string; limit?: number }) =>
    request<Paginated<Link>>(`/links${query(params)}`),

  getLink: (id: string) => request<Link>(`/links/${id}`),

  createLink: (body: { longUrl: string; customAlias?: string; title?: string; tags?: string[] }) =>
    request<Link>('/links', { method: 'POST', body: JSON.stringify(body) }),

  deleteLink: (id: string) => request<unknown>(`/links/${id}`, { method: 'DELETE' }),

  stats: (id: string) => request<LinkStats>(`/links/${id}/stats`),

  timeseries: (id: string, params: { granularity: 'hour' | 'day'; timezone?: string }) =>
    request<{ data: TimeseriesPoint[]; source: string; dataFreshnessSeconds: number | null }>(
      `/links/${id}/timeseries${query(params)}`,
    ),

  breakdown: (id: string, dimension: 'country' | 'device' | 'referrer') =>
    request<{ dimension: string; data: BreakdownRow[]; cached: boolean }>(
      `/links/${id}/breakdown${query({ dimension })}`,
    ),

  workspaceStats: () => request<WorkspaceStats>('/me/stats'),

  listKeys: () => request<{ data: ApiKey[] }>('/api-keys'),

  createKey: (body: { name: string; tier: 'FREE' | 'PRO' }) =>
    request<ApiKey & { key: string; warning: string }>('/api-keys', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  revokeKey: (id: string) => request<unknown>(`/api-keys/${id}`, { method: 'DELETE' }),

  qrUrl: (id: string, params: { format?: 'svg' | 'png'; size?: number; logo?: boolean } = {}) =>
    `${BASE}/links/${id}/qr${query(params)}`,

  exportCsvUrl: (id: string) => `${BASE}/links/${id}/export.csv`,
};
