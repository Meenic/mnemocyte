# Postgres backend

Current behavior of the Postgres + pgvector backend. Known problems are listed
at the end with the roadmap item that fixes each one.

## Schema

Three tables, plus the runner's `mnemocyte_migrations`. Without a
[schema name](#schema-name) every query names them bare, so they resolve
through `search_path` (the self foreign key in `0000`, `0003` and the
template alone names `public`); with one, every query qualifies them:

| Table | Purpose |
|---|---|
| `mnemocyte_memories` | One row per memory: `id` (uuid PK), `entity_id`, `content`, `kind`, `importance`, `tags text[]`, `source`, `metadata jsonb`, `confidence real`, `embedding vector(N)` or `halfvec(N)` (nullable), `embedding_model`, `embedding_dimensions`, `superseded_by` (uuid, self FK, `ON DELETE NO ACTION`), `superseded_at`, `expires_at`, `last_accessed_at`, `access_count`, `created_at`, `updated_at`, then the scope columns `namespace`, `agent_id`, `session_id`, an optional `key`, and `content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('<config>'::regconfig, content)) STORED`, where `<config>` is the [text search configuration](#text-search-configuration), `english` by default. |
| `mnemocyte_events` | Audit log: `id` (uuid), `entity_id`, `description` (the event's `type`), `metadata jsonb`, `timestamp`, `namespace`, `agent_id`, `session_id`, and `memory_id uuid GENERATED ALWAYS AS (…) STORED`, the event's `metadata.memoryId` as a uuid, or null when it is missing or not a UUID. |
| `mnemocyte_meta` | One row, key `installation`: `embedding_dimensions`, `embedding_model` and `vector_type` (`vector` or `halfvec`, `CHECK`ed) for the whole installation. |

New columns sit at the end of each table, in the order `0003` and `0004`
add them, so a fresh install and an upgraded one have identical catalogs.
A [switch of embedding model](#re-embedding) is the exception: it moves
`embedding` to the end.

`content_tsv` and `memory_id` must say `STORED`: from Postgres 18 a
generated column is virtual by default, and a virtual column cannot be
indexed.

`memory_id` is generated rather than written by the client, so no write
path names it: a client on a schema without the column keeps writing and
listing, and only the `memoryId` filter of `listAuditLog` needs it (it
fails there with the `"MIGRATION"` error of [errors](#errors)). Postgres
computes it from `metadata` on every insert, so it cannot drift from the
payload, and rows written while `0004` waits for its lock are filled like
the rest. The expression guards the cast with a UUID pattern, so a row
inserted by hand with another `memoryId` gets null instead of failing.
`memory.pruned` events carry no id and get null too.

Indexes:

| Index | Columns | Why |
|---|---|---|
| `mnemocyte_memories_scope_idx` | btree `(namespace, entity_id, agent_id, session_id)` | Every query filters by scope. Replaces `(entity_id)` and `(entity_id, type)`. |
| `mnemocyte_memories_scope_key_expr_idx` | unique btree `(namespace, entity_id, coalesce(agent_id, ''), coalesce(session_id, ''), key) WHERE key IS NOT NULL` | One row per key and scope: the `ON CONFLICT` arbiter of keyed `add`s and the index `get({ key })` reads. `coalesce` makes two rows with a null `agent_id` and the same key collide; scope fields are never empty, so `''` cannot clash with a real one. Added by `0005`. |
| `mnemocyte_memories_superseded_by_idx` | partial btree `(superseded_by) WHERE superseded_by IS NOT NULL` | The foreign-key check on delete and the dependents check in the delete CTE look rows up by `superseded_by`. |
| `mnemocyte_memories_content_tsv_idx` | GIN `(content_tsv)` | Full-text `@@` without parsing every row. |
| `mnemocyte_memories_embedding_hnsw_idx` | HNSW `vector_cosine_ops` or `halfvec_cosine_ops` | Cosine kNN. |
| `mnemocyte_events_scope_time_idx` | btree `(namespace, entity_id, timestamp, id)` | Audit pages of one entity, read backwards for newest first, and `pruneAuditLog` batches, read forwards. Pages across entities sort (see [maintenance.md](./maintenance.md#listing)). |
| `mnemocyte_events_memory_idx` | btree `(memory_id, timestamp, id)` | `listAuditLog({ memoryId })` at any selector: one memory's events, without reading the rest of the log (see [maintenance.md](./maintenance.md#one-memorys-history)). |

The `ORDER BY` of audit pages and `pruneAuditLog` batches names the table
columns, because the select list's `id::text AS id` would otherwise shadow
`id` and force a sort on the text.

### Indexes measured

`pnpm bench:postgres` (see [DEVELOPMENT.md](../DEVELOPMENT.md#testing))
measures every default index with `EXPLAIN (ANALYZE, BUFFERS)`, with the
index and without it (dropped inside a transaction that rolls back), on the
statements the library sends. Numbers from 2026-11-13: Postgres 18.6 and
pgvector 0.8.7 in Docker (`pgvector/pgvector:0.8.7-pg18`, default settings:
`shared_buffers` 128 MB, `work_mem` 4 MB, JIT on), on a Windows laptop
(WSL 2). Times are the median of five warm runs; run-to-run noise is about
±25% for the slower cases, so only differences well beyond that count.

The main dataset is 132,000 memories at 1,536 dimensions (`vector`) in one
namespace: one entity of 30,000 ("large"), one of 2,000 ("mid") and 1,000 of
100 ("small"), written over a year with all entities interleaved in the
heap, 13,200 superseded and 132,000 audit events. Embeddings are 256 random
cluster centers plus noise, and one memory in ten is a near-copy of another.
The table is 1.09 GB (vectors are stored in TOAST), the HNSW index 1.01 GB,
the GIN 9.1 MB, the scope index 968 kB.

| Index | Query | With | Without |
|---|---|---|---|
| HNSW | vector search, large entity | 2–11 ms, 1,200–6,400 buffers (two query vectors) | 322 ms, 111,000 buffers (reads and sorts the entity) |
| scope | vector search, small entity | 1.5 ms, 440 buffers | 65 ms, 9,600 buffers (table scan) |
| GIN | keyword search, large entity | 8.0 ms, 1,900 buffers | 24 ms, 8,900 buffers |
| `superseded_by` | delete one memory | 0.4 ms | 80 ms (30 ms of it the foreign-key check, the rest the dependents check) |
| `superseded_by` | prune 3,000 superseded memories of the large entity | 159 ms | 96 s (3,000 foreign-key checks, each a table scan) |
| events scope | audit page, large entity | 0.08 ms | 31 ms (table scan and sort) |
| primary key | `get` by id | 0.05 ms, 4 buffers | (needed by the foreign key) |
| scope + key | keyed `add` | 2.6 ms, the `ON CONFLICT` arbiter | (needed for correctness) |

What each index costs a write, measured on one 250-row `addMany` chunk
inserted into the large entity:

| Indexes present | Time |
|---|---|
| All (default) | 268 ms |
| All but HNSW | 22 ms |
| Only the primary key and the scope + key index | 13 ms |

HNSW is about 1 ms per inserted memory at this size: each insert searches
the graph for the new vector's neighbors. Dropping the GIN, the scope index
or the `superseded_by` index alone changes the chunk by less than the noise
(219–283 ms). The other indexes together cost about 9 ms per 250 rows.

How the planner uses them:

- A small entity's vector search reads its 100 rows through the scope index
  and sorts them, which is exact (1.5 ms); a mid entity's 2,000 rows take
  23 ms the same way. The large entity's search uses HNSW (see
  [filtered vector search](#filtered-vector-search) for recall).
- A small entity's keyword search for a common word combines the scope
  index with the GIN (`BitmapAnd`), whose bitmap covers every row in the
  table with the word: 1.2 ms, against 0.3 ms with the scope index alone.
  The planner's choice; the loss is under a millisecond.
- `prune` of a large entity hashes the candidates and scans the table
  twice, once for dependents outside the selection and once for the delete
  (159 ms for 3,000 rows); the foreign-key checks still use the
  `superseded_by` index.
- Without the stored `content_tsv`, computing `to_tsvector` per row took
  209 ms for the large entity's keyword search when `0003` was measured.

No `(namespace, entity_id, kind)` index. With one, keyword search with a
`kinds` filter takes 0.12 ms instead of 1.2 ms on a small entity and 1.9 ms
instead of 6.4 ms on the large one; the HNSW path does not use it, and its
write cost is lost in HNSW's. The saving is a few milliseconds on one kind of
query, so it stays out until an application shows a `kinds`-heavy workload.

Audit pages of one entity read `mnemocyte_events_scope_time_idx`
backwards with no sort (0.08–0.17 ms). `pruneAuditLog` reads it forwards in keyset batches; a
separate `(timestamp)` index was measured and left out (see
[maintenance.md](./maintenance.md#retention)).

At 3,072 dimensions (`halfvec`, 42,000 memories: the large and mid entities
and 100 small ones) the HNSW index is 328 MB next to a 355 MB table and
builds in 23 s; a large-entity search takes 2.6 ms against 303 ms without
it, and a small entity's 1.4 ms through the scope index.

The scope + key rows above were measured on `0003`'s index. The `keyindex`
phase measures `0005`'s (2026-12-03, Postgres 18.6 and 17.11 with
pgvector 0.8.7, same image settings): 1,000,000 memories without
embeddings, one entity of 30,000 and the rest in entities of 100, a third
each with no agent, an agent, and an agent and session, every one keyed
(extraction keys every memory it saves). The table starts with `0003`'s
index only, as 1.5 left it.

| Query | Index setup | Postgres 18 | Postgres 17 |
|---|---|---|---|
| `CREATE UNIQUE INDEX` of `0005` | | 1.54 s, index 47.2 MB (`0003`'s: 69.7 MB) | 1.62 s |
| `get({ key })`, every scope, custom and generic plan | both, or `0005`'s alone | 0.03–0.05 ms, 4 buffers | 0.02–0.04 ms, 4 buffers |
| 1.5's `get({ key })` (`agent_id IS NULL`) | `0005`'s alone | 0.04–0.05 ms, 7–19 buffers (skip scan) | 0.23–0.70 ms, 40–147 buffers |
| keyed `add` of an existing key, arbiter `scope_key_expr_idx` | both, or `0005`'s alone | 0.36–0.39 ms | 0.33–0.34 ms |

On `0005`'s index alone, 1.5's `IS NULL` and `=` filters do not match the
`coalesce` expressions, so only `namespace`, `entity_id` and `key` bound
the scan: Postgres 17 reads the entity's index entries in order until it
reaches the row, and 18's skip scan jumps over most of them. The
`coalesce` form `getMemoryByKey` sends reads four buffers on both, one
index probe; the gap grows with the entity.

`kind` and `importance` are plain `text` with no `CHECK` constraint; the
library validates them before writing.

## Ids

Memory and event ids are UUIDv7 strings generated in JavaScript
(`createUuidV7` in `memory/records.ts`): 48 bits of Unix milliseconds, then
random bits. They sort roughly by creation time, so primary-key inserts stay
near the right edge of the btree instead of hitting random pages as UUIDv4
does. Postgres has `uuidv7()` only from version 18, and CI also runs 17.

Audit events written by a `delete` or `prune` are the exception: the
statement cannot know in advance how many events it writes, so it builds
each id in SQL (`sqlUuidV7` in `src/db/sql.ts`): the event time's Unix
milliseconds over the first 48 bits of a `gen_random_uuid()` (core since
Postgres 13), with the version nibble set to 7. `add`, `addMany`, `update`
and `consolidate` pass ids generated in JavaScript, one per row.

Every statement casts id parameters with `$n::uuid` and selects ids with
`::text`, so drivers that type string parameters as `text` work and every
driver returns ids as strings. An id that is not a canonical UUID cannot
match a row: `delete` and `update` report `NOT_FOUND`, `get` returns `null`,
lookups skip it without a query,
and an audit cursor with such an id throws `"VALIDATION"`.

## Scope

Rows carry `namespace`, `entity_id`, `agent_id` and `session_id`, and
memories an optional `key`. Every query in `db/queries/` takes a scope,
through the predicates in `db/scope.ts` that the libSQL backend shares:
`visibilityConditions` for reads and writes by id (the scope plus shared
rows), `selectorConditions` for `deleteScope`, `prune`, `stats` and audit
listings (set fields match exactly, omitted ones match anything). The rules,
the keyed `INSERT … ON CONFLICT`, `list` pagination and `update` are in
[scopes.md](./scopes.md).

## Migrations

No migration file runs `CREATE EXTENSION`; pgvector is enabled by an admin
or, on request, by `migrate()` (see
[enabling pgvector](#enabling-pgvector)). The SQL
lives in `migrations/`; `migrate()` runs the same SQL from
`src/db/migrations/bundled.ts` (see [the runner](#the-migrate-runner)).
Files in `migrations/`:

| File | What it does |
|---|---|
| `0000_initial.sql` | Creates memories and events tables, the self FK and the four indexes, with `vector(1536)`. |
| `0001_add_mnemocyte_meta.sql` | Creates `mnemocyte_meta(key, embedding_dimensions)` and inserts `('installation', 1536)`. |
| `0002_add_embedding_model.sql` | Adds `mnemocyte_meta.embedding_model` and backfills it when the stored memories use exactly one model. |
| `0003_schema_v2.sql` | Scope columns, `key`, `type` → `kind`, text ids → uuid, `content_tsv`, the new indexes, `mnemocyte_meta.vector_type`. |
| `0004_audit_memory_id.sql` | Adds the generated `mnemocyte_events.memory_id` and `mnemocyte_events_memory_idx`. |
| `0005_scope_key_expression_index.sql` | Adds `mnemocyte_memories_scope_key_expr_idx`, the `coalesce` key index; `0003`'s stays. |
| `0006_drop_old_scope_key_index.sql` | Drops `0003`'s `mnemocyte_memories_scope_key_idx` when the installation has it. |
| `fresh-install.sql` | The final schema of `0000`→`0006` in one file, rendered at 1536 dimensions. Only for an empty database. |
| `0000_initial.sql.template` | The same final schema with `{{EMBEDDING_DIMENSIONS}}`, `{{VECTOR_TYPE}}` and `{{TEXT_SEARCH_CONFIG}}`. Repository only: `mnemocyte sql --dimensions N` prints it rendered. |

The tarball ships `migrations/*.sql` only (`files` in `package.json`); a
package test checks the packed folder against the repository's `.sql`
files. The numbered migrations are the files named `NNNN_name.sql`, in
order, with no gap from `0000`; there is no journal.

`0003` in detail:

- It converts ids with `CASE WHEN id ~* '<uuid pattern>' THEN id::uuid ELSE
  md5(id)::uuid END`, for `id`, `superseded_by`, event ids and the
  `memoryId` / `supersededBy` strings in event metadata. The mapping is
  deterministic, so applications can convert ids they stored with the same
  expression.
- The self FK is dropped before the type change and recreated after it, with
  the same name, which the delete path matches on.
- Postgres 18 stores `NOT NULL` as named constraints and keeps
  `mnemocyte_memories_type_not_null` through the column rename; a `DO` block
  renames it to `…_kind_not_null` when it exists, so upgraded and fresh
  catalogs match. Postgres 17 has no such constraint and skips it.
- The type changes and the new stored column share one `ALTER TABLE`, so
  each table is rewritten once. The rewrite takes `ACCESS EXCLUSIVE` and
  rebuilds every index, including HNSW.
- `namespace` is added with `DEFAULT 'default'` (Postgres fills existing
  rows from the catalog without a rewrite) and the default is dropped right
  after, so a write that forgets the namespace fails.
- The first statement is `ADD COLUMN "namespace"`, so running it twice fails
  at once with `42701` and, inside one transaction, changes nothing. The
  integration tests rely on this (`test/integration/schema-v2.ts`).

`0004` in detail (decision 49):

- One `ALTER TABLE … ADD COLUMN "memory_id" uuid GENERATED ALWAYS AS (…)
  STORED`, then `CREATE INDEX "mnemocyte_events_memory_idx"`. Adding a
  stored generated column rewrites `mnemocyte_events` under `ACCESS
  EXCLUSIVE` and rebuilds its indexes, so audit reads and audited writes
  wait for the rewrite and the index build. Memory reads and writes with
  audit off do not touch the table and do not wait; `deleteScope` deletes
  the scope's events, so it waits too. With the `history` phase of `pnpm
  bench:postgres` on 1,000,000 events (a 150 MB table, the dataset of
  [maintenance.md](./maintenance.md#one-memorys-history)), the rewrite took
  8.5 s and the index 1.1 s; the table grew to 166 MB and the index is
  56 MB.
- The rewrite is also the backfill. A plain column filled by one `UPDATE`
  and written by the client takes row locks instead, but writes a new
  version of every row, leaves the old ones for `VACUUM` (the Postgres
  `UPDATE` docs recommend batches for large updates) and breaks audited
  writes of a client upgraded before `migrate` runs; decision 49 has its
  numbers.
- No `CREATE INDEX CONCURRENTLY`: it cannot run inside a transaction
  block, and the runner applies each migration in one transaction. It would
  gain nothing here anyway, because the rewrite in the same step already
  holds `ACCESS EXCLUSIVE`.
- The first statement is `ADD COLUMN "memory_id"`, so a second run fails
  at once with `42701` and changes nothing, like `0003`.

`0005` in detail (decisions 80 and 110):

- One `CREATE UNIQUE INDEX "mnemocyte_memories_scope_key_expr_idx" …
  (namespace, entity_id, coalesce(agent_id, ''), coalesce(session_id, ''),
  key) WHERE key IS NOT NULL`, the shape of the libSQL backend's key index,
  written as drizzle-kit writes it, so `generate --adapter drizzle` declares
  the same index (see [cli.md](./cli.md#generate)).
- A plain `CREATE INDEX` takes a `SHARE` lock on `mnemocyte_memories`:
  reads, searches and `get` go on, while `add`, `update`, `delete`, `prune`
  and the access tracking of recall (an `UPDATE`) wait for the build. With
  the `keyindex` phase of `pnpm bench:postgres` on 1,000,000 memories, all
  keyed, the build took 1.54 s on Postgres 18 and 1.62 s on 17; the partial
  index holds keyed rows only, so a table with fewer keys builds faster. No
  `CONCURRENTLY`, as for `0004`.
- `0003`'s `NULLS NOT DISTINCT` index stays until `0006` drops it, so in
  between every keyed write maintains both. A fresh install, a `migrate()`
  fresh install and `generate --adapter drizzle` have only `0005`'s.
- While both exist, concurrent first writes of one key in one scope race:
  Postgres checks a unique index that `ON CONFLICT` does not name with an
  immediate check (`UNIQUE_CHECK_YES` in `ExecInsertIndexTuples`,
  `execIndexing.c`), which waits for the other transaction and then fails
  with `23505`, while the one it names takes the speculative insertion
  that turns the conflict into an update. The client does not retry, so
  the losing `add` throws `"DB"`; the race ends when `0006` drops the old
  index. Decision 110 has the measurements and the retry earlier releases
  ran.
- On a schema before `0005` an insert without keys has no `ON CONFLICT`
  and still writes; a keyed one fails with `42P10` (no index matches its
  target), which becomes `"MIGRATION"` (`SCHEMA_MISSING`, see
  [errors](#errors)).
- `update` reports a key collision on `0005`'s index as `"CONFLICT"`
  (`KEY_IN_USE`). Postgres checks indexes in OID order, so while `0003`'s
  older index exists it names that one, which becomes `"DB"`.
- A second run fails at once with `42P07` (the index exists) and changes
  nothing.
- Tests: `test/integration/scoped-api.test.ts` runs five concurrent first
  adds of one key on a migrated schema. `test/contract/drizzle-schema.test.ts`
  upgrades the 1.5.0 schema file.

`0006` in detail (decisions 80 and 111):

- One `DO` block that finds the schema of the `mnemocyte_memories` table
  the name resolves to and drops `mnemocyte_memories_scope_key_idx` there
  when it exists. A bare `DROP INDEX IF EXISTS` would look the name up
  along the whole `search_path`: with a [schema name](#schema-name) the
  runner keeps the connection's path after that schema, so on a fresh
  install (which never had the index) it would drop the index of another
  installation in `public`. Checking with `to_regclass` first also avoids
  the notice `IF EXISTS` sends, which postgres.js logs by default.
- A plain `DROP INDEX` takes an `ACCESS EXCLUSIVE` lock on
  `mnemocyte_memories`, the only lock that blocks a plain `SELECT`. The drop
  itself is quick, but it waits for every running statement on the table,
  and every read and write that arrives meanwhile waits behind it. No
  `CONCURRENTLY`: it cannot run in a transaction block, as for `0004`. The
  file sets no `lock_timeout` (decision 111).
- Which clients work before and after it is in decision 111 and the
  changelog's [1.7.0](../../CHANGELOG.md#170---2026-12-04) and
  [1.8.0](../../CHANGELOG.md#180---2026-12-04) entries.
- `installedVersion` reads level 6 from `0005`'s index without `0003`'s,
  so a schema installed untracked from a `fresh-install.sql` or
  `mnemocyte sql` that never had the old index adopts `0006` too, which
  changes nothing there.
- drizzle-kit never declared `0003`'s index (a custom migration created
  it), so `0006` changes nothing in the file `generate --adapter drizzle`
  writes. An installation whose custom migration created the old index
  drops it with one of its own, which the changelog's 1.7.0 `### Schema`
  entry gives; until then `check` reads it as level 5 and reports `0006`
  pending.
- A second run finds nothing to drop and succeeds.
- Tests: `test/contract/scope-key-index.test.ts` (PGlite) writes on a 1.6
  schema, migrates, checks 1.5's insert fails with `42P10`, drops only the
  index of its own installation when `public` has another, and gets
  `"MIGRATION"` for a keyed `add` on a 1.5 schema;
  `test/integration/migrate.test.ts` checks the drop and 1.5's insert on
  Postgres, with `update`'s `"CONFLICT"` before and after; `test/contract/drizzle-schema.test.ts`
  pins `generateMigration` from the 1.6.0 schema file
  (`drizzle-schema-1.6.0.ts.txt`) as empty, and upgrades the 1.5.0 file
  to a fresh install's catalog with the custom `DROP`, with `0006`
  pending in `check` until it runs.

Install paths:

- Any database: `npx mnemocyte migrate` ([cli.md](./cli.md)), which calls
  `migrate({ memory })`, or `migrate({ store, dimensions })` from code.
- Any database, through another migration tool: `mnemocyte migrate
  --dry-run --sql` prints what `migrate` would send to it, tracking rows
  included ([the runner](#the-migrate-runner), "Printed SQL").
- New database, 1536 dimensions: apply `fresh-install.sql`.
- New database, other dimensions: render the template (`mnemocyte sql
  --dimensions N`) and apply the result.
  It already contains the effects of `0001`→`0006`.
- Existing database by hand: the missing numbered migrations in order;
  [guide/postgres.md](../guide/postgres.md#upgrade-an-existing-installation)
  lists them per installed version.

`fresh-install.sql` is generated from the template; a unit test fails if the
two drift, and an integration test compares its resulting catalog (columns
in order, generated expressions, constraints, indexes, metadata) with the
`0000`→`0006` sequence. Another compares a fresh install rendered with
`simple` with `fresh-install.sql` changed to `simple` by
`setTextSearchConfig`'s statements.

To change the schema: write the next numbered migration by hand, update the
template so a fresh install matches the upgraded catalog column for column,
and run `pnpm migration:bundle`, which regenerates the bundled module and
`fresh-install.sql`. Teach `installedVersion` in `src/db/migrations/runner.ts` the object the new
migration adds, so untracked schemas at that level are still adopted. Then
change `renderDrizzleSchema` in `src/cli/drizzle.ts` the same way:
`test/contract/drizzle-schema.test.ts` runs the generated schema through
drizzle-kit and fails until its catalog matches a fresh install, and the
changelog's `### Schema` entry tells drizzle-kit users what their next
`drizzle-kit generate` writes (see [cli.md](./cli.md#generate) and
[DEVELOPMENT.md](../DEVELOPMENT.md#schema-entries)). The package has no
drizzle-orm table definitions, whose inferred types would block
`isolatedDeclarations`, so the Drizzle schema is generated text.

### Adding a migration

Every 1.x migration keeps a client one version older and one version newer
working on both the old and the new schema, in either deploy order. The
client does not check the schema version at run time, so a new client that
writes a new column would fail every write for an app that upgrades the
package before running `mnemocyte migrate`: a break in a minor.

- Prefer columns Postgres computes (generated columns, defaults) over ones
  the client writes, and never name a new column in the `SELECT` lists or
  writes that older schemas also run. Only the feature that needs the
  migration may fail on an old schema, with the usual `"MIGRATION"` error
  (42703). Run-time detection of the column was rejected: it goes stale
  when `migrate` runs while the app is up (decision 49).
- The runner applies each migration in one transaction, so `CREATE INDEX
  CONCURRENTLY` is impossible. Document the `ACCESS EXCLUSIVE` time with
  bench numbers instead.
- An index that `ON CONFLICT` names is part of the client's statements too:
  Postgres rejects a target no index matches with `42P10`, for every row of
  the insert. Replacing one takes a release that keeps both indexes, and a
  client that falls back to the old target on `42P10`, as 1.6 did for
  `0005` (decision 110).

Each new migration touches:

- its level in `installedVersion` / `readCatalogState`;
- the schema template, so fresh and upgraded catalogs match, then
  `pnpm migration:bundle`;
- `renderDrizzleSchema` (`src/cli/drizzle.ts`), or `renderDrizzleSetupSql`
  when drizzle-orm cannot express the change;
  `test/contract/drizzle-schema.test.ts` fails until the catalogs match
  (decision 52);
- a test in `test/contract/drizzle-schema.test.ts` that pins what
  drizzle-kit's `generateMigration` writes from the previous release's
  schema file to the new one, and a `### Schema` entry in `[Unreleased]`
  that names the migration file, says what those statements are and
  whether they rewrite a table or drop a column. `release:check` fails
  without the entry ([DEVELOPMENT.md](../DEVELOPMENT.md#schema-entries),
  decision 108);
- every integration test's migration list (`test/integration/*.ts`,
  `schema-v2.ts`), whose first statement must fail on a rerun (`42701`,
  `42P07`) or, like `0006`'s, change nothing;
- the "N of N applied" CLI expectations in `test/contract/cli.test.ts`,
  `test/package/cli.test.ts` and `test/integration/cli.test.ts`;
- the docs that list migrations: this file (the table above, install
  paths, adoption and a detail section), `guide/postgres.md` (upgrade
  table), `guide/upgrading.md`, and the example outputs in `guide/cli.md`
  and `guide/getting-started.md`.

### The `migrate()` runner

`migrate(input)` is exported from the root `mnemocyte` import and calls the
store's `migrate` method; the Postgres one is `runPostgresMigrations` in
`src/db/migrations/runner.ts`. The root bundle contains no SQL: it reaches
the runner only through a store from `mnemocyte/postgres` or the lazily
loaded backend of `store: client`.

- **Input.** Either `{ memory }` or `{ store, dimensions? }`, plus
  `createExtension?`, `dryRun?` and `signal?`; both or neither of `memory`
  and `store` is `"VALIDATION"`, and the TypeScript union rejects them too.
  `createMemory` attaches the client's store and embedder under the
  non-enumerable `Symbol.for("mnemocyte.memory-client")` key
  (`src/memory/client-internals.ts`), so they stay out of `Object.keys`,
  spreads and JSON, and a client from one copy of the package works with
  `migrate` from another, like the store envelope. `migrate` reads
  `embedder.dimensions` from it, rejects an explicit `dimensions` that
  differs (`"CONFIG"`) and checks the 1–4,000 bound under the name
  `embedder.dimensions`. An in-memory store resolves with empty lists.

- **Bundled SQL.** `scripts/bundle-migrations.ts` (`pnpm migration:bundle`)
  writes every numbered migration and the template into `bundled.ts` as
  template literals, failing on a gap or a repeated number, and renders
  `fresh-install.sql` from the template at 1536 dimensions. Reading `migrations/` at runtime through `import.meta.url` would
  break in bundlers and serverless builds that do not copy the folder. Unit
  tests fail when the module differs from the script's output or from the
  `.sql` files, and when `renderInitialSchema(1536)` differs from
  `fresh-install.sql`.
- **Tracking table.** `mnemocyte_migrations(version integer PK, name text,
  applied_at timestamptz)`, in the same schema as the other tables (bare,
  or qualified with the [schema name](#schema-name)), so each schema is an
  installation with its own versions. The runner creates it on its first call, after checking with
  `to_regclass` that it is missing (`CREATE TABLE IF NOT EXISTS` would send a
  notice on every later call, and postgres.js logs notices by default). It is
  not part of `fresh-install.sql` or the template.
- **One transaction per step.** The runner loops over
  `SqlExecutor.transaction`. Each transaction first runs
  `pg_advisory_xact_lock(7885351518266947956)` ("mnemocyt" in ASCII), then
  reads the tracking table and does one step: a fresh install, an adoption,
  or one numbered migration. The lock is transaction-level because a
  session-level `pg_advisory_lock` must be released on the connection that
  took it, which a pooled executor does not guarantee, and transaction-mode
  poolers do not support session locks. Under `READ COMMITTED` every
  statement after the lock sees what a concurrent caller committed before
  releasing it, so the second caller finds the step done.
- **Statements one at a time.** Each migration is split on
  `--> statement-breakpoint` and every statement is sent with `tx.query`, so
  drivers that use the extended query protocol (one statement per query)
  work. A statement failure becomes `"MIGRATION"` naming the migration, with
  the driver error as `cause`; the transaction rolls back.
- **Inspection.** Every transaction starts with `inspect`: the lock, the
  dimensions check, the `textSearchConfig` check when one is given, the
  tracking table, then, without tracked versions, the
  catalog level and, for a fresh install, the
  [schema name](#schema-name) checks and `pg_extension`. Every catalog read
  goes through `to_regclass` with the same (qualified or bare) name the
  queries use. It returns
  `fresh`, `untracked` or `tracked` and throws every error a run raises
  before its first change, so a real step and a dry run share them.
- **Fresh install.** With no Mnemocyte tables, the runner requires
  `dimensions` (`"VALIDATION"`), checks `pg_extension` for `vector`, runs
  the template rendered for those dimensions (`halfvec` above 2,000) and
  the [text search configuration](#text-search-configuration), and
  records `0000`→`0006`. With a schema name, the schema is created first
  when it is missing, and the template runs with the schema first on
  `search_path`. A missing pgvector is `"MIGRATION"` unless
  `createExtension` is set; see the next section.
- **Adoption.** With tables but an empty tracking table, `installedVersion`
  reads the level from the catalog: `mnemocyte_memories` and
  `mnemocyte_events` (`0000`), `mnemocyte_meta` (`0001`),
  `mnemocyte_meta.embedding_model` (`0002`), `mnemocyte_memories.namespace`
  (`0003`), `mnemocyte_events.memory_id` (`0004`),
  `mnemocyte_memories_scope_key_expr_idx` in the memories table's schema
  (`0005`), the same without `mnemocyte_memories_scope_key_idx` (`0006`).
  Those versions are
  recorded without running; any other
  combination throws `"MIGRATION"`.
- **Dimensions.** Inside each locked transaction the runner reads the
  embedding column's `atttypmod`, which pgvector sets to the declared size
  of `vector(n)` and `halfvec(n)`, and throws `"CONFIG"` when `dimensions` is
  given and differs.
- **Tracking checks.** Recorded versions must be `0…n-1` without gaps, and
  `n` may not exceed the bundled count (a newer Mnemocyte migrated the
  database); both throw `"MIGRATION"`. There are no checksums: the SQL ships
  inside the package and users do not edit it.
- **Planned steps.** `planSteps` turns the inspection into every step a
  run takes, one transaction each, as a list of actions: create the
  schema, create pgvector, create the tracking table, put the schema on
  `search_path`, run a migration's SQL, record migrations as applied or
  adopted. A real step runs the first step's actions and inspects again;
  `summarize` turns actions into the `MigrateResult`.
- **Dry run.** `dryRun` opens one transaction whose first statement is
  `SET TRANSACTION READ ONLY`, so any write would fail instead of landing,
  then takes the advisory lock (allowed in a read-only transaction), so it
  waits for a running step and reports what is left after it. It
  summarizes every planned step: the remaining tracked migrations, or
  the adopted and pending ones, or every migration for a fresh install,
  with `extensionCreated` true when pgvector is missing and
  `createExtension` is set. It creates no tracking table. It cannot see a
  statement that would fail on data, and it does not check whether the role
  may create the extension.
- **Printed SQL.** `planPostgresMigrationSql`, behind
  `MemoryStore.migrationSql` and `mnemocyte migrate --dry-run --sql`
  (decision 109), inspects as a dry run does and renders every planned
  step as SQL for another tool to run in one transaction: the advisory
  lock first, then `CREATE EXTENSION IF NOT EXISTS vector` and
  `CREATE SCHEMA IF NOT EXISTS`, then, with a schema name, the runner's
  `set_config('search_path', …, true)` once and a `DO` block that raises
  when `current_schema()` is not the schema (outside a transaction the
  setting ends with its own statement), then the tracking table
  (`IF NOT EXISTS`), the migrations' statements and one multi-row
  `INSERT` per recorded group, with values written as literals. No
  `BEGIN` or `COMMIT`: the other tool's transaction holds them. A fresh
  install plans with `portable`, so it creates pgvector, the schema and
  the tracking table even when this database has them, and works on any
  empty database. A role without superuser may run
  `CREATE EXTENSION IF NOT EXISTS vector` when pgvector is installed (an
  integration test runs the fresh-install SQL as such a role). Tests:
  `test/contract/migration-sql.test.ts` applies the SQL on PGlite for a
  fresh install, a schema name, untracked and tracked databases and
  compares the catalog with `migrate()`'s, and checks the guard; the
  integration test applies it on Postgres.
- **Other tools.** Flyway, dbmate, Knex, node-pg-migrate, the Supabase
  CLI and Prisma Migrate applied the printed files; what each needs is in
  [guide/migration-tools.md](../guide/migration-tools.md), and decision
  109 has what the guide leaves out.
- **Inspection without changes.** `inspectPostgresInstallation`
  (`src/db/migrations/inspect.ts`), behind `MemoryStore.inspectInstallation`
  and the CLI's `check`, reads the same catalog facts with the runner's
  `readAppliedVersions`, `readCatalogState`, `installedVersion` and
  `assertContiguous`, without the lock or a transaction; see
  [cli.md](./cli.md#check).
- **Limits.** Stateless HTTP drivers (Neon's `neon()`, a batch-only
  `SqlExecutor`) have no `transaction`, so they cannot migrate or dry-run;
  the `"CONFIG"` message names Neon's `Pool` and the CLI, which opens a
  connection of its own for such a store (`MemoryStore.directConnection`;
  see [cli.md](./cli.md#stores-without-transactions)).
  There is no `lock_timeout`: `0003`, `0004` and `0006` wait for their
  `ACCESS EXCLUSIVE` locks, and `0005` for its `SHARE` lock, as long as
  the server allows, and while one waits, statements queued behind it on
  the same table wait too.
  Every step is one transaction, so a migration cannot use `CREATE INDEX
  CONCURRENTLY`.

### Enabling pgvector

`createExtension: true` lets a fresh install run `CREATE EXTENSION IF NOT
EXISTS vector` (no `SCHEMA` clause, so pgvector's objects go into the first
schema on `search_path`, normally `public`; with a [schema name](#schema-name)
it runs before that schema is put on `search_path`). It is off by
default (decision 20): pgvector's control file is not marked
`trusted`, so only a superuser, or a provider's admin role, may create it.

- It runs only on the fresh-install path, after `pg_extension` shows
  `vector` missing, so an installed pgvector gets no statement and no
  notice. Once Mnemocyte tables exist the `vector` column depends on the
  extension, so the existing-installation paths never look.
- It runs inside the fresh install's locked transaction, before the schema.
  `CREATE EXTENSION` is transactional: a schema that fails takes the
  extension with it, and concurrent callers take turns at the lock, so two
  of them never race to insert the same `pg_extension` row.
- SQLSTATE `42501` (`insufficient_privilege`: "permission denied to create
  extension") becomes `"MIGRATION"` with a message to have an admin run
  `CREATE EXTENSION vector;`; `0A000` ("extension is not available": the
  server lacks pgvector's files) becomes `"MIGRATION"` saying so; anything
  else becomes `"MIGRATION"` "CREATE EXTENSION vector failed". The driver
  error is the `cause` each time.
- `extensionCreated` in the result is true when the call ran it.

## Schema name

`postgresStore({ client, schemaName })` keeps the tables in one schema
(decision 51). The code is in `src/db/tables.ts`.

- **Validation.** `assertSchemaName` runs when `postgresStore` is called:
  `^[a-z_][a-z0-9_]*$`, at most 63 characters (Postgres truncates a longer
  identifier silently), not starting with `pg_` (reserved for system
  schemas). Anything else is `"CONFIG"` (`INVALID_OPTION`). The CLI's
  `--schema` uses the same check. Lower case only, so the name works
  unquoted in `psql`; the quoting would accept more, so this can widen
  later without a break.
- **Names.** `postgresTables(schema)` gives the four table names:
  `mnemocyte_memories` without a schema, or
  `"memory".mnemocyte_memories` with one (the schema always quoted, so
  a keyword such as `user` works). Every query in `src/db/queries/` takes
  them as its second parameter and uses them for `FROM`, `JOIN`, `INTO`,
  `UPDATE` and `DELETE FROM`. Column references such as
  `mnemocyte_memories.id` stay bare: Postgres resolves them against the
  `FROM` item, qualified or not. Index and constraint names are unchanged
  (an index lives in its table's schema), so `SCOPE_KEY_INDEX` and the
  survivor foreign key name still match driver errors.
- **Catalog reads.** `regclass(name)` is `to_regclass('<name>')` with the
  same text; it returns null for a missing table and for a missing schema.
  `readCatalogState`, `readAppliedVersions`, the dimension and
  `content_tsv` reads, and `inspectPostgresInstallation` take the names,
  so `check` and `migrate` look only in the store's schema.
- **Bundled SQL stays bare.** Numbered migrations and the template name
  tables without a schema, so `psql` users can apply them. For a named
  schema the runner sends `set_config('search_path', '"memory", ' ||
  current_setting('search_path'), true)` (a `SET LOCAL`) inside the step's
  transaction, before the SQL: bare names create and change tables in the
  schema, and the rest of the path still finds pgvector's `vector` type
  and operators, wherever the extension lives. The setting ends with the
  transaction, which also suits transaction-mode poolers. The one
  qualified name, `"public"."mnemocyte_memories"` in the self foreign key
  of `0000`, `0003` and the template, is replaced with the schema's by
  `qualifySelfReference`. Future migrations must keep table names bare.
- **Creating the schema.** Only on the fresh-install path, under the lock,
  in the same transaction: `pg_namespace` is checked first (no
  `IF NOT EXISTS`, which sends a notice), then `CREATE SCHEMA "memory"`,
  the tracking table, `CREATE EXTENSION` when asked, then `SET LOCAL
  search_path` and the template. The extension comes before the
  `search_path` change, because `CREATE EXTENSION` without `SCHEMA` puts
  pgvector into the first schema on the path. `42501` (no `CREATE` on the
  database) is `"MIGRATION"` (`MIGRATION_FAILED`) with the
  `CREATE SCHEMA … AUTHORIZATION` an admin can run. `schemaCreated` in the
  result says it ran; dry runs report it. No flag guards it, unlike
  `createExtension`: the caller named the schema, and the privilege is the
  database's own, not a superuser's.
- **An installation elsewhere.** Before a fresh install into a named
  schema, the runner resolves the bare `to_regclass('mnemocyte_memories')`.
  When it finds the table in another schema, that is the installation a
  client without `schemaName` uses, so it throws `"CONFIG"`
  (`INSTALLATION_ELSEWHERE`) and changes nothing, rather than leave the
  app's memories behind next to an empty new install. Naming that same
  schema (`schemaName: "public"`) is no fresh install and passes. A second
  installation next to one on `search_path` is installed from
  `mnemocyte sql --schema` and then adopted.
- **The lock.** One advisory key for every schema. Migrations of two
  schemas take turns, which costs little since they are rare; decision 51
  says why a key per schema was not taken.
- **Moving.** Not done by `migrate`. The guide's recipe takes the advisory
  lock and runs `ALTER TABLE … SET SCHEMA` on the four tables in one
  transaction; indexes and constraints move with their tables, and the
  self foreign key references the table by OID, so it follows. Tested on
  PGlite and on Postgres 17 and 18.
- **Without `schemaName`** queries, catalog reads and the tracking table
  use the bare names and `search_path`, so such a client sees an
  installation in a named schema only when its role's `search_path`
  includes the schema.
- **`createMemory({ store: sql })`** has no schema option: the shortcut
  stays the default, and `postgresStore` is where store options go.
- **Tests.** `test/db/tables.test.ts` (names, validation, rendering),
  `test/contract/schema-name.test.ts` (PGlite: fresh install, adoption and
  `0004` inside a schema, the guard, the move, two installations), the
  whole store contract on PGlite and on postgres.js with the tables off
  `search_path` (a bare name there fails with `42P01`), and
  `test/integration/schema-name.test.ts` (catalog equal to a `public`
  install, concurrent first runs, the move, the CLI).

## Text search configuration

`content_tsv` is `to_tsvector('<config>'::regconfig, content)`, a stored
generated column with a GIN index. The configuration (`english` by
default) is chosen at install time and can be changed later by a rewrite
(decision 50). The code is in `src/db/text-search.ts` and
`src/db/migrations/text-search.ts`.

- **Named, never the default.** Postgres accepts only immutable functions
  in a generated column, and the one-argument `to_tsvector(text)` follows
  `default_text_search_config`, a setting that differs between servers
  (initdb picks it from the locale; the built-in default is `simple`). So
  the expression always names the configuration.
- **The column is the record.** Nothing in `mnemocyte_meta` repeats the
  name, so the two cannot disagree after a manual `ALTER`, and no
  migration was needed: every schema since `0003` has the column. Readers
  take `pg_get_expr` of the column's `pg_attrdef` entry and parse
  `to_tsvector('<name>'::regconfig, content)` (`parseContentTsvExpression`).
  The name inside the literal is `regconfig`'s output: schema-qualified
  only when the schema is not on `search_path`, quoted when it needs
  quotes, with `'` doubled. Any other shape is `"MIGRATION"`
  `SCHEMA_UNRECOGNIZED` for search, `setTextSearchConfig` and `migrate`
  with `textSearchConfig`, and `invalid` for `check`. `pg_depend` cannot
  replace the parse: built-in configurations are pinned objects, for
  which Postgres records no dependency.
- **Query time.** The store reads the configuration once, before its first
  keyword search, and caches it like `vector_type`; a failed read is not
  cached. `lexicalSearch` sends it as a parameter,
  `websearch_to_tsquery($n::regconfig, $q)`. With the unnamed statements
  every adapter uses, Postgres plans with the values and folds the call to
  a constant `tsquery`, so the plan matches the old literal one (the
  `textsearch` bench phase checks that the GIN is used). A store that runs
  `setTextSearchConfig` updates its cache; every other store keeps the old
  name until its process restarts, which costs weaker keyword matches, not
  errors. A per-query catalog lookup would avoid that, at the cost of a
  `pg_get_expr` and a regex in every keyword search.
- **Fresh install.** `migrate({ textSearchConfig })` resolves the name in
  the locked transaction with `$1::regconfig::text`, which gives the
  canonical name, and `renderInitialSchema` writes it into the template's
  `'{{TEXT_SEARCH_CONFIG}}'` as a string literal (DDL takes no
  parameters). A name that does not resolve (SQLSTATE `42704`, `3F000`,
  `0A000`, `42601`, `42602` or `22P02`) is `"VALIDATION"`. The failed cast
  aborts the transaction, which the error then rolls back.
- **Existing installation.** With `textSearchConfig`, `migrate` compares
  OIDs (`$1::regconfig::oid = $2::regconfig::oid`), so `Simple` and
  `pg_catalog.simple` match `simple`, and a different configuration is
  `"CONFIG"` `TEXT_SEARCH_CONFIG_MISMATCH` before any step, dry runs
  included. A schema from before `0003` has no column yet and counts as
  `english`, which `0003` creates. Without the option nothing is compared.
- **Changing it.** `setTextSearchConfig` (`setPostgresTextSearchConfig`)
  runs one transaction: `SET TRANSACTION READ ONLY` for a dry run, the
  migration advisory lock, a check that every bundled migration is applied
  (tracked, or untracked and current), the name check, then the rewrite:
  - Postgres 17+: `ALTER COLUMN content_tsv SET EXPRESSION AS (…)`, which
    keeps the column's position and its index.
  - Postgres 15 and 16 have no `SET EXPRESSION`: `DROP COLUMN` and
    `ADD COLUMN … STORED` in one `ALTER TABLE` (one rewrite), then the GIN
    index again, which the drop removed. `content_tsv` was the last
    column, so it still is; only `attnum` has a gap. The version comes from
    `server_version_num`. CI runs both statement lists on 17 and 18 (the
    older one works there too), and the whole path ran once on Postgres 16.
  - `ANALYZE mnemocyte_memories (content_tsv)`, because the rewrite drops
    the column's statistics, which the planner uses to estimate a keyword
    match, and autovacuum counts changed rows, not rewrites.

  Either rewrite takes `ACCESS EXCLUSIVE` on `mnemocyte_memories` and
  rebuilds every index on it, HNSW included. Measured below.
- **Not a migration.** The numbered migrations are one sequence for every
  installation; a per-installation value does not fit it, and the
  tracking table would not record it.

Measured with the `textsearch` phase of `pnpm bench:postgres` on the main
dataset of [indexes measured](#indexes-measured) (132,000 memories at
1,536 dimensions, a 1.09 GB table and a 1.01 GB HNSW index; Postgres 18.6
and pgvector 0.8.7 in Docker, default settings, 2026-11-16):

| Change `english` → `simple` | Time |
|---|---|
| `setTextSearchConfig`, `maintenance_work_mem` 64 MB (the default) | 260 s |
| `SET EXPRESSION`, `maintenance_work_mem` 1 GB (rolled back) | 62.3 s, `ANALYZE` 0.1 s |
| `DROP` + `ADD COLUMN`, 1 GB (rolled back) | 59.5 s, GIN index 0.4 s, `ANALYZE` 0.1 s |

Building the HNSW index alone took 48.5 s at 1 GB when the dataset was
loaded, so the HNSW rebuild is most of each rewrite, and at 64 MB its graph
no longer fits in memory. The guide suggests raising
`maintenance_work_mem` for the role that runs the change. Sizes did not
change (the synthetic content tokenizes the same under both
configurations). Keyword search used the GIN index before and after:
0.95 ms and 0.70 ms for a 100-memory entity, 4.8 ms and 4.3 ms for the
30,000-memory one (median of five), with the same buffers.


## Installation metadata

`mnemocyte_meta` is the source of truth for the vector space. Before `add`,
`addMany`, `search`, `context`, `findDuplicates` and an `update` that changes
content, the store reads
it and:

- rejects with `"MIGRATION"` when the table or a column is missing (the
  migrate hint under [Errors](#errors)), or when `vector_type` is not
  `vector` or `halfvec`;
- when the row is missing (drizzle-kit installations, a deleted row), reads
  the embedding column's size and type from the catalog
  (`pg_attribute.atttypmod`, which pgvector sets to `n` for `vector(n)` and
  `halfvec(n)`, and `pg_type.typname`), as `inspectInstallation` and the
  runner do, and writes the row with one `INSERT … ON CONFLICT (key) DO
  NOTHING RETURNING`, rereading it when another process was first. The row
  carries the model it would otherwise record (below), so it is written
  only after the size check and the mixed-models check pass. A column
  without a size (`atttypmod` -1) or of another type rejects with
  `"MIGRATION"` / `"INSTALLATION_INVALID"`; such a column cannot hold the
  HNSW index anyway (pgvector: "column does not have dimensions"). A row is
  data, so the client still creates no schema (decision 79). The
  statement runs before the embedder is called, in no transaction;
- rejects with `"CONFIG"` when `embedder.dimensions` differs;
- when `embedding_model` is null, records the single model found in stored
  rows, or the configured model for an empty table, with a conditional
  `UPDATE … WHERE embedding_model IS NULL` so concurrent first writers agree;
  rejects with `"MIGRATION"` when stored rows hold more than one model;
- rejects with `"CONFIG"` when `embedder.model` differs from the recorded one.

While a [switch](#re-embedding) is in progress, the two `"CONFIG"`
mismatches read its `reembed` row (one more query, only on a mismatch) and
name it in the message, and the stored models the check infers from leave
out the switch's model, since the fill labels re-embedded rows with it.

A successful check is cached per store and per `(dimensions, model)`, so one
store value shared by clients with different embedders checks each of them.
A failed check is not cached. `vector_type` is cached with it and decides the
cast on every vector parameter (`$n::vector` or `$n::halfvec`); it is checked
against the two allowed values before it is put into SQL. `insert` and
`update` read it without the check when it is not cached yet; without a row
they take it from the column and write nothing, since only the check knows
the model. `get`,
`list`, `delete`, `deleteScope`, `prune`, `listAuditLog`, `stats` and
updates that leave the content alone skip the check, so cleanup
works on an incompatible installation.

## Re-embedding

`experimental.reembed` (`memory/reembed.ts`, the steps in
`db/queries/reembed.ts`) switches an installation to another embedding
model, of the same size or another (decision 114). It is no numbered
migration: the new column's type depends on the installation's new size,
and a switch can run more than once, so its DDL runs when the caller asks,
as `setTextSearchConfig`'s does. The switch's state is a second row of
`mnemocyte_meta`, key `reembed` (model, size, vector type), which every
older client ignores: they all read `key = 'installation'`.

The steps, each a `StoreReembedding` method of the store:

1. **start**: checks the schema is current (as `setTextSearchConfig`
   does), then, in one `runAtomically` under the migration advisory lock,
   `ALTER TABLE … ADD COLUMN embedding_next vector(n)` (`halfvec(n)` above
   2,000) and the `reembed` row. A nullable column without a default
   changes only the catalog, but takes `ACCESS EXCLUSIVE`, so it waits for
   running statements. A start that loses to another (`42701`, `23505`)
   rereads the row and goes on if it names the same model. With memories
   stored but no model recorded it throws `"MIGRATION"`
   (`INSTALLATION_INVALID`): the labels below could not be told apart.
2. **pending / write**: a memory is pending while it has an embedding and
   its `embedding_model` or `embedding_dimensions` is not the new model's
   (a model that takes a `dimensions` option keeps its name at another
   size); there is no cursor. Each
   batch is a keyset read of the primary key
   (`ORDER BY m.id … LIMIT`, after the batch before; the `m.` keeps
   `ORDER BY` off the `id::text` alias, which would sort), the embedder
   call outside any transaction, and one
   `UPDATE … FROM (VALUES …)` that writes `embedding_next`,
   `embedding_model` and `embedding_dimensions` only where `content` is
   still the text embedded. A write from a process on the old model sets
   the old label again, so the row is pending again; a content change
   that races a batch fails its `content =` check and waits for the next
   pass. `updated_at` and the audit log are not touched.
3. **prepareSwap**: `CREATE INDEX CONCURRENTLY
   mnemocyte_memories_embedding_next_hnsw_idx` on the new column, outside
   a transaction block (`SHARE UPDATE EXCLUSIVE`: writes go on). A build
   that failed leaves an invalid index (`pg_index.indisvalid`), which the
   next run drops with `DROP INDEX CONCURRENTLY` and builds again. A
   client inside a transaction block (`25001`) gets `"CONFIG"`. The
   session's `maintenance_work_mem` decides the build time.
4. **swap**: one `runAtomically` (so a `batch`-only executor runs it
   too): the migration lock, then a `DO` block that takes `LOCK TABLE …
   IN ACCESS EXCLUSIVE MODE` and raises when a memory is still pending
   (the model is a literal there, since a `DO` block takes no parameters,
   and a model containing `$mnemocyte$` is refused). The lock is inside
   the block because postgres.js sends the batch pipelined, in one
   implicit transaction, where Postgres 17 rejects a top-level `LOCK
   TABLE` with `25P01` (18 accepted it). Then `DROP COLUMN embedding` (which
   drops its HNSW index; Postgres marks the column dropped without a
   rewrite), `RENAME COLUMN embedding_next TO embedding`, `ALTER INDEX …
   RENAME TO mnemocyte_memories_embedding_hnsw_idx`, and the
   `installation` and `reembed` rows. A raise rolls it all back, and
   `runReembed` embeds what is left and tries again, three passes in all.
   The store that swapped clears its cached checks and vector type.
5. **cancel**: under the migration lock, `DROP COLUMN embedding_next`,
   the labels the fill wrote (the new model and size) set back to the
   installation's, and the `reembed` row deleted.

With the client already on the installation's model there is no switch:
the same pending read and write go straight to `embedding`, which repairs
memories a stale process wrote after a swap, and mixed models when the
installation records one.

On an installation drizzle-kit manages, the switch changes the column
under drizzle-kit's schema file. For another size, `generate --adapter
drizzle` then replaces that file after a question (`--yes`), and the
`reembed` command, after a swap that changed the size on Postgres, says
so when `inspectInstallation` reads the migrations as `untracked` (a
`psql` installation reads the same, so the note starts with "if").
`test/contract/drizzle-schema.test.ts` diffs the two files with
drizzle-kit 0.31's `generateMigration` after a switch on PGlite:

- From 8 to 12 dimensions it writes one `ALTER TABLE … ALTER COLUMN
  "embedding" SET DATA TYPE vector(12)`. On the switched column the table
  and the HNSW index keep their `relfilenode`: no rewrite and no index
  build. Postgres's `ALTER TABLE` page gives the rule: no rewrite when the
  old type is binary coercible to the new one, and no index rebuild when
  the system can verify the new index is equivalent.
- From 1,536 to 3,072 it writes the same `ALTER` (to `halfvec(3072)`)
  between a `DROP INDEX` and a plain `CREATE INDEX … halfvec_cosine_ops`,
  because the operator class in its snapshot changed. Applied as written,
  they drop the index `reembed` built concurrently and build it again
  without `CONCURRENTLY`, which locks out writes until the build ends.
  `generate`'s steps say to delete both and keep the `ALTER`, and the test
  applies only the `ALTER`.
- Before the switch, with memories stored at 1,536, the `ALTER` fails
  with `expected 3072 dimensions, not 1536`. Read from the 0.31.11 and
  drizzle-orm 0.45.4 sources, not tested: `drizzle-kit migrate` runs
  through the postgres-js, node-postgres, neon-serverless, PGlite or
  Vercel migrator, which apply all pending migrations in one transaction,
  so nothing stays applied. drizzle-orm's `neon-http` `migrate()` runs
  each statement on its own, so the `DROP INDEX` before the `ALTER` stays.

No statement returns `embedding` (memory reads return the
`vectorDistance` they compute), so a type change does not trip
postgres.js's cached statements with "cached plan must not change result
type"; `test/integration/reembed.test.ts` runs statements four at a time
on a pool of four connections before a swap to `halfvec`, and searches
and lists after it.

Measured with the `reembed` phase of `pnpm bench:postgres` on 2026-12-06
(Postgres 18.6 and pgvector 0.8.7 in Docker, default settings, `--shm-size
2g`; the [indexes measured](#indexes-measured) laptop): the main dataset
(132,000 memories, 1,536 dimensions) switched to a model of the same size,
and 42,000 memories switched to 3,072 (`halfvec`). The fill ran as one SQL
`UPDATE` rather than through an embedder; the batch statements were
measured as the library sends them.

| Step | 132,000, 1,536 → 1,536 | 42,000, 1,536 → 3,072 |
|---|---|---|
| start (`ADD COLUMN`, the row) | 14.6 ms | 10.1 ms |
| pending read, first batch / after the middle id | 0.09 / 0.09 ms, 37 buffers, primary key | 0.08 / 0.10 ms, primary key |
| pending read from the first id, only the last 100 pending | 31.8 ms, seq scan | 12.7 ms, seq scan |
| write of one batch of 100 | 475 ms, 82,904 buffers | 232 ms, 60,110 buffers |
| `CREATE INDEX CONCURRENTLY`, `maintenance_work_mem` 64 MB | 243 s, index 1.01 GB | 78.7 s, index 328 MB |
| same at 1 GB | 53.3 s | 25.5 s |
| plain `CREATE INDEX` at 1 GB (rolled back) | 58.3 s | 23.6 s |
| the swap's check, nothing pending | 31.6 ms, seq scan, 18,368 buffers | 13.5 ms, seq scan |
| the swap | 814 ms | 88 ms |
| vector search, large entity, before / after | 2.28 / 1.69 ms, HNSW | 1.05 / 0.92 ms, HNSW |

These are the second of two runs, with the pending predicate as shipped
(model or size); the first, which compared the model alone, gave the same
plans and times within the bench's noise (for example 383 ms for the
same-size batch write, 63.5 s for the 1 GB build, 809 ms for the swap).

- Before the fix to `ORDER BY m.id`, the first batch's read was a
  sequential scan and a sort of every row: 40.8 ms and 9,152 buffers per
  batch (decision 114).
- A batch write costs 4–5 ms per memory, so a full fill of the main
  dataset is 8 to 10 minutes of database time (1,320 batches) on top of
  the embedder's. The buffer counts point to updates that are not HOT,
  which is a reading of the numbers, not a measurement: after `VACUUM
  FULL` the pages have no free space, so each new row version goes to
  another page and every index on the table, the old HNSW index
  included, gets an entry for it.
- `CONCURRENTLY` takes about as long as a plain build (53.3 s against
  58.3 s at 1 GB, 25.5 s against 23.6 s for `halfvec`) and lets writes go
  on, so it is the only path.
- The swap holds `ACCESS EXCLUSIVE` for its check (a sequential scan of
  the heap; the vectors live in TOAST) and the catalog changes.
- `DROP COLUMN` leaves the old vectors on disk: the memories table went
  from 1.09 GB to 2.18 GB (355 MB to 715 MB for the `halfvec` switch).
  Mnemocyte runs no `VACUUM FULL`, which would lock the table; the guide
  says how to reclaim the space.

## Filtered vector search

An HNSW index scan collects `hnsw.ef_search` candidates (40 by default) and
Postgres applies the `WHERE` filters to those afterwards. Without help, a
selective filter (a `kinds` or `tags` filter, or one scope in a large table)
could leave fewer rows than exist, or none. The search vector search
(`vectorSearch` in `src/db/queries/memories.ts`) therefore sends two
statements that run in one transaction (see
[atomic statements](#atomic-statements)):

```sql
SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true),
       set_config('hnsw.ef_search', $1, true);
WITH nearest AS MATERIALIZED (
  SELECT …, embedding <=> $q::vector AS "vectorDistance"
  FROM mnemocyte_memories
  WHERE <scope and filters> AND embedding IS NOT NULL
  ORDER BY "vectorDistance"
  LIMIT $n
)
SELECT * FROM nearest ORDER BY "vectorDistance" + 0;
```

- `set_config(…, true)` is `SET LOCAL`: the settings end with the
  transaction. Inside a caller's transaction they last until that
  transaction ends.
- An iterative scan (pgvector 0.8+) continues past the first candidates
  until `LIMIT` rows pass the filters or `hnsw.max_scan_tuples` (20,000 by
  default) tuples were visited. Mnemocyte leaves `max_scan_tuples` and
  `scan_mem_multiplier` at the server's values. With `strict_order` a later
  pass drops rows closer than ones already returned; `relaxed_order` keeps
  them, so more of the exact nearest rows come back, slightly out of order
  (decision 34).
- The materialized CTE puts them back in distance order. The outer sort
  reads at most `limit` rows. `+ 0` is needed on Postgres 17+, which would
  otherwise take the CTE's output as already sorted and skip the sort (the
  pgvector README's iterative index scans section). The query inside the
  CTE is planned as before, and pgvector's cost estimate does not read
  `iterative_scan`, so the planner's choice of HNSW does not change.
- `ef_search` is `max(40, limit)`, capped at pgvector's maximum of 1,000, so
  one HNSW pass can fill the request. The floor stays at pgvector's default
  because a higher one changes the plan (below).
- Measured with `pnpm bench:postgres` (see
  [indexes measured](#indexes-measured)): a `search` with `limit: 10` (30
  vector rows) on the large entity, over 20 query vectors, against the same
  statement with index scans off, both orderings on the same index build.
  Time is the median over the queries of each query's median of five warm
  runs. "Exact" is the share of the exact rows returned; buffers are the
  mean per query.

  | `ef_search` 40 | 1,536 dims (entity 23% of the table) | same, `kinds` keeping a tenth | 3,072 dims, `halfvec` (entity 71%) | same, `kinds` |
  |---|---|---|---|---|
  | `strict_order` | HNSW, 3.2 ms (p90 24 ms), 2,687 buffers, 82.7% exact | HNSW, 31 ms (p90 122 ms), 13,471 buffers, 61.7% | HNSW, 1.6 ms (p90 10.7 ms), 1,291 buffers, 89.8% | seq scan + sort, 44 ms, 100% |
  | `relaxed_order` + CTE | HNSW, 3.3 ms (p90 5.1 ms), 1,385 buffers, 95.8% | HNSW, 23 ms (p90 35 ms), 10,319 buffers, 80.7% | HNSW, 1.9 ms (p90 2.5 ms), 717 buffers, 91.8% | seq scan + sort, 46 ms, 100% |

  The returned rows are closer too: at 1,536 dimensions 16.2% farther on
  average than the exact rows with `strict_order`, 3.6% with
  `relaxed_order`. The p90 falls because the relaxed scan fills the
  `LIMIT` after visiting fewer tuples.
- A higher `ef_search` is not a safe way to raise recall further. With
  `strict_order` (`relaxed_order` got the same plan at every value):

  | `ef_search` | 1,536 dims | same, `kinds` | 3,072 dims, `halfvec` |
  |---|---|---|---|
  | 40 (default) | HNSW, 3.2 ms, 82.7% | HNSW, 31 ms, 61.7% | HNSW, 1.6 ms, 89.8% |
  | 100 | HNSW, 2.5 ms, 99.3% | scope index + sort, 41 ms, 100% | seq scan + sort, 308 ms, 100% |
  | 200 | HNSW, 2.4 ms, 99.3% | scope index + sort, 49 ms, 100% | seq scan + sort, 353 ms, 100% |
  | 300 | scope index + sort, 346 ms, 100% | scope index + sort, 51 ms, 100% | HNSW, 5.1 ms, 100% |
  | 400 | scope index + sort, 342 ms, 100% | scope index + sort, 46 ms, 100% | HNSW, 6.8 ms, 100% |

  Where HNSW is kept, a higher `ef_search` costs nothing and returns
  closer rows. But pgvector's `hnswcostestimate` sets the HNSW scan's
  startup cost to its total cost times a fraction that grows with
  `ef_search`, and under a `LIMIT` a higher startup cost makes reading the
  scope and sorting look cheaper. Every query at a given value got the
  same plan, and where the planner switches depends on the table: 100–200
  are the best values at 1,536 dimensions and the worst at 3,072. No fixed
  value above 40 kept HNSW on both datasets, so the default stays
  (decision 33). With the `kinds` filter the switch is a gain over
  `strict_order` (exact rows at a better p90), less so over
  `relaxed_order`. Recall at the default varies between builds of the same
  data (92.8%, 87.8% and 82.7% at 1,536 dimensions, 99.8%, 94.8% and 89.8%
  at 3,072, with `strict_order` in three runs), since a parallel HNSW build
  is not deterministic; compare orderings within one run.
- The distance is computed once per row. `ORDER BY` names the selected
  column, and the planner still matches it to the index's ordering operator
  (pgvector needs `ORDER BY` to be a bare distance operator, ascending). The
  score `clamp(1 − distance, 0, 1)` (non-finite → 0) is computed in
  TypeScript with the in-memory backend's `toVectorScore`. Scores fall as
  distance grows, so the rows at or above `minVectorScore` are a prefix of
  the result and are filtered after the `LIMIT` with the same outcome.
- The planner does not always pick HNSW: for a small scope it reads the scope
  index and sorts, which is exact. `test/integration/filtered-vector-search.test.ts`
  drops the scope index in a rolled-back transaction to force the HNSW path,
  checks the plan with `EXPLAIN (ANALYZE, BUFFERS)` (an HNSW index scan and
  one sort, the outer one on `"vectorDistance" + 0`) for `vector` and
  `halfvec`, and checks that the same statement with `iterative_scan = off`
  finds none of the filtered rows.
- `findDuplicates` uses `relaxed_order` too, without a CTE: its pairs are
  thresholded, grouped and sorted afterwards. On its HNSW path it found
  200 of 200 pairs instead of 187, in 21 s instead of 30 s (see
  [maintenance.md](./maintenance.md)).

Before the first vector search each store reads `pg_extension.extversion`
once and rejects pgvector before 0.8.0 with `"MIGRATION"`. Without the check,
an older pgvector would reject `hnsw.iterative_scan` as an unknown setting
(`"DB"`), or, in a session that has not loaded pgvector yet, drop it with a
warning and return too few rows. A failed check is not cached.

Test data needs care: many hand-made vectors at the same distance (for
example one-hot perturbations) can leave parts of the HNSW graph unreachable,
so no `ef_search` finds them. The integration test uses seeded pseudo-random
vectors.

## Connections

Mnemocyte never creates or closes a database client. The application passes
the client it already owns as `createMemory({ store })` (or
`migrate({ store })`), or to `postgresStore({ client })`; either way it
becomes a `SqlExecutor`:

```ts
interface SqlExecutor {
  query<Row>(sql: string, params: readonly unknown[], options?: { signal?: AbortSignal }): Promise<Row[]>;
  transaction?<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
  batch?(statements: readonly SqlStatement[], options?: { signal?: AbortSignal }): Promise<Record<string, unknown>[][]>;
}
```

- `query` is required, and so is one of `transaction` and `batch`;
  `createPostgresStore` checks this with `assertSqlExecutor`
  (`src/db/atomic.ts`) and throws `"CONFIG"`.
- `batch` runs its statements in order in one transaction, all or nothing,
  and returns one rows array per statement. It is the shape of a
  non-interactive transaction: Neon's HTTP `sql.transaction([...])` and D1's
  `batch()` take a list of statements and return a list of results. A
  `set_config(…, true)` in one statement applies to the later ones.
- The Neon HTTP adapter (`neonHttpExecutor` in `src/sql/neon-http.ts`)
  wraps the `neon()` function of `@neondatabase/serverless` 1.x in an
  executor with `query` and `batch` and no `transaction`
  (decision 76). `query` is `sql.query(text, params, options)`, one HTTP
  request. `batch` is `sql.transaction([sql.query(…), …], options)`: the
  queries are lazy thenables that send nothing until awaited, so the
  transaction sends them all in one request, which Neon runs as one
  transaction (`Neon-Batch-*` headers are left out, so Neon's defaults
  apply). An empty batch sends nothing. Every call passes
  `arrayMode: false` and `fullResults: false`, so rows are plain objects
  whatever defaults the caller gave `neon()`; the driver applies these per
  query and per transaction (checked in its source, 1.0.0 and 1.2.1).
  Values are parsed with pg-types, as node-postgres does, and errors are
  `NeonDbError`s with pg's fields (`code`, `constraint`), so the error
  mappings need nothing new. `test/sql/neon-http.test.ts` runs the real
  `neon()` against a stubbed `neonConfig.fetchFunction` to check the
  requests it builds.
- The postgres.js adapter (`postgresJs` in `src/sql/postgres-js.ts`,
  not public API) wraps a postgres.js 3.4.9+ or 4.x client in an
  executor with both optional methods.
  `query` is `sql.unsafe(text, params)` with `$1…` placeholders (`unsafe`
  defaults to `prepare: false` on both majors); `transaction` is
  `sql.begin`, or `sql.savepoint` inside a transaction (on 4.x a
  transaction's `sql` also has `begin`, so `savepoint` is what marks it).
  `batch` depends on the major:
  - 4.1+, outside a transaction: `sql.batch([...unsafe queries])`, which
    sends every statement in one round trip ending in a single Sync.
    Postgres runs everything before a Sync as one implicit transaction, so
    the statements commit together, roll back together, and a
    `set_config(…, true)` reaches the later ones. No connection is held
    for a transaction.
  - 3.x and 4.0 (no `sql.batch`), and inside a transaction on any major:
    the array of `unsafe` queries returned from the `sql.begin` (or
    `sql.savepoint`) callback, which postgres.js awaits with `Promise.all`,
    so the statements are pipelined on the transaction's connection at the
    cost of `BEGIN`, one pipelined round trip and `COMMIT`. Inside a
    transaction a failed `sql.batch` would abort the whole outer
    transaction, so the savepoint keeps the failure to the batch.

  On abort it cancels what it sent (the `sql.batch`, or every statement)
  and throws `"ABORTED"`; postgres.js rolls back.
- `createMemory({ store: client })` and `migrate({ store: client })`
  resolve `store` in `resolveStore` (`src/memory/store-input.ts`): a store
  config from `postgresStore()` first, then a client;
  see [client detection](#client-detection) and
  [lazy loading](#lazy-loading).
- `postgresStore({ client })` turns a client into a store config through
  `toSqlExecutor` (`src/sql/clients.ts`), eagerly: the `mnemocyte/postgres`
  entry imports the backend statically.
- A Drizzle instance goes in as `store: db` or `postgresStore({ client: db })`.
  `DrizzleClient` requires `$client`, which drizzle-orm's
  `PostgresJsDatabase` type does not declare; an instance annotated with it
  passes `db.$client` or lets `drizzle()` infer its type (decision 38).
- TLS, pool size, timeouts and `prepare` are whatever the caller configured.
  `unsafe` does not create named prepared statements, so transaction-mode
  poolers work as they are.
- The memory client has no `close()`; the caller ends its own client.

Writes need no connection held across round trips, which is what
stateless HTTP drivers (Neon's HTTP driver, D1) require. The guarded deletes
are one `WITH … DELETE`, and `consolidate` is one `WITH` query (see
[maintenance.md](./maintenance.md#consolidate)). Only `migrate()` and
`setTextSearchConfig()` need `transaction`, because each step reads the
tracking table and decides what to run from it; without one they throw
`"CONFIG"`. The installation inspection behind `check` needs none.

### Client detection

`detectClient` (`src/sql/detect.ts`) reads properties only and imports no
driver or adapter, so it can sit in the root entry and the built entries
stay free of driver imports (a package test checks this). It returns the
client tagged with its driver, unwrapped from Drizzle, or `undefined`;
`executorFor` (`src/sql/clients.ts`) then wraps it in its adapter, and
`toSqlExecutor` is the two in a row. Checks run in a fixed order and the
first match wins (decisions 21 and 23):

1. postgres.js: a function with `unsafe` and `begin` (or `savepoint`, a
   transaction's `sql`) → `postgresJs`. The top-level `sql` has `begin` on
   both majors (4.x adds `batch`); a transaction's `sql` has `savepoint`,
   and on 4.x also `begin` and `batch`. A reserved connection
   (`sql.reserve()`) has neither `begin` nor `savepoint` on either major,
   so it falls through to the `"CONFIG"` error: it cannot open a
   transaction.
2. Neon's HTTP driver: a function with `query` and `transaction` →
   `neonHttpExecutor`. In `@neondatabase/serverless` 1.x `neon()` returns
   a tagged-template function with `query`, `unsafe` and `transaction` and
   no `begin` or `savepoint`, so step 1 never takes it; postgres.js's `sql`
   has no `query`. Its `transaction` takes an array of queries, not a
   callback, which is why it becomes `batch`.
3. Drizzle: an object with `$client`, which must match 1, 2, 4 or 5
   (`drizzle-orm/neon-http`'s `$client` is the `neon()` function). A
   `pg.Client` there gets the error below; anything else gets `"CONFIG"`
   naming the supported Drizzle drivers.
4. PGlite (or `PGliteWorker`): an object with `query`, `exec` and
   `transaction` → `pgliteExecutor`. It comes before the `SqlExecutor`
   check because it has that shape too, but its `query` returns
   `{ rows }`.
5. node-postgres `Pool`: an object with `query`, `connect` and a numeric
   `totalCount` → `nodePostgresExecutor`. pg-compatible pools match:
   Neon's serverless `Pool` is built on pg-pool, and the Neon integration
   suite runs the contract on it.
6. `SqlExecutor`: an object with `query` and `transaction` or `batch`,
   returned unchanged. A function never matches.

An object with `query` and `connect` but no `totalCount` is a `pg.Client`
and throws `"CONFIG"` asking for a `Pool`: a transaction must run on one
connection, which only `pool.connect()` gives without taking over the
caller's client. Everything else throws `"CONFIG"` listing the accepted
clients. Messages name what the caller passed: `client` for
`postgresStore` and `toSqlExecutor`, `store` for `createMemory` and
`migrate`, whose unrecognised-value message also names `postgresStore()`.

`directConnectionFor` (also in `detect.ts`) marks the clients that cannot
migrate: `"neon"` for Neon's HTTP driver (on its own or as a Drizzle
`$client`), `"postgres"` for an executor without `transaction`. The value
becomes the internal `MemoryStore.directConnection`, set by
`postgresStore()`, by `resolveStore` on the lazy store before it loads,
and by `createPostgresStore` (from the executor's shape when the caller
gives none); the CLI reads it to pick its own connection
([cli.md](./cli.md#stores-without-transactions)). `detectSqlClient` in
`clients.ts` is `toSqlExecutor` without the adapter, so `postgresStore()`
sees the driver tag.

The public types are structural (`PostgresJsClient`, a union of the
`begin` and `savepoint` shapes, `NodePostgresPool`,
`PGliteClient`, `NeonHttpClient`, `DrizzleClient`, their union
`PostgresClient`), so the `.d.mts` files name no driver package either.
`MemoryConfig.store` and `migrate`'s `store` are
`MnemocyteStoreConfig | PostgresClient`, without extra `createMemory`
overloads, and `mnemocyte` exports `PostgresClient`
as a type. A `pg.Client` still type-checks, because its `query` fits
`SqlExecutor`, whose other methods are optional; it fails at runtime.

### Lazy loading

A client passed as `store` gets a lazy store (`createLazyStore`,
`src/memory/lazy-store.ts`): a `MemoryStore` whose `backend` is
`"postgres"` and whose `capabilities` are the Postgres ones from the start,
and whose every method first awaits one shared
`import("./postgres-backend.js")`, which builds the real store with
`executorFor` and `createPostgresStore`. Every `MemoryStore` method is
async, so `createMemory` stays synchronous and detection errors stay
synchronous `"CONFIG"`; nothing is imported or queried until the first
call, `migrate({ memory })` included. Concurrent first calls share one
load; a failed load throws `"CONFIG"` with the import error as `cause` and
is not cached, so the next call retries.

Rolldown puts every dynamic `import()` target in its own chunk, so
`dist/index.mjs` reaches the backend (`postgres-backend-*.mjs`, which
imports the shared chunk `mnemocyte/postgres` also uses) only through
that `import()`. A static import would put the queries, migration runner
and adapters in every in-memory user's bundle, and top-level `await`
would make `require("mnemocyte")` throw `ERR_REQUIRE_ASYNC_MODULE`. A
consumer importing only `createMemory`, bundled and minified with
Rolldown (2026-11-13):

| Build | Loaded at startup | Loaded on first Postgres call |
|---|---|---|
| Lazy (this design) | 48.8 KB, 15.0 KB gzip | 47.0 KB, 12.5 KB gzip |
| Static import | 95.3 KB, 26.1 KB gzip | none |

Package tests check that no static import from `dist/index.mjs` reaches
the backend, and that a packed CommonJS consumer can `require` the
package and run a client passed as `store`.

The adapters:

- `nodePostgresExecutor` (`src/sql/node-postgres.ts`): `query` is
  `pool.query(text, values).rows`. `transaction` checks out a client, runs
  `BEGIN`, the callback and `COMMIT` on it, and `ROLLBACK` on failure; the
  client is released in `finally`, with `release(true)` (destroy) when the
  `ROLLBACK` itself failed. node-postgres warns that consecutive
  `pool.query` calls may use different connections, so nothing in a
  transaction goes through the pool. No `batch`: pg sends a client's
  queries one at a time, so a transaction costs the same.
- `pgliteExecutor` (`src/sql/pglite.ts`): `query` is `db.query(...).rows`
  (one statement, extended protocol), `transaction` is `db.transaction`,
  which holds PGlite's exclusive lock until it ends.
- Both pass the callback a `createScopedExecutor` (`src/sql/scoped.ts`):
  `query` on the transaction's connection, and a nested `transaction` that
  runs `SAVEPOINT mnemocyte_savepoint_<depth>`, then `RELEASE` or
  `ROLLBACK TO`. PGlite's `tx` has no `transaction` of its own.
- Neither driver can cancel a running query (pg has no public cancel API,
  PGlite none at all). Their executors check the signal before each
  statement and throw `"ABORTED"`; a statement already sent runs to the
  end.

Driver errors carry the violated constraint as `constraint_name`
(postgres.js) or `constraint` (node-postgres and PGlite, both built on
`pg-protocol`); `postgresConstraintName` (`src/db/errors.ts`) reads either,
for the key-collision and foreign-key `"CONFLICT"` mappings.

### Atomic statements

Two paths need several statements to commit together: the search vector
query (its `set_config` must share a transaction with the query) and chunked
inserts. Every other write, audit events included, is one statement. Both
go through `runAtomically` (`src/db/atomic.ts`):

- One statement goes through `query`; a single statement is already atomic.
- Otherwise `batch` when the executor has it, else a `transaction` that sends
  the statements one at a time.
- A `batch` that returns a different number of results than statements
  throws `"DB"`.

### Chunked inserts

The store's `insert` splits rows into `INSERT … ON CONFLICT` statements of
`INSERT_CHUNK_ROWS` (250) rows and runs them through `runAtomically`, so an
`addMany` commits all its rows or none. Placeholders restart at `$1` in each
statement.

- A memory row binds 23 parameters. Postgres allows 65,535 per statement
  (the Bind message counts them in an Int16), and postgres.js (3.4 and 4.x) rejects
  65,534 or more (`MAX_PARAMETERS_EXCEEDED`), so one statement could hold
  2,849 rows, and a larger `addMany` in one statement would fail with
  `"DB"`.
- 250 rows keep one statement near 4 MB at 1,536 dimensions. A `batch` over
  HTTP sends every statement in one request (64 MB on Neon), and `addMany`
  takes at most 1,000 memories, so a full call stays near 20 MB of vectors.
- Keys are distinct within a call, so two chunks never upsert the same row.
- With audit on, each chunk is a `WITH written AS (INSERT … RETURNING …)`
  whose `audit` step inserts that chunk's events, so they commit or roll
  back with the chunks. The step adds one JSON parameter (each row's id,
  key and event id, read with `jsonb_to_recordset`).

All queries are plain SQL strings built in `src/db/queries/`. Values are
always parameters, never interpolated; the only interpolated value is the
checked `vector_type`. Every parameter is a string, a finite number or null.
postgres.js 3.x typed a `Date`, boolean, `bigint`, `Buffer` or array from
JavaScript and 4.x sends every value untyped for the server to decide
(unless `infer: true`); strings, numbers and null are written the same
either way. Parameters that land on a typed column or function argument
need no cast; the rest have one (`::timestamptz`, `::uuid`, `::text`,
`::int`, `::real`, the vector type). The PGlite contract run "parameter
types checked" wraps the executor and fails on any other value. Three type
rules keep the SQL independent of driver-level parsers (Drizzle installs
its own on a shared client):

- Timestamps are sent as ISO strings with `::timestamptz` and read as `Date`
  or string, then normalized.
- `jsonb` is sent as text with `::text::jsonb` and read back with `::text`,
  then parsed, so no driver serializer wraps it twice.
- Vectors travel as text (`'[…]'::vector`, `embedding::text`).

`tags` are written as one JSON parameter turned into a `text[]` in input
order, so the number of bind parameters does not grow with the tag count.
Id lists inside a statement (consolidation's requested ids and audit event
ids) use the same trick.

## Errors

- SQLSTATE `42P01`, `42703`, `42704`, `42883` (missing table, column, object,
  function), `3F000` (missing schema) and `42P10` (an `ON CONFLICT` target
  no index matches, which only a keyed insert on a schema before `0005`
  sends) become `"MIGRATION"`, from
  `missingSchemaError` in `src/memory/postgres.ts`: "Mnemocyte's tables are
  missing or out of date in this database (*driver message*); with a
  schema name, "in the "*name*" schema". Run mnemocyte migrate to create or
  upgrade them:" followed by the guide's `#install-the-schema` URL. The
  driver message is repeated (whitespace collapsed, cut at 200 characters)
  because many log pipelines drop `cause`; the driver error is still the
  `cause`. The message names no SQL files and does not mention
  `createExtension`: when pgvector is also missing, `migrate` itself fails
  before changing anything and names it. `MIGRATE_COMMAND` holds the fix:
  the CLI command, without a runner prefix, because the
  store does not know the project's package manager and `npx` fails in a
  pnpm project (`EBADDEVENGINES`); `mnemocyte init` names the runner; the linked guide section also covers `migrate()` from code,
  which PGlite users need. The guide URL points at `main`, like the
  README's links.
- A `23503` foreign-key violation on the `superseded_by` constraint during a
  delete becomes `"CONFLICT"`.
- A `23505` unique violation on `mnemocyte_memories_scope_key_expr_idx`
  during an `update` becomes `"CONFLICT"` (`KEY_IN_USE`).
- Everything else becomes `"DB"` with the driver error as `cause`.

## Cancellation

`prune`, `findDuplicates`, `listAuditLog`, `stats`, `consolidate` and its
preflight lookups pass their signal to `SqlExecutor.query`, and the `addMany` insert
passes it to `query`, `batch` or each statement of its transaction, and the postgres.js adapter
sends `query.cancel()` when it aborts, on both majors. postgres.js 4 also
has `query.signal(abortSignal)`, which only calls the same `cancel()`, so
the adapter keeps one path. `cancel()` returns the cancel request's promise,
which on 4.x rejects when the server does not answer within
`cancel_timeout` (`CANCEL_UNANSWERED`); the adapter catches it, since the
query rejects on its own. The node-postgres and PGlite adapters
only check the signal before each statement (see
[client detection](#client-detection)). The Neon HTTP adapter passes the
signal to `fetch` as `fetchOptions: { signal }` (the driver shallow-merges
it into the caller's own `fetchOptions`, so only a `signal` set there is
replaced) on `query` and on the whole `transaction`, never per query
inside it. An abort makes `fetch` reject, which the driver wraps in a
`NeonDbError` ("Error connecting to database"); the adapter turns any
failure after the signal fired into `"ABORTED"`. Neon does not document
whether the server stops the statement when the request goes away, so the
guide treats it as node-postgres's: the statement may run to the end, and
an aborted batch may still commit. postgres.js opens a second connection
for the cancel request and documents that, in a race, it can cancel a
different query on that backend; Mnemocyte accepts this and rejects the
caller with `"ABORTED"` either way. Because `consolidate` is one statement, a
cancel while it waits for a row lock stops it before anything is written; a
cancel that arrives after the statement finished has no effect. Other
queries are not cancelled.

## Known problems

The user-facing list is `docs/guide/limitations.md`; these are the ones a
contributor meets in this backend.

- `psql -f` without `-v ON_ERROR_STOP=1 --single-transaction` keeps going
  after an error and can leave a partial schema; `migrate()` then refuses to
  adopt it. The guide shows the flags.
- After a switch to another size on an installation drizzle-kit manages,
  the migration `drizzle-kit generate` writes from the new schema file
  drops and plainly rebuilds the HNSW index when the vector type changes.
  The user deletes those two statements by hand; `generate` prints the
  step (see [Re-embedding](#re-embedding)).
