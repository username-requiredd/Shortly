/**
 * JSON vs msgpack for the cached link payload.
 *
 * Brief §8 says to use msgpack "if benchmarks show JSON parse is meaningful at your RPS;
 * measure before choosing". This is that measurement. The result decides whether
 * packages/cache takes on a serialisation dependency at all.
 *
 * Run: node bench/serialization.mjs
 */
import { decode, encode } from '@msgpack/msgpack';

const ITERATIONS = 1_000_000;
const WARMUP = 100_000;

// The actual shape stored in Redis, including the envelope.
const payload = {
  v: 2,
  link: {
    id: '019fc3db-0152-7fce-9314-0685781e082c',
    longUrl: 'https://example.com/some/reasonably/typical/destination?utm_source=news',
    isActive: true,
  },
  refreshAfter: Date.now() + 2_880_000,
};

const asJson = JSON.stringify(payload);
const asMsgpack = encode(payload);

function bench(name, fn) {
  for (let i = 0; i < WARMUP; i += 1) fn();

  const startedAt = process.hrtime.bigint();
  let sink = 0;
  for (let i = 0; i < ITERATIONS; i += 1) {
    const result = fn();
    sink += typeof result === 'string' ? result.length : 1;
  }
  const perOp = Number(process.hrtime.bigint() - startedAt) / ITERATIONS;

  return { name, perOpNs: perOp, sink };
}

const results = [
  bench('JSON.stringify', () => JSON.stringify(payload)),
  bench('JSON.parse', () => JSON.parse(asJson)),
  bench('msgpack encode', () => encode(payload)),
  bench('msgpack decode', () => decode(asMsgpack)),
];

process.stdout.write(`node ${process.version}, ${ITERATIONS.toLocaleString()} iterations each\n\n`);
process.stdout.write(`payload size: JSON ${asJson.length} B, msgpack ${asMsgpack.length} B\n\n`);
process.stdout.write('| operation | ns/op |\n| --- | ---: |\n');
for (const result of results) {
  process.stdout.write(`| \`${result.name}\` | ${result.perOpNs.toFixed(0)} |\n`);
}
