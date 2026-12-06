# Getting started

This guide goes from an empty folder to memories in a prompt, on Postgres.
You need Node.js 22.18 or newer, pnpm, Docker and an OpenAI API key.

With npm, install with `npm install` and run the command with
`npx mnemocyte`. To run finished scripts first, see the
[examples](../../examples/README.md). For another database, see
[other setups](#other-setups).

## 1. Create the project

```bash
mkdir my-agent
cd my-agent
pnpm init
pnpm pkg set type=module
pnpm add mnemocyte postgres
pnpm add -D typescript @types/node
echo ".env" >> .gitignore
echo "node_modules" >> .gitignore
```

Node 22.18 and later run `.ts` files directly by stripping the types, so
there is no build step. TypeScript only checks types, in your editor and
with `tsc`. Add a `tsconfig.json` for it:

```json
{
  "compilerOptions": {
    "target": "esnext",
    "module": "nodenext",
    "types": ["node"],
    "noEmit": true,
    "rewriteRelativeImportExtensions": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "skipLibCheck": true
  }
}
```

These are the settings the
[Node.js TypeScript docs](https://nodejs.org/docs/latest-v22.x/api/typescript.html)
recommend. Imports name the `.ts` file (`./memory.ts`), and syntax Node
cannot strip, such as `enum`, is a type error.

## 2. Start Postgres

Run Postgres 18 with pgvector 0.8.7, the image Mnemocyte's CI uses:

```bash
docker run -d --name mnemocyte-db -e POSTGRES_PASSWORD=postgres -p 5432:5432 pgvector/pgvector:0.8.7-pg18
```

If port 5432 is taken, map another one (`-p 5433:5432`) and use it in
`DATABASE_URL`. Any Postgres with pgvector 0.8.0 or later works, including
Neon, Supabase and RDS; see the
[requirements](./postgres.md#requirements).

## 3. Write `memory.ts`

Let `init` write it:

```bash
pnpm exec mnemocyte init
```

```txt
Found postgres in package.json: using postgres.js.
Wrote memory.ts
Created .env with OPENAI_API_KEY=

Next:
  Put your OpenAI API key after OPENAI_API_KEY= in .env
  Add DATABASE_URL=postgres://… to .env
  Create the schema: pnpm exec mnemocyte migrate
```

`memory.ts` creates the memory client once, for your app and your scripts
to share:

```ts
import { createMemory } from "mnemocyte";
import { openaiEmbedder } from "mnemocyte/embedders";
import postgres from "postgres";

export const sql = postgres(process.env.DATABASE_URL!);

export const memory = createMemory({
  namespace: "my-agent",
  store: sql,
  embedder: openaiEmbedder({ model: "text-embedding-3-small" }),
});
```

- `namespace` is the default for every call: your app, or a tenant in a
  multi-tenant app. `init` takes it from `name` in `package.json`.
- `store` is your own database client, here a
  [postgres.js](https://github.com/porsager/postgres) `sql`.
- `openaiEmbedder` reads `OPENAI_API_KEY`. `text-embedding-3-small`
  returns 1536-dimension vectors.
- The database client stays yours. A script ends it when it is done, and a
  server keeps it open. The memory client has no `close()`.

Then fill in `.env`:

```txt
OPENAI_API_KEY=sk-...
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres
```

The app script loads `.env` with Node's `--env-file` flag, and the
`mnemocyte` command reads it from the current folder. `init` never
overwrites a file; what else it does is in [`init`](./cli.md#init).

### Use Ollama instead of OpenAI

For a local [Ollama](https://ollama.com), pull an embedding model and run
`init` with `--embedder openai-compatible` (delete `memory.ts` first if
you already ran `init`):

```bash
ollama pull nomic-embed-text
pnpm exec mnemocyte init --embedder openai-compatible
```

The file then uses `openaiCompatibleEmbedder`, which calls any
OpenAI-compatible server:

```ts
import { openaiCompatibleEmbedder } from "mnemocyte/embedders";

embedder: openaiCompatibleEmbedder({
  baseURL: "http://localhost:11434/v1",
  model: "nomic-embed-text",
  dimensions: 768,
  // nomic-embed-text expects these prefixes on queries and documents
  purposes: {
    query: { prefix: "search_query: " },
    document: { prefix: "search_document: " },
  },
}),
```

A local server needs no key, so `.env` only needs `DATABASE_URL`. Choose
the embedder before step 4, because the schema is created for its
dimensions. Other providers are in the [embedders guide](./embedders.md),
and an Ollama chat or extraction model in
[local models](./ai-sdk.md#local-models).

## 4. Create the schema

Mnemocyte never creates tables on its own. Create them with the
`mnemocyte` command that comes with the package:

```bash
pnpm exec mnemocyte migrate
```

It loads `memory.ts` for your database client and your embedder's
dimensions, and asks before it enables pgvector:

```txt
Using memory.ts
pgvector is not enabled in this database. Run CREATE EXTENSION vector now? [y/N] y
Enabled pgvector.
Applied: 0000_initial, 0001_add_mnemocyte_meta, 0002_add_embedding_model, 0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index
```

`migrate` applies only what is missing, so run it on every deploy.
Enabling pgvector needs a superuser, which the Docker image's `postgres`
user is; on a managed database, see
[enabling pgvector](./postgres.md#enabling-pgvector). Upgrades and
`migrate()` from code are in the
[Postgres guide](./postgres.md#install-the-schema), and every flag in the
[CLI guide](./cli.md).

## 5. Save memories and build context

Add a start script to `package.json`:

```json
"scripts": {
  "start": "node --env-file=.env index.ts"
}
```

Write `index.ts`. `memory.for(scope)` returns a client bound to one scope,
here a user (`entityId`) in the default namespace:

```ts
import { memory, sql } from "./memory.ts";

const user = memory.for({ entityId: "user_123" });

try {
  await user.add({
    key: "style",
    kind: "preference",
    content: "Prefers short, direct answers without small talk.",
  });
  await user.add({
    key: "timezone",
    content: "Lives in Berlin; timezone is Europe/Berlin.",
  });
  await user.add({
    key: "project",
    content: "Is building an invoicing CLI in TypeScript.",
  });

  const context = await user.context({
    query: "When is the invoice due in the user's local time?",
    maxTokens: 500,
  });

  console.log(context);
} finally {
  // Close the pool so the script can exit; a server keeps it open.
  await sql.end();
}
```

Run it:

```bash
pnpm start
```

`context()` searches the user's memories with the query and renders the
best matches as Markdown that fits in `maxTokens`:

````md
# Memory Context

## Relevant Memories

- kind=fact; importance=normal; score=0.479
  ```text
  Is building an invoicing CLI in TypeScript.
  ```

- kind=fact; importance=normal; score=0.471
  ```text
  Lives in Berlin; timezone is Europe/Berlin.
  ```

- kind=preference; importance=normal; score=0.464
  ```text
  Prefers short, direct answers without small talk.
  ```
````

The order and scores depend on your embedder. Each `add` has a `key`, so a
second run updates the three memories in place. An `add` without a key
always inserts a new memory.

Without `sql.end()` the open connections keep Node running, and the script
never exits. A server does not end the client; it uses it until the
process stops.

In an app, bind a client per request from the signed-in user:

```ts
const user = memory.for({ entityId: session.userId });
const context = await user.context({ query: message, maxTokens: 800 });
```

Add `agentId` or `sessionId` to narrow the scope; see
[scopes](./api.md#scopes).

## Other setups

- **node-postgres, Neon, PGlite or Drizzle.** Pass that client as `store`
  ([connect](./postgres.md#connect)), and in step 5 end it the driver's
  way instead of `sql.end()`. With `pg` or PGlite, alone or under
  `drizzle-orm`, in `package.json`, `init` writes the file for it, and it
  imports your app's own Drizzle client, Neon's included, when it finds
  one. PGlite runs Postgres inside your process, without Docker; create
  it with `extensions: { vector }` ([PGlite](./postgres.md#pglite)).
- **libSQL or Turso.** See the [libSQL guide](./libsql.md).
- **No database yet.** Leave out `store`, as in the
  [README](../../README.md#usage), and memories live in process memory
  until it exits. Skip `postgres` in step 1 and steps 2 and 4, and drop
  `sql` from step 5's `index.ts`. `init` writes this file when
  `package.json` lists no driver.
- **Next.js on Neon.** See the [recipe](./recipes.md#nextjs-on-neon).

## Next

- [Examples](../../examples/README.md): runnable scripts for process
  memory, PGlite, Postgres and an AI SDK chat.
- [API reference](./api.md): every method, scopes and errors.
- [CLI](./cli.md): `mnemocyte init`, `migrate`, `check` and `sql`.
- [Postgres](./postgres.md): drivers, poolers, `migrate`, upgrades and
  indexes.
- [Embedders](./embedders.md): providers, custom embedders, timeouts and
  retries.
- [AI SDK](./ai-sdk.md): memory tools, memory in every prompt and
  extraction.
- [Limitations](./limitations.md): what does not work yet.
