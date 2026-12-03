# Mnemocyte

Memory for TypeScript AI apps.

[![npm version](https://img.shields.io/npm/v/mnemocyte)](https://www.npmjs.com/package/mnemocyte)
[![npm downloads](https://img.shields.io/npm/dm/mnemocyte)](https://www.npmjs.com/package/mnemocyte)
[![install size](https://img.shields.io/npm/unpacked-size/mnemocyte?label=install%20size)](https://packagephobia.com/result?p=mnemocyte)
[![types](https://img.shields.io/npm/types/mnemocyte)](https://www.npmjs.com/package/mnemocyte)
[![license](https://img.shields.io/npm/l/mnemocyte)](LICENSE)
[![CI](https://github.com/Meenic/mnemocyte/actions/workflows/ci.yml/badge.svg)](https://github.com/Meenic/mnemocyte/actions/workflows/ci.yml)

Mnemocyte (*nee-mo-site*, "memory cell") helps your AI app remember. Save
what it learns about users, agents and sessions, then pull back what matters
when you build a prompt.

Your memories live with the rest of your data, in the Postgres or libSQL
database you already run.

## Install

```bash
pnpm add mnemocyte
```

Needs Node.js 22.18 or newer. CommonJS code can load it with
`require("mnemocyte")`.

## Usage

Create a memory with an embedder:

```ts
import { createMemory } from "mnemocyte";
import { openaiEmbedder } from "mnemocyte/embedders";

const memory = createMemory({
  namespace: "my-app",
  embedder: openaiEmbedder({ model: "text-embedding-3-small" }),
});
```

Pick whose memories you work with, here one user:

```ts
const user = memory.for({ entityId: "user_123" });
```

Save what your app learns about them:

```ts
await user.add({ content: "Prefers short, direct answers." });
```

Then get the relevant ones back as Markdown, ready for a system prompt:

```ts
const context = await user.context({ query: "How should I reply?" });
```

This example keeps memories in process memory. The
[getting started guide](docs/guide/getting-started.md)
moves them to Postgres in a few steps.

## Works with

- **[Postgres](docs/guide/postgres.md)**
  with pgvector, through postgres.js, node-postgres, PGlite, Neon's
  serverless driver or Drizzle,
  with the tables in [drizzle-kit](docs/guide/postgres.md#manage-the-tables-with-drizzle-kit)
  migrations if you like, or in those of
  [Prisma, Supabase, Flyway and others](docs/guide/migration-tools.md)
- **[libSQL and Turso](docs/guide/libsql.md)**,
  a local file, Turso Cloud or a libSQL server, through `@libsql/client`
  or Drizzle
- **[The AI SDK](docs/guide/ai-sdk.md)**,
  as memory tools for a model or memory added to every prompt
- **[MCP clients](docs/guide/mcp.md)** such as Claude Code and Cursor,
  through the `@mnemocyte/mcp` server, which searches and saves one
  user's memories
- **[Embedders](docs/guide/embedders.md)**
  from OpenAI, Voyage, Cohere, Gemini and OpenRouter, any OpenAI-compatible
  server such as Ollama, or your own
- **[Your own store](docs/guide/custom-stores.md)**,
  written against the public store contract and checked with the same
  tests the built-in backends pass

## Documentation

[Getting started](docs/guide/getting-started.md) ·
[API](docs/guide/api.md) ·
[Postgres](docs/guide/postgres.md) ·
[libSQL](docs/guide/libsql.md) ·
[CLI](docs/guide/cli.md) ·
[Embedders](docs/guide/embedders.md) ·
[AI SDK](docs/guide/ai-sdk.md) ·
[MCP server](docs/guide/mcp.md) ·
[Custom stores](docs/guide/custom-stores.md) ·
[Recipes](docs/guide/recipes.md) ·
[FAQ](docs/guide/faq.md) ·
[AI coding tools](docs/guide/ai-tools.md) ·
[Limitations](docs/guide/limitations.md) ·
[Upgrading from 0.x](docs/guide/upgrading.md) ·
[Changelog](CHANGELOG.md)

Want to help? Start with [CONTRIBUTING.md](CONTRIBUTING.md). Found a
security problem? Report it privately, as [SECURITY.md](SECURITY.md)
explains.

## License

[MIT](LICENSE)
