'use client';

import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { BreakdownRow, TimeseriesPoint } from '@/lib/api';
import { compact, full } from '@/components/ui';

const AXIS = { stroke: '#8b98a5', fontSize: 11 };

export function ClicksOverTime({
  data,
  granularity,
}: {
  data: TimeseriesPoint[];
  granularity: 'hour' | 'day';
}) {
  return (
    <ResponsiveContainer width="100%" height={240}>
      <AreaChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id="clicks" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#4ea1ff" stopOpacity={0.5} />
            <stop offset="100%" stopColor="#4ea1ff" stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke="#1e2833" vertical={false} />
        <XAxis
          dataKey="bucket"
          tick={AXIS}
          tickLine={false}
          axisLine={{ stroke: '#1e2833' }}
          tickFormatter={(value: string) => formatBucket(value, granularity)}
          minTickGap={24}
        />
        <YAxis
          tick={AXIS}
          tickLine={false}
          axisLine={false}
          width={48}
          tickFormatter={(value: number) => compact(value)}
        />
        <Tooltip
          contentStyle={{
            background: '#121820',
            border: '1px solid #1e2833',
            borderRadius: 6,
            fontSize: 12,
          }}
          labelStyle={{ color: '#8b98a5' }}
          formatter={(value: number) => [full(value), 'clicks']}
        />
        <Area
          type="monotone"
          dataKey="clicks"
          stroke="#4ea1ff"
          strokeWidth={2}
          fill="url(#clicks)"
          // Animation off: the series refetches every few seconds for the live ticker, and
          // re-animating from zero on each poll reads as a glitch rather than an update.
          isAnimationActive={false}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}

function formatBucket(value: string, granularity: 'hour' | 'day'): string {
  if (granularity === 'hour') return value.slice(11, 16);
  return value.slice(5);
}

/** A ranked bar list. For a handful of categories this outreads a pie chart. */
export function Breakdown({ rows }: { rows: BreakdownRow[] }) {
  if (rows.length === 0) {
    return <p className="py-6 text-center text-sm text-[var(--color-muted)]">No data yet.</p>;
  }

  const max = Math.max(...rows.map((row) => row.clicks));

  return (
    <ul className="space-y-1.5">
      {rows.map((row) => (
        <li key={row.value} className="text-sm">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate">{row.value === '' ? '(none)' : row.value}</span>
            <span className="tabular shrink-0 text-xs text-[var(--color-muted)]">
              {full(row.clicks)} · {(row.share * 100).toFixed(1)}%
            </span>
          </div>
          <div className="mt-1 h-1.5 rounded bg-[var(--color-surface)]">
            <div
              className="h-1.5 rounded bg-[var(--color-accent)]"
              style={{ width: `${Math.max(2, (row.clicks / max) * 100)}%` }}
            />
          </div>
        </li>
      ))}
    </ul>
  );
}
