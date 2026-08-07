/**
 * Minimal declarations for pg-copy-streams, which ships none and has no @types package.
 *
 * Only the one function this repo uses is declared. Writing a narrow declaration keeps the
 * `any` from leaking into the seed script, where it would disable every type-aware lint
 * rule on the code that touches it.
 */
declare module 'pg-copy-streams' {
  import type { Writable } from 'node:stream';
  import type { Submittable } from 'pg';

  /**
   * The returned object is both: a Writable the caller pipes rows into, and a Submittable
   * that pg's `query()` accepts and drives. Declaring only one half is what made the call
   * site fail to typecheck.
   */
  export function from(sql: string): Writable & Submittable;
  export function to(sql: string): NodeJS.ReadableStream & Submittable;

  const copyStreams: {
    from: typeof from;
    to: typeof to;
  };

  export default copyStreams;
}
