'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { api } from '@/lib/api';
import { Panel } from '@/components/ui';

interface ImportResult {
  created: number;
  failed: { line: number; url: string; reason: string }[];
}

/**
 * Bulk import, done client-side by looping the existing create endpoint.
 *
 * There is no bulk endpoint and deliberately so. A server-side one would need its own
 * validation, its own partial-failure semantics and its own rate-limit interaction — a
 * second way to create a link that has to stay behaving identically to the first. Looping
 * the single-link endpoint gets per-row errors for free and cannot drift from it.
 *
 * The cost is one request per row and the client's rate limit applying, which is the right
 * trade for an operator pasting tens of links, not thousands. If that stops being true the
 * answer is a job, not a loop with a bigger timeout.
 */
export function BulkImport() {
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const run = async (text: string): Promise<void> => {
    setRunning(true);
    setResult(null);

    const rows = parseCsv(text);
    const outcome: ImportResult = { created: 0, failed: [] };

    // Sequential, not Promise.all. Firing fifty creates at once would trip the rate limiter
    // and report failures that are an artifact of how the import was written.
    for (const row of rows) {
      try {
        await api.createLink({
          longUrl: row.longUrl,
          ...(row.title === undefined ? {} : { title: row.title }),
          ...(row.tags === undefined ? {} : { tags: row.tags }),
        });
        outcome.created += 1;
      } catch (cause) {
        outcome.failed.push({
          line: row.line,
          url: row.longUrl,
          reason: cause instanceof Error ? cause.message : 'failed',
        });
      }
    }

    setResult(outcome);
    setRunning(false);
    void queryClient.invalidateQueries({ queryKey: ['links'] });
  };

  return (
    <Panel title="Bulk import / export">
      <div className="flex flex-wrap items-center gap-3">
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv"
          className="text-sm text-[var(--color-muted)] file:mr-3 file:rounded file:border file:border-[var(--color-border)] file:bg-transparent file:px-3 file:py-1.5 file:text-sm file:text-[var(--color-ink)]"
          data-testid="import-file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            if (file !== undefined) void file.text().then(run);
          }}
          disabled={running}
        />
        <span className="text-xs text-[var(--color-muted)]">
          CSV columns: <code>long_url</code>, optional <code>title</code>, <code>tags</code>
          (semicolon-separated)
        </span>
      </div>

      {running && <p className="mt-3 text-sm text-[var(--color-muted)]">Importing…</p>}

      {result !== null && (
        <div className="mt-3 text-sm" data-testid="import-result">
          <p className="text-[var(--color-positive)]">Created {result.created}.</p>
          {result.failed.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer text-[var(--color-danger)]">
                {result.failed.length} failed
              </summary>
              <ul className="mt-1 space-y-0.5 text-xs text-[var(--color-muted)]">
                {result.failed.map((failure) => (
                  <li key={`${failure.line}-${failure.url}`}>
                    line {failure.line}: {failure.url} — {failure.reason}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </Panel>
  );
}

interface ParsedRow {
  line: number;
  longUrl: string;
  title?: string;
  tags?: string[];
}

/**
 * Minimal CSV: split on commas, honour double-quoted fields, ignore a header row.
 *
 * Not a CSV library, because the accepted shape is three columns of operator-authored
 * text. Quoted fields are handled because a URL with a comma in it is plausible; embedded
 * newlines are not, and a file containing them will produce a per-row error rather than
 * silently misparsing.
 */
function parseCsv(text: string): ParsedRow[] {
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];

  const first = lines[0]?.toLowerCase() ?? '';
  const body = first.includes('long_url') || first.includes('longurl') ? lines.slice(1) : lines;
  const offset = body.length === lines.length ? 1 : 2;

  return body.flatMap((line, index) => {
    const cells = splitCsvLine(line);
    const longUrl = cells[0]?.trim() ?? '';
    if (longUrl === '') return [];

    const title = cells[1]?.trim();
    const tags = cells[2]
      ?.split(';')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== '');

    return [
      {
        line: index + offset,
        longUrl,
        ...(title === undefined || title === '' ? {} : { title }),
        ...(tags === undefined || tags.length === 0 ? {} : { tags }),
      },
    ];
  });
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let quoted = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];

    if (char === '"') {
      // A doubled quote inside a quoted field is an escaped quote, per RFC 4180.
      if (quoted && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === ',' && !quoted) {
      cells.push(current);
      current = '';
    } else {
      current += char;
    }
  }

  cells.push(current);
  return cells;
}

export const csvExportUrl = api.exportCsvUrl;
