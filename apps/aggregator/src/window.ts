import type { EnrichedClickEvent } from '@shortly/events';

export interface RollupCell {
  linkId: string;
  /** Start of the hour, as an ISO timestamp. */
  bucketHour: string;
  countryCode: string;
  deviceType: string;
  referrerHost: string;
  isBot: boolean;
  count: number;
}

export interface WindowContents {
  cells: RollupCell[];
  /** link_id -> clicks, for the denormalised counter on links. Excludes bots. */
  linkCounts: Map<string, number>;
  /** Redis HLL key -> the distinct ip_hashes seen for it in this window. */
  uniques: Map<string, Set<string>>;
  events: number;
}

/**
 * The dimension tuple, flattened into a map key.
 *
 * A unit separator rather than a comma or a colon: referrer hosts and country codes are
 * attacker-influenced strings, and a separator that can appear inside a value lets two
 * different tuples collapse into one bucket.
 */
function cellKey(cell: Omit<RollupCell, 'count'>): string {
  return [
    cell.linkId,
    cell.bucketHour,
    cell.countryCode,
    cell.deviceType,
    cell.referrerHost,
    cell.isBot ? '1' : '0',
  ].join('');
}

export function truncateToHour(iso: string): string {
  const date = new Date(iso);
  date.setUTCMinutes(0, 0, 0);
  return date.toISOString();
}

export function utcDay(iso: string): string {
  return iso.slice(0, 10);
}

export function hllKey(linkId: string, day: string): string {
  return `hll:link:${linkId}:${day}`;
}

/**
 * Accumulates events in memory before writing them.
 *
 * The whole value of this is write amplification: a thousand clicks on one link in one
 * hour from one country become a single upsert instead of a thousand. At the measured
 * ingest rates that is the difference between the database being the bottleneck and not
 * noticing the aggregator exists.
 *
 * Note what is *not* here: any notion of the window being "closed". Buckets are keyed by
 * the event's own occurredAt, so an event that arrives late lands in its historical bucket
 * and the upsert adds to whatever is already there. There is no watermark, no lateness
 * threshold, and no reopening — see RollupWriter for why the upsert form makes that free.
 */
export class TumblingWindow {
  private cells = new Map<string, RollupCell>();
  private linkCounts = new Map<string, number>();
  private uniques = new Map<string, Set<string>>();
  private eventCount = 0;

  get size(): number {
    return this.cells.size;
  }

  get events(): number {
    return this.eventCount;
  }

  add(event: EnrichedClickEvent): void {
    this.eventCount += 1;

    const partial = {
      linkId: event.linkId,
      bucketHour: truncateToHour(event.occurredAt),
      countryCode: event.countryCode ?? '',
      deviceType: event.deviceType,
      referrerHost: event.referrerHost ?? '',
      isBot: event.isBot,
    };

    const key = cellKey(partial);
    const existing = this.cells.get(key);

    if (existing === undefined) {
      this.cells.set(key, { ...partial, count: 1 });
    } else {
      existing.count += 1;
    }

    // The denormalised counter on links is what the dashboard shows as "clicks", so it
    // counts humans. Bots are still in the rollups, filterable and inspectable.
    if (!event.isBot) {
      this.linkCounts.set(event.linkId, (this.linkCounts.get(event.linkId) ?? 0) + 1);

      if (event.ipHash !== null) {
        const key = hllKey(event.linkId, utcDay(event.occurredAt));
        let set = this.uniques.get(key);
        if (set === undefined) {
          set = new Set<string>();
          this.uniques.set(key, set);
        }
        // Deduplicating in memory first means one PFADD per distinct visitor per window
        // rather than one per click.
        set.add(event.ipHash);
      }
    }
  }

  drain(): WindowContents {
    const contents: WindowContents = {
      cells: [...this.cells.values()],
      linkCounts: this.linkCounts,
      uniques: this.uniques,
      events: this.eventCount,
    };

    this.cells = new Map();
    this.linkCounts = new Map();
    this.uniques = new Map();
    this.eventCount = 0;

    return contents;
  }
}
