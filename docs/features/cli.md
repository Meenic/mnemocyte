# CLI

The `mnemocyte` bin: `init`, `migrate`, `check`, `sql`, `generate` and
`text-search`.
The user reference is
[guide/cli.md](../guide/cli.md); this page is how it is built and why.

## Packaging

- `package.json` has `"bin": { "mnemocyte": "./dist/cli.mjs" }`. The bin is
  not in `exports`: nothing in `src/cli/` is public API.
- `src/cli.ts` is a tsdown entry. Its `#!/usr/bin/env node` line is kept in
  `dist/cli.mjs`, and tsdown marks the file executable. The
  `drop-cli-declarations` plugin in `tsdown.config.ts` deletes the empty
  `dist/cli.d.mts` tsdown would write, which nothing references; a
  separate build for the bin would instead duplicate the shared chunks.
- The `server-only-stub` plugin writes `dist/server-only.cjs`, the empty
  module the loader maps `server-only` to (see "Loading the memory
  file").
- No new dependency. Arguments are parsed with `node:util` `parseArgs`,
  the prompt is `node:readline`, the env files are read with
  `process.loadEnvFile`.
- The entry has no top-level `await`, like the rest of `dist/`, and reads
  the version from `../package.json`, which is the package root from both
  `src/cli.ts` and `dist/cli.mjs`.
- The bin shares chunks with the root entry. `renderInitialSchema` and the
  bundled SQL sit in a chunk of their own that the bin imports
  statically; the root entry still reaches them only through the dynamic
  `import()` of the Postgres backend, which a package test checks.

## Structure

```txt
src/cli.ts               the bin: version, process I/O, exit
src/cli/
  main.ts                main(argv, io, version) → exit code; error printing
  args.ts                parseCliArgs, USAGE
  io.ts                  CliIo (cwd, write, error, confirm), CliError, errorCauses, the process's own CliIo
  json.ts                what --json prints: CheckJson, MigratePlanJson, TextSearchPlanJson, ErrorJson, writeJson, errorJson
  memory-file.ts         --config, loading the memory file, reading the client (the lookup and resolve hook are in packages/loader/src/)
  target.ts              the env files, then a memory file or DATABASE_URL → what a command runs against
  direct.ts              the CLI's own connection for a store that cannot migrate, and the installation comparison
  init.ts                chooseDriver, renderMemoryFile, planEnvChange, initCommand
  init-app.ts            what init reads of the app: readDrizzleSource, findDrizzleClients, nextMemoryFolder, importSpecifier
  migrate.ts             migrateTarget / migrateCommand
  check.ts               evaluateInstallation, describeInstallation, installationJson, checkTarget / checkCommand
  sql.ts                 resolveSchemaShape (shared with generate), sqlCommand
  drizzle.ts             renderDrizzleSchema, renderDrizzleSetupSql, renderDrizzleTextSearchIndexSql, readDrizzleSchemaShape
  generate.ts            generateCommand and the steps it prints
  text-search.ts         textSearchTarget / textSearchCommand
  reembed.ts             reembedTarget / reembedCommand
src/db/migrations/inspect.ts   inspectPostgresInstallation: the facts check reports
src/db/pgvector.ts             assertPgvectorVersion (shared with the store)
```

`main` never exits the process and never rejects; it resolves with the exit
code, and every command writes through a `CliIo`. Tests therefore run
commands in process with a recording `CliIo` (`test/cli/io.ts`). Only
`src/cli.ts` touches `process.exit`.

## Loading the memory file

The CLI has no config format of its own (decision 20): it
imports the app's memory file and reads the store and embedder that
`createMemory` attached under `Symbol.for("mnemocyte.memory-client")`
(`readMemoryClientInternals`), the same way `migrate({ memory })` does. A
`Symbol.for` key means a client built by the app's copy of the package is
readable by the bin's copy.

- **Lookup.** `memory.ts`, `memory.mts`, `memory.js`, `memory.mjs` in `.`,
  `lib`, `src`, `src/lib`, folder first; or `--config`, which must be a
  file. The client is the `memory` export, else the default export's
  `memory` (a CommonJS file's `module.exports`), else the default export.
- **TypeScript.** The file is loaded with a dynamic `import()` of its file
  URL. Node removes the types itself (type stripping: on by default from
  22.18, release candidate there, stable from 24.12). Node refuses to strip
  files under `node_modules`, which is why the bin is built JavaScript and
  only the app's own files are TypeScript.
- **The resolve hook.** Type stripping needs full specifiers and reads no
  `tsconfig.json`, so `./db`, `./db.js` for `db.ts` and `@/lib/db` fail.
  `registerAppResolver` installs a synchronous `resolve` hook with
  `module.registerHooks` (see decision 36 for why not `module.register`).
  The hook calls Node's resolution first and only acts when that throws,
  for an importer that is a file outside `node_modules`:
  - a relative specifier is resolved against the importer and tried as
    itself, as `.ts` for `.js` (`.mts` for `.mjs`, `.cts` for `.cjs`), with
    each of `.ts .mts .cts .js .mjs .cjs` appended, and as a folder's
    `index.ts`, `index.mts`, `index.js` or `index.mjs`;
  - any other specifier goes through `compilerOptions.paths` of the nearest
    `tsconfig.json` above the importer (cached per folder), and each
    target gets the same candidates.

  Because Node goes first, the hook cannot change how a package or an
  existing file resolves, with the one exception below. The price is that
  a `paths` entry named like an installed package is ignored, where
  TypeScript would prefer it.
- **`server-only`.** React's marker package (0.0.1, the only version)
  exports `react-server` to an empty `empty.js` and everything else to an
  `index.js` that throws, and Next.js apps import it to guard server code
  (Next.js handles the import itself, so installing it is optional). The
  resolve hook maps the exact bare specifier `server-only` to
  `dist/server-only.cjs` (`SERVER_ONLY_FILE`, next to the bundled loader)
  before calling Node, from any importer, `node_modules` included, so an
  installed copy is never loaded. Each bin's `tsdown.config.ts` writes
  that file, a comment and nothing else, with its `server-only-stub`
  plugin. It is a real file because the other two ways fail somewhere:
  `require()` reads a `data:` URL as a file path (`ENOENT` on Node 24),
  and on Node 22.18 any `registerHooks` load hook makes the ESM loader
  read CommonJS source, which sends `require()` inside CommonJS loaded by
  `import` through `CJSModule._resolveFilename`, past every resolve hook
  (`loadCJSModule` in 22.18's `lib/internal/modules/esm/translators.js`;
  24.22 uses the real `require()` there, nodejs/node#60380).
  `server-only/…`, `./server-only` and other names go through Node as
  before, and nothing is printed (decision 97). `client-only` is left
  alone: outside `react-server` it already resolves to its empty
  `index.js`.
- **`tsconfig.json`.** `parseJsonc` drops comments and trailing commas with
  a scanner that copies string literals whole. `extends` is followed for
  relative paths (with or without `.json`) and for packages (through
  `createRequire`), with a cycle guard. As in TypeScript, a config's own
  `paths` replace the inherited ones, and targets are relative to `baseUrl`
  when set, otherwise to the folder of the config that defines `paths`.
  The longest matching prefix wins. A config that cannot be read or parsed
  contributes nothing. `baseUrl` on its own (bare imports relative to it)
  is not resolved.
- **Shared with `@mnemocyte/mcp`.** The lookup (`MEMORY_FILE_DIRECTORIES`,
  `MEMORY_FILE_NAMES`, `findMemoryFile`), the resolve hook and the
  tsconfig reader live in the private `@mnemocyte/loader` package
  (`packages/loader/src/`: `memory-file.ts`, `resolve-hook.ts`,
  `tsconfig.ts`), which both bins bundle into `dist/cli.mjs` (decision
  93). A change there is made once for both bins, and each ships it with
  its package's next release. Each package's
  `loader-bundle.test.ts` checks that the loader sources in its
  `dist/cli.mjs.map` match `packages/loader/src/`. `locateMemoryFile`
  (`--config`), the error messages and reading the client stay in each
  package's `memory-file.ts`, since the CLI reads the store and embedder
  and the server only the public API.
- **Errors.** `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` (enum, namespace,
  parameter properties), `ERR_UNKNOWN_FILE_EXTENSION` (`.tsx`, or type
  stripping turned off) and `ERR_MODULE_NOT_FOUND` each get a message that
  names the file and points to `--config <built .js>`; anything else is
  "Loading *file* failed" with the first line of the error. All exit 2.

## Env files

`loadEnvironment` runs before the memory file is imported: `--env-file`
when given, else `loadEnvFiles` from `@mnemocyte/loader`
(`packages/loader/src/env-files.ts`, shared with `mnemocyte-mcp`), which
reads `./.env.local` and then `./.env`, each when it is a file, and skips
`.env.local` when `NODE_ENV` is `test` (decision 78). The check reads
`process.env.NODE_ENV` before either file is loaded, so only the real
environment's value counts. `process.loadEnvFile` does not override a
variable that is already set. Node's docs say so only on `main` since
nodejs/node#67276 (2026-11-07), not yet in the 22, 24 or 26 docs, so
the loader's tests hold it on each CI Node version. That gives the
order: the real environment, then `.env.local`, then `.env`, as in
Next.js. Node's parser does not expand `$VAR` references, which Next.js
does; the guide lists that as a limit. Node also scans a script's own
arguments for `--env-file` (observed on 24.22 and 26.5): with a missing
file Node exits 9 with its own message before the bin's code runs, and
with an existing file it does not apply it, so the bin still loads it. The
bin's own check (exit 2) covers a Node that does not scan.

## Without a memory file

`resolveTarget` falls back to `DATABASE_URL` and postgres.js. The package
is resolved at run time with `createRequire(…).resolve("postgres")`, first
from the project, then from the bin's own location (under pnpm an optional
peer is linked next to the package), and imported by path. There is no
`import("postgres")` in the build, so the package keeps zero dependencies
and the "no driver import" package tests hold. The client is created with
`max: 1` and no notice output, wrapped by `resolveStore` (with `--schema`
as the store's `schemaName`), and ended by the command. `migrate` and
`text-search` pass that store to the public functions as a store config
(`DatabaseUrlTarget.storeConfig`), so they use the same schema. There is
no libSQL counterpart: a libSQL database is reached only through a memory
file, whose store `migrate`, `check` and `text-search` call like any
other.

## Stores without transactions

A memory file whose store has no interactive transactions (Neon's HTTP
driver, a `batch`-only `SqlExecutor`) cannot run `migrate()` or
`setTextSearchConfig()`. For `migrate` and `text-search`, `resolveTarget`
gets `{ direct: true }` and, when the loaded store has a
`directConnection` (see
[postgres.md](./postgres.md#client-detection)), returns a `DirectTarget`
from `openDirectTarget` instead of the memory target
(decision 77). `check` does not pass the option: it only reads, which
works over HTTP, and reading through the app's own client is what says
whether the app will work.

- **URL.** `chooseDirectUrl` (pure) takes `DATABASE_URL_UNPOOLED`, then
  `DATABASE_URL`, for `"neon"`, and `DATABASE_URL` alone for
  `"postgres"`; an empty value counts as unset. Neither set is exit 2,
  naming the variables, before anything is opened. The URL is never
  printed: the second line of output names the variable and the driver,
  and `--json` carries the variable as `connection`.
- **Driver.** `"neon"` opens a `Pool` from `@neondatabase/serverless` with
  `max: 1` and a no-op `error` listener (an idle client's error would
  otherwise be an unhandled `error` event; a query in flight still
  rejects). The package is imported by a name held in a variable, so the
  build has no driver import; that resolves from the bin, which in npm's
  and pnpm's layouts is the copy the memory file imports, so the
  `neonConfig` the file sets (`wsProxy` for local development) applies,
  which the Neon integration test relies on. Failing that, it is resolved
  from the project with `createRequire`, a CommonJS copy with a
  `neonConfig` of its own. `"postgres"` opens postgres.js with
  `importPostgres`, as without a memory file. A missing package is exit 2.
  Node 22 has a global `WebSocket`, so the Pool needs no `ws`.
- **Store.** `resolveStore` over that client with the memory file's
  `schemaName`; the embedder's dimensions go to `migrate()` as
  `dimensions`, and a different `--dimensions` is `"CONFIG"` (exit 1), as
  `migrate({ memory })` does. `close()` ends the pool or client; the
  commands call it in `finally`.
- **Same database.** `neon()` does not expose its connection string, so
  the two connections are compared by what they see.
  `assertSameInstallation` reads `inspectInstallation()` through both and
  compares `summarizeInstallation` of each (migrations and their state,
  pgvector, the embedding column, the installation row's model, the text
  search configuration; stored models are left out, since the app may
  record one between the reads, and a missing row reads like an
  unrecorded model, since the app's first add may write it between them).
  An unrecorded model that the app records between the two reads still
  differs. It runs before the dry run, `--json`
  included; a difference is exit 2 with both summaries and nothing
  changed. After a real run, `confirmSameInstallation` reads both again;
  a difference writes the problem to standard error and the command
  returns 1. That second read catches two identical installations (a new
  Neon branch and its parent), which the first cannot tell apart. A
  failure of the first read over the CLI's connection becomes
  "Connecting over *variable* failed." with the driver's error as the
  cause (exit 1).

## `--schema`

`--schema <name>` is for `migrate`, `check`, `sql` and `text-search`, and
`parseCliArgs` checks it with the same `assertSchemaName` as
`postgresStore()`, as a usage error (exit 2). With a memory file the
store already knows its schema: `MemoryStore.schemaName`, which
`createPostgresStore` and the lazy client store set, is what the CLI reads.
`assertSchemaFlag` allows the flag only when it repeats that name, and
exits 2 otherwise, so the file stays the one place the schema is set. A
store from an older copy of the package has no `schemaName` and counts as
none. With a libSQL store (`backend: "libsql"`) any `--schema` exits 2:
libSQL has one schema per database.

## `init`

`initCommand` reads `package.json`, the env files, `tsconfig.json` and the
text of the files where an app keeps its Drizzle client. It imports
nothing of the app, loads nothing into the environment and connects to
nothing, so it takes only `--dry-run`, `--embedder` and `--db`
(`--config`, `--env-file` and `--dimensions` are usage errors).

- **Driver.** `chooseDriver` (pure) looks at the keys of `dependencies`
  and `devDependencies`. `drizzle-orm` wins and wraps `postgres`, else
  `pg`, else `@electric-sql/pglite`, else `postgres` with an install hint;
  without Drizzle the order is `postgres`, `pg`, PGlite; without a driver
  it is the in-memory file (the maintainer's choices, decision 37). A
  PGlite file without `@electric-sql/pglite-pgvector` listed gets an
  install hint too, in the package manager the lockfile names.
- **The app's client** (decision 98). `findDrizzleClients`
  (`src/cli/init-app.ts`) reads, in `clientCandidates` order, every
  `.ts`, `.mts`, `.js` and `.mjs` file directly in `CLIENT_DIRECTORIES`
  (`src/db`, `db`, `src/lib/db`, `lib/db`, `src/server/db`, `server/db`),
  then `db.*` and `drizzle.*` in `src`, `src/lib`, `lib`, `src/server` and
  `server`, then `db.*` in the root; `.d.ts`, `.test.*` and `.spec.*` are
  skipped. Other files in the root and `src`, such as `src/index.ts`, are
  not read, since a memory file that imports an entry file starts the
  app. `readDrizzleSource` works on text: `stripComments` (strings and
  template literals copied whole), then the local names of `drizzle`
  imported from `drizzle-orm/<driver>`, then `topLevelStatements` (a `;`
  outside brackets, or a line break outside brackets before a column-0
  character that cannot continue an expression). A client is an
  `export const|let|var` whose initializer calls that name (not as a
  method, and not after a `=>` or `function` in the initializer, which
  puts the call in a function, as in `cache(() => drizzle())`), an
  `export default` of such a call or of such a local, or a local listed
  in `export { … }`. A local exported both ways counts once, under its
  name. It also collects the `process.env` names the file
  reads and whether it imports
  `@electric-sql/pglite-pgvector`. `driverLabel` accepts `postgres-js`,
  `node-postgres`, `pglite`, `neon-http`, `neon-serverless`, `libsql` and
  `libsql/{http,node,sqlite3,wasm,web,ws}`, every one of which sets
  `db.$client`, which the store reads, in the string forms such as
  `drizzle(url)` too (drizzle-orm 0.45.4: each driver's `driver.js`, and
  `libsql/driver-core.js`, which the libSQL subpaths call). Other drivers
  are printed as skipped. Several usable clients throw `CliError` (exit 2)
  before anything is written; one is used; none falls back to the
  templates below, with a line naming the places read when `drizzle-orm`
  is listed.
- **`--db`.** `clientFromFlag` reads the named file, from any folder, and
  takes its only client or the one named `db`. A file it cannot read, one
  with no client, several without a `db`, and an unsupported driver each
  exit 2 with nothing written.
- **Next.js.** `next` in `dependencies` or `devDependencies` (where
  create-next-app puts it) makes the app a Next.js app; folders only decide
  the place. `nextMemoryFolder` returns `lib` for a root `app` or `pages`
  (Next.js then ignores `src/app` and `src/pages`), else `src/lib` for
  `src/app`, `src/pages` or any `src`, else `lib`; both are in
  `MEMORY_FILE_DIRECTORIES`, and the folder is created with `mkdir
  { recursive: true }`. The file starts with `SERVER_ONLY_IMPORT`, for a
  template too, and `server-only` is not added to `package.json`: Next.js
  calls installing it optional, and the CLI maps it (decision 97).
- **The import.** `importSpecifier` writes a relative path with `/`.
  `usesImportExtensions` decides whether it ends in `.js` (`.mjs` for
  `.mts`): only with `"type": "module"`, and then when the nearest
  `tsconfig.json` (`findTsconfig`, which walks up) sets `module` or
  `moduleResolution` to `node16`, `node18`, `node20` or `nodenext`, read
  with `loadModuleOptions` from `@mnemocyte/loader` through `extends`, or
  when there is no `tsconfig.json` and the app is not Next.js. Without an
  extension a trailing `/index` goes too. In a package without `"type"`,
  TypeScript treats `.ts` files as CommonJS under `nodenext`, where
  extensionless imports compile. `clientImport` names the import: a
  default export, and an export named like something the memory file
  declares (`memory`, `createMemory`, the embedder functions), become
  `db`.
- **Templates.** `renderMemoryFile` builds each file from its imports,
  client setup (exported, so a script can end the client) and `store`
  expression, or, given a `ClientImport`, from the import alone.
  `test/cli/init.test.ts` checks, with namespace `"my-agent"`, that the
  postgres.js template is the one `memory.ts` block of
  `docs/guide/getting-started.md`, so the guide and `init` cannot drift,
  and that the other six equal `test/cli/fixtures/memory-<driver>.ts.txt`
  (decision 113); it also holds the output and file in the CLI guide's
  "Your Drizzle client" to a run. The namespace is
  `package.json` `name` through `JSON.stringify`.
- **Embedder.** `--embedder` takes `openai` (the default),
  `openai-compatible` or `openrouter` (`INIT_EMBEDDERS`; anything else
  exits 2, and the flag on another command is a usage error). Each entry
  of `EMBEDDERS` holds the import, the `embedder:` property, the env file
  variable (`OPENAI_API_KEY`, `OPENROUTER_API_KEY`, none for
  `openai-compatible`), the key's name for the "Next" line and its
  output lines. `renderMemoryFile` swaps
  the `openaiEmbedder` import and property, so every driver template
  works with every embedder. The guide has whole files only for
  `openaiEmbedder`; for the others, the tests check that each
  `openai-compatible` file is the `openai` one with the Ollama block of
  getting-started (an import and an `embedder:` property) swapped in, and
  each `openrouter` file the same with
  `openrouterEmbedder({ model: "openai/text-embedding-3-small" })`.
  Decisions 48 and 104 have the maintainer's choices.
- **No overwrite.** `findMemoryFile` runs first: a file anywhere the CLI
  looks is kept, because a new `./memory.ts` would hide `src/memory.ts`
  from `migrate`. `memory.ts` and a new `.env` are then created with
  `writeFile(…, { flag: "wx" })`, which is `O_CREAT | O_EXCL`: the
  operating system refuses if the file appeared after the check. An
  `EEXIST` on `memory.ts` is reported as "exists, left as is".
- **Env file.** `init` reads `.env.local` and `.env` and writes to
  `.env.local` when it exists, else to `.env` (created when missing), so
  a Next.js app gets its key where Next.js reads it. A variable either file
  defines counts as defined: the CLI keeps the first value it reads, so an
  empty line added to `.env.local` would hide a key in `.env`. The output
  names the file that defines it, `.env.local` first. `NODE_ENV` is
  ignored here, since `init` only writes files.
  `planEnvChange` (pure) parses the target file with `util.parseEnv`
  (from Node 20.12; no longer experimental from 22.21 and 24.10, and
  Node's own `.env` parser, so `export` and quotes read as
  `process.loadEnvFile` reads them). A defined variable (`OPENAI_API_KEY`
  for the default embedder), even empty, means no change; otherwise one
  line is appended in the file's own line ending (CRLF when the file has
  one), after a line break when the last line has none. With an embedder
  that has no variable, `init` writes neither file and prints nothing
  about them; it still reads them for the `DATABASE_URL` hint.
  `.gitignore` is only read, for the file `init` wrote to:
  `ignoresEnvFile` turns each line into a pattern for a file in the root
  (`*` and `?` within a name, an optional leading `/`), so `.env*`, `*`
  and the file's own name count for both, `*.env` for `.env`, and
  `.env.*`, `.env*.local` and `*.local` for `.env.local`. Comments,
  negations (`!`) and lines with a `/` inside are skipped.
- **`"type"`.** Without `"type": "module"`, Node loads an ESM `memory.ts`
  through syntax detection and prints `MODULE_TYPELESS_PACKAGE_JSON` on
  every run (observed on 24.22), so `init` prints a note. create-next-app
  writes no `"type"` field. In a Next.js app with a `next.config.js` the
  note adds the renames first: the docs show that file as CommonJS, which
  stops loading under `"type": "module"`, and Next.js does not take
  `next.config.cjs`.
- **Output.** One line per change or kept file on stdout, then a "Next"
  list built from what is missing: install hints, an empty key,
  `DATABASE_URL` for a server driver when neither file has it (naming the
  file `init` writes to), each `process.env` name the app's client file
  reads that neither file has (`NODE_ENV` aside), the embedder's
  own step (`ollama pull nomic-embed-text`), `migrate`.
  `--dry-run` prints the file's content instead of writing it. The exit
  code is 0 unless `package.json` is missing or not a JSON object (2).

## `migrate`

`migrateTarget` calls the public `migrate()`:

1. A dry run with `createExtension: true`. Its `extensionCreated` is true
   exactly when pgvector is missing on a fresh install, which is the only
   place the runner would create it. `--dry-run` prints this plan and
   stops.
2. When pgvector is missing and `--yes` is not set, `io.confirm` asks. It
   resolves `undefined` when stdin or stdout is not a terminal, so CI never
   waits. Anything but yes prints the `CREATE EXTENSION` statement and
   returns 1, with nothing changed.
3. The real run, with `createExtension` only when the plan needed it.

With a schema name, `schemaCreated` in the plan prints "Would create the
schema *name*." and the run "Created the schema *name*.", before the
other lines. Creating a schema needs no question: naming it is the
request, and it stays inside the database's own privileges.

With the `DATABASE_URL` target and no `--dimensions`, the runner's
`"VALIDATION"` for a fresh install becomes exit 2 naming `--dimensions`
(`withDimensionsHint`). An in-memory client prints a note and returns 0.

`--dry-run --sql` (decision 109) calls the internal
`MemoryStore.migrationSql`, which only the Postgres store and a lazy
Postgres store have, with `createExtension: true` and the dimensions
`migrate` would use (`embedderDimensions` for a memory or direct target,
`--dimensions` for `DATABASE_URL`). It returns `planPostgresMigrationSql`'s
`MigrationSql` (see [postgres.md](./postgres.md#the-migrate-runner)).
`printMigrationSql` writes a comment header from `from`, `installed`,
`adopted` and `applied`, then the statements separated by blank lines.
Standard output holds only SQL: the `Using …` line and a direct target's
connection line go to standard error, and a direct target still runs
`assertSameInstallation` first. Nothing to apply prints one comment line,
or with `--out` writes no file and says so on standard error. A custom
store, the in-memory backend, libSQL and a Postgres store from an older
copy of the package (no `migrationSql`) are exit 2 (`noMigrationSql`).
`parseCliArgs` requires `--dry-run` with `--sql`, rejects `--sql` with
`--json`, and allows `--out` on `migrate` only with `--sql`.

The prompt uses `node:readline` with a `SIGINT` listener that closes it:
without one, Ctrl+C only pauses the input, and the app's pool would keep
the process alive. A closed prompt counts as "no".

## `check`

`MemoryStore.inspectInstallation()` returns an `InstallationReport`, or
`null` for a store without persistent schema. The Postgres one,
`inspectPostgresInstallation`, sends only `SELECT`s, takes no advisory lock
and needs no transaction, so it also works on a `batch`-only executor:

- `pg_extension.extversion` for `vector`;
- the embedding column's size and type from `pg_attribute`;
- the migrations, with the runner's own `readAppliedVersions`,
  `readCatalogState`, `installedVersion` and `assertContiguous`, so `check`
  and `migrate` cannot disagree about a schema: `none`, `tracked`,
  `untracked` or `invalid` (the runner's refusal, as the reason);
- when no migration is pending, the text search configuration from
  `content_tsv`'s generated expression (a missing column or an expression
  of another shape makes the migrations `invalid`), the `installation`
  row, the `reembed` row of a switch in progress, and the stored models
  when the row is missing or records no model.

The libSQL one, `inspectLibsqlInstallation`, reads `sqlite_version()`,
`mnemocyte_migrations`, the embedding column's declared type
(`F32_BLOB(n)`, from `pragma_table_info`), `mnemocyte_meta` (both rows)
and the FTS5 table's tokenizer, without a transaction. Its report has `pgvectorVersion: null` and
`sqliteVersion`, whose presence `evaluateInstallation` takes as libSQL: it
skips the pgvector problems and the untracked note (libSQL has no
adoption), links the libSQL guide, and words the tokenizer mismatch for
FTS5. `describeInstallation` prints `libsql      SQLite <version>` in place
of the `pgvector` line, and `check --json` adds
`installation.sqliteVersion`.

The report carries the store's `schema` (null without one).
`describeInstallation` prints a `schema` line only when it is set, and
`check --json` always has
`installation.schema`.

`evaluateInstallation` (pure, unit-tested) turns the report into problems
and notes. A problem is what makes the app throw (the maintainer's choice,
2026-11-14): pgvector missing or older than 0.8.0, no tables, pending
migrations, an invalid schema, dimensions that differ from the embedder's
or `--dimensions`, a contradicting installation row, a missing row over a
column without a size (`EMBEDDING_COLUMN_INVALID`), a recorded model that
differs, a text search configuration that differs from
`--text-search-config`. For an unrecorded model, or a missing row, it
follows the client: one stored model is what the client would record and
then compare; several are a problem. Notes pass: an untracked but current
schema, a missing row over a sized column (`INSTALLATION_ROW_MISSING`,
which the client writes on its first add or search),
an empty installation without a model, and a switch of embedding model in
progress (`REEMBED_IN_PROGRESS`). A column without a size has no
dimensions to compare, so it gets no `DIMENSIONS_MISMATCH`.

Exit 1 on a problem. A report that cannot be read (no connection) is exit
2, so CI can tell "wrong" from "could not look".

Each problem and note is a `{ code, message }` (`CheckFinding`), one code
per branch of `evaluateInstallation`; the text output prints only the
message.

## `text-search`

`textSearchTarget` calls the public `setTextSearchConfig()`
(decision 50):

1. A dry run, which checks the name against the database and the schema
   (every migration applied) under the migration advisory lock, and says
   whether anything would change. `--json` (with `--dry-run`) prints it as
   a `TextSearchPlanJson` and stops; so does `--dry-run` as text.
2. Nothing to change: it says so and returns 0, asking nothing.
3. Otherwise `io.confirm` asks, with the rewrite warning, unless `--yes`.
   No terminal or anything but yes returns 1 with nothing changed.
4. The real run, which prints the old and new names and asks to restart
   other app processes, since their stores cached the old configuration.

When `inspectInstallation()` reports the migrations as `untracked`
(installed with `psql` or drizzle-kit), the dry run, the question and the
result add a note: if drizzle-kit manages the tables, run
`generate --adapter drizzle --text-search-config <name>` and
`drizzle-kit generate` instead, since changing the column here leaves its
schema file behind. The result's note says the file is behind and that the
migration `drizzle-kit generate` then writes repeats the change. It never
refuses, and `--json` does not carry it.

Unless the new configuration is `english`, the dry run, the question and
the real run's output also say that every app process must run 1.2 or
later: a 1.1 client searches with `english` whatever the installation
uses, so a restart does not help it.

The name is the command's one positional argument; `parseCliArgs` stores
it as `textSearchConfig`, the field `--text-search-config` fills for
`migrate`, `check` and `sql`, and rejects `--text-search-config` and
`--dimensions` on `text-search`. An in-memory client prints a note and
returns 0.

`--text-search-config` elsewhere: `migrate` passes it to `migrate()`;
`sql` renders it into the schema without a database, so Postgres checks
the name when the file is applied; `check` compares it with the
installation's configuration after `normalizeTextSearchConfig` (unquoted
names fold to lower case, a `pg_catalog.` prefix is dropped), because
`check` sends only reads and never asks the server to resolve the name.

## `reembed`

`reembedTarget` calls `runReembed` (`memory/reembed.ts`, the function
behind `experimental.reembed`) with the target's store and the memory
file's embedder (decision 114):

1. It needs a memory file: on a `DATABASE_URL` target it throws a
   `CliError` with exit code 2, since there is no embedder. A store without
   `reembedding` (in-memory, custom) prints a note and returns 0.
2. `resolveTarget` is called with `direct: true`, so a store without
   interactive transactions (Neon's `neon()`) runs over the CLI's own
   connection, checked against the app's before and after, as for
   `text-search`; that also keeps `CREATE INDEX CONCURRENTLY` off a
   driver that may wrap statements.
3. A dry run (`runReembed` with `dryRun`) counts the memories and their
   characters. With the memory file on the installation's model and
   nothing pending, it says so and returns 0. `--dry-run` prints the plan
   and stops.
4. `io.confirm` asks, with what the switch locks, unless `--yes`; no
   terminal or anything but yes returns 1 with nothing changed.
5. The run prints a line every 10 batches, one before the index build
   (it names the build on Postgres only; libSQL has no vector index) and
   one before the swap, then the result. `"partial"` returns 1.
6. After a `"done"` switch to another size on Postgres whose migrations
   `inspectInstallation` reads as `untracked`, it adds a note for
   drizzle-kit installations: run `generate --adapter drizzle --yes`,
   then `drizzle-kit generate`, as for `text-search`'s `untrackedNote`.

`--stop-before-swap` passes `swap: false`. `--cancel` reads the state,
asks (unless `--yes`), and calls `runCancelReembed`; `--dry-run` with it
only says what it would cancel. The two flags together, and
`--dimensions`, are usage errors.

## `generate`

`generateCommand` writes the tables as a Drizzle schema for an app whose
migrations drizzle-kit runs (decision 52). `--adapter` is
required and `drizzle` is its only value, so another format can be added
without changing what the bare command means.

- **Input.** `resolveSchemaShape`, shared with `sql`: `--dimensions`
  alone loads no file; otherwise the memory file gives
  `embedder.dimensions` and the store's `schemaName`, and `--schema` may
  only repeat it. `--text-search-config` defaults to `english` for a new
  file only; for an existing one it is the flag, else the configuration
  `readDrizzleSchemaShape` reads from the file's `content_tsv` line, since
  drizzle-kit drops and re-adds the column (rewriting the table) when it
  changes. A line that no longer parses exits 2 without the flag;
  `--dry-run` falls back to `english` and says so on standard error.
  Nothing connects to a database.
- **Rendering.** `renderDrizzleSchema` (pure) returns the module as text;
  nothing in the package imports drizzle-orm. It targets drizzle-orm
  0.45: `pgTable` (or `pgSchema(name).table` with a schema, exported as
  `mnemocyteSchema` so drizzle-kit writes `CREATE SCHEMA`), the array form
  of the extra config, `vector`/`halfvec` with `dimensions`, a `tsvector`
  `customType`, `generatedAlwaysAs(sql…)` for `content_tsv` and
  `memory_id`, `index().using()` with `.op("…_cosine_ops")` and `.where()`,
  `uniqueIndex().using()` over columns and `sql` expressions for the key
  index, `check()` and a named self `foreignKey()`. `tags` uses
  `.default([])`;
  ``sql`'{}'::text[]` `` gives the same catalog. Template text is escaped
  for a JavaScript template literal (backslash, backtick, `${`), because
  drizzle's `sql` tag reads the cooked strings, so any configuration name
  comes out as written.
- **What drizzle-kit cannot write.** `DRIZZLE_PGVECTOR_SQL` is the custom
  migration before the tables: `CREATE EXTENSION IF NOT EXISTS vector`.
  Everything else is in the schema file: the key index is a
  ``uniqueIndex(…).using("btree", …, sql`coalesce(…)`, …).where(…)``
  that drizzle-kit writes as `0005`'s statement (decision 110), and the
  client writes the `installation` row from the embedding column on its
  first add or search (decision 79). Releases up to 1.5 needed a second
  custom migration for both; see the changelog's
  [1.6.0](../../CHANGELOG.md#160---2026-12-03) entry.
- **Overwrite.** A file that starts with `DRIZZLE_SCHEMA_HEADER` is the
  command's own and may be replaced; any other file is kept (exit 2). An
  identical file prints "is up to date". `readDrizzleSchemaShape` reads
  the dimensions and schema back from the file's own lines; a different
  schema, or a file whose embedding line was edited, is exit 2. A
  different size is what `reembed` switched (decision 115): `io.confirm`
  asks unless `--yes`, and no terminal or anything but yes returns 1 with
  the file kept. `--dry-run` says on standard error that a run would ask.
  A new file is created with `wx` after `mkdir -p` of its folder.
- **Output.** The steps name the project's runner (`projectRunner` in
  `init.ts`: `pnpm exec`, `yarn`, `bunx` or `npx`, from `package.json`
  or the lockfile) and the path as `drizzle.config.ts` takes it (`./`,
  forward slashes). After a replace, the steps are `drizzle-kit generate`
  and `migrate`, plus `renderDrizzleTextSearchIndexSql` when the file did
  not contain the new `content_tsv` expression: drizzle-kit drops and adds
  the column, which drops its GIN index, and its snapshot still lists the
  index. After a size change they add that the migration goes in only
  after `reembed`, since its `ALTER` of the embedding column then changes
  nothing, and, when `vectorTypeFor` differs between the two sizes, to
  delete the `DROP INDEX` and `CREATE INDEX` of the HNSW index that
  drizzle-kit adds ([features/postgres.md](./postgres.md#re-embedding)).
  `--dry-run` writes the file to stdout and the steps to stderr.

## `--json`

`check --json`, `migrate --dry-run --json` and
`text-search <name> --dry-run --json` print one result instead of the text
(decision 47). The shapes are the types in
`src/cli/json.ts`: `CheckJson`, `MigratePlanJson`, `TextSearchPlanJson` and
`ErrorJson`.

- **`connection`.** `migrate` and `text-search` plans carry
  `targetConnection(target)`: `null` for a memory target,
  `"DATABASE_URL"` without a memory file, and the chosen variable for a
  direct target.
- **One line, last.** `writeJson` prints `JSON.stringify(value)` and a
  newline, and the `Using …` line is skipped. Loading the memory file runs
  it, so a top-level `console.log` in the app still reaches stdout first;
  a reader takes the last line.
- **`check`.** `installationJson` turns the report into
  `installation`: both migration lists are always present (empty for
  `none` and `invalid`), missing facts are `null`, and `model` is read the
  way the client reads it (recorded, else the first stored model).
  `installation` is `null` on the in-memory backend.
- **`migrate`.** `--json` needs `--dry-run`: a real run can ask about
  pgvector on stdout, which would break the JSON. `printPlanJson` reports
  the same dry run as the text (`planMigrate`), as `migrate()`'s
  `MigrateResult` plus `upToDate`; the in-memory backend gets an empty plan.
  `--sql` does not go with `--json` (exit 2): its output is SQL, not a
  JSON line.
- **Errors.** When a command started with `--json` throws, `main` writes
  `errorJson(command, error)` to stdout and the usual text to stderr.
  `error.code` and `error.reason` come from the first `MnemocyteError` in
  the `cause` chain (a `CliError` wraps the store's error), and `causes`
  is the same list the text prints (`errorCauses` in `io.ts`). A bad
  command line fails in `parseCliArgs`, before the flag is known, and
  prints no JSON.

## `sql`

`renderInitialSchema(dimensions, textSearchConfig, schema)`, the string the
runner applies on a fresh install and that `fresh-install.sql` holds at
1536 and `english`. With a schema (`--schema`, or the memory file's
`schemaName`) the self foreign key names it, and the output starts with
`CREATE SCHEMA IF NOT EXISTS` and `SET search_path TO "<schema>", public`,
because the template's other names are bare; the comment above them says
to keep pgvector's schema on the path. `--dimensions` alone
imports nothing else; without it the memory file is loaded for
`embedder.dimensions`.

## Exit

`src/cli.ts` ends the process with `process.exit(code)`: the CLI does not
own the app's database client and cannot close it, and an open pool would
keep Node alive. Before exiting it writes an empty string to each output
stream and exits in the callback, because pipes are asynchronous on
Windows and an immediate exit can cut output short.

## Tests

- `packages/loader/test/loader.test.ts` (`pnpm test:loader`):
  `parseJsonc`, `paths` and `module`/`moduleResolution` through
  `extends`, import candidates and
  `resolveAppImport` on temporary folders, `resolveHook` with a stub
  `nextResolve` (`server-only` mapped to `SERVER_ONLY_FILE` next to the
  hook without asking Node, from an app file and from `node_modules`;
  `server-only/empty.js`, `@acme/server-only`, `client-only` and
  `./server-only` passed to Node, and the fallback as before), and the
  memory file lookup;
  `packages/loader/test/env-files.test.ts` holds the env file order, the
  first value winning, a set variable winning, `NODE_ENV=test` and no
  `$VAR` expansion.
- `test/cli/` (unit): argument parsing, `init` (driver choice, templates
  against the guide, env file plans, `.env.local` and `.gitignore`
  patterns, runs in temporary folders), what `init` reads of the app
  (`init-app.test.ts`: each `db` shape from Drizzle's guides and
  create-t3-app, what does not count, the files read, the Next.js folder,
  import paths; `init.test.ts`: a Next.js app on Neon, a template with
  `server-only`, the `next.config.js` note, `nodenext` imports, a PGlite
  client without pgvector, a skipped driver, several clients and each
  `--db` error), `--config`
  (`memory-file.test.ts`), every `check` verdict and its code,
  `installationJson`,
  `main` for help, usage errors, `sql` and errors under `--json`, and error
  printing.
- `test/contract/cli.test.ts` (PGlite, in process): `migrateTarget` with a
  terminal that says yes, no, or is absent, `--yes`, `--dry-run`; `check`
  on a fresh, adopted, behind, untracked and broken schema, with a recorded
  model and with mismatches; `migrate --dry-run --json` and `check --json`
  as exactly one JSON line; `migrate --text-search-config` with `check`
  comparing it, and `text-search` with a yes, a no, no terminal, `--yes`,
  `--dry-run` and `--dry-run --json`; a memory file whose store has a
  `schemaName` through `migrate` and `check`, and `assertSchemaFlag`.
- `test/contract/cli-reembed.test.ts` (libSQL and PGlite, in process):
  `reembed` with `--dry-run`, a no and no terminal; `--stop-before-swap`,
  `check`'s `REEMBED_IN_PROGRESS` note during the switch, the swap on the
  next run and nothing to do after it; `--cancel` with a switch and
  without. On PGlite, the drizzle-kit note after a swap to another size
  with `mnemocyte_migrations` dropped, and none for a recorded
  installation, the same size or `--stop-before-swap`.
- `test/contract/cli-direct.test.ts` (PGlite, in process):
  `directConnection` for `neon()`, Drizzle over it, a batch-only executor
  and a transactional one; `chooseDirectUrl`; `migrateTarget` and
  `textSearchTarget` on a hand-built `DirectTarget` whose app store is a
  batch-only executor over one PGlite (output, the fallback line, the
  schema name, `--dimensions`, `--json`), both mismatch checks against a
  second PGlite, and `main` with a memory file that takes a batch-only
  client from `globalThis` and no URL variable (exit 2, also as JSON;
  `check` opens nothing).
- `test/cli/generate.test.ts` (unit): the rendered text (`vector` and
  `halfvec`, `pgSchema`, a configuration name with a backtick, `${` and a
  backslash evaluated through a stand-in `sql` tag), the setup SQL, and
  the command's writes, replaces, refusals, `--dry-run`, `--out` and the
  printed runner; for a file of another size, the question with a yes, a
  no and no terminal, `--yes`, `--dry-run`'s note, and the steps with and
  without a change of vector type.
- `test/contract/drizzle-schema.test.ts` (PGlite, drizzle-kit 0.31.11's
  `drizzle-kit/api`): each generated schema goes through
  `generateDrizzleJson` and `generateMigration` from an empty snapshot,
  after the pgvector migration, and its catalog (columns in order,
  defaults and generated expressions, constraints, indexes, the
  `installation` row) must equal a `migrate` fresh install at 1536, 3072
  (`halfvec`), `simple` and in a schema. `check` reports it untracked
  with no problem; a client's keyed `add` without `agentId` updates in
  place; a configuration change through drizzle-kit plus the printed
  index matches a fresh `simple` install; 1.5.0's schema file
  (`drizzle-schema-1.5.0.ts.txt`, rendered by that release's code) goes to
  the current one as `0005`'s one statement, after which the catalog
  equals a fresh install plus `0003`'s key index until the custom
  `DROP INDEX` of `0006`'s changelog entry, and keyed `add`s update in
  place; 1.6.0's file (`drizzle-schema-1.6.0.ts.txt`) goes to the current
  one with no statement; `pushSchema` drops and builds the key index again on every run
  (and sets the `text[]` default again, which changes nothing). A
  `reembed` from 8 to 12 and from 1536 to 3072 dimensions on a drizzle-kit
  installation, then the replaced file through `generateMigration`: the
  exact statements, the `ALTER` alone applied with the table's and index's
  `relfilenode` unchanged, and the catalog equal to a fresh install but
  for column order; the same migration before the switch fails.
- `test/package/cli.test.ts`: runs `dist/cli.mjs` as a child process in
  temporary projects whose `node_modules` link to this package. One project
  has a TypeScript memory file on PGlite with a `.js` import, an
  extensionless folder import and a `paths` alias behind an `extends`, and
  goes through `check`, `migrate --dry-run`, `migrate` without a terminal,
  `migrate --yes`, `check` and `sql`, with `.env` supplying the embedder's
  size. This is the test of type stripping and the resolve hook on each CI
  Node version. Two more projects (PGlite, and Drizzle on PGlite) run
  `init --dry-run`, `init`, then `sql`, `migrate --yes` and `check` on the
  file `init` wrote, and `init` again. A project whose `memory.mjs` throws
  with the values it sees checks the env file order through the built bin:
  `.env.local` over `.env`, a set variable over both, `NODE_ENV=test` and
  `--env-file`. A Next.js-shaped project (no `"type"`, `next` listed but
  not installed, `src/app`, an `@/*` alias, and a Drizzle client on PGlite
  in `src/db/index.ts` that imports `server-only` and its schema through
  the alias) runs `init`, then `migrate --dry-run`, `check`,
  `migrate --yes` and `check` on the `src/lib/memory.ts` it wrote, which
  imports that client and creates none. Two in-memory projects whose
  `memory.ts` imports `server-only` and a `.cjs` file that `require()`s
  it run `check`: one without the package, one with a stand-in of 0.0.1
  (its `exports` map and throwing `index.js`), which plain Node is shown
  to fail on. An in-memory project whose memory
  file prints a line runs `check --json` and `migrate --dry-run --json`
  and reads the JSON from the last line. A Drizzle project runs
  `generate --adapter drizzle`, with and without `--schema` and `--out`
  in a folder that does not exist, and type-checks both files with `tsc`
  (strict, `exactOptionalPropertyTypes`) against drizzle-orm 0.45.4. It also checks the shebang, the `bin` field, that the bin
  imports no driver, and the load errors.
- `test/package/loader-bundle.test.ts`: the `@mnemocyte/loader` sources
  embedded in `dist/cli.mjs.map` are exactly the files in
  `packages/loader/src/` (index aside, which only re-exports), so the bin
  was built from the current loader. `lazy-postgres.test.ts` checks that
  no export's static imports reach `registerHooks`.
- `test/integration/cli.test.ts`: `main` in process against real Postgres
  through `DATABASE_URL`: fresh install, the missing `--dimensions`,
  `halfvec`, the extension question after `DROP EXTENSION vector`, and an
  unreachable database, also with `check --json`. Like `migrate.test.ts` it drops the Mnemocyte
  tables and the extension, and leaves a tracked 1536-dimension schema.
  `test/integration/schema-name.test.ts` runs `migrate`, `check`,
  `text-search` and `sql` with `--schema` through `DATABASE_URL`. The same
  `cli.test.ts` runs a batch-only postgres.js memory file in a schema of
  its own through the `postgres` fallback, and an unreachable
  `DATABASE_URL` for it. `test/integration/neon.test.ts` runs `migrate`,
  `check` and `text-search` on a `neon()` memory file through Neon's
  `Pool` on `DATABASE_URL_UNPOOLED`, then the fallback to `DATABASE_URL`,
  checking that the URL is never printed.

## Known limits

- The interactive prompt itself (a real terminal) is not tested; the code
  behind `io.confirm` is.
- libSQL: only through a memory file; `sql` and `generate` are Postgres
  only, `init` writes a libSQL file only around a Drizzle libSQL client,
  and `--dimensions` (parsed before the store is known) stops at
  Postgres's 4,000. `text-search` on libSQL asks before
  rebuilding the keyword index and prints no 1.1 warning.
- Imports made from inside `node_modules` get no fallback; only the
  `server-only` mapping applies to them.
- For a store without transactions, the check that the URL reaches the
  app's database compares installations, so two identical ones are told
  apart only after the change. When the Neon package does not resolve
  from the bin, the CLI's `Pool` has its own `neonConfig`.
- `module.registerHooks` is "active development" on Node 22 and a release
  candidate from 24.13.1 and 25.4; type stripping is a release candidate on
  Node 22.
