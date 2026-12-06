# Your own migration tool

How to apply Mnemocyte's migrations with Prisma Migrate, the Supabase CLI,
Flyway, dbmate, Knex or node-pg-migrate. Mnemocyte prints the SQL; your tool
runs it and keeps its own history.

Print what Mnemocyte would apply to your database:

```bash
pnpm exec mnemocyte migrate --dry-run --sql --out mnemocyte.sql
```

Then put the file in a new migration of your tool. What the file holds, which
database to print it against and the rules for a schema name are in the
[Postgres guide](./postgres.md#apply-the-sql-with-your-own-migration-tool).
The short version: apply it in one transaction, without a `BEGIN` or
`COMMIT` of your own.

## Which tools wrap the file in a transaction

Each tool applied a file that runs `CREATE TABLE` and then a failing
`SELECT 1/0` on Postgres 18, and a query afterwards showed whether the table
was left behind. Where the docs speak, they agree with the run.

| Tool (version run) | One transaction per file | Docs |
|---|---|---|
| Flyway 13.13.0 | Yes | Say so: "By default Flyway wraps the execution of each migration script in a single transaction" |
| dbmate 2.38.2 | Yes | The README says migrations run atomically in a transaction. |
| Knex 3.3.0 | Yes | Say each migration runs inside one. |
| node-pg-migrate 9.0.1 | Yes | The CLI's `single-transaction` option defaults to true: migrations share one transaction. |
| Supabase CLI 3.5.0 | Yes | Silent. |
| Prisma 7.10.1 | **No** | Silent. |

Prisma sent a file statement by statement, so the first statement stayed
after the second one failed. It sent a file with a `DO $$` block, such as the
one a schema name adds, as one query, which rolled back whole. The docs
describe neither. For Prisma, wrap the file in `BEGIN;` and `COMMIT;`
yourself: with them, a failed file left nothing in either case.

Every tool also applied the printed file for an empty database, for a
database with a schema name and for an upgrade from 1.5 (dbmate needs
`search_path`, below), and `mnemocyte check` then reported every
migration applied.
The upgrade started from the 1.5 schema installed with `psql`, which Flyway
needed baselined and Prisma had as its first migration. The runs used the
Postgres image from CI (pgvector 0.8.7) and a superuser.

## Prisma Migrate

Prisma plans to drop tables that are not in `schema.prisma`: against a
database with Mnemocyte's tables it planned a `DROP TABLE` for all four.
Declare them as external tables in `prisma.config.ts`. This is a Preview
feature and needs the flag:

```ts
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: { url: process.env.DATABASE_URL! },
  experimental: { externalTables: true },
  tables: {
    external: [
      "public.mnemocyte_memories",
      "public.mnemocyte_events",
      "public.mnemocyte_meta",
      "public.mnemocyte_migrations",
    ],
  },
});
```

Create an empty migration. `--create-only` writes one when your schema has
no other change:

```bash
pnpm exec prisma migrate dev --create-only --name add_mnemocyte
```

Put `BEGIN;`, the printed SQL and `COMMIT;` in the new `migration.sql`, then
apply it. CI and production use `migrate deploy`:

```bash
pnpm exec prisma migrate dev
```

`migrate dev` replays your migrations in a shadow database, which starts
empty, so the file's `CREATE EXTENSION` runs there too and Prisma's role must
be allowed to create pgvector.

Not tried: a schema name with Prisma.

## Supabase CLI

Create the migration file, then put the printed SQL in it:

```bash
supabase migration new mnemocyte
```

The file is `supabase/migrations/<timestamp>_mnemocyte.sql`. Supabase's
migrations guide applies a new file with `supabase migration up`, pushes to
the hosted database with `supabase db push --remote`, and records each
migration in `supabase_migrations.schema_migrations`. The run used
`supabase db push --remote=<database url>` on plain Postgres. Not tried:
Supabase's local stack, so `migration up` and `db reset` are untested.

Supabase's pgvector page enables the extension with `create extension vector
with schema extensions`. Once it is enabled, the file's
`CREATE EXTENSION IF NOT EXISTS vector` does nothing.

## Flyway

Name the file with your next version, in the `sql` folder Flyway reads by
default, and migrate:

```bash
cp mnemocyte.sql sql/V2__mnemocyte.sql
flyway migrate
```

Flyway replaces `${name}` placeholders in SQL by default. The printed SQL has
none.

## dbmate

Create the file, and put the printed SQL between its two comments:

```bash
dbmate new mnemocyte
```

```sql
-- migrate:up
-- (the printed SQL)
-- migrate:down
```

Then run `dbmate migrate`.

With a schema name, add `search_path=memory` to `DATABASE_URL`. Without it,
dbmate wrote its own version row after the file had changed `search_path`,
failed with `relation "memory.schema_migrations" does not exist` and rolled
the whole file back. dbmate then keeps its own table in that schema.

Not tried: the `db/schema.sql` dump that `dbmate migrate` writes. The runs
used `--no-dump-schema`.

## Knex

Create the migration, and read the printed file from it with `knex.raw`:

```bash
pnpm exec knex migrate:make mnemocyte
```

```js
const fs = require("node:fs");
const path = require("node:path");

exports.up = (knex) =>
  knex.raw(fs.readFileSync(path.join(__dirname, "mnemocyte.sql"), "utf8"));
exports.down = () => Promise.resolve();
```

Then run `pnpm exec knex migrate:latest`. `knex.raw` sent the file's several
statements in one call. Knex treats `?` in a raw string as a binding when
you pass bindings, and the printed SQL has none.

## node-pg-migrate

Create an SQL migration, and put the printed SQL under `-- Up Migration`:

```bash
pnpm exec node-pg-migrate create mnemocyte --migration-file-language sql
```

Then run `pnpm exec node-pg-migrate up` with `DATABASE_URL` set. Its docs
say the CLI runs all pending migrations in a shared transaction, so a later
migration that fails would also undo the Mnemocyte file. That part was not
tried.

## With `mnemocyte migrate` and `check`

The file records Mnemocyte's migrations in `mnemocyte_migrations`, so
`mnemocyte check` reports them as applied and `mnemocyte migrate` finds
nothing to do. Pick one of the two for each database. If `mnemocyte migrate`
ran before your tool did, print the file again: it then says nothing is
pending, and there is nothing to add to your tool.
