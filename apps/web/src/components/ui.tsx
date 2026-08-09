import type { ReactNode } from 'react';

export function Panel({
  title,
  children,
  actions,
}: {
  title?: string;
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <section className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)]">
      {title !== undefined && (
        <header className="flex items-center justify-between border-b border-[var(--color-border)] px-4 py-3">
          <h2 className="text-sm font-medium text-[var(--color-muted)]">{title}</h2>
          {actions}
        </header>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-panel)] p-4">
      <div className="text-xs uppercase tracking-wide text-[var(--color-muted)]">{label}</div>
      <div className="tabular mt-1 text-2xl font-semibold">{value}</div>
      {hint !== undefined && (
        <div className="mt-1 text-xs text-[var(--color-muted)]">{hint}</div>
      )}
    </div>
  );
}

export function Button({
  children,
  onClick,
  type = 'button',
  variant = 'default',
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  type?: 'button' | 'submit';
  variant?: 'default' | 'primary' | 'danger';
  disabled?: boolean;
}) {
  const styles = {
    default: 'border-[var(--color-border)] hover:border-[var(--color-muted)]',
    primary: 'border-[var(--color-accent)] text-[var(--color-accent)] hover:bg-[#4ea1ff1a]',
    danger: 'border-[var(--color-danger)] text-[var(--color-danger)] hover:bg-[#f851491a]',
  }[variant];

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`rounded border px-3 py-1.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${styles}`}
    >
      {children}
    </button>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      className={`rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-1.5 text-sm outline-none placeholder:text-[var(--color-muted)] focus:border-[var(--color-accent)] ${props.className ?? ''}`}
    />
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="py-8 text-center text-sm text-[var(--color-muted)]">{children}</p>;
}

/**
 * How stale the numbers are, straight from the API's `data_freshness_seconds`.
 *
 * Shown rather than hidden because the pipeline is asynchronous and a dashboard that
 * silently renders two-minute-old data as current is how people lose trust in it. Amber
 * past a minute: that is roughly when "live" stops being true.
 */
export function Freshness({ seconds }: { seconds: number | null }) {
  if (seconds === null) {
    return <span className="text-xs text-[var(--color-muted)]">freshness unknown</span>;
  }

  const stale = seconds > 60;

  return (
    <span
      className={`tabular text-xs ${stale ? 'text-[var(--color-warning)]' : 'text-[var(--color-muted)]'}`}
      title="Seconds since the aggregator last flushed"
    >
      updated {formatAge(seconds)} ago
    </span>
  );
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

export const compact = (value: number): string =>
  new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value);

export const full = (value: number): string => new Intl.NumberFormat('en').format(value);
