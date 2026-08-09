-- Moves short-code id allocation from Redis to a Postgres sequence.
--
-- ADR 0001 put the counter in Redis and reserved ids a thousand at a time, to keep link
-- creation from costing a round trip per link. The block-reservation half of that was
-- right. The storage half was not: Redis runs here with no persistence, so a restart loses
-- the counter, and the next reservation re-issues ids that already have links.
--
-- That is not theoretical. It happened, and it presented as `P2002` on `short_code` for
-- every create, because the whole 1,000-id block collided rather than one id in it — which
-- is also why the 3x retry on 23505 from Phase 1 could not absorb it.
--
-- A sequence is the same pattern with a durable home: still one round trip per thousand
-- links, still monotonic, but it survives a restart because that is what sequences are for.
-- nextval() is transactional-but-non-rollback-safe by design, so a crashed process abandons
-- its block exactly as it did with Redis. The keyspace is 3.5 trillion; abandoned blocks
-- cost nothing.

-- INCREMENT BY 1000: one nextval() hands out a whole block. The value returned is the
-- block's first id, and the caller owns [n, n+999].
--
-- START WITH 1000000 rather than a value computed from the existing data, because the ids
-- already issued cannot be recovered in SQL — they are recorded only as base62 short codes,
-- and decoding one is a bijection that lives in TypeScript. A floor an order of magnitude
-- above every id this database has ever issued (100k seeded, a few hundred from tests)
-- makes recomputing it unnecessary. Burning 900,000 ids out of 3.5 trillion is free.
CREATE SEQUENCE IF NOT EXISTS link_id_seq
  AS bigint
  INCREMENT BY 1000
  MINVALUE 0
  START WITH 1000000
  NO CYCLE;

COMMENT ON SEQUENCE link_id_seq IS
  'Short-code id blocks. One nextval() reserves 1000 ids: the returned value n owns [n, n+999]. Replaces the Redis seq:link-id counter, which did not survive a restart.';
