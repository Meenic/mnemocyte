# Architecture

The target design for Mnemocyte. Nothing here describes current behavior:
what is built today is in [DEVELOPMENT.md](./DEVELOPMENT.md) and
[features/](./features/). When an item below lands, its section moves there
in the same PR. The numbered decisions behind the design, cited below as
"decision N", are in [DECISIONS.md](./DECISIONS.md).

## Principles

- **Your database, your embedder.** Memory lives in the application's own
  database. There is no service and no API key of ours.
- **Zero runtime dependencies in the core.** Database clients, AI SDK and
  framework integrations are optional peers behind subpaths.
- **Framework-agnostic.** The core is plain TypeScript; integrations are thin
  layers over the same client.
- **Explicit infrastructure.** Schema changes are migrations the user runs;
  the client never creates schema as a side effect.
- **Scoped by default.** Every read and write names a scope; global
  operations need an explicit opt-in.
- **Correct under concurrency.** Writes are atomic, races fail with typed
  errors, and nothing holds a transaction across a network call.
- **Honest about backends.** Each backend declares what it does differently
  instead of pretending to be identical.

## Layers

```txt
application
  └─ client (createMemory)          core: validation, fusion, context, lifecycle
       ├─ Embedder                  core contract; fetch-based or AI SDK adapters
       └─ MemoryStore (backend)     dialect SQL, schema, migrations, capabilities
            └─ SqlExecutor (driver) the user's own client: postgres.js, pg,
                                    Drizzle, PGlite, libSQL…
```

**Driver.** The user passes the client they already own; Mnemocyte never
creates or closes it. This has landed: `SqlExecutor` (`query`, plus
`transaction` and/or `batch`), and `postgresStore({ client })` detecting
postgres.js, a node-postgres `Pool`, PGlite and Drizzle over them by shape
(decision 21), and `createMemory({ store })` taking the client itself with
the same detection and a lazily imported backend, so `postgresStore` is
optional (decision 23); see
[features/postgres.md](./features/postgres.md#client-detection). libSQL
has landed with a store of its own on its own small adapter, taking an
`@libsql/client` client or Drizzle over one the same two ways (decision
62); see [features/libsql.md](./features/libsql.md#clients). We write our
own interface instead of using
Kysely: it is two methods, adds no dependency, and a query builder does not
help with vector or full-text SQL, which is where dialects differ.

**Backend (`MemoryStore`).** This has landed (decision 61): the contract
went from 22 methods to 16 and declares its `capabilities` as data; see
[DEVELOPMENT.md](./DEVELOPMENT.md#store-contract). libSQL, the first
backend whose values could have called for a warning, declares an exact
prefiltered search, so no warning reads capabilities (decision 63); the
shared contract sets its expectations from them (decision 65).

## Data model

This has landed: scopes (`namespace`, `entityId`, optional `agentId` and
`sessionId`), keyed upserts, `get`, `list`, `update`, `deleteScope`, the
default namespace and bound clients (`memory.for(scope)`, decision 22) are
described in [features/scopes.md](./features/scopes.md). Field names carry
over from 0.5 except `type`, now `kind`.

Methods keep a single object parameter, bound ones included. Positional
forms such as `add("text")` are rejected: they make later options a
breaking change.

## Write path

Size caps, chunked embedding outside any transaction (chunks follow the
embedder's `maxBatch` and pass `purpose: "document"`) and chunked inserts in
one transaction have landed (see
[features/postgres.md](./features/postgres.md#chunked-inserts) and
[features/embedders.md](./features/embedders.md)), and so have audit events
written in the same statement as the write they record (see
[features/maintenance.md](./features/maintenance.md#audit-log)).

## Recall

1. Embed the query as a query (`purpose: "query"`). This has landed; see
   [features/embedders.md](./features/embedders.md).
2. One `searchCandidates` call returns two ranked lists: vector (k nearest)
   and lexical (full-text), each with the same scope and filters.
3. Reciprocal rank fusion with recency and importance boosts, then `limit`.
   This has landed; see
   [features/retrieval.md](./features/retrieval.md#fusion-and-boosts).
4. Access tracking is opt-in, runs after the response is ready, ignores rows
   that disappeared, and never touches `updatedAt`. This has landed; see
   [features/retrieval.md](./features/retrieval.md#access-tracking).

Postgres specifics: the vector query uses pgvector 0.8 iterative index scans,
so filters cannot silently empty the result. This has landed; see
[features/postgres.md](./features/postgres.md#filtered-vector-search).

## Context

This has landed: `context({ scope, query, maxTokens, format })` keeps the
formats and the token-budget guarantee and no longer echoes the query; see
[features/retrieval.md](./features/retrieval.md#context).

## Maintenance

This has landed: `prune` requiring a scope or `allNamespaces: true`,
survivor-aware deletes and their `DeleteResult` (decision 45), the
k-nearest-neighbor `findDuplicates` and its
pages (`experimental.findDuplicatesPage`, decision 35),
`consolidate` on the stable client (decision 30), audit retention
through `pruneAuditLog` (decision 32) and one memory's audit history
through `listAuditLog({ memoryId })` (decision 49); see
[features/maintenance.md](./features/maintenance.md).

## Embedders

The contract with `purpose` and `maxBatch`, `openaiCompatibleEmbedder`,
`ProviderError` with the provider's body as `cause`, and status-based
retries with jitter and `Retry-After` have landed (decision 25), and so
have the AI SDK embedder, `aiSdkEmbedder`, and fetch-only Voyage, Cohere
and Gemini API embedders (decision 29), and `headers` on every HTTP
embedder (decision 43); see
[features/embedders.md](./features/embedders.md).

## AI SDK integration

`mnemocyte/ai-sdk`, with `ai` as an optional peer dependency, ships
`aiSdkEmbedder` (see
[features/embedders.md](./features/embedders.md#aisdkembedder)),
`memoryTools({ memory })` (decision 26), `memoryMiddleware` and
`withMemory` with an opt-in `save` hook (decision 27), and extraction with
the user's own model through `save: { model }` and `extractMemories`
(decisions 24 and 28) today; see [features/ai-sdk.md](./features/ai-sdk.md).

Hosted alternatives (mem0's provider, Supermemory's tools) do the same jobs
through their own APIs; ours run against the app's database.

## Memory intelligence

The target design for the work after the drivers queue, which shipped in
1.4.0 to 1.8.0 (decision 90).
Mnemocyte stays a library in the app's own database. A step that needs a
language model runs on the app's own model through `mnemocyte/ai-sdk`,
only when the app calls it or turns it on, and no step needs a service
running beside the app, a queue or a graph database. The core keeps
working with an embedder alone. Each part except entities is an item in
[ROADMAP.md](./ROADMAP.md#memory-intelligence), where the choices left
to its PR are listed; entities wait in its Later list.

- **Evaluation first.** A private workspace package runs LongMemEval and
  LoCoMo through the real pipeline (extraction, `context`, a chat model
  answering from it), plus product cases: recall@k, superseded facts,
  scope isolation. It runs by hand, never in CI, and its results record
  the models, the judge and the retrieval settings, so anyone can repeat
  a run. Each item that changes what is saved or found names the number
  it should move.
- **Re-embedding.** Landed (decision 114): `mnemocyte reembed` and
  `experimental.reembed` switch Postgres and libSQL installations to
  another embedding model, of the same size or another; see
  [features/postgres.md](./features/postgres.md#re-embedding).
- **Superseding during extraction.** Extraction may name memories it was
  shown that a new fact replaces, and Mnemocyte supersedes them through
  `consolidate` in the exact bound scope, so a changed fact no longer
  sits next to the old one.
- **Profiles.** A short description of an entity that is always in the
  prompt: `context` renders it before the search results, and extraction
  and a memory tool keep it current.
- **Time.** When something happened (`occurredAt`), next to when it was
  stored (`createdAt`); filters on it, a search of what was current at a
  past date, and dates in `context` output so a model can answer "when"
  questions.
- **Metadata filters.** A small `where` on `metadata` (equality, `in`,
  existence, `and` / `or`) on every backend.
- **Reranking.** A `Reranker` contract next to `Embedder`: fetch-based
  rerankers and one over the AI SDK's `rerank()`, applied to the fused
  candidates before `limit`, plus maximal marginal relevance (MMR), which
  spreads results without a network call.
- **Decay.** A recency half-life per kind and an opt-in boost from
  `accessCount` and `lastAccessedAt`, inside the boost formula, so they
  still never lift a poor match.
- **Reflection.** Duplicate groups from `findDuplicates` merged into a
  survivor the app's model writes, with the merged memories kept as its
  evidence, run from a scheduled job.
- **Observation.** A long conversation compressed into dated `episode`
  memories from messages the app passes in. Mnemocyte stores no chat
  history.
- **Batched extraction.** Extraction every few turns, or past a token
  threshold, instead of after every response.
- **Write guards.** A hook that can change or reject a memory before it
  is embedded, with a built-in redactor for common secret formats.
- **Reach.** A local inspector, checked Edge and browser runtimes,
  framework adapters as optional-peer subpaths, a local embedder, and
  Claude Code hooks for `@mnemocyte/mcp`.
- **Entities (later).** Names extracted with facts, kept in a link
  table, with entity overlap as a third ranked list in the fusion. No
  graph traversal.

## Backends

| Backend | Vector | Full-text | Filtering with vectors |
|---|---|---|---|
| Postgres + pgvector | HNSW (approximate) | `ts_rank` | post-filter; iterative scans fix it |
| PGlite + pgvector | same as Postgres | same | same |
| libSQL / Turso | exact scan of the scope (`vector_distance_cos`), no index yet | FTS5 `bm25` | pre-filter: the scope index and filters select the rows the scan ranks |
| SQLite + sqlite-vec | `vec0`, brute force | FTS5 `bm25` | partition keys pre-filter |

The libSQL row has landed (decisions 62 to 70); see
[features/libsql.md](./features/libsql.md). A DiskANN index was planned
for it, but `vector_top_k` ranks the whole table before the filters
(decision 63).

Where hybrid results will differ between backends even with RRF:

- Different lexical candidates: Postgres `english` stemming and stop words,
  every query word required, versus FTS5 tokenizers (`porter` by default,
  or `unicode61`), any word matching, no stop words; FTS5 needs user terms
  quoted (decision 64).
- Different neighbours: approximate on HNSW, exact on libSQL and in
  memory.
- Different filtering stage, which changes how many candidates survive.

Shared contract tests therefore assert that expected memories appear in the
top k, never an exact order.

## Setup

Setup stays explicit (see decision 20): nothing is created when a client is
built, and every step that touches the schema is a call or command the user
runs.

The flow is three steps: install, export `memory` from a `memory.ts`, run
`npx mnemocyte migrate`. No `migrate` call sits in app code.

- **`migrate` options.** Landed: `migrate({ memory })`, `createExtension`
  and `dryRun` are described in
  [features/postgres.md](./features/postgres.md#the-migrate-runner).
- **CLI.** Landed: the `mnemocyte` bin with `init`, `migrate`, `check` and `sql`
  loads the app's own memory file, or connects to `DATABASE_URL` without
  one (decision 36); see [features/cli.md](./features/cli.md).
- **`init`.** Landed: `mnemocyte init` writes a `memory.ts` that imports
  the app's own Drizzle client when it finds one (decision 98), else one
  for the driver found in `package.json` (decision 37), in `src/lib/` or
  `lib/` with `import "server-only"` for a Next.js app, and adds
  `OPENAI_API_KEY=` to `.env.local` or `.env`; see
  [features/cli.md](./features/cli.md#init).
- **`--json`.** Landed: `check --json` and `migrate --dry-run --json`
  print one JSON result for CI (decision 47); see
  [features/cli.md](./features/cli.md#--json).
- **Missing-schema errors.** Landed: the `"MIGRATION"` error for a missing
  table or column names `mnemocyte migrate` and links the Postgres
  guide, as described in [features/postgres.md](./features/postgres.md#errors).
- **Getting started.** Landed as
  [guide/getting-started.md](./guide/getting-started.md), which creates the
  schema with `mnemocyte migrate`.
- **`schemaName`.** Landed (decision 51):
  `postgresStore({ client, schemaName })` keeps the tables, the tracking
  table included, in one schema; see
  [features/postgres.md](./features/postgres.md#schema-name).
- **Drizzle schema export.** Landed (decision 52):
  `mnemocyte generate --adapter drizzle` writes the tables as a Drizzle
  schema, and drizzle-kit owns their migrations from then on; see
  [features/cli.md](./features/cli.md#generate).

## Packaging

One package, `mnemocyte`, with subpaths: `mnemocyte` (core),
`mnemocyte/postgres` (backend and driver adapters), `mnemocyte/libsql`
(landed, decision 62), `mnemocyte/store` and `mnemocyte/store/test`
(landed, decisions 72 and 73), `mnemocyte/embedders/*`, `mnemocyte/ai-sdk`.
Drivers, `@libsql/client`, `ai` and `vitest` are optional peer
dependencies.

After 1.0 (decision 1, revised 2026-11-15), a package is split out only when
it needs dependencies of its own or its own release cadence:

- **Backends.** A first-party backend that runs on the user's own client, as
  Postgres does, ships as a subpath of `mnemocyte` (`mnemocyte/libsql`). If
  SQLite needs the `sqlite-vec` package as a dependency of ours, rather than
  the user loading the extension on their own connection, it becomes a
  package of its own. Drizzle and Kysely stay in `mnemocyte` for the same
  reason: the user brings the driver, and the drivers are optional peers.
- **The CLI.** The `mnemocyte` bin stays in `mnemocyte` (decision 92): it
  has no dependencies of its own and imports internal modules, so in one
  package the CLI, the migrations and the client are always one version.
  It moves out only if it needs dependencies, and then pins `mnemocyte`
  exactly, as `auth` pins `better-auth`.
- **The public store contract.** Landed (decisions 72 and 73):
  `MemoryStoreV1` at `mnemocyte/store` and the contract suite at
  `mnemocyte/store/test`; see DEVELOPMENT.md, "Store contract". Third-party
  backends are their own packages with `mnemocyte` as a peer (`^1`). A
  separate contract package, as `@ai-sdk/provider` is for the AI SDK,
  follows only if third-party backends become common.
- **`@mnemocyte/mcp`.** Landed (decisions 84 to 89): the first separate
  package, at `packages/mcp/`, with the MCP SDK and the `mnemocyte-mcp`
  bin, and `mnemocyte` as a peer (`^1.1.0`), the way `@mastra/pg` takes
  `@mastra/core`; it uses only the public API, so it needs no exact pins.
  See [features/mcp.md](./features/mcp.md). The memory file loader it
  shares with the CLI is the private workspace package
  `@mnemocyte/loader`, which tsdown bundles into both (decision 93;
  [DEVELOPMENT.md](./DEVELOPMENT.md#structure)).
- **A first-party split.** If first-party code ever splits
  (`@mnemocyte/core`, `@mnemocyte/postgres`), `mnemocyte` stays an umbrella
  package that depends on them with exact pins, releases with them, and
  re-exports every current import path (`mnemocyte`, `mnemocyte/postgres`,
  `mnemocyte/embedders/*`, `mnemocyte/ai-sdk`, the CLI), as `better-auth`
  does with `@better-auth/core` and its adapters. That keeps the split
  non-breaking, so it can ship in a 1.x minor. The raw-client shortcut
  (`createMemory({ store: sql })`) then lives in the umbrella; the core
  alone takes a `MemoryStore` such as `postgresStore({ client })`.
