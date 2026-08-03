/**
 * Adds up to `ratio` of the base TTL as random extra lifetime.
 *
 * Without this, a batch of links cached together — say the first thousand requests after
 * a deploy, or everything a crawler touched in one pass — expires in the same second and
 * lands on the database as one synchronised wave. Jitter smears that wave out.
 *
 * Only ever extends, never shortens: a shorter-than-intended TTL is a correctness
 * question for anything that reasons about staleness bounds, a longer one is not.
 */
export function withJitter(
  baseSeconds: number,
  ratio = 0.2,
  random: () => number = Math.random,
): number {
  if (baseSeconds <= 0) {
    throw new RangeError(`baseSeconds must be positive, received ${baseSeconds}`);
  }

  if (ratio < 0) {
    throw new RangeError(`ratio must be non-negative, received ${ratio}`);
  }

  return Math.round(baseSeconds * (1 + random() * ratio));
}
