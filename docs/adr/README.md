# Architecture Decision Records

One file per non-obvious decision, numbered sequentially, under a page each.

Format: **context → options considered → decision → consequences.** The options section
is the point — a decision record that lists only what was chosen is a changelog entry,
not a decision record.

Use [`0000-template.md`](0000-template.md) as the starting point.

## Index

| #   | Title      | Status | Phase |
| --- | ---------- | ------ | ----- |
| —   | _none yet_ | —      | —     |

## Planned

These are committed to in `PLAN.md` and will be written in the phase that produces them:

| #    | Title                                     | Phase |
| ---- | ----------------------------------------- | ----- |
| 0001 | Shortcode strategy: counter + obfuscation | 1     |
| 0002 | UUIDv7 over UUIDv4 for primary keys       | 1     |
| 0003 | A separate redirect service from the API  | 1     |
| 0004 | 302, not 301                              | 1     |
| 0005 | Fail-open cache policy                    | 2     |
| 0006 | Token bucket over sliding window          | 3     |
| 0007 | Kafka (Redpanda) over RabbitMQ            | 4     |
| 0008 | Postgres rollups over ClickHouse          | 5     |
| 0009 | Auth rolled on argon2 + jose              | —     |
