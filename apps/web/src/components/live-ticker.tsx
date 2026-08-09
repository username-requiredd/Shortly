'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { full } from '@/components/ui';

const POLL_MS = 3_000;

/**
 * Live click counter.
 *
 * Polling, not SSE, and the reason is the pipeline rather than the transport. Clicks reach
 * the rollups through Kafka and a two-second aggregator flush, so there is no moment at
 * which the server *knows* a new click is visible — it would be polling its own database to
 * decide what to push. An SSE endpoint here would be a poll with extra connection state and
 * a reconnect path to get wrong.
 *
 * Three seconds is chosen to sit just above the aggregator's flush interval: polling faster
 * returns the same number and costs a query.
 */
export function LiveTicker({ linkId }: { linkId: string }) {
  const [delta, setDelta] = useState<number | null>(null);
  const previous = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stats = useQuery({
    queryKey: ['ticker', linkId],
    queryFn: () => api.stats(linkId),
    refetchInterval: POLL_MS,
    staleTime: 0,
  });

  const clicks = stats.data?.totalClicks;

  useEffect(() => {
    if (clicks === undefined) return;

    if (previous.current !== null && clicks > previous.current) {
      setDelta(clicks - previous.current);
      if (timer.current !== null) clearTimeout(timer.current);
      // The flash is a transient, so it clears itself rather than persisting until the next
      // click — otherwise a link that stopped receiving traffic still looks live.
      timer.current = setTimeout(() => setDelta(null), 2_500);
    }

    previous.current = clicks;
  }, [clicks]);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  return (
    <div className="relative rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-4">
      <div className="flex items-center gap-1.5 text-xs uppercase tracking-wide text-[var(--color-muted)]">
        <span
          className={`inline-block h-1.5 w-1.5 rounded-full ${stats.isFetching ? 'bg-[var(--color-positive)]' : 'bg-[var(--color-border)]'}`}
        />
        Live
      </div>
      <div className="tabular mt-1 text-2xl font-semibold" data-testid="live-clicks">
        {clicks === undefined ? '—' : full(clicks)}
      </div>
      {delta !== null && (
        <div
          className="absolute right-3 top-3 text-sm text-[var(--color-positive)]"
          data-testid="live-delta"
        >
          +{full(delta)}
        </div>
      )}
    </div>
  );
}
