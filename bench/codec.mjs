/**
 * Short code codec microbenchmark.
 *
 * Run: pnpm bench:codec   (requires `pnpm build` first — this imports the built package)
 *
 * The codec runs once per link creation, not once per redirect, so it is nowhere near
 * the hot path and its cost is irrelevant next to the INSERT that follows it. It is
 * measured anyway because "it should be nanoseconds" is a claim, and claims in this
 * repo come with numbers.
 */
import { decodeShortCode, encodeShortCode } from '../packages/core/dist/index.js';

const WARMUP = 200_000;
const ITERATIONS = 2_000_000;

function bench(name, fn, inputs) {
  // Warm up so the JIT has tiered up before the measured run.
  for (let i = 0; i < WARMUP; i += 1) {
    fn(inputs[i % inputs.length]);
  }

  const startedAt = process.hrtime.bigint();
  let sink = 0;

  for (let i = 0; i < ITERATIONS; i += 1) {
    const result = fn(inputs[i % inputs.length]);
    // Consume the result so the whole loop cannot be optimised away.
    sink += typeof result === 'string' ? result.length : 1;
  }

  const elapsedNs = Number(process.hrtime.bigint() - startedAt);
  const perOp = elapsedNs / ITERATIONS;

  return { name, perOpNs: perOp, opsPerSec: 1e9 / perOp, sink };
}

const ids = Array.from({ length: 4096 }, (_, i) => BigInt(i) * 7919n);
const codes = ids.map(encodeShortCode);

const results = [
  bench('encodeShortCode', encodeShortCode, ids),
  bench('decodeShortCode', decodeShortCode, codes),
];

process.stdout.write(`node ${process.version}, ${ITERATIONS.toLocaleString()} iterations each\n\n`);
process.stdout.write('| operation | ns/op | ops/sec |\n');
process.stdout.write('| --- | ---: | ---: |\n');

for (const result of results) {
  process.stdout.write(
    `| \`${result.name}\` | ${result.perOpNs.toFixed(0)} | ${Math.round(result.opsPerSec).toLocaleString()} |\n`,
  );
}
