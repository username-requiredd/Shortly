-- Bootstrap: extensions and helper functions that Prisma's schema language cannot express.
-- This migration deliberately sorts before the generated schema migration, because the
-- `uuidv7()` default on every primary key depends on the function existing first.

CREATE EXTENSION IF NOT EXISTS citext;

-- pg_stat_statements is preloaded via shared_preload_libraries in docker-compose.yml.
-- Creating the extension is guarded so that a Postgres without the contrib package
-- (or without the preload) does not break the whole migration chain.
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pg_stat_statements unavailable (%), continuing without it', SQLERRM;
END
$$;

-- UUIDv7 (RFC 9562): 48-bit big-endian Unix timestamp in milliseconds, then random.
--
-- Postgres 17 has no built-in uuidv7(); it arrives in 18. Until then this is the
-- canonical plpgsql/SQL formulation: take a v4 UUID for its randomness, overlay the
-- first 6 bytes with the millisecond timestamp, then rewrite the version nibble.
--
-- Bit indexing note: Postgres numbers bytea bits with bit 0 = least-significant bit of
-- byte 0, so byte 6's high nibble (the version field) is bits 52..55. gen_random_uuid()
-- leaves that nibble as 0100 (v4); setting bits 52 and 53 turns it into 0111 (v7). The
-- variant bits in byte 8 are already correct and are left alone.
CREATE OR REPLACE FUNCTION uuidv7() RETURNS uuid
AS $$
  SELECT encode(
    set_bit(
      set_bit(
        overlay(
          uuid_send(gen_random_uuid())
          PLACING substring(
            int8send(floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint)
            FROM 3
          )
          FROM 1 FOR 6
        ),
        52, 1
      ),
      53, 1
    ),
    'hex')::uuid;
$$ LANGUAGE sql VOLATILE;

COMMENT ON FUNCTION uuidv7() IS
  'RFC 9562 UUIDv7. Time-ordered so B-tree primary key inserts stay sequential. Replace with the built-in on Postgres 18.';
