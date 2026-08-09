'use client';

import { geoNaturalEarth1, geoPath } from 'd3-geo';
import { useMemo, useState } from 'react';
import { feature } from 'topojson-client';
import type { FeatureCollection, Geometry } from 'geojson';
import type { Topology } from 'topojson-specification';
import worldTopology from 'world-atlas/countries-110m.json';
import type { BreakdownRow } from '@/lib/api';
import { isoNumericToAlpha2 } from '@/lib/iso-numeric';
import { full } from '@/components/ui';

const WIDTH = 800;
const HEIGHT = 380;

/**
 * A choropleth drawn with d3-geo and plain SVG paths.
 *
 * d3-geo does the projection and nothing else — no React wrapper, no chart framework. The
 * whole component is a projection, a path generator and a `<path>` per country, which is
 * about as much machinery as this needs and leaves the colour scale, theming and
 * interaction under direct control rather than behind someone else's props.
 *
 * Natural Earth rather than Mercator: Mercator's area distortion at high latitudes makes
 * Greenland and Russia dominate a map whose entire job is comparing magnitudes by colour.
 */
export function Choropleth({ rows }: { rows: BreakdownRow[] }) {
  const [hover, setHover] = useState<{ code: string; clicks: number } | null>(null);

  const countries = useMemo(() => {
    // The topojson ships as a Topology; `feature` converts one object into GeoJSON.
    const topology = worldTopology as unknown as Topology;
    const object = topology.objects.countries;

    // Checked rather than asserted: the file is a build-time import, so a missing
    // `countries` object means the package changed shape and that should say so plainly
    // instead of surfacing as an empty map nobody notices.
    if (object === undefined) {
      throw new Error('world-atlas topology has no `countries` object');
    }

    return feature(topology, object) as unknown as FeatureCollection<Geometry>;
  }, []);

  const path = useMemo(() => {
    const projection = geoNaturalEarth1().fitSize([WIDTH, HEIGHT], countries);
    return geoPath(projection);
  }, [countries]);

  const byCountry = useMemo(() => {
    const map = new Map<string, number>();
    for (const row of rows) if (row.value !== '') map.set(row.value.toUpperCase(), row.clicks);
    return map;
  }, [rows]);

  const max = useMemo(() => Math.max(1, ...byCountry.values()), [byCountry]);

  return (
    <div className="relative">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="w-full"
        role="img"
        aria-label="Clicks by country"
      >
        {countries.features.map((country, index) => {
          const code = isoNumericToAlpha2[String(country.id).padStart(3, '0')];
          const clicks = code === undefined ? 0 : (byCountry.get(code) ?? 0);
          const d = path(country);

          if (d === null) return null;

          return (
            <path
              key={typeof country.id === 'string' ? country.id : index}
              d={d}
              fill={fill(clicks, max)}
              stroke="#1e2833"
              strokeWidth={0.4}
              onMouseEnter={() =>
                setHover(clicks > 0 && code !== undefined ? { code, clicks } : null)
              }
              onMouseLeave={() => setHover(null)}
            />
          );
        })}
      </svg>

      {hover !== null && (
        <div className="pointer-events-none absolute left-2 top-2 rounded border border-[var(--color-border)] bg-[var(--color-panel)] px-2 py-1 text-xs">
          <span className="font-medium">{hover.code}</span>{' '}
          <span className="tabular text-[var(--color-muted)]">{full(hover.clicks)} clicks</span>
        </div>
      )}

      <Legend max={max} />
    </div>
  );
}

/**
 * Square-root rather than linear scaling.
 *
 * Click distributions are heavily skewed — one country routinely has an order of magnitude
 * more than the next — and a linear ramp paints everything except the leader the same
 * near-empty colour, which is a map that answers one question and hides the rest.
 */
function fill(clicks: number, max: number): string {
  if (clicks <= 0) return '#161d26';

  const t = Math.sqrt(clicks / max);
  // Interpolating toward the accent blue keeps the map in the same palette as the charts.
  const lightness = 18 + t * 42;
  const saturation = 55 + t * 25;
  return `hsl(212 ${saturation}% ${lightness}%)`;
}

function Legend({ max }: { max: number }) {
  const stops = [0, 0.25, 0.5, 0.75, 1];

  return (
    <div className="mt-2 flex items-center gap-2 text-xs text-[var(--color-muted)]">
      <span>0</span>
      <div className="flex h-2 flex-1 overflow-hidden rounded">
        {stops.map((stop) => (
          <div key={stop} className="flex-1" style={{ background: fill(stop * max || 0, max) }} />
        ))}
      </div>
      <span className="tabular">{full(max)}</span>
    </div>
  );
}
