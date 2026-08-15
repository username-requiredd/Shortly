# Architecture Decision Records

One file per non-obvious decision, numbered sequentially, under a page each.

Format: **context → options considered → decision → consequences.** The options section
is the point — a decision record that lists only what was chosen is a changelog entry,
not a decision record.

Use [`0000-template.md`](0000-template.md) as the starting point.

## Index

| #                                                | Title                                            | Status   | Phase |
| ------------------------------------------------ | ------------------------------------------------ | -------- | ----- |
| [0001](0001-shortcode-strategy.md)               | Counter + bijective obfuscation for codes        | accepted | 1     |
| [0002](0002-uuidv7-over-uuidv4.md)               | UUIDv7 primary keys, not UUIDv4                  | accepted | 1     |
| [0003](0003-separate-redirect-service.md)        | Redirect path as a separate service              | accepted | 1     |
| [0004](0004-302-not-301.md)                      | 302 with `no-store`, not 301                     | accepted | 1     |
| [0005](0005-fail-open-cache-policy.md)           | The cache fails open, with one exception         | accepted | 2     |
| [0006](0006-token-bucket-over-sliding-window.md) | Token bucket, and an in-process redirect limiter | accepted | 3     |
| [0007](0007-kafka-over-rabbitmq.md)              | Kafka (via Redpanda) rather than RabbitMQ        | accepted | 4     |
| [0008](0008-postgres-rollups-over-clickhouse.md) | Postgres rollups, not ClickHouse                 | accepted | 5     |
| [0010](0010-sha256-for-api-keys-not-argon2.md)   | sha256 for API keys, not argon2                  | accepted | 6     |
| [0011](0011-id-allocation-moves-to-postgres.md)  | Id allocation moves to a Postgres sequence       | accepted | 6     |
| [0012](0012-trace-context-captured-at-emit.md)   | Trace context captured at emit, not at produce   | accepted | 7b    |
| [0013](0013-prometheus-adapter-over-keda.md)     | prometheus-adapter for HPA metrics, not KEDA     | accepted | 7c    |

[0011](0011-id-allocation-moves-to-postgres.md) amends the storage half of
[0001](0001-shortcode-strategy.md); the rest of 0001 stands.

## Planned

These are committed to in `PLAN.md` and will be written in the phase that produces them:

| #    | Title                        | Phase |
| ---- | ---------------------------- | ----- |
| 0009 | Auth rolled on argon2 + jose | —     |
