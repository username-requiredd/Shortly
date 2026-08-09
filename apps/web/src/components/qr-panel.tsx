'use client';

import { useState } from 'react';
import { api } from '@/lib/api';
import { Button, Panel } from '@/components/ui';

export function QrPanel({ linkId }: { linkId: string }) {
  const [logo, setLogo] = useState(false);
  const [format, setFormat] = useState<'svg' | 'png'>('svg');

  // The URL *is* the cache key: same parameters, same content-addressed ETag, and the
  // browser reuses its copy rather than asking again.
  const src = api.qrUrl(linkId, { format, size: 512, logo });

  return (
    <Panel
      title="QR code"
      actions={
        <div className="flex gap-1">
          {(['svg', 'png'] as const).map((value) => (
            <button
              key={value}
              onClick={() => setFormat(value)}
              className={`rounded border px-2 py-0.5 text-xs uppercase ${format === value ? 'border-[var(--color-accent)] text-[var(--color-accent)]' : 'border-[var(--color-border)] text-[var(--color-muted)]'}`}
            >
              {value}
            </button>
          ))}
        </div>
      }
    >
      <div className="flex items-start gap-4">
        {/* Plain <img>, not next/image: the bytes are already cached for a year by a strong
            ETag on a content-addressed URL, so routing them through an optimiser that
            re-encodes and re-caches them would add a hop and remove the guarantee. */}
        <img
          src={src}
          alt="QR code for this link"
          width={192}
          height={192}
          className="rounded bg-white p-2"
          data-testid="qr-image"
        />
        <div className="space-y-3 text-sm">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={logo}
              onChange={(event) => setLogo(event.target.checked)}
              data-testid="qr-logo"
            />
            Overlay logo
          </label>
          <p className="text-xs text-[var(--color-muted)]">
            {logo
              ? 'Error correction forced to H: a logo destroys modules, and level M would produce a code that scans on some phones and not others.'
              : 'Error correction M — enough redundancy for print without inflating the symbol.'}
          </p>
          <Button onClick={() => window.open(src, '_blank')}>Open full size</Button>
        </div>
      </div>
    </Panel>
  );
}
