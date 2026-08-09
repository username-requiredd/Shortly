'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useMemo, useState } from 'react';
import { ApiError, api, type Link as LinkRow } from '@/lib/api';
import { BulkImport } from '@/components/bulk-import';
import { Button, Empty, Freshness, Input, Panel, Stat, compact, full } from '@/components/ui';

export default function LinksPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState<string | null>(null);
  const [longUrl, setLongUrl] = useState('');
  const [alias, setAlias] = useState('');
  const [error, setError] = useState<string | null>(null);

  const workspace = useQuery({ queryKey: ['workspace'], queryFn: api.workspaceStats });

  const links = useQuery({
    // The query key carries every input, so switching filters is a different cache entry
    // rather than a refetch that flashes the wrong rows first.
    queryKey: ['links', search, tag],
    queryFn: () => api.listLinks({ search: search || undefined, tag: tag ?? undefined, limit: 50 }),
  });

  const create = useMutation({
    mutationFn: api.createLink,
    onSuccess: () => {
      setLongUrl('');
      setAlias('');
      setError(null);
      void queryClient.invalidateQueries({ queryKey: ['links'] });
    },
    onError: (cause: unknown) => {
      setError(describe(cause));
    },
  });

  const remove = useMutation({
    mutationFn: api.deleteLink,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['links'] }),
  });

  // Derived from the current page rather than fetched: there is no tags endpoint, and
  // adding one to populate a filter that only makes sense for visible rows would be a
  // round trip bought for nothing.
  const tags = useMemo(() => {
    const seen = new Set<string>();
    for (const row of links.data?.data ?? []) for (const value of row.tags) seen.add(value);
    return [...seen].sort();
  }, [links.data]);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Stat
          label="Total clicks"
          value={workspace.data === undefined ? '—' : compact(workspace.data.totalClicks)}
          hint={workspace.data === undefined ? undefined : full(workspace.data.totalClicks)}
        />
        <Stat
          label="Active links"
          value={workspace.data === undefined ? '—' : compact(workspace.data.activeLinks)}
        />
        <Stat
          label="Top link"
          value={workspace.data?.topLinks[0]?.shortCode ?? '—'}
          hint={
            workspace.data?.topLinks[0] === undefined
              ? undefined
              : `${full(workspace.data.topLinks[0].clicks)} clicks`
          }
        />
      </div>

      <Panel
        title="New link"
        actions={<Freshness seconds={workspace.data?.dataFreshnessSeconds ?? null} />}
      >
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate({
              longUrl,
              ...(alias.trim() === '' ? {} : { customAlias: alias.trim() }),
            });
          }}
        >
          <Input
            className="min-w-64 flex-1"
            placeholder="https://example.com/somewhere-long"
            value={longUrl}
            onChange={(event) => setLongUrl(event.target.value)}
            required
            data-testid="long-url"
          />
          <Input
            className="w-40"
            placeholder="custom alias"
            value={alias}
            onChange={(event) => setAlias(event.target.value)}
            data-testid="custom-alias"
          />
          <Button type="submit" variant="primary" disabled={create.isPending}>
            {create.isPending ? 'Creating…' : 'Shorten'}
          </Button>
        </form>
        {error !== null && (
          <p className="mt-2 text-sm text-[var(--color-danger)]" data-testid="create-error">
            {error}
          </p>
        )}
      </Panel>

      <BulkImport />

      <Panel
        title={`Links${links.data === undefined ? '' : ` (${links.data.data.length})`}`}
        actions={
          <div className="flex gap-2">
            <Input
              placeholder="Search code, title or URL"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              data-testid="search"
            />
          </div>
        }
      >
        {tags.length > 0 && (
          <div className="mb-3 flex flex-wrap gap-2">
            <button
              onClick={() => setTag(null)}
              className={`rounded-full border px-2 py-0.5 text-xs ${tag === null ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}
            >
              all
            </button>
            {tags.map((value) => (
              <button
                key={value}
                onClick={() => setTag(value === tag ? null : value)}
                className={`rounded-full border px-2 py-0.5 text-xs ${tag === value ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}
              >
                {value}
              </button>
            ))}
          </div>
        )}

        {links.isPending ? (
          <Empty>Loading…</Empty>
        ) : links.data === undefined || links.data.data.length === 0 ? (
          <Empty>No links yet.</Empty>
        ) : (
          <ul className="divide-y divide-[var(--color-border)]">
            {links.data.data.map((row) => (
              <LinkListItem key={row.id} row={row} onDelete={() => remove.mutate(row.id)} />
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

function LinkListItem({ row, onDelete }: { row: LinkRow; onDelete: () => void }) {
  return (
    <li className="flex items-center gap-4 py-3" data-testid="link-row">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Link
            href={`/links/${row.id}`}
            className="font-medium text-[var(--color-accent)]"
            data-testid="link-code"
          >
            {row.shortCode}
          </Link>
          {!row.isActive && (
            <span className="rounded bg-[#f851491a] px-1.5 py-0.5 text-xs text-[var(--color-danger)]">
              inactive
            </span>
          )}
          {row.hasPassword && (
            <span className="text-xs text-[var(--color-muted)]" title="Password protected">
              locked
            </span>
          )}
          {row.tags.map((value) => (
            <span
              key={value}
              className="rounded-full border border-[var(--color-border)] px-2 py-0.5 text-xs text-[var(--color-muted)]"
            >
              {value}
            </span>
          ))}
        </div>
        <div className="truncate text-sm text-[var(--color-muted)]" title={row.longUrl}>
          {row.longUrl}
        </div>
      </div>
      <div className="tabular text-right text-sm">
        <div>{full(row.clickCount)}</div>
        <div className="text-xs text-[var(--color-muted)]">clicks</div>
      </div>
      <Button variant="danger" onClick={onDelete}>
        Delete
      </Button>
    </li>
  );
}

function describe(cause: unknown): string {
  if (cause instanceof ApiError) {
    const body = cause.body as { error?: string; message?: unknown; retryAfterSeconds?: number };

    if (body?.error === 'rate_limited') {
      return `Rate limited. Try again in ${body.retryAfterSeconds ?? 0}s.`;
    }
    // Zod issues come back as an array under `message`; showing the raw JSON is more use
    // than "Bad Request".
    if (body?.message !== undefined) return JSON.stringify(body.message);
    if (body?.error !== undefined) return body.error;
  }

  return cause instanceof Error ? cause.message : 'Request failed';
}
