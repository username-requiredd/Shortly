'use client';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

export function Providers({ children }: { children: ReactNode }) {
  // Created in state, not at module scope. A module-level client is shared across every
  // request in a server process, which on the server would leak one user's cached data
  // into another's render.
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Analytics are eventually consistent by design — the aggregator flushes every
            // couple of seconds — so refetching faster than that shows the same numbers
            // and costs a round trip.
            staleTime: 5_000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      }),
  );

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
