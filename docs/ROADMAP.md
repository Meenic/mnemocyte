# Roadmap

The work queue after 1.0. Each item is one branch and one PR; a session picks
up the first unchecked item. Items are additive and ship in 1.x minors; a
change that would break the documented API waits for 2.0. The design behind
an item, and the packaging rule for new code, are in
[ARCHITECTURE.md](./ARCHITECTURE.md). Tick an item in the PR that completes
it.

## Done

1.0.0 and 1.0.1 shipped on 2026-11-15, 1.1.0 and 1.2.0 on 2026-11-16,
1.2.1 on 2026-11-20, 1.3.0 on 2026-11-21, 1.4.0 on 2026-11-24.
`@mnemocyte/mcp` 0.1.0 shipped on 2026-11-23 and 0.2.0 on 2026-11-24.
What each release changed is in [CHANGELOG.md](../CHANGELOG.md) and
[packages/mcp/CHANGELOG.md](../packages/mcp/CHANGELOG.md), and why is in
the ARCHITECTURE.md decisions. The finished queue that led to 1.0 (phases
0 to 4) is in the [roadmap at v1.0.1](https://github.com/Meenic/mnemocyte/blob/v1.0.1/docs/ROADMAP.md).

## API polish

- [x] `fix/optional-undefined-embedder`: `?: T | undefined` on
  `ProviderErrorInput.retryAfterMs`. `EmbedOptions.signal` stays exact:
  Mnemocyte passes it into embedders, and widening it breaks an embedder
  that declares `{ signal?: AbortSignal }` (the design rules in
  [DEVELOPMENT.md](./DEVELOPMENT.md)).
- [x] `feat/package-json-export`: `"./package.json"` in `exports`, so tools
  can read the installed version.
- [x] `feat/is-provider-error`: an `isProviderError` guard next to
  `isMnemocyteError`, on the same brand; `guide/embedders.md` uses it instead
  of checking `code` and `status` by hand.
- [x] `feat/stats-signal`: `signal` on `stats`, and a bound
  `stats({ signal })` typed as `BoundStatsInput`. Bound `stats()` takes no
  input today and rejects any key.
- [x] `feat/input-aliases`: `BoundPruneInput` for the bound `prune` input
  and `AiSdkPurposeHints` to match the embedders' `PurposeHints`; the old
  names `PruneSelectors` and `AiSdkPurposeOptions` stay as deprecated
  aliases through 1.x (decision 42).

## Embedders

- [x] `feat/embedder-headers`: `headers` on the OpenAI, Voyage, Cohere and
  Gemini embedders, as `openaiCompatibleEmbedder` already has, for proxies
  and gateways.
- [x] `feat/embedder-fetch`: a custom `fetch` on every fetch-based embedder,
  for tests and proxies.

## Retrieval and results

- [x] `feat/created-filters-list-context`: `createdBefore` /
  `createdAfter` on `list` and `context`, the names `search` and `prune`
  use (decision 40).
- [x] `fix/created-filter-precision`: Postgres compares `created_at` at
  microseconds but returns `createdAt` cut to milliseconds, so
  `createdAfter: memory.createdAt` can still return that memory on
  Postgres and not in memory (`search`, `list`, `context`). Make both
  backends agree without wrapping the column in `date_trunc`, which would
  stop an index on `created_at` from being used.
- [x] `feat/delete-result`: `delete` returns which dependents it restored or
  deleted, instead of `void`.
- [x] `feat/context-memories`: a context call that also returns the
  memories it used, for citations and debugging. Starts under
  `experimental` if the shape is not settled.

## Observability and CLI

- [x] `feat/observability-scope`: `agentId` and `sessionId` on observability
  events, next to `namespace` and `entityId`.
- [x] `feat/cli-json`: `--json` for `check` and `migrate --dry-run`, so CI
  can read the result.
- [x] `feat/init-embedder`: `init --embedder openai-compatible`. Today
  `init` always writes `openaiEmbedder` and `OPENAI_API_KEY=`, even for the
  Ollama setup the getting-started guide shows.

## Schema

Each item ships as a numbered migration. Index changes need
`EXPLAIN (ANALYZE, BUFFERS)` evidence on representative data.

- [x] `feat/audit-memory-id`: an indexed memory id column on audit events
  for per-memory history. Today the id is only in the event's `metadata`.
- [x] `feat/text-search-config`: choose the text search configuration at
  install time. `english` is fixed in migration 0003 and
  `fresh-install.sql`; changing it rewrites the generated `tsvector` column
  and its GIN index (`guide/limitations.md`).
- [x] `feat/schema-name`: a `schemaName` option to keep the tables outside
  `public` (ARCHITECTURE.md "Setup").
- [x] `feat/drizzle-schema-export`: `mnemocyte generate --adapter drizzle`
  writes the tables as a Drizzle schema, so `drizzle-kit` manages them
  (ARCHITECTURE.md "Setup").

## Fixes after 1.2

Found by reading and running the 1.1 and 1.2 items against Postgres 16
and 18.

- [x] `fix/mixed-version-text-search-docs`: 1.1 clients search with
  `websearch_to_tsquery('english', …)` whatever the installation uses, so
  on a `simple` installation their keyword matches are silently lost
  (`lexicalRank: null` for "running" where 1.2 finds it), and they ignore
  `schemaName`. `CHANGELOG.md` 1.2.0, `guide/upgrading.md` "1.1 → 1.2" and
  ARCHITECTURE.md decision 50 say 1.1 and 1.2 share an installation in
  either deploy order without that condition. Say that every process must
  run 1.2 before a non-`english` configuration or a `schemaName` is
  adopted, and have `mnemocyte text-search` say so too ("Restart other app
  processes" does not help a 1.1 process).
- [x] `fix/drizzle-generate-keep-config`: `generate --adapter drizzle`
  without `--text-search-config` writes `english` over a file generated
  with another configuration, and `drizzle-kit generate` then drops and
  re-adds `content_tsv`, rewriting the table. The guide's upgrade step
  ("run `generate` again") does not say to repeat the flag. Read the
  configuration from the existing file, as `readDrizzleSchemaShape`
  already does for dimensions and schema, and change it only when the flag
  is passed; test a re-run without the flag.
- [x] `fix/text-search-drizzle-schema-notes`: `mnemocyte text-search` on
  a drizzle-kit installation (untracked migrations) changes the column
  without a word, leaving drizzle-kit's schema file behind; point it at
  `generate --text-search-config` instead. The `psql` recipe in
  `guide/postgres.md` "Change it later" names the bare
  `mnemocyte_memories`, which misses an installation in a `schemaName`;
  show the qualified name.
- [x] `fix/context-track-access`: with `trackAccess` on, `context` and
  `experimental.contextWithMemories` mark every search result as accessed,
  the ones the token budget left out of the prompt included, because
  tracking runs inside `search` (decision 46, "Left open";
  `features/retrieval.md`). Mark only the memories that made it into the
  context, on both backends, and test a tight budget.

## Fixes from the 1.5 real-app run

Found on 2026-11-27 by running `main` (after #156) in the 1.0 test app
through OpenRouter: `openrouterEmbedder` and `aiSdkEmbedder` with
`openai/text-embedding-3-small`, chat, tools and extraction with
`openai/gpt-4.1-nano` through `@openrouter/ai-sdk-provider` 3.1.0. Every
other area passed. The first item should land before 1.5.0 is cut. The
last four were found on 2026-11-27 too, in a re-run on `main` at
`772a097` (after #160) and a review of 1.5.0 against OpenRouter's docs;
they fix code 1.5.0 introduces, so they land before it as well. The
last item was found in the Luna runs and ships after 1.5.0.

- [x] `docs/openrouter-embedding-method`: the `aiSdkEmbedder` example in
  `guide/embedders.md` calls `openrouter.embeddingModel(…)`, which
  `@openrouter/ai-sdk-provider` 3.1.0 (the release for AI SDK 7) does not
  have, so it throws a `TypeError`. The method is `textEmbeddingModel`
  (`embedding` is its deprecated alias). Fix the example and check the
  other OpenRouter snippets against the package's types. A unit test now
  runs the example against the real package (decision 103).
- [x] `feat/init-openrouter`: `init --embedder openrouter` writes
  `openrouterEmbedder({ model: "openai/text-embedding-3-small" })` and
  appends `OPENROUTER_API_KEY=` to `.env`, like the `openai` path. Today
  it fails with "Unknown embedder", and `guide/cli.md` says other
  embedders are not offered yet. No other hosted embedders for `init`
  (decision 104).
- [x] `feat/forget-returns-content`: `forgetMemory` returns
  `{ forgotten: true }` only, so a wrong id goes unnoticed. In the run,
  gpt-4.1-nano asked to forget "vegetarian" passed the id of "Works as a
  nurse." and told the user it was done. Return the deleted memory's
  `content` too, so the next step can see the mistake, in `mnemocyte/ai-sdk`
  and `@mnemocyte/mcp` alike. Content only, read with `get` before the
  delete (decision 105).
- [x] `fix/forget-unknown-id`: with `withMemory`, the default `markdown`
  context shows memories without ids, so in the re-run gpt-4.1-nano
  skipped `searchMemories` and passed a made-up id to `forgetMemory` in
  5 of 5 runs. Three of those ids were made-up UUIDs, and in 2 of 5
  runs, both with a UUID, it told the user the memory was deleted
  although the tool returned `{ forgotten: false }`. Rejecting non-UUID
  ids would not have caught those two, and an unknown id already deletes
  nothing. Instead, in `mnemocyte/ai-sdk` and `@mnemocyte/mcp`, return
  `{ forgotten: false, message }`, a sentence telling the model nothing
  was deleted and to search first, and say in the description never to
  guess an id, even for a memory already in its context. The AI SDK guide
  says that with `withMemory` and small models, `context: { format:
  "xml" }` gives the model the ids. Ships with 1.5.0 and mcp 0.3.0, which
  already change this output. Landed (decision 106); not checked with a
  live model.
- [x] `fix/openrouter-error-body`: OpenRouter's errors page documents a
  `200 OK` whose body holds only an `error` object, sent when the
  provider fails after the headers went out, even after every fallback
  failed. The page shows chat requests; the embeddings reference gives
  every error the same body, `{ error: { code, message, metadata? } }`
  with a numeric `code`, so the embedder should expect it too.
  `openrouterEmbedder` throws `"EMBEDDING"` "malformed embedding response
  data" for it, which is not retried and drops the code. In
  `parseResponse` (`openrouter.ts`), turn it into a `ProviderError` with
  `error.code` as `status` and the body as `cause`, so 502, 503 and 529
  are retried like the same status sent as a header; a `code` that is not
  an HTTP status keeps today's error. Landed (decision 102); not seen
  live.
- [x] `fix/openrouter-routing-schema`: `OpenRouterRouting` has drifted
  from the embeddings schema's `provider` object. `options` (per-provider
  settings keyed by provider slug) throws `"CONFIG"`, `sort` lacks
  `"exacto"` and the `{ by, partition }` object form, and `max_price`
  lacks `audio` and types its values as numbers where the schema has
  strings (dollars). Add `options` to the type and `ROUTING_KEYS`, both
  `sort` additions, `audio`, and `number | string` for the `max_price`
  values; update decision 102 and the guide's routing section. Landed
  (decision 102); not sent live.
- [x] `fix/release-nits`: the 1.5.0 CHANGELOG lead-in
  "**`mnemocyte init --embedder openrouter`.**" is not a sentence; HTTP
  524 ("Infrastructure Timeout" at the edge), documented for OpenRouter's
  `/embeddings`, is not retried, although 504 is; DEVELOPMENT.md's
  "30 days" for an approval wait has no source. Rewrite the lead-in, add
  524 to the retried statuses (shared by every embedder, as 529 is) with
  the docs and the 1.5.0 intro, and link GitHub's Actions limits page,
  whose "Gate approval time" is 30 days. Landed
  (decision 82 for 524).
- [x] `fix/save-memory-one-fact`: in the Luna runs (`openai/gpt-6-luna`,
  low reasoning, 13 runs on `b50cf94`), the model called `saveMemory`
  unasked in the first turn in 5 of 13 runs, despite the app's
  instructions. It saved one sentence holding name, city, job and diet.
  Forgetting "vegetarian" then deleted all four facts in 4 runs, and the
  model said so. In 3 runs, "Which city do I live in now?" got "my
  memories conflict": the unkeyed sentence still said Berlin, while
  extraction's keyed update replaced only `extracted:home_city`. The
  description already says "Save one durable fact". Make it say one fact
  per call, splitting a sentence that holds several, and only when the
  user asks to remember something, in `mnemocyte/ai-sdk` and
  `@mnemocyte/mcp`, and add a note to the AI SDK guide that with
  `withMemory`'s `save` the tool is often not needed. Decide there
  whether "only when asked" fits apps that use `saveMemory` without
  extraction. Also seen: gpt-4.1-nano got `forgetMemory`'s "search
  first" message but answered without searching or trying again in the
  same turn (4 of 5 runs, markdown context); no change proposed. The
  forget fix held: no false "deleted", and Luna searched first in 13 of
  13 runs. Landed (decision 107): save when asked or stated, since MCP
  users cannot change the description.

## Discoverability

Make Mnemocyte easier to find on npm and GitHub, and easier for people and
coding agents to use, without a docs site. Decided on 2026-11-17:

- The tagline, the `package.json` description and the GitHub About text
  stay as they are.
- `README.md` stays the front page (AGENTS.md "Documentation"). Recipes and
  a FAQ go in new `docs/guide/` pages, and the API reference stays in
  `guide/api.md`.
- The existing `AGENTS.md` stays the guide for agents working on this
  repository. Advice for agents that write code using Mnemocyte goes in
  `guide/ai-tools.md`.
- No `llms.txt` while there is no docs site. Agents read the README and the
  JSDoc in the shipped `.d.mts` files, so the JSDoc carries the examples.
- None of this needs a release of its own. The README and keywords reach
  npm with the next release.

The items, in order:

- [x] `chore/package-keywords` (done in the `docs/readme-front-page` PR,
  not a PR of its own): at most 10 `keywords`, spent on what
  people search for that the description ("Memory for TypeScript AI
  apps.") does not already say: `ai-memory`, `agent-memory`, `llm`, `rag`,
  `embeddings`, `vector-search`, `semantic-search`, `postgres`,
  `pgvector`, `ai-sdk`. This replaces `ai`, `memory`, `agents` and
  `typescript`, which the description covers. The rest of
  `package.json` and the packed file list checked out (2026-11-17) and
  need no change.
- [x] `chore/require-esm-test`: Mnemocyte is ESM-only, and only the CLI
  bin uses top-level await, so on every Node version `engines` allows,
  `require("mnemocyte")` should work through require(esm). Nothing tests
  or documents it. Add a package test that requires every export from a
  `.cjs` file against the packed tarball, and say it next to the Node
  version in `README.md`. Read Node's require(esm) docs first.
- [x] `docs/readme-front-page`: keep the tagline and the current example.
  Added badges (npm version, monthly downloads, install size, types,
  license, CI) and the pnpm install line with Node.js 22.18+ as the
  runtime. No "when to use it" section
  and no comparison table of other libraries. The install size badge is
  shields.io's unpacked size, which equals the install size while there are
  no required dependencies: packagephobia's own badge sits behind a bot
  check and does not render on GitHub. Links to the new guide pages are
  added as they land. The README rule in AGENTS.md "Documentation" allows
  badges.
- [x] `chore/doc-examples-check`: `pnpm test:readme`
  (`scripts/check-readme.mjs`) joins the README `ts` blocks in order,
  type-checks them against the built `dist/` through the package's own
  `exports`, and runs in `test:ci`. Errors name the README line. Decided:
  the generated file lives in the gitignored `test/package/.readme/` (it
  must sit inside the package for the self-reference), no block can opt
  out, and the script is separate from `test:types`. Guide snippets stay
  out of scope: they use variables they never declare; only a few
  `guide/api.md` loops are copied by hand into
  `test/package/exports-types.test-d.ts`.
- [x] `docs/jsdoc-examples`: a top-level doc comment on the options
  interfaces that lack one (`MemoryMiddlewareOptions`, `WithMemoryOptions`,
  `MemoryToolsOptions`, `AiSdkEmbedderOptions` and the five HTTP embedder
  options), an `@example` on every `MemoryClient` method and on
  `openaiEmbedder`, and `@throws` with error codes where a method has
  well-defined ones. Skip `@param` that repeats the input type's field
  docs. Decided: the `BoundMemoryClient` methods keep their
  `{@link MemoryClient.x}` pointer instead of examples of their own (the
  `MemoryClient` examples use `memory.for(...)`). `@throws` names the
  class in braces and the code and reason in the text
  (`{MnemocyteError} "CONFLICT" with reason "KEY_IN_USE"`). Codes any
  method can throw (`VALIDATION`, `ABORTED`, `DB`, `MIGRATION`,
  `EMBEDDING`, `TIMEOUT`, the `CONFIG` mismatches) are listed once on the
  `MemoryClient` interface; a method's `@throws` lists only its own.
- [x] `chore/jsdoc-examples-check`: `pnpm test:jsdoc`
  (`scripts/check-jsdoc.mjs`) type-checks the `ts` blocks in `@example`
  comments under `src/` against the built `dist/`, and runs in `test:ci`.
  Each block is its own function behind one shared preamble of `declare`
  lines, and the import lines of all blocks are merged per module at the
  top. Errors name the source file and line. Decided: a separate script
  from `check-readme.mjs` (the README check keeps its line-for-line
  layout; this one needs a line map), and examples may use the
  application-side names in the preamble (`memory`, `user`, `embedder`,
  `store`, `scope`, `id`, `userId`, `openai`, ...) but must import every
  Mnemocyte export they use. Nine examples gained an import line for that.
  The generated `jsdoc.ts` and `tsconfig.jsdoc.json` sit in the gitignored
  `test/package/.readme/`.
- [x] `docs/ai-tools-guide`: `guide/ai-tools.md`, with a block users paste
  into their own `AGENTS.md` or `CLAUDE.md`, and the mistakes coding agents
  make with Mnemocyte, each checked against the code: expecting
  `createMemory` to create tables, passing a `pg.Client`, calls without a
  scope instead of `for()`, a second embedding model on one installation,
  options copied from other libraries (unknown keys throw), importing
  embedders or `postgresStore` from the root, looking for `close()`,
  `deleteScope` erasing across agents and sessions, `instanceof` instead
  of `isMnemocyteError`, relying on `experimental.*`, and `migrate` over
  Neon's HTTP driver.
- [x] `docs/faq-recipes`: `guide/faq.md` (do I need Postgres, which
  drivers, CommonJS, does it call an LLM, switching embedding models,
  multi-tenant apps) and `guide/recipes.md` (an AI SDK chat route with
  `withMemory`, a preference saved under a `key`, erasing a user, nightly
  maintenance with prune, duplicates, consolidate and audit retention,
  tests on the in-memory store, a local setup with Ollama). Answers link
  to the guide sections that hold the details. Both are linked from the
  README's documentation line. Like other guide snippets, the recipe code
  is not type-checked.
- [x] `docs/examples`: `examples/` with `in-memory.ts`, `pglite.ts`
  (Postgres in process, no Docker), `postgres.ts` and `ai-sdk-chat.ts`,
  run with `node examples/<file>.ts` after `pnpm build`, importing
  `mnemocyte` by name through self-reference, plus a short
  `examples/README.md`. `pnpm test:examples` (`tsc -p
  examples/tsconfig.json`, the getting-started tsconfig without `paths`)
  type-checks them against `dist/` in `test:ci`; nothing runs them, since
  each needs a key and some a database. Not in `files`. The
  getting-started guide links to them. Decided: a separate script rather
  than part of `check-readme.mjs`, like `test:jsdoc`; the chat sends the
  chat model, the extraction model and the embedder through the AI
  Gateway (`gateway(...)` and `aiSdkEmbedder({ model: "openai/..." })`), so
  it needs only `AI_GATEWAY_API_KEY` and no provider package; it keeps
  memories in process memory, with `/new` to clear the history and show
  they stay; its `save.waitUntil` collects the extraction promises and the
  loop waits for them before the next turn, since the response does not.
  The PGlite data folder is `examples/memory-data` (gitignored), found
  through `import.meta.dirname`.
- [x] `docs/contributing-security`: `CONTRIBUTING.md` that points to
  `DEVELOPMENT.md`, the roadmap, the commands and the branch and commit
  format, and `SECURITY.md` with supported versions (the latest 1.x
  minor) and how to report privately. Decided: reports go through GitHub
  private vulnerability reporting only, with no email address (the file
  is public, and the form gives a private thread, a draft advisory and a
  private fork); someone who cannot use it opens an issue asking for a
  contact, without details, as GitHub's docs suggest. `SECURITY.md` names
  the newest 1.x minor without a version number so it does not go stale,
  and promises no reply time. The maintainer enables the feature in the
  repository settings (Security and quality, Advanced Security). The
  README's "Want to help?" line links both files, and the site's
  community page links `CONTRIBUTING.md`.

## CI and checks

Planned on 2026-11-21, when every PR ran all nine `ci.yml` jobs (Node
22.18, 24 and 26, Package, Site, and Postgres 17 and 18 with postgres.js
3 and 4): about 13 runner-minutes and 2 to 3 minutes of wall time,
docs-only PRs included, and the push to `main` after the squash merge
ran them again. `main` has no branch protection or rulesets.

Facts checked on 2026-11-21; re-read the official pages in each PR:

- GitHub "Troubleshooting required status checks": a workflow skipped by
  `paths` leaves its checks Pending, which blocks a PR that requires them;
  a job skipped by an `if` condition reports Success.
- `paths` filters apply to `push` and `pull_request` only, so the
  release workflow's `workflow_call` of CI always runs everything.
- The site does not import `mnemocyte`. The only file it reads from
  outside `apps/site/` is `CHANGELOG.md`
  (`apps/site/src/lib/changelog.ts`), and `CHANGELOG.md` is not in the
  npm tarball (`pnpm pack --dry-run`).
- The root `biome.json` includes `**`, so the root `pnpm lint` also checks
  `apps/site/` with the site's nested config.
- `README.md` is not only docs: `test:readme` type-checks its `ts` blocks,
  and `test:jsdoc` the `@example` blocks in `src/`.

The items, in order:

- [x] `chore/ci-paths`: on a pull request, a `changes` job diffs the
  test merge commit against its base parent and runs only the jobs the
  changed files need; a push to `main` and the release run everything. A
  final `CI ok` job fails when a job that ran failed or was cancelled.
  Every job has `timeout-minutes`, `ci.yml` has `permissions: contents:
  read`, `persist-credentials: false` on each checkout and a `head_ref ||
  run_id` concurrency group, and the release's `verify` and `publish`
  jobs have timeouts too. Decided: one workflow with a diff step instead
  of a separate `site.yml` (decision 54). Found while building it, so the
  lists differ from the plan: `docs/guide/getting-started.md` runs the
  Node jobs (`test/cli/init.test.ts` reads it), `.gitignore` and
  `.gitattributes` run everything, and the Site job runs the root `pnpm
  lint`, which fails on warnings. The lists and the rules are in
  DEVELOPMENT.md ("What CI runs").
- [x] `chore/ci-matrix`: a `Checks` job on Node 24 runs `checktypes`,
  `lint` and a new `test:checks` script (the type-level checks) once; the
  Node 22.18, 24 and 26 jobs run `test:ci`, now the build and the `unit`,
  `contract` and `package` projects only, and `pnpm test` runs both. The
  Postgres jobs enable pgvector with `docker exec` on
  `job.services.postgres.id` instead of installing `postgresql-client`.
  Decided: all four Postgres jobs stay on PRs (decision 55). Measured and
  dropped: `pnpm install --filter mnemocyte` skips the site's
  dependencies, but the install step already takes 1 to 4 seconds from
  the store cache. Found while building it: lint and the type-level
  checks took about 15 seconds of a Node job, while the `contract`
  project on PGlite takes about 70 of its 106 Vitest seconds
  (`chore/contract-time`). The rules are in DEVELOPMENT.md ("What CI
  runs").
- [x] `chore/docs-links`: `scripts/check-links.mjs` checks that relative
  links and `#anchors` in `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`,
  `SECURITY.md`, `AGENTS.md`, `examples/README.md` and `docs/**` point at
  files and headings that exist, as a `test:links` script that
  `pnpm test` runs first and a `Links` CI job. Decided: `github-slugger`
  as a dev dependency (decision 56). Found while building it: the docs
  already use `<a id>` custom anchors, which the check counts, and none
  of the 336 relative links was broken. GitHub's docs say a relative
  link's text must stay on one line, so the check fails a wrapped one
  (none today). External URLs are not checked.
  The rules are in DEVELOPMENT.md ("Testing" and "What CI runs").
- [x] `chore/release-checks`: `verify` also fails when `CHANGELOG.md`
  has no `## [X.Y.Z] - date` heading or no `[X.Y.Z]:` compare link for
  the tag (every tag from v0.1.3 on has both). After a final release, the
  publish job removes `next` when it is not ahead of the release, and
  only warns when that fails. Both workflows pin `actions/checkout`,
  `pnpm/action-setup` and `actions/setup-node` to full-length SHAs, and
  `.github/dependabot.yml` updates them (`github-actions` only, weekly,
  one group, 7-day cooldown). The release's `ci` run passes
  `release: true` and skips `Site`. Decided: "Allow npm dist-tag" on
  (decision 57), SHA pins over a workflow lockfile (decision 58) and no
  `Site` in the release run (decision 59). Found while building it: pnpm
  12.12.1 and newer runs `dist-tag` over OIDC itself, so the npm CLI
  version did not matter (Node 24.22.3 bundles npm 11.19.1, below the
  11.21.0 npm needs), and `pnpm dist-tag rm` does not prompt (a local
  registry stub's 403 failed it at once with `ERR_PNPM_FORBIDDEN`);
  `cooldown` supports only `default-days` for actions; each action's
  major tag pointed at the same commit as its newest release, so pinning
  changed nothing at run time. The rules are in DEVELOPMENT.md
  ("Releasing" and "What CI runs").
- [x] `chore/contract-time`: contract databases start from one PGlite
  data folder that the `contract` project's global setup saves
  (`openPGlite` in `test/contract/pglite.ts`), and the five PGlite runs of
  the store contract are a file each. Measured first: a fresh PGlite took
  about 0.75 s (initdb runs on every start without `loadDataDir`), a
  start from a saved data folder 0.2 s, and `CREATE EXTENSION` plus
  `migrate` 30 ms; `cli`, `drizzle-schema`, `schema-name` and
  `text-search` opened about 55 fresh ones, one or two per test.
  `pglite.test.ts` was query work instead, 5 to 11 s per run (the 260-row
  `addMany` and the audit rollback the slowest), but its five runs shared
  one worker. Same 215 tests; locally on Node 24 the project went from 47
  to 51 s to 23 to 26 s. In CI, the Node jobs' Vitest runs went from 103
  to 111 s (last `main` run, `pglite.test.ts` at 70 to 74 s) to 41 to
  69 s on PR #127, with no `contract` file over 15 s, and the Node jobs
  from about 2 minutes 10 seconds to 1 to 1.5 minutes. Decided: a saved
  data folder loaded per test over a reset between tests or `clone()`
  (decision 60). `contract` stays on every Node version, since the cut
  made that question moot. Found while building it:
  `test/package/cli.test.ts` (17 to 29 s on PR #127) is now the slowest
  single file. The rules are in DEVELOPMENT.md ("Testing" and "What CI
  runs").
- [x] `chore/libsql-package-timeout`: `test/package/libsql.test.ts` ran
  under Vitest's 5 s default while it copied the packed package into a
  temporary consumer and ran ESM and `require()` scripts there. It took
  4.2 to 5.2 s alone on Windows (Node 24) and timed out once in a full
  `pnpm test` on 2026-11-21 (found in `chore/libsql-remote-ci`). It now
  has the 30 s the other packed-consumer tests use (`require-esm.test.ts`,
  `lazy-postgres.test.ts`), as a per-test argument rather than a
  `testTimeout` for the whole `package` project, so the in-process
  package tests keep the 5 s default. No other `test/package` test runs
  scripts in a consumer under the default; the rule is in DEVELOPMENT.md
  ("Testing").
- [x] `chore/typescript-scripts`: the ten `.mjs` scripts (the root
  `scripts/check-links`, seven in `packages/mnemocyte/scripts/`, two in
  `packages/mcp/scripts/`) are `.ts` files Node runs through type
  stripping, and `pnpm checktypes` covers them: each package's
  `tsconfig.json` includes its `scripts/`, and a root `tsconfig.json`
  with `typescript` and `@types/node` as root dev dependencies covers the
  root's (`pnpm checktypes:scripts`, also run by the Links job).
  `erasableSyntaxOnly` is on in both packages, which turned four
  parameter properties into declared fields. The `@mnemocyte/mcp` test
  fixtures are `memory.ts` now. The migrations stay `.sql`. The site's
  static reference (`apps/site/design/reference/`) and
  `apps/site/design/PROMPTS.md` are gone: the built site is the
  reference, `design/BRIEF.md` describes the docs layout that was only in
  the reference, and the open site step is the "Site" item below.
  `pnpm pack --dry-run` lists the same files for both packages
  (decision 91).

## Backends and packages

- [x] `refactor/store-contract`: the internal `MemoryStore` contract went
  from 22 methods (plus the `backend` and `schemaName` properties, counted
  on 2026-11-21) to 16 and gained `capabilities`, before a second backend
  depends on it. Decided: which methods merge and which stay, the
  in-memory capability values (with a new `"overlap"` for its keyword
  score), and no store method of its own for `experimental.*`
  (decision 61). The contract is in DEVELOPMENT.md ("Store contract").
- [x] `feat/libsql-store`: a libSQL / Turso backend at `mnemocyte/libsql`,
  on the user's own `@libsql/client` as an optional peer, with its own
  numbered migrations. Decided (decisions 62 to 70): the entry and the
  clients it takes, an exact prefiltered vector search instead of DiskANN
  (so no postfilter warning), FTS5 with `porter` and quoted `OR` terms,
  `F32_BLOB` up to 65,536 dimensions, single write batches, CI on database
  files, the CLI through a memory file, and duplicates in JavaScript. The
  backend is in [features/libsql.md](./features/libsql.md).
- [x] `chore/libsql-remote-ci`: CI runs
  `test/integration/libsql-remote.test.ts` against a libSQL server
  container, so the Hrana protocol path (HTTP batches and the server's
  own SQL parser, which rejected aggregate `ORDER BY`) is tested on every
  PR that changes its files. Decided (decision 71): a job of its own on
  Node 24 with the Postgres file list, and the image pinned by its
  commit-SHA tag and digest, bumped by hand. The job is in DEVELOPMENT.md
  ("What CI runs").
- [x] `feat/public-store-contract`: `MemoryStoreV1` exported from
  `mnemocyte/store` with `defineMemoryStore`, and the contract test suite
  at `mnemocyte/store/test`, so third-party backends can prove they
  conform. Decided (decisions 72 and 73): `migrate` and
  `ensureEmbeddingCompatibility` optional, `inspectInstallation` and
  `setTextSearchConfig` first-party only, the fallbacks in one adapter,
  `MemoryStoreV1…` type names over an internal `MemoryStore`, a
  `"custom"` backend, and the suite on `vitest` as an optional peer. The
  contract is in DEVELOPMENT.md ("Store contract"); the guide is
  [guide/custom-stores.md](./guide/custom-stores.md).
- [x] `chore/workspace-layout`: the package moved to `packages/mnemocyte/`,
  the site to `apps/site/`, and `examples/` became a workspace package on
  `"mnemocyte": "workspace:*"` (decision 53), with CI's path lists, the
  release workflow, the scripts, the package tests and the docs following.
  Decided (decisions 74 and 75): the root `README.md` stays the only
  source and `prepack` copies it into the package with absolute links,
  `LICENSE` too; `docs/`, `CHANGELOG.md` and a root `scripts/check-links.mjs`
  stay at the root; root scripts pass through with `--filter mnemocyte`.
  `pnpm pack --dry-run` lists the same 79 files as before. The layout is in
  DEVELOPMENT.md ("Structure").
- [x] `feat/mcp-server`: `@mnemocyte/mcp`, an MCP server with its own `bin`,
  at `packages/mcp/` in the pnpm workspace. Decided (decisions 84 to 89):
  a changelog of its own, the app's memory file with a tested copy of the
  CLI's loader and a `--project` flag, the scope from flags only, stdio
  only with `createMemoryMcpServer` for other transports, search and save
  with forget opt-in, the `mnemocyte-mcp` bin at 0.1.0 released on
  `mcp-v*` tags with `mnemocyte` `^1.1.0` as a peer. The package is in
  [features/mcp.md](./features/mcp.md); the first publish is the
  maintainer's (DEVELOPMENT.md, "Releasing").
- [x] `docs/architecture-review`: the packaging, the migrations, the
  repository layout and `src/` re-tested against drizzle-orm and
  drizzle-kit, Prisma, better-auth, the AI SDK, Mastra, turbomem,
  Graphile Worker, pg-boss and LangGraph, from their manifests, sources
  and docs. Decided (decisions 92 to 96): one package stays, with the CLI
  as its bin; the loader copy becomes a private bundled package
  (`chore/shared-loader`); the migrations ship as they are; the site and
  folder names stay; the Postgres and libSQL scope predicates become one
  (`chore/shared-scope-sql`). No code changed.

## Release automation

Planned on 2026-11-24, after 1.4.0 and `@mnemocyte/mcp` 0.2.0 went out
from one PR with about nine manual steps; decision 99 has the comparison
with other libraries and the choices. These come first, before the rest
of "Drivers, CLI and ORMs", so 1.5.0, a small release, is the first one
through the new path rather than migration 0005's 1.6.0.
`docs/nextjs-recipe` shares no files with them and can run alongside.

- [x] `chore/release-prepare`: one list of the published packages (name,
  folder, changelog, tag prefix, GitHub release title, whether it is the
  repository's latest release), for example `scripts/release/packages.ts`,
  which the scripts below and later `release.yml` read. `pnpm
  release:prepare` bumps the packages it is given (`pnpm version` with
  `--no-git-checks`), moves each `[Unreleased]` under `## [X.Y.Z] - date`
  with its links, and proposes the bump from the entries: minor for an
  `Added` or `Deprecated` entry, else patch. It stops on **Breaking**,
  since a major is the maintainer's call. `pnpm release:notes <package>`
  prints a version's release text (decision 99) with relative links made
  absolute. A release check on every PR fails on what `verify` fails on
  today (a bumped version without its heading or link) and on a lead-in
  that does not end with a period; fix the six that do not (four in
  `CHANGELOG.md` from 1.0.0 on, two in `packages/mcp/CHANGELOG.md`).
  Decide while planning whether the scripts reuse the site's changelog
  parser (`apps/site/src/lib/changelog.ts`). Vitest tests over fixture
  changelogs. No release of its own. DEVELOPMENT.md ("Releasing" and
  "Release text") and AGENTS.md's "draft release text in the format in
  `docs/DEVELOPMENT.md`" switch to the scripts and `release:notes`; the
  tag push stays until the next item.
  Landed (decision 100): `@mnemocyte/release` in `packages/release/`
  with `src/packages.ts` (the list, importing nothing, so the next
  item's plan job can read it before installing), the changelog parser
  the site now uses, and `pnpm release:prepare`, `release:notes` and
  `release:check`, run by the `Release check` CI job. The check also
  fails on an entry with no lead-in, so mcp 0.2.0's startup-line entry
  got one. For the next item: `pnpm release:notes <package> > file` gives
  only the text (pnpm's `$ node …` line goes to standard error), and
  `releaseTitle` and `latest` in the list give `gh release create` its
  `--title` and `--latest=false`; see
  [DEVELOPMENT.md](./DEVELOPMENT.md#releasing).
- [x] `chore/release-on-main`: `release.yml` runs on pushes to `main`
  (decision 99). A plan job lists the packages whose version is not on
  npm, or has no tag or GitHub release; with none it stops there, so an
  ordinary merge does not run CI twice. Otherwise CI runs, then `publish`
  waits in the `npm` environment for approval, publishes each package
  with `pnpm publish` as today, fails when `npm view <pkg>@<version>
  dist.attestations` is empty (pnpm's `trustPolicy: no-downgrade` refuses
  a version with less trust evidence than earlier ones, which broke
  installs of Sanity's codegen 8.3.3) and keeps the stale-`next` step. A
  last job with only `contents: write` pushes the `v…` and `mcp-v…` tags
  and creates the GitHub releases from `pnpm release:notes`,
  `@mnemocyte/mcp` with `--latest=false`. A `workflow_dispatch` dry run
  (`pnpm publish --dry-run`, no tags or releases) tests it before the
  first real release. The PR lists the maintainer's settings steps: the
  `npm` environment's deployment rule from tags to `main`, a required
  reviewer, and "Prevent self-review" left off. AGENTS.md gains "never
  approve a deployment" (`gh` can, through the API). Rewrite
  DEVELOPMENT.md ("Releasing" and "`@mnemocyte/mcp`"). 1.5.0 is the
  first release through it; watch its runs.
  Landed (decision 101), mostly as shell in `release.yml`: the plan
  starts a run only for a version npm does not have (a missing tag or
  release only warns), one publish job loops over the packages, and a
  tags job with only `contents: write` and no install tags the run's
  commit through the API. `packages/release/src/bin/list.ts` gives the
  plan the package list, and `release:notes` now says how to install a
  prerelease. Before 1.5.0 merges: run the dry run on `main`
  (`gh workflow run release.yml`), then change the `npm` environment
  (only `main`, the maintainer as required reviewer, "Prevent
  self-review" off). Found: `release:check` wants a GitHub link for the
  `package.json` version, so a new package added at its hand-published
  first version, linked to npm as mcp 0.1.0 was, fails it; decide that
  with the next new package. See
  [DEVELOPMENT.md](./DEVELOPMENT.md#releasing).
- [x] `fix/release-intro-check`: found on 2026-11-27 in the pre-1.5.0
  review. `release:notes` stops on a version without an intro paragraph,
  `release:prepare` writes none, and `release:check` did not check for
  one, so a release PR made by the documented steps passed CI and its
  merge failed in `release.yml` at "Write the release text", before
  anything was published. `release:check` now fails when the
  `package.json` version's section has no intro, DEVELOPMENT.md
  ("Releasing") says to write one, and both `[Unreleased]` sections have
  theirs for 1.5.0 and mcp 0.3.0.

## Drivers, CLI and ORMs

Planned on 2026-11-22 from a walk through adding Mnemocyte to a Next.js
app on Drizzle and Neon, and from how other libraries ship their tables
(Better Auth, Auth.js, Payload, pg-boss, graphile-worker, Mastra, Kysely).
The maintainer took the recommendations in decisions 76 to 83.

Release plan (2026-11-23): the items ship in four minors, in the order
below. Cut each release when its group lands; a docs item needs no
release, since the guide is read from `main`.

- **1.4.0, Next.js on Neon:** `feat/neon-http-driver` to
  `feat/init-detect-app`. `@mnemocyte/mcp` 0.2.0 goes with it, since
  `feat/cli-env-files` and `feat/cli-server-only` change its `.env`
  loading and the loader it bundles (`chore/shared-loader`, which needs
  no release, comes before them). `docs/nextjs-recipe` follows once
  1.4.0 is on npm.
- **1.5.0, OpenRouter:** `fix/retry-529` and `feat/openrouter-embedder`.
  `chore/shared-scope-sql` follows it and needs no release. It is the
  first release through "Release automation" above (decision 99).
- **1.6.0, migration 0005:** `chore/release-schema-notes` first, since this
  release's text needs its schema line, then
  `feat/installation-from-catalog`, `feat/migrate-sql-plans` (so teams on
  their own migration tool can print 0005's SQL) and
  `feat/scope-key-expression-index`. `docs/migration-tools` follows.
- **1.7.0 or later:** `feat/drop-old-key-index`, at least one minor after
  0005 ships (decision 111: 1.7.0).
- **1.8.0 or later:** `chore/drop-key-race-retry`, at least one minor
  after 0006 ships (decided 2026-12-04: 1.8.0).

- [x] `feat/neon-http-driver`: accept Neon's HTTP driver as `store`: the
  `neon()` function from `@neondatabase/serverless` 1.x and a Drizzle `db`
  over `drizzle-orm/neon-http`, whose `$client` is that function. Today the
  first is unrecognised and the second throws `"CONFIG"` as an unsupported
  Drizzle driver, so Neon users must write a `SqlExecutor` or switch to a
  `Pool`, which Neon's docs say not to create outside a request handler on
  serverless. `query` maps to `sql.query(text, params)`, `batch` to
  `sql.transaction([...])`, and the signal to `fetchOptions`. Neon does not
  document whether an abort cancels the query on the server, so document
  it as node-postgres's is. `@neondatabase/serverless` `>=1.0` becomes an
  optional peer. `test/sql/clients.test.ts` rejects a Neon-shaped function
  today and changes with it. Add an integration test of a Neon `Pool`
  too, which the guide says is detected as a node-postgres pool but no
  test covers.
  Decided (decision 76): CI runs the HTTP path through
  `ghcr.io/timowilhelm/local-neon-http-proxy`, the proxy Neon's
  local-development guide uses, pinned by digest.
  Landed: `neonHttpExecutor` (`src/sql/neon-http.ts`), the
  `Neon HTTP integration` job on Postgres 17 running the contract over
  `neon()` and Neon's `Pool` (Drizzle `neon-http` as a smoke test), and a
  `"CONFIG"` message for `migrate` and `setTextSearchConfig` that names
  Neon's `Pool` until the next item; see
  [features/postgres.md](./features/postgres.md#client-detection).
- [x] `feat/cli-migrate-direct-connection`: when the memory file's store
  has no interactive transactions (Neon HTTP, a `batch`-only
  `SqlExecutor`), `migrate` and `text-search` connect on their own instead
  of failing, and take the dimensions, schema name and text search
  configuration from the memory file. Decided (decision 77): a Neon `Pool`
  on `DATABASE_URL_UNPOOLED`, falling back to `DATABASE_URL`, for Neon
  stores; the `postgres` package as today for others.
  Landed: `src/cli/direct.ts` and the internal
  `MemoryStore.directConnection`; the dimensions and schema come from the
  memory file, the text search configuration from the flag and the
  installation as before (the file holds none). A missing variable or
  driver and a URL that reaches another installation exit 2, a change the
  app's client does not see afterwards exits 1, `check` reads through the
  app's client, and `--json` plans carry `connection`; see
  [features/cli.md](./features/cli.md#stores-without-transactions).
- [x] `chore/shared-loader`: move what the CLI and `mnemocyte-mcp` share
  to load a memory file (`src/cli/resolve-hook.ts`, `src/cli/tsconfig.ts`
  and `MEMORY_FILE_NAMES`) into a private workspace package under
  `packages/` (`"private": true`, for example `@mnemocyte/loader`), a
  devDependency of both that tsdown bundles into their `dist/`. Then
  delete `packages/mcp/src/loader/` and `test/loader-copy.test.ts`, and
  keep the loader's tests in one place. Decided (decision 93), so
  `feat/cli-server-only` changes the resolve hook once, and
  `feat/cli-env-files` can put the `.env` order there for both. Check
  that `pnpm pack` lists the
  same files, that neither `package.json` gains a dependency, that
  `lint:package` and `lint:package:mcp` pass, and that the root entry
  still does not reach the loader. Update DEVELOPMENT.md ("Structure"),
  features/cli.md and features/mcp.md. No release of its own: users see
  no change.
  Landed: `@mnemocyte/loader` in `packages/loader/`, exporting its
  TypeScript source with no build, holding the hook, the tsconfig reader,
  both lookup lists and `findMemoryFile`, with its tests in
  `packages/loader/test/` (`pnpm test:loader`, on each Node job). Each
  bin's `loader-bundle.test.ts` matches the loader sources in its
  `dist/cli.mjs.map` against `packages/loader/src/`, and CI's Node,
  Package and MCP jobs now run on loader changes (decision 93).
- [x] `feat/cli-env-files`: the CLI reads `.env.local`, then `.env`, as
  Next.js does, so Next.js users can drop `--env-file .env.local`. `init`
  writes the API key to `.env.local` when that file exists. Decided
  (decision 78): no `.env.$(NODE_ENV)` files, and `.env.local` is skipped
  when `NODE_ENV` is `test`, as in Next.js. `mnemocyte-mcp` loads `.env`
  the same way today (`loadEnvironment` in `packages/mcp/src/cli/main.ts`),
  so change it to match.
  Landed: `loadEnvFiles` in `@mnemocyte/loader` (`src/env-files.ts`) for
  both bins, each keeping its own `--env-file` error; `init` counts a key
  in either file, writes to `.env.local` when it exists and checks
  `.gitignore` for the file it wrote; `mnemocyte-mcp`'s startup line ends
  with the files it read, and the CLI prints nothing new. Node's parser
  does not expand `$VAR` as Next.js does, which the guide lists as a
  limit (decision 78).
- [x] `feat/cli-server-only`: a memory file that imports `server-only`
  loads in the CLI. The package throws at import outside React's
  `react-server` condition, so a Next.js `memory.ts` that guards itself
  fails every command today. Decided (decision 81): the CLI's resolve hook
  maps `server-only` alone to an empty module. After `chore/shared-loader`
  the hook is in the shared loader package, which `@mnemocyte/mcp`
  bundles too, so the change is made once (decision 93).
  Landed: `resolveHook` maps the bare `server-only` to an empty
  `dist/server-only.cjs` that each bin's build writes, before Node
  resolves it, from any importer. A load hook broke `require()` in
  imported CommonJS on Node 22.18, and a `data:` URL failed under
  `require()`. Decided (decision 97): always rather than only when Node
  fails (an installed copy resolves to the file that throws),
  `client-only` left to Node, and nothing printed. Both bins' package
  tests run the built dist on a memory file that imports it and a `.cjs`
  file that requires it, with and without a stand-in of the package; see
  [features/cli.md](./features/cli.md#loading-the-memory-file).
- [x] `feat/init-detect-app`: `init` finds the app's own Drizzle client
  (a `drizzle(...)` export in `src/db`, `db`, `src/lib/db` and the like,
  or `--db <path>`) and writes a `memory.ts` that imports it, in `src/lib/`
  for a Next.js app, with `import "server-only"`. Needs
  `feat/neon-http-driver`, `feat/cli-env-files` and `feat/cli-server-only`.
  Landed: `src/cli/init-app.ts` reads the text of a fixed list of files
  (exports only, entry files never), takes postgres.js, node-postgres,
  PGlite, Neon HTTP and `Pool`, and libSQL clients, exits 2 for several,
  and `--db` takes a path. `next` in `package.json` puts the file in
  `src/lib/` or `lib/` with `server-only`, templates included. The import
  ends in `.js` only for a Node-mode tsconfig in a `"type": "module"`
  package (`loadModuleOptions` in `@mnemocyte/loader`). Decision 98; see
  [features/cli.md](./features/cli.md#init). This was the last 1.4.0
  item, released in 1.4.0 with `@mnemocyte/mcp` 0.2.0.
- [x] `docs/nextjs-recipe`: a Next.js recipe in `guide/recipes.md`: Drizzle
  on Neon, `withMemory` in a route handler, extraction kept alive with
  `waitUntil: (promise) => after(() => promise)` (Next.js's `after` takes a
  callback), and `mnemocyte migrate --yes` in the build script. Write it
  after the items above, against the code as it then is.
  Landed: "Next.js on Neon", second in the recipes, showing the files that
  differ from getting-started and linking the rest. The build script runs
  `mnemocyte migrate --yes && next build`, and `.env.local` holds Neon's
  pooled `DATABASE_URL` for the app and the direct
  `DATABASE_URL_UNPOOLED` the CLI takes first, the names Neon's Vercel
  integration sets. Extraction calls `waitUntil` once the stream has
  finished, when the response may already be closed. The `after` page on
  Next.js's canary docs does not cover that case; Next.js 16.4.6's
  `after-context.js` does (it runs callbacks added after the request
  closed), and with `next start` the callback ran and saved the memory.
  The same source also accepts a promise, but the docs name only a
  callback, so the recipe keeps `() => promise`. Not tried on Vercel.
- [x] `fix/retry-529`: retry HTTP 529 like 503. OpenRouter's embeddings
  docs name 529 for an overloaded provider (its error list does not), and
  the built-in rule retries 408, 429, 500, 502, 503 and 504 only.
  Decided (decision 82): for every embedder, in `resilience.ts`.
  Landed: 529 in `RETRYABLE_STATUSES`, with the same backoff and
  `Retry-After` handling as 503 (pinned over HTTP in
  `openai-compatible.test.ts`); the guide says a custom `shouldRetry`
  must list 529 itself. Ships in 1.5.0 with `feat/openrouter-embedder`.
- [x] `feat/openrouter-embedder`: `openrouterEmbedder` in
  `mnemocyte/embedders`, on `fetch` like the others: `OPENROUTER_API_KEY`,
  `https://openrouter.ai/api/v1`, OpenRouter's `provider` object as
  `routing` (`provider` already means retry settings in `createMemory`),
  and `app: { name, url }` sent as `HTTP-Referer` and
  `X-OpenRouter-Title`. OpenRouter's model list has no vector size, so the
  known sizes come from the model descriptions and docs. `input_type` is
  sent by default for `perplexity/*` only (`query` and `document`, as in
  its docs; its v2 models reject a call without it); other models take
  `purposes`. Responses do not say which upstream provider served them, so
  the guide shows pinning with `routing`. `aiSdkEmbedder` learns OpenRouter
  model objects (`provider` is `'openrouter'`) the same way. Decided
  (decision 83): the reported model id drops the vendor prefix.
  Landed (decision 102): `input_type` goes to Perplexity's v2 models
  only, since its docs say to leave it out for v1, and to Voyage and
  Cohere, which a live run showed OpenRouter forwards;
  `google/gemini-embedding-2` gets the Gemini prefixes; `routing` is typed
  and its keys are checked, since OpenRouter ignores unknown ones;
  `app.url` is required. `aiSdkEmbedder` takes the sizes and Perplexity's
  `input_type` but keeps the vendor in `model` and sends no other hints,
  so 1.4 installations keep working; the rest waits for 2.0 (below,
  "Later"). Not checked: whether attribution counts on `/embeddings`.
- [x] `chore/shared-scope-sql`: one copy of the scope predicates for both
  SQL backends. `visibilityConditions`, `selectorConditions` and
  `exactScopeConditions` live in `src/db/scope.ts` over a small
  `add(value)` interface that `SqlParams` and `LibsqlParams` both satisfy,
  configured per dialect as `postgresScope` and `libsqlScope`: besides the
  always-true literal (`TRUE` against `1`), the two copies also differed
  in column quoting (`member.agent_id` against `member."agent_id"`), so
  the dialect passes in both. `driverDetail` and the consolidation
  conflict checks that throw `"CONSOLIDATION_CHANGED"` moved to
  `src/memory/sql-store.ts`; `in-memory.ts` and `client-core.ts` keep
  their own throws. Decided (decision 96): the queries themselves stay per
  dialect. A one-off comparison of the old and new predicates over every
  scope and selector shape (in the PR) and the contract suite on PGlite
  and libSQL showed the generated SQL did not change;
  `test/db/scope.test.ts` pins a few outputs per dialect. No release of
  its own.
- [x] `chore/release-schema-notes`: the release text gains a line for each
  schema change: what `drizzle-kit generate` will write after `mnemocyte
  generate`, and whether it rewrites a table or drops a column, because
  drizzle-kit compares schemas and knows nothing about the data
  Mnemocyte's own migrations carry over. The release text is generated
  from the changelog since decision 99, so the line goes in the
  version's changelog section, in a form `pnpm release:notes` and the
  site show.
  Landed (decision 108): a `### Schema` group first in the section, one
  entry per migration file whose lead-in names it, says what drizzle-kit
  writes and whether that rewrites a table or drops a column.
  `release:check` fails on a numbered migration from 0005 up without
  one, so the migration's own PR writes it, and a Schema group makes
  `release:prepare` propose a minor; see
  [DEVELOPMENT.md](./DEVELOPMENT.md#schema-entries). No release of its
  own.
- [x] `feat/installation-from-catalog`: read the embedding size from the
  embedding column's type modifier, as `inspect.ts` and `runner.ts` already
  do, instead of failing with `"INSTALLATION_INVALID"` when the
  `mnemocyte_meta` row is missing. drizzle-kit installations then need
  only the key index and pgvector by hand. Decided (decision 79): the row
  is written when the model is first recorded.
  Landed: the compatibility check writes the row from `atttypmod` and
  `typname` with `INSERT … ON CONFLICT (key) DO NOTHING`, after the size
  and mixed-models checks, with the stored or the embedder's model; libSQL
  reads `F32_BLOB(n)` from `pragma_table_info`. `generate` no longer
  prints the `INSERT`, a column without a size is `"INSTALLATION_INVALID"`,
  and `check` notes a missing row (`EMBEDDING_COLUMN_INVALID` when the
  column has no size); see decision 79. No migration.
- [x] `feat/migrate-sql-plans`: `migrate --dry-run --sql` prints the SQL a
  run would apply to this database, as pg-boss's `plans` does, so teams on
  Prisma Migrate, the Supabase CLI, Flyway, dbmate, Atlas, Knex or
  node-pg-migrate can paste it into their own migration. `--dry-run`
  prints migration names only today, and `mnemocyte sql` prints a fresh
  schema, not an upgrade.
  Landed (decision 109): `planPostgresMigrationSql` renders the runner's
  planned steps (`planSteps`, which the real run now executes too),
  tracking rows included, with the advisory lock first, no
  `BEGIN`/`COMMIT`, a transaction-local `search_path` and a guard for a
  schema name, and `IF NOT EXISTS` extension, schema and tracking table
  on a fresh install. The CLI reaches it through the internal
  `MemoryStore.migrationSql`; `--out` writes a file, `--json` is exit 2,
  and libSQL, in-memory and custom stores are exit 2; see
  [features/postgres.md](./features/postgres.md#the-migrate-runner).
- [x] `feat/scope-key-expression-index`: migration 0005 adds a unique
  index on `(namespace, entity_id, coalesce(agent_id, ''),
  coalesce(session_id, ''), key) WHERE key IS NOT NULL`, the shape the
  libSQL backend already uses, and keyed writes name it in `ON CONFLICT`.
  Drizzle can declare it, so `generate --adapter drizzle` writes it into
  the schema file and the custom migration for it goes away.
  `getMemoryByKey` filters on `agent_id IS NULL`, which cannot use the new
  index, so rewrite it and bring `EXPLAIN (ANALYZE, BUFFERS)` evidence for
  both queries. Decided (decision 80): the old `NULLS NOT DISTINCT` index
  stays for one minor release, so clients on the previous version keep
  their `ON CONFLICT` target during a deploy; `drizzle-kit push` stays
  unsupported (see Later). `release:check` fails until `[Unreleased]` has
  0005's `### Schema` entry, with the statements from a test of
  drizzle-kit's `generateMigration` from the 1.5 schema file to the new
  one (decision 108); decide there how the test keeps the 1.5 file.
  Landed (decision 110): `mnemocyte_memories_scope_key_expr_idx`, which a
  fresh install and the drizzle-kit schema file have instead of the old
  one; `getMemoryByKey` compares `coalesce(agent_id, '') = $n`
  (`ifnull` on libSQL), one index probe in every scope. Found: every 1.5
  insert named the key index in `ON CONFLICT`, so a 1.6 client before
  `migrate` failed all `add`s with `42P10`; inserts without keys now have
  no `ON CONFLICT`, and a keyed one retries once with 0003's target. The
  recheck measured the race between the two indexes (488 of 500 rounds of
  five concurrent first adds lost a write), so a keyed insert that fails
  with `23505` on 0003's index is retried once too. The
  `keyindex` bench phase built 0005 in 1.5–1.6 s on 1,000,000 keyed
  memories; see [features/postgres.md](./features/postgres.md#indexes-measured).
- [x] `docs/migration-tools`: a guide section on applying Mnemocyte's
  migrations with the team's own tool (Prisma Migrate with
  `--create-only`, the Supabase CLI, Flyway, dbmate, Knex,
  node-pg-migrate), built on `feat/migrate-sql-plans`. Prisma's and the
  Supabase CLI's docs do not say whether a migration file runs in a
  transaction, and Flyway's was not checked; settle each from its docs or
  a run before the guide says how to apply the file there.
  Landed: [guide/migration-tools.md](./guide/migration-tools.md), its own
  page since the section passed 150 lines, linked from the Postgres guide
  and the README. A run in a throwaway Postgres 18 container settled it:
  Flyway, dbmate, Knex, node-pg-migrate and the Supabase CLI wrap a file in
  one transaction (Flyway's docs say so, Supabase's are silent); Prisma
  does not, so its steps wrap the file in `BEGIN` and `COMMIT`. Prisma also
  plans to drop Mnemocyte's tables unless they are declared external
  (Preview), and dbmate needs `search_path` in its URL with a schema name.
  Details and what was not run: [features/postgres.md](./features/postgres.md#the-migrate-runner),
  "Other tools run the printed SQL". The guide no longer says Atlas runs
  migrations in a transaction, which nothing here checked.
- [x] `feat/drop-old-key-index`: a migration drops the old
  `NULLS NOT DISTINCT` key index that `feat/scope-key-expression-index`
  keeps for clients on the previous minor (decision 80), so writes
  maintain one key index again. Ship it at least one minor after the
  release with 0005, and say in the release text that apps still on a
  version before that release lose their `ON CONFLICT` target, so they
  must upgrade before this migration runs. Since 0005, `fresh-install.sql`,
  `mnemocyte sql` and `generate --adapter drizzle` write only the new
  index. Use `DROP INDEX IF EXISTS`, since fresh 1.6 installs never had the
  old one, and remove what keeps it alive: `LEGACY_SCOPE_KEY_INDEX`, the
  `42P10` retry with `LEGACY_SCOPE_KEY_TARGET` and the `23505` retry in
  `src/db/queries/memories.ts`, the race test in
  `test/integration/migrate.test.ts`, the old index's name in
  `isScopeKeyViolation`, and the catalog comparisons that leave it out.
  drizzle-kit never knew the old index (a custom migration made it), so
  the release text gives drizzle-kit users the `DROP INDEX IF EXISTS` for
  a custom migration of their own; `generate --adapter drizzle` cannot
  write it.
  Landed: `0006_drop_old_scope_key_index.sql` (decision 111), for 1.7.0.
  Two changes to the plan: the drop is a `DO` block that drops the index
  only in the memories table's schema, because a bare `DROP INDEX IF
  EXISTS` follows `search_path` and could drop another installation's
  index; and the `23505` retry and the old name in `isScopeKeyViolation`
  stay one more minor, so a 1.7 client deployed before `migrate` keeps
  the race fixed and maps key collisions to `"CONFLICT"`. The `42P10`
  retry and `LEGACY_SCOPE_KEY_TARGET` are gone, and `42P10` now becomes
  `"MIGRATION"`. The release text's lead-in
  says to upgrade every process to 1.6 first; the changelog entry and the
  guide name the `ACCESS EXCLUSIVE` lock, and the file sets no
  `lock_timeout`. See
  [features/postgres.md](./features/postgres.md#migrations), "0006 in
  detail".
- [x] `chore/drop-key-race-retry`: remove what 1.7 keeps for a client on
  a schema at 0005 (decision 111): the `23505` retry on
  `LEGACY_SCOPE_KEY_INDEX` in `insertMemories`, the old name in
  `isScopeKeyViolation`, and the race test in
  `test/integration/migrate.test.ts`. Keep the constant where
  `readCatalogState` and the `keyindex` bench phase still use it. Ship it
  at least one minor after the release with 0006; a client of that
  release on a schema at 0005 then loses a racing first `add` of a key
  and reports key collisions on `update` as `"DB"`, so the release text
  says to run `migrate` first.
  Landed: for 1.8.0 (decision 111's note). `isScopeKeyViolation` matches
  `0005`'s index only, and the changelog entry's lead-in says to run
  `migrate` before deploying. The race test was deleted, not moved:
  `test/integration/scoped-api.test.ts` already runs five concurrent first
  adds of one key on a migrated schema. See
  [features/postgres.md](./features/postgres.md#migrations), "0005 in
  detail".

## Docs trim

Planned on 2026-12-04. A session reads AGENTS.md, this file,
DEVELOPMENT.md and ARCHITECTURE.md before it starts, about 52,000 words,
and most of it is history: finished items are about 830 of this file's
1,231 lines, and the decision log about 23,800 of ARCHITECTURE.md's
26,000 words. These items come before the memory intelligence queue.
Docs items need no release and no changelog entry, as
`docs/migration-tools` had neither. Each PR reports the sizes before and
after.

- [ ] `docs/trim-roadmap`: replace the finished sections with one "Done"
  paragraph that links this file at the latest release tag, as the top of
  the file does for the queue before 1.0 (`v1.0.1`). Keep the open items,
  the background of "Memory intelligence", "Site" and "Later". Before
  removing a Landed note, check that its finding is in a decision or a
  features doc and move it there if not (for example "Two changes to the
  plan" on `feat/drop-old-key-index`). Add a rule to AGENTS.md: when a
  release ships, its finished items leave this file the same way.
  Choice: remove finished items and link the tag (recommended), or keep
  one line per item.
- [ ] `docs/split-decisions`: move the decision log out of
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
- [ ] `docs/trim-features`: `docs/features/*.md` describe what the code
  does now. Release-by-release history, such as which versions mapped
  which key index name, moves to the changelog or a decision, and a line
  links to it. One pass per large file, starting with `postgres.md`
  (12,000 words) and `cli.md` (6,500). Add the rule to AGENTS.md's
  "Documentation".
- [ ] `docs/trim-guides`: a pass over `docs/guide/` in the style
  AGENTS.md's "Documentation" asks for. For example, about 155 of
  `getting-started.md`'s 430 lines cover node-postgres, Drizzle, PGlite
  and a prototype without a database; `guide/postgres.md` already covers
  the three drivers, so getting started can keep one path and link the
  rest. `api.md` is reference and stays long.

## Memory intelligence

Planned on 2026-11-23 from a comparison with mem0, Mastra, Zep and
Graphiti, Letta, Hindsight, Supermemory, Honcho, Cognee, LangMem,
turbomem and db0 (decision 90). The design is in
[ARCHITECTURE.md](./ARCHITECTURE.md#memory-intelligence). Each item's
PR decides the choices listed with it; the recommendation comes first.
The queue starts after the drivers queue, except `chore/eval-harness`,
which ships nothing to npm and can run at any time. Releases are grouped
when the drivers queue is done.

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

- [ ] `chore/eval-harness`: a private workspace package, not published,
  that runs LongMemEval and LoCoMo through extraction, `context` and a
  chat model answering from it, plus product cases (recall@k, a changed
  fact replacing the old one, scope isolation). It runs by hand, never
  in CI. Results record the models, the judge and the retrieval
  settings, and baseline numbers for 1.x go into the PR. Choices:
  models through the AI Gateway, so one key covers them (recommended),
  or each provider's key; datasets downloaded at run time (recommended)
  or committed; and how many questions a full run uses, since every
  question costs model calls.
- [ ] `feat/reembed`: a supported switch to another embedding model on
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
- [ ] `feat/extraction-supersede`: extraction may name the memories it
  was shown that a new fact replaces, and Mnemocyte supersedes them with
  `consolidate` in the exact bound scope. Choice: only `extracted:`
  memories by default, with an opt-in for app and `saveMemory` ones
  (recommended, since `guide/limitations.md` says extraction never
  changes them), or every memory it was shown. The 1.5 real-app run hit
  the `saveMemory` case: gpt-4.1-nano saved "Alice lives in Berlin."
  unasked, and the move to Lisbon became a second memory beside it.
  Number: LongMemEval's
  knowledge-update questions.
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
