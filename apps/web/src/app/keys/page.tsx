'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from '@/lib/api';
import { Button, Empty, Input, Panel } from '@/components/ui';

export default function KeysPage() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [tier, setTier] = useState<'FREE' | 'PRO'>('FREE');
  const [minted, setMinted] = useState<string | null>(null);

  const keys = useQuery({ queryKey: ['keys'], queryFn: api.listKeys });

  const create = useMutation({
    mutationFn: api.createKey,
    onSuccess: (created) => {
      // Held in component state, never refetched: this is the only moment the raw key
      // exists outside the server, and there is no endpoint that could return it again.
      setMinted(created.key);
      setName('');
      void queryClient.invalidateQueries({ queryKey: ['keys'] });
    },
  });

  const revoke = useMutation({
    mutationFn: api.revokeKey,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['keys'] }),
  });

  return (
    <div className="space-y-6">
      <Panel title="Create an API key">
        <form
          className="flex flex-wrap gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            create.mutate({ name, tier });
          }}
        >
          <Input
            className="min-w-56 flex-1"
            placeholder="What is this key for?"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            data-testid="key-name"
          />
          <select
            value={tier}
            onChange={(event) => setTier(event.target.value as 'FREE' | 'PRO')}
            className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-sm"
          >
            <option value="FREE">FREE — 100 creates/day</option>
            <option value="PRO">PRO — 10,000 creates/day</option>
          </select>
          <Button type="submit" variant="primary" disabled={create.isPending}>
            Create
          </Button>
        </form>

        {minted !== null && (
          <div
            className="mt-3 rounded border border-[var(--color-warning)] bg-[#d299221a] p-3"
            data-testid="minted-key"
          >
            <p className="text-sm text-[var(--color-warning)]">
              Copy this now. It is hashed on the server and cannot be shown again.
            </p>
            <code className="mt-2 block break-all font-mono text-sm">{minted}</code>
            <div className="mt-2 flex gap-2">
              <Button onClick={() => void navigator.clipboard.writeText(minted)}>Copy</Button>
              <Button onClick={() => setMinted(null)}>Dismiss</Button>
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Keys">
        {keys.isPending ? (
          <Empty>Loading…</Empty>
        ) : keys.data === undefined || keys.data.data.length === 0 ? (
          <Empty>No keys yet.</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wide text-[var(--color-muted)]">
                <th className="pb-2 font-medium">Name</th>
                <th className="pb-2 font-medium">Key</th>
                <th className="pb-2 font-medium">Tier</th>
                <th className="pb-2 font-medium">Last used</th>
                <th className="pb-2" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--color-border)]">
              {keys.data.data.map((key) => (
                <tr key={key.id} data-testid="key-row">
                  <td className="py-2">{key.name}</td>
                  <td className="py-2 font-mono text-xs text-[var(--color-muted)]">
                    {key.display}
                  </td>
                  <td className="py-2">{key.tier}</td>
                  <td className="py-2 text-[var(--color-muted)]">
                    {key.lastUsedAt === null ? 'never' : new Date(key.lastUsedAt).toLocaleString()}
                  </td>
                  <td className="py-2 text-right">
                    {key.active ? (
                      <Button variant="danger" onClick={() => revoke.mutate(key.id)}>
                        Revoke
                      </Button>
                    ) : (
                      <span className="text-xs text-[var(--color-muted)]">revoked</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Panel>

      <p className="text-xs text-[var(--color-muted)]">
        This page is not itself authenticated — there is no login yet (PLAN.md D11, ADR 0009),
        and the whole deployment is single-user by D9. Anyone who can reach the API can mint a
        key, so the API port must not be exposed.
      </p>
    </div>
  );
}
