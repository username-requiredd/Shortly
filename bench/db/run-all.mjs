/**
 * Run every §17 measurement in sequence and concatenate the markdown.
 *
 * Sequentially, never in parallel: PLAN.md §5 rule 4 is one scenario at a time, and these
 * scripts contend for the same 2 GB of shared_buffers. Running two at once does not halve
 * the wall clock, it invalidates both.
 *
 * Run: pnpm bench:db > docs/db-run.md
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));

// Ordered cheapest-first so a broken environment fails in seconds rather than after the
// 4M-row insert sweep.
const SCRIPTS = [
  'redirect-lookup.mjs',
  'pagination-and-nplus1.mjs',
  'hot-updates.mjs',
  'workmem-and-stats.mjs',
  'pool-sweep.mjs',
  'service-footprint.mjs',
  'partitioning.mjs',
  'insert-throughput.mjs',
];

let failures = 0;

for (const script of SCRIPTS) {
  process.stderr.write(`\n=== ${script} ===\n`);
  const started = Date.now();

  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [join(here, script)], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('close', resolve);
  });

  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  process.stderr.write(`=== ${script} exited ${code} after ${seconds}s ===\n`);
  if (code !== 0) failures += 1;
}

process.stderr.write(`\n${SCRIPTS.length - failures}/${SCRIPTS.length} scripts succeeded\n`);
process.exit(failures === 0 ? 0 : 1);
