# Roadmap

The work queue after 1.0. Each item is one branch and one PR; a session picks
up the first unchecked item. Items are additive and ship in 1.x minors; a
change that would break the documented API waits for 2.0. The design behind
an item, and the packaging rule for new code, are in
[ARCHITECTURE.md](./ARCHITECTURE.md). Tick an item in the PR that completes
it. A release's finished items leave this file in the first PR after
the release (AGENTS.md, "Documentation").

## Done

Everything finished through 1.8.0 has left this file: its items and their
Landed notes are in the [roadmap at v1.8.0](https://github.com/Meenic/mnemocyte/blob/v1.8.0/docs/ROADMAP.md).
1.0.0 and 1.0.1 shipped on 2026-11-15, 1.1.0 and 1.2.0 on 2026-11-16, 1.2.1
on 2026-11-20, 1.3.0 on 2026-11-21, 1.4.0 on 2026-11-24, 1.5.0 on
2026-11-27, 1.6.0 on 2026-12-03, and 1.7.0 and 1.8.0 on 2026-12-04.
`@mnemocyte/mcp` 0.1.0 shipped on 2026-11-23, 0.2.0 on 2026-11-24 and 0.3.0
on 2026-11-27. What each release changed is in
[CHANGELOG.md](../CHANGELOG.md) and
[packages/mcp/CHANGELOG.md](../packages/mcp/CHANGELOG.md), and why is in
[DECISIONS.md](./DECISIONS.md). The finished queue that led to 1.0 (phases
0 to 4) is in the [roadmap at v1.0.1](https://github.com/Meenic/mnemocyte/blob/v1.0.1/docs/ROADMAP.md).

## Docs trim

Planned on 2026-12-04. A session reads AGENTS.md, this file,
DEVELOPMENT.md and ARCHITECTURE.md before it starts, about 52,000 words,
and most of it is history: finished items are about 830 of this file's
1,231 lines, and the decision log about 23,800 of ARCHITECTURE.md's
26,000 words. These items come before the memory intelligence queue.
Docs items need no release and no changelog entry, as
`docs/migration-tools` had neither. Each PR reports the sizes before and
after.

- [x] `docs/trim-roadmap`: replace the finished sections with one "Done"
  paragraph that links this file at the latest release tag, as the top of
  the file does for the queue before 1.0 (`v1.0.1`). Keep the open items,
  the background of "Memory intelligence", "Site" and "Later". Before
  removing a Landed note, check that its finding is in a decision or a
  features doc and move it there if not (for example "Two changes to the
  plan" on `feat/drop-old-key-index`). Add a rule to AGENTS.md: when a
  release ships, its finished items leave this file the same way.
  Decided: remove finished items and link the tag, over one line per item.
  Landed: the finished sections became the "Done" paragraph, which links
  the roadmap at `v1.8.0`; the file went from 1,285 lines and 11,305 words
  to 338 lines and 2,962 words. The release PR cannot link its own tag,
  so the rule (AGENTS.md "Documentation", DEVELOPMENT.md "Releasing") has
  the first PR after a release move its items out. Findings that lived
  only in a Landed note moved to decisions 54, 107 and 112,
  `features/ai-sdk.md` and DEVELOPMENT.md ("Conventions", "Releasing").
- [x] `docs/split-decisions`: move the decision log out of
  ARCHITECTURE.md, which keeps the target design (its first 308 lines,
  about 2,200 words). Numbers and text stay, so a bare "decision N"
  keeps working. Update what names ARCHITECTURE.md as the home of the
  decisions: AGENTS.md ("Read before starting work", where sessions then
  read the design and the decisions their item names, "How we work" and
  "Documentation"), the `ARCHITECTURE.md#decisions` link in
  `docs/features/ai-sdk.md`, `apps/site/design/BRIEF.md`, and the
  "ARCHITECTURE decision N" comments in
  `packages/loader/src/env-files.ts` and, in `packages/mnemocyte/src/`,
  `cli/direct.ts`, `cli/init-app.ts` and `sql/detect.ts`. Remove the
  15 "decision N" references from code comments in `packages/*/src`
  too, since rationale belongs in the docs. Choice: one
  `docs/DECISIONS.md` (recommended: one move, nothing renamed) or one
  file per decision, as Backstage
  (`docs/architecture-decisions/adr001-add-adr-log.md`) and adr-tools
  (`doc/adr` by default) do.
  Decided: one `docs/DECISIONS.md`. Landed: ARCHITECTURE.md went from
  2,841 lines and 26,395 words to 309 lines and 2,209 words, and
  DECISIONS.md has 2,538 lines and 24,247 words. The decisions moved
  unchanged except three that pointed at a design section "above", which
  now name ARCHITECTURE.md. Docs that cited "ARCHITECTURE decision N" now
  say "decision N" or link DECISIONS.md. Decision references were removed
  from code comments in `packages/*/src` (17, two of them in
  `packages/release`), the tests (3) and the workflows (4), and AGENTS.md
  ("Documentation") now says comments cite no decision.
- [x] `docs/trim-features`: `docs/features/*.md` describe what the code
  does now. Release-by-release history, such as which versions mapped
  which key index name, moves to the changelog or a decision, and a line
  links to it. One pass per large file, starting with `postgres.md`
  (12,000 words) and `cli.md` (6,500). Add the rule to AGENTS.md's
  "Documentation".
  Decided: every features file in one PR; history goes to a dated note in
  its decision, and released changelog entries are not edited. Landed:
  `postgres.md` went from 12,000 words to 11,231, `cli.md` from 6,515 to
  6,492, `maintenance.md` from 4,654 to 4,636 and `embedders.md` from
  3,474 to 3,469; `scopes.md` had one sentence reworded (2,502 to 2,505)
  and the other four had no history. Most of both
  large files is current behavior, so the cut is small. What existed
  nowhere else moved to decisions 23, 109 and 110; the migration tool
  results now live in `guide/migration-tools.md` and decision 109, and
  the version-to-migration list in `guide/postgres.md`.
- [x] `docs/trim-guides`: a pass over `docs/guide/` in the style
  AGENTS.md's "Documentation" asks for. For example, about 155 of
  `getting-started.md`'s 430 lines cover node-postgres, Drizzle, PGlite
  and a prototype without a database; `guide/postgres.md` already covers
  the three drivers, so getting started can keep one path and link the
  rest. `api.md` is reference and stays long.
  Decided (decision 113): getting started keeps postgres.js with `init`,
  and init's other six templates are tested against fixtures. Landed:
  `getting-started.md` went from 430 lines and 1,628 words to 301 and
  1,205, and `postgres.md` from 891 and 5,773 to 834 and 5,284; the 15
  guides went from 39,851 words to 39,087. postgres.md moved "Connect"
  up and handed its drizzle-kit version notes and per-migration lock
  notes to `upgrading.md`, which already had most of them. Stale lines
  were fixed in `limitations.md` (the CLI does open Neon's `Pool`),
  `ai-tools.md` and `migration-tools.md`. The reference guides (`api.md`,
  `embedders.md`, `ai-sdk.md`, `libsql.md`, `custom-stores.md`) were
  current and got no cuts.

## Memory intelligence

Planned on 2026-11-23 from a comparison with mem0, Mastra, Zep and
Graphiti, Letta, Hindsight, Supermemory, Honcho, Cognee, LangMem,
turbomem and db0 (decision 90). The design is in
[ARCHITECTURE.md](./ARCHITECTURE.md#memory-intelligence). Each item's
PR decides the choices listed with it; the recommendation comes first.
The drivers queue has shipped (1.4.0 to 1.8.0). `chore/eval-harness`
ships nothing to npm and can run at any time. Releases are grouped by the
items that land together.

On hold since 2026-12-06: `chore/eval-harness`. A full benchmark run
costs more in model calls than the maintainer can spend now, so the items
after it go first, each proved by its unit, contract and integration
tests instead of a number. The items that name a number get it once the
harness runs.

Facts checked on 2026-11-23; re-read the official pages in each PR:

- Hindsight (MIT, a Python server on Postgres + pgvector, which Python
  apps can also start in process) searches four ways in parallel
  (vector, BM25, graph links, time range), fuses them with RRF and
  reranks with a cross-encoder. It also keeps observations with their
  evidence, mental models (standing questions answered and rewritten in
  the background) and an opt-in redactor for secrets and personal data.
- Supermemory (MIT, self-hostable) keeps user profiles split into stable
  facts and recent activity, and handles contradictions and forgetting.
- Mastra keeps a working memory with a schema the app gives, and its
  observational memory compresses long threads into dated observations;
  its blog reports 94.87% on LongMemEval with gpt-5-mini.
- mem0's README reports 92.5 on LoCoMo and 94.4 on LongMemEval for its
  managed platform, and open-sources its evaluation framework.
- turbomem keeps a private eval package: product cases (extraction,
  recall@k, MRR, dedup, scope isolation) and LoCoMo with its official
  scoring, the dataset downloaded rather than committed.
- Graphiti stores when a fact was valid (`valid_at`, `invalid_at`) and
  when the graph learned or dropped it, and reranks with RRF, MMR, a
  cross-encoder or graph distance.
- The AI SDK 7 exports `rerank()`.

The items, in order:

- [ ] `chore/eval-harness` (on hold, see above): a private workspace package, not published,
  that runs LongMemEval and LoCoMo through extraction, `context` and a
  chat model answering from it, plus product cases (recall@k, a changed
  fact replacing the old one, scope isolation). It runs by hand, never
  in CI. Results record the models, the judge and the retrieval
  settings, and baseline numbers for 1.x go into the PR. Choices:
  models through the AI Gateway, so one key covers them (recommended),
  or each provider's key; datasets downloaded at run time (recommended)
  or committed; and how many questions a full run uses, since every
  question costs model calls.
- [x] `feat/reembed`: a supported switch to another embedding model on
  Postgres and libSQL, replacing the "no supported path" limitation in
  `guide/limitations.md`. Vectors are written in batches outside any
  transaction and resume after a failure, and search stays on the old
  model until the switch completes. The one-model-per-installation
  check then allows a switch in progress. Choice: a second embedding
  column for the new model, filled and then swapped by migrations
  (recommended, since it covers a new size too), or a fresh
  installation the rows are copied into. Needs `EXPLAIN (ANALYZE,
  BUFFERS)` evidence for the index build. Number: none; the product
  cases pass after a switch.
  Decided (decision 114): a second column, swapped by the command rather
  than by numbered migrations, whose SQL cannot carry a size per
  installation; `mnemocyte reembed` and `experimental.reembed`; progress
  is each memory's model and size label; Postgres and libSQL in one PR.
  Landed: with the eval harness on hold, unit, contract (PGlite, libSQL)
  and integration (Postgres 18 and 17, postgres.js) tests cover a switch
  mid-way, writes during it, a resume after an embedder failure, cancel,
  a switch that keeps the model name at another size, and search before
  and after; the `reembed` bench phase has the
  evidence ([features/postgres.md](./features/postgres.md#re-embedding)).
- [x] `fix/reembed-drizzle-size`: a switch to another size on an
  installation drizzle-kit manages. `generate --adapter drizzle` refuses
  to rewrite its file for another size, so such installations can switch
  only to a model of the same size. Check first what `drizzle-kit
  generate` writes when the schema file's size changes under a database
  that already has it. Choice: let `generate` replace a file of another
  size when asked to (recommended), or a `reembed` flag that prints the
  drizzle-kit steps.
  Decided (decision 115): `generate` asks and `--yes` answers, and
  `reembed` prints the steps after such a swap on an installation whose
  migrations are not recorded.
  Landed: a contract test runs `reembed` on a drizzle-kit installation
  (8 to 12, 1536 to 3072) and diffs the files with drizzle-kit's
  `generateMigration`: its `ALTER` changes nothing after the swap, and
  the `DROP INDEX` / `CREATE INDEX` it adds across 2,000 dimensions are
  deleted by hand ([features/postgres.md](./features/postgres.md#re-embedding)).
- [x] `feat/extraction-supersede`: extraction may name the memories it
  was shown that a new fact replaces, and Mnemocyte supersedes them with
  `consolidate` in the exact bound scope. Choice: only `extracted:`
  memories by default, with an opt-in for app and `saveMemory` ones
  (recommended, since `guide/limitations.md` says extraction never
  changes them), or every memory it was shown. The 1.5 real-app run hit
  the `saveMemory` case: gpt-4.1-nano saved "Alice lives in Berlin."
  unasked, and the move to Lisbon became a second memory beside it.
  Number: LongMemEval's
  knowledge-update questions.
  Decided (decision 116): only `extracted:` memories by default;
  `supersedeUnkeyed` adds the ones without a key, `saveMemory`'s
  included, and an app's keyed memories are never superseded.
  Landed: unit, contract (PGlite, libSQL) and integration (Postgres 18
  and 17, postgres.js) tests cover the Berlin to Lisbon case with a mock
  model ([features/ai-sdk.md](./features/ai-sdk.md#superseding)). How
  often real models fill `replaces` correctly is not measured; the number
  waits for the eval harness.
- [ ] `feat/profiles`: a short description of an entity that `context`
  renders before the search results, kept current by extraction and an
  `updateProfile` memory tool. Choice of shape: a JSON document with a
  schema the app gives, stored as a keyed memory (recommended: no new
  table, and Mastra's working memory has this shape), standing
  questions rewritten in the background (Hindsight's mental models), or
  stable and recent facts (Supermemory). Number: LongMemEval's
  preference questions.
- [ ] `feat/occurred-at`: when something happened, next to when it was
  stored: an optional `occurredAt`, `occurredBefore` and
  `occurredAfter` filters, a search of what was current at a past date
  (superseded memories included for the time they were current), and
  dates in `context` output, which shows none today. Extraction fills
  `occurredAt` when the user states a date. Ships as numbered
  migrations on Postgres and libSQL. Number: LongMemEval's
  temporal-reasoning questions.
- [ ] `feat/metadata-filters`: a `where` on `metadata` for `search`,
  `list`, `context` and `prune` (equality, `in`, existence, `and` /
  `or`) on every backend. On Postgres, a GIN index on the `jsonb` column
  only with `EXPLAIN (ANALYZE, BUFFERS)` evidence. Choice: a small
  operator set of our own (recommended; mem0's operators vary by vector
  store) or a known filter syntax. Number: none; it narrows what the app
  asks for, and the product cases check it.
- [ ] `feat/rerankers`: a `Reranker` contract next to `Embedder`, with
  fetch-based Cohere, Voyage and Jina rerankers, an `aiSdkReranker` over
  the AI SDK's `rerank()`, and maximal marginal relevance (MMR), which
  needs no network call. A reranker reorders the fused candidates before
  `limit`. Choice: a `mnemocyte/rerankers` subpath (recommended) or the
  `mnemocyte/embedders` one. Number: recall@k and LongMemEval overall.
- [ ] `feat/decay-boosts`: a recency half-life per kind and an opt-in
  boost from `accessCount` and `lastAccessedAt`, inside the boost
  formula so they never lift a poor match. Number: recall@k must not
  drop with the defaults.
- [ ] `feat/reflect`: `reflect` in `mnemocyte/ai-sdk` merges duplicate
  groups from `findDuplicates` into a survivor the app's model writes,
  keeps the merged memories as its evidence through `consolidate` and
  the audit log, and runs from a scheduled job. Starts under
  `experimental`. Number: LongMemEval multi-session questions, and
  fewer memories per scope after a run.
- [ ] `feat/observe`: a long conversation compressed into dated
  `episode` memories by the app's model, from messages the app passes
  in; Mnemocyte stores no chat history. Starts under `experimental`.
  Number: LongMemEval overall at a smaller `maxTokens`.
- [ ] `feat/extraction-batching`: extraction every few turns or past a
  token threshold, instead of after every response. Choice: where the
  turns wait between runs, since Mnemocyte stores no messages. Number:
  model calls per conversation, at the same LongMemEval score.
- [ ] `feat/before-add`: a hook that can change or reject a memory's
  content before it is embedded, run by `add`, `addMany` and `update`,
  so extraction, the memory tools and the MCP server go through it too,
  with a built-in redactor for common secret formats. It narrows the
  prompt-injection and secrets limitations in `guide/limitations.md`
  ("AI SDK tools" and "Extraction") but cannot remove them.
- [ ] `feat/studio`: `mnemocyte studio`, a local inspector over the
  memory file: browse scopes, search with `explain`, one memory's audit
  history, duplicates. Choice: read-only (recommended for the first
  release) or with edits.
- [ ] `chore/edge-runtimes`: check that the root import, the Postgres
  backend on Neon's HTTP driver and the libSQL backend on Turso load and
  run on Vercel Edge and Cloudflare Workers without Node built-ins, and
  PGlite on IndexedDB in a browser; fix what fails and document what
  works. Choice: which of them get a CI smoke test. This replaces the
  Edge item that was in Later.
- [ ] `feat/langgraph-store`: a LangGraph.js `BaseStore` on Mnemocyte,
  at a subpath with `@langchain/langgraph-checkpoint` (where `BaseStore`
  is defined; `@langchain/langgraph` re-exports it) as an optional peer.
- [ ] `feat/mastra-adapter`: Mnemocyte as memory for Mastra agents, at a
  subpath with the Mastra package as an optional peer. Read Mastra's
  memory processor and storage docs first to choose which one it is.
- [ ] `feat/openai-agents-tools`: the memory tools for the OpenAI Agents
  SDK for JavaScript, at a subpath with `@openai/agents` as an optional
  peer.
- [ ] `feat/transformers-embedder`: a local embedder on
  `@huggingface/transformers` as an optional peer, for setups and tests
  with no API key.
- [ ] `feat/mcp-claude-code-hooks`: Claude Code hooks for
  `@mnemocyte/mcp`: relevant memories added before each prompt, and
  extraction after a session on a model the user sets.

## Site

The website in `apps/site/`; its rules are in `apps/site/AGENTS.md` and
its spec in `apps/site/design/BRIEF.md`. Home, changelog, community and
the metadata are built; the site is not deployed yet (the maintainer
deploys it on Vercel).

- [ ] `feat/site-docs`: render `docs/guide/*.md` at `/docs`
  (getting started) and `/docs/[slug]` with `fumadocs-mdx` and
  `fumadocs-core`, headless, without `fumadocs-ui` (check their current
  docs first). The guides have no frontmatter: the title comes from the
  first heading. Rewrite relative links and match GitHub's heading
  anchors as BRIEF.md section 6 says, and build the layout it describes:
  the grouped sidebar with the "All guides" toggle under 960px, the code
  slabs with a copy button, and the previous, next and "Edit this page on
  GitHub" links. Add a build-time check that every link in `docs/guide`
  resolves to a page or an anchor and fails the build if one doesn't, and
  add the docs routes to `src/app/sitemap.ts`. Until it lands, `/docs` is
  a 404.

## Later

Not queued. Each one comes back as an item when its condition holds.

- In 2.0: `aiSdkEmbedder` reports OpenRouter model ids without the vendor
  and sends the Cohere and Voyage `input_type` and the
  `google/gemini-embedding-2` prefixes, as `openrouterEmbedder` does
  (decisions 83 and 102). It breaks installations 1.x recorded with the
  vendor (`"MODEL_MISMATCH"`), so the upgrading guide needs the SQL that
  renames the recorded model, and the hints mean re-embedding those
  memories or setting `purposes: {}`.

- npm staged publishing, once a release has gone through
  `chore/release-on-main` (decision 99): `pnpm stage publish`, the
  maintainer's approval on npmjs.com or with `npm stage approve` (with
  2FA), trusted publishers set to stage-only as npm recommends, and the
  tags and GitHub releases in a later run once the version is on npm.

- `@mnemocyte/mcp` over Streamable HTTP for many users, when someone asks
  for a hosted server: the scope taken from authentication (OAuth 2.1 as
  the MCP specification's authorization section describes, or the app's
  own sessions) instead of flags, `Origin` checks and a localhost
  default. Decide first whether it belongs in the package or stays an
  example around `createMemoryMcpServer` (decision 87).

- SQLite + sqlite-vec, once sqlite-vec has a stable release (npm has 0.1.9
  today).
- A libSQL vector index (DiskANN, `libsql_vector_idx`), when a user has a
  scope the exact scan is too slow for (it took about 0.5 s at 10,000
  memories). `vector_top_k` ranks the whole table before the filters, so
  it would need a per-scope partial index or a fallback to the scan when
  too few rows survive, and `"postfilter"` would bring the warning
  decision 63 describes.
- Helpers for JavaScript store backends in `mnemocyte/store` (audit event
  builders, visibility and selector predicates, exact duplicate search,
  all internal today), when a third-party backend author asks; they would
  start under `experimental` (decision 72).
- `vitest` `^4` in the `mnemocyte/store/test` peer range, if a backend
  author on Vitest 4 asks and a CI run on it passes (decision 73).
- The CLI for libSQL without a memory file (a `LIBSQL_URL` like
  `DATABASE_URL`) and an `init` template for `@libsql/client`, when users
  ask.
- Recency that follows content updates rather than `createdAt`, if users
  find the note in `guide/api.md` ("Keys") is not enough.
- The memories `memoryMiddleware` / `withMemory` put in the prompt, given
  to the app (for citations), perhaps through an `onContext`-style
  callback, once `experimental.contextWithMemories` leaves `experimental`.
- OpenTelemetry on the observability hooks, when users ask for it. `onEvent`
  covers it in app code today; a subpath would add `@opentelemetry/api` as
  an optional peer.
- A weekly scheduled CI run on `main`, if a new Node 24 or 26 patch ever
  breaks a build between PRs.
- A workflow lockfile (`.github/workflows/actions.lock`, made with
  `gh actions-lock`) instead of SHA pins, once GitHub's docs say it is
  generally available or an action the workflows use becomes a composite
  action that uses other actions (decision 58).
- A Windows CI job for the package and CLI tests (`tar.exe`, directory
  junctions), if a Windows-only bug ships; the maintainer develops on
  Windows, and Windows runners are slower.
- `drizzle-kit push` as a supported way to manage Mnemocyte's tables, once
  drizzle-orm 1.0 is stable (decision 52) and drizzle-kit no longer drops
  and re-creates an index that mixes columns and an expression on every
  push (drizzle-orm issue #6386, open and labeled fixed in beta). The
  guide then also tells drizzle-kit 1.0 users to set
  `schemaFilter: ["public"]`, since 1.0 manages every schema by default
  and 0.x only `public` (decision 80).
- `mnemocyte generate --adapter prisma`, when a Prisma user asks. Prisma
  can only declare the vector column as `Unsupported("vector(1536)")` and
  cannot declare the HNSW index or the generated `tsvector` column, so
  much of the schema would still be hand-written SQL in a
  `--create-only` migration; `feat/migrate-sql-plans` covers that today.
- `migrate --dry-run --sql` for libSQL, once it has a numbered migration
  after `0000` (decision 109).
- `statements` in `migrate --dry-run --json`, when someone asks to build
  migration files from a script (decision 109).
- `--transaction` on `migrate --dry-run --sql`, which wraps the output in
  `BEGIN` and `COMMIT`, if Prisma users find adding the two lines by hand
  error-prone. Prisma is the one tool of the six that runs a file without a
  transaction (`docs/migration-tools`), and the lines must stay out of the
  default output for the others.
- More HTTP Postgres drivers, when a user asks for one by name. Each is a
  `query` plus `batch` adapter like `feat/neon-http-driver`.
- Entities (ARCHITECTURE.md "Memory intelligence"): names extracted with
  facts, kept in a link table, with entity overlap as a third ranked list
  in the fusion, when the eval harness shows questions that need facts
  about one person or thing gathered across memories, and the items
  above do not fix them. mem0's open-source SDK also boosts search
  results by shared entities without a graph database.
- Splitting DEVELOPMENT.md (13,700 words) into testing, CI and releasing
  pages, if sessions still read more of it than their item needs after
  the docs trim.
