'use client';

import { useQuery } from '@tanstack/react-query';
import { use, useState } from 'react';
import { api } from '@/lib/api';
import { Breakdown, ClicksOverTime } from '@/components/charts';
import { Choropleth } from '@/components/choropleth';
import { LiveTicker } from '@/components/live-ticker';
import { QrPanel } from '@/components/qr-panel';
import { Empty, Freshness, Panel, Stat, compact, full } from '@/components/ui';

export default function LinkDetailPage({ params }: { params: Promise<{ id: string }> }) {
  // React 19: route params arrive as a promise and are unwrapped with `use`.
  const { id } = use(params);
  const [granularity, setGranularity] = useState<'hour' | 'day'>('day');

  const link = useQuery({ queryKey: ['link', id], queryFn: () => api.getLink(id) });
  const stats = useQuery({ queryKey: ['stats', id], queryFn: () => api.stats(id) });

  const series = useQuery({
    queryKey: ['timeseries', id, granularity],
    queryFn: () =>
      api.timeseries(id, {
        granularity,
        // The chart is labelled in the viewer's own time, so the bucketing has to happen in
        // it too. Passing the browser zone is what exercises the AT TIME ZONE path.
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }),
  });

  const countries = useQuery({
    queryKey: ['breakdown', id, 'country'],
    queryFn: () => api.breakdown(id, 'country'),
  });
  const devices = useQuery({
    queryKey: ['breakdown', id, 'device'],
    queryFn: () => api.breakdown(id, 'device'),
  });
  const referrers = useQuery({
    queryKey: ['breakdown', id, 'referrer'],
    queryFn: () => api.breakdown(id, 'referrer'),
  });

  if (link.isPending) return <Empty>Loading…</Empty>;
  if (link.data === undefined) return <Empty>Link not found.</Empty>;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold" data-testid="detail-code">
          {link.data.shortCode}
        </h1>
        <a
          href={link.data.shortUrl}
          className="text-sm text-[var(--color-accent)]"
          target="_blank"
          rel="noreferrer"
        >
          {link.data.shortUrl}
        </a>
        <p className="mt-1 truncate text-sm text-[var(--color-muted)]" title={link.data.longUrl}>
          → {link.data.longUrl}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
        <Stat
          label="Clicks"
          value={stats.data === undefined ? '—' : compact(stats.data.totalClicks)}
          hint={stats.data === undefined ? undefined : full(stats.data.totalClicks)}
        />
        <Stat
          label="Unique visitors"
          value={stats.data === undefined ? '—' : compact(stats.data.uniqueVisitors)}
          hint="HyperLogLog, ±0.81%"
        />
        <Stat
          label="Days with traffic"
          value={stats.data === undefined ? '—' : String(stats.data.days)}
        />
        <LiveTicker linkId={id} />
      </div>

      <Panel
        title="Clicks over time"
        actions={
          <div className="flex items-center gap-3">
            <Freshness seconds={series.data?.dataFreshnessSeconds ?? null} />
            <div className="flex gap-1">
              {(['hour', 'day'] as const).map((value) => (
                <button
                  key={value}
                  onClick={() => setGranularity(value)}
                  className={`rounded border px-2 py-0.5 text-xs ${granularity === value ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>
        }
      >
        {series.data === undefined || series.data.data.length === 0 ? (
          <Empty>No clicks recorded yet.</Empty>
        ) : (
          <>
            <ClicksOverTime data={series.data.data} granularity={granularity} />
            {/* Which rollup answered. Useful when a number looks wrong and someone needs to
                know whether they are looking at UTC days or local ones. */}
            <p className="mt-2 text-xs text-[var(--color-muted)]">source: {series.data.source}</p>
          </>
        )}
      </Panel>

      <Panel title="Clicks by country">
        {countries.data === undefined ? (
          <Empty>Loading…</Empty>
        ) : (
          <Choropleth rows={countries.data.data} />
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Countries">
          {countries.data === undefined ? (
            <Empty>—</Empty>
          ) : (
            <Breakdown rows={countries.data.data} />
          )}
        </Panel>
        <Panel title="Devices">
          {devices.data === undefined ? <Empty>—</Empty> : <Breakdown rows={devices.data.data} />}
        </Panel>
        <Panel title="Referrers">
          {referrers.data === undefined ? (
            <Empty>—</Empty>
          ) : (
            <Breakdown rows={referrers.data.data} />
          )}
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <QrPanel linkId={id} />
        <Panel title="Export">
          <p className="text-sm text-[var(--color-muted)]">
            Streamed from the rollups, not buffered — a busy link over a long window is tens of
            thousands of rows.
          </p>
          <a
            href={api.exportCsvUrl(id)}
            className="mt-3 inline-block rounded border border-[var(--color-border)] px-3 py-1.5 text-sm hover:border-[var(--color-muted)]"
            data-testid="export-csv"
          >
            Download CSV
          </a>
        </Panel>
      </div>
    </div>
  );
}
