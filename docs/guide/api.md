# API reference

Every client method, its options and the rules it enforces. Upgrading from
0.x? See [upgrading.md](./upgrading.md).

| Method | What it does |
|---|---|
| [`createMemory`](#creatememory) | Creates the client. |
| [`for`](#bound-scopes) | Returns a client bound to one scope. |
| [`add`, `addMany`](#add-and-addmany) | Stores memories; a `key` updates in place. |
| [`search`](#search) | Ranked memories for a query. |
| [`get`](#get) | One memory by id or key. |
| [`list`](#list) | Pages through memories, newest first. |
| [`update`](#update) | Changes fields of one memory. |
| [`context`](#context) | Search results rendered as prompt text. |
| [`delete`, `deleteScope`](#delete-and-deletescope) | Removes one memory, or everything in a scope. |
| [`prune`](#prune) | Deletes memories that match selectors. |
| [`findDuplicates`](#findduplicates) | Pairs of near-identical memories. |
| [`consolidate`](#consolidate) | Marks duplicates as replaced by a survivor. |
| [`listAuditLog`](#listauditlog) | Pages through the audit log. |
| [`pruneAuditLog`](#pruneauditlog) | Deletes old audit events. |
| [`stats`](#stats) | Counts memories in a selection. |
| [`migrate`](#migrate) | Creates or upgrades the Postgres schema. |

Failures are `MnemocyteError` with a stable `code`; see [errors](#errors).

## `createMemory`

```ts
import { createMemory } from "mnemocyte";

const memory = createMemory({
  embedder,
  namespace: "my-app",
  store: sql,
});
```

| Option | Default | |
|---|---|---|
| `embedder` | required | See [embedders.md](./embedders.md). |
| `namespace` | none | The namespace for scopes that leave it out; see [default namespace](#default-namespace). |
| `store` | in-memory | Your database client; see [connect](./postgres.md#connect) for Postgres and [libsql.md](./libsql.md#connect) for libSQL. |
| `defaults` | `{ limit: 10, minScore: 0 }` | Defaults for `search` and `context`. |
| `retrieval` | see [retrieval tuning](#retrieval-tuning) | Ranking and access tracking. |
| `provider` | see [timeouts and retries](./embedders.md#timeouts-and-retries) | Embedder timeouts and retries. |
| `observability` | none | `onEvent` and `onError` hooks; see [observability](./embedders.md#observability). |
| `audit` | `{ enabled: false }` | Records an audit event for every change; see [`listAuditLog`](#listauditlog). |

The configuration is checked when `createMemory` runs. An invalid value
throws `"CONFIG"`, and so does a key `createMemory` does not take, in the
config or in a nested object such as `retrieval.fusion`, so a misspelled
option fails at startup. A key set to `undefined` counts as absent.

`store` takes a postgres.js `sql`, a `pg` Pool, a PGlite instance, a
Drizzle instance over one of them, a `SqlExecutor`, an `@libsql/client`
client or a Drizzle instance over one, or a store from `postgresStore()`,
`libsqlStore()` or `defineMemoryStore()` (a [custom store](./custom-stores.md));
anything else throws `"CONFIG"` right away. Without
`store`, memories live in process memory, which suits tests and
prototypes.

`postgresStore({ client, schemaName })` from `mnemocyte/postgres` puts the
tables in a schema of their own, such as `"memory"`, instead of wherever
`search_path` points: lower case letters, digits and underscores, up to
63 characters, not starting with a digit or `pg_` (`"CONFIG"` otherwise).
See [postgres.md](./postgres.md#keep-the-tables-in-their-own-schema).

The client holds no connections or timers, so it has no `close()`. With
Postgres, the database client you passed in is yours to end.

## Input rules

These hold for every method:

- Each method takes one object parameter.
- A missing optional field and one set to `undefined` mean the same, and
  the types allow `undefined` under `exactOptionalPropertyTypes`, so a
  `cursor` or `signal` that may be `undefined` passes straight through.
- A key the method does not take throws `"VALIDATION"`, even when set to
  `undefined`. This holds in the input, in its `scope` and in each
  `addMany` memory, so a misspelled filter never widens a read or a delete.
  `metadata` and `tokenCounter` keep whatever keys they hold.
- On the unbound client, a `null` or missing input throws `"VALIDATION"`.
- Every method that can run long accepts `signal: AbortSignal`; see
  [cancellation](./embedders.md#cancellation).

## Scopes

Every read and write names a scope:

```ts
const scope = {
  namespace: "my-app",   // tenant or app; required
  entityId: "user_123",  // who or what the memory is about; required
  agentId: "support",    // who holds it; optional
  sessionId: "chat_42",  // short-lived context; optional
};
```

Each field is a non-empty string of at most 256 bytes in UTF-8; anything
else throws `"VALIDATION"`.

**Writes** (`add`, `addMany`) store the memory in exactly that scope.
Leaving out `agentId` makes the memory shared by every agent; leaving out
`sessionId` keeps it outside any session.

**Reads** (`search`, `get`, `list`, `context`, `findDuplicates`) and
changes by id (`update`, `delete`, `consolidate`) see the scope plus
shared memories:

| Scope of the call | Sees memories with |
|---|---|
| `{ namespace, entityId }` | no agent and no session |
| `+ agentId: "a"` | agent `a` or no agent; no session |
| `+ agentId: "a", sessionId: "s"` | agent `a` or none, and session `s` or none |

`exactAgent: true` drops the memories with no agent, and
`exactSession: true` those with no session. Another entity, another
namespace or another agent is never visible.

**Bulk operations** (`deleteScope`, `prune`, `stats`, `listAuditLog`,
`pruneAuditLog`) select instead: a field that is set must match exactly,
and an omitted `agentId` or `sessionId` matches any value. So
`deleteScope({ scope: { namespace, entityId } })` erases the entity across
every agent and session. `deleteScope` is the one bulk operation that
requires `entityId` and has no `allNamespaces`: an erasure names the
entity it erases, so a whole namespace or installation is never one call
away.

### Default namespace

`createMemory({ namespace })` sets a namespace for every call whose scope
leaves it out. A scope that names its own namespace wins, so a
multi-tenant app can still pass one per call:

```ts
const memory = createMemory({ namespace: "my-app", store, embedder });

await memory.add({ scope: { entityId: "user_123" }, content: "…" });
await memory.search({ scope: { namespace: "tenant_7", entityId: "u1" }, query: "…" });
await memory.stats({ scope: {} }); // the whole "my-app" namespace
```

The namespace follows the scope rules above; a malformed one throws
`"CONFIG"` from `createMemory`. With it set, `createMemory` returns a
`MemoryClient<true>`, whose scopes take an optional `namespace`. Without
it, TypeScript keeps `namespace` required, and a scope without one throws
`"VALIDATION"`. `allNamespaces: true` still reaches every namespace.

### Bound scopes

`memory.for(scope)` returns a client bound to one scope. Its methods are
the client's, without the `scope` field:

```ts
const user = memory.for({ entityId: session.userId });     // namespace from the default
const agent = memory.for({ entityId: session.userId, agentId: "support" });

await user.add({ content: "Prefers short, direct answers." });
const context = await agent.context({ query: message });
const { memories } = await user.list();
await user.deleteScope();                                  // erase the user
```

- Reads and changes by id follow the visibility rules above: `agent` sees
  the support agent's memories plus shared ones.
- `deleteScope`, `prune`, `stats`, `listAuditLog` and `pruneAuditLog`
  select within the bound scope, where an omitted `agentId` or `sessionId`
  matches any value: `user.deleteScope()` erases the user across every
  agent and session.
- Methods whose options are all optional (`list`, `deleteScope`,
  `findDuplicates`, `listAuditLog`, `stats`,
  `experimental.findDuplicatesPage`) can be called without an argument.
  Bound `stats` takes only `signal`.
- A bound client has no `allNamespaces` and no `for`. A `scope` or
  `allNamespaces` field passed from untyped code throws `"VALIDATION"`, so
  a call cannot leave the bound scope.
- `for()` checks and copies the scope when it is called: a malformed
  scope, or one without a namespace on a client without a default, throws
  `"VALIDATION"` at once. `bound.scope` is the frozen copy.
- The bound client shares the parent's store, embedder and configuration,
  and `migrate({ memory })` accepts it. Creating one is cheap, so binding
  per request is fine.

## Memories

A memory has:

| Field | Type | Default |
|---|---|---|
| `content` | non-empty string | required |
| `key` | non-empty string, unique within the exact scope | `null` |
| `kind` | `"fact"`, `"preference"`, `"instruction"`, `"backstory"`, `"episode"`, `"session"` | `"fact"` |
| `importance` | `"low"`, `"normal"`, `"high"`, `"critical"` | `"normal"` |
| `tags` | `string[]` | `[]` |
| `source` | string | `null` |
| `metadata` | `JsonObject` | `{}` |
| `confidence` | number in `[0, 1]` | `1` |
| `expiresAt` | `Date` | none |

Stored records also carry `id`, `scope` (`{ namespace, entityId, agentId,
sessionId }`, with `null` for an omitted agent or session), `createdAt`,
`updatedAt`, `accessCount`, `lastAccessedAt`, `supersededBy`,
`supersededAt`, `embeddingModel` and `embeddingDimensions`. Ids are UUIDv7
strings.

`metadata` must be JSON data (`JsonObject` and `JsonValue` are exported).
`undefined`, functions, bigints, non-finite numbers, class instances and
cyclic objects throw `"VALIDATION"`. Tags, metadata and dates are copied
when you call a method, and returned records are copies, so later changes
on either side have no effect.

## Input limits

Inputs past these sizes throw `"VALIDATION"` before the embedder or the
database is called, on every backend:

| Input | Limit |
|---|---|
| `content`, search and context `query` | 32,000 characters (`string.length`) |
| `key` | 512 bytes in UTF-8 |
| each scope field | 256 bytes in UTF-8 |
| `tags` (on a memory or in a filter) | 64 tags of at most 128 characters |
| `metadata` | 64 KiB as JSON (UTF-8), nested at most 32 levels |
| `limit` (`search`, `context`, `list`, `findDuplicates`, `listAuditLog`) | 1 to 1,000 |
| `addMany` | 1,000 memories per call |
| `batchSize` (`pruneAuditLog`) | 1 to 10,000 |
| `batchSize` (`experimental.findDuplicatesPage`) | 1 to 1,000 |

32,000 characters is about 8,000 tokens, the input limit of common
embedding models. The key and scope limits keep the scope + key index
entry within what a Postgres btree index accepts.

## `add` and `addMany`

```ts
const preference = await memory.add({
  scope,
  content: "Likes concise answers.",
  kind: "preference",
  importance: "high",
  tags: ["communication"],
});

const added = await memory.addMany({
  scope,
  memories: [
    { content: "Likes concise answers." },
    { key: "language", content: "Writes TypeScript." },
  ],
  signal,
});
```

Input is checked before the embedder is called. `addMany` stores up to
1,000 memories in one scope and returns the records in input order. It
calls the embedder with at most `maxBatch` texts at a time (100 unless the
embedder sets it), one call after another, then writes every memory in one
transaction: when an embedder call or a write fails, nothing is stored.
Its `signal` covers the whole batch.

**Keys.** With a `key` that already exists in the exact scope, `add`
updates that memory instead of inserting one. Content, kind, importance,
tags, source, metadata, confidence, expiry and the embedding are replaced
(omitted fields go back to their defaults), and `id`, `createdAt`, the
access counts and any consolidation link are kept. Search's recency boost
uses `createdAt`, so an updated fact ranks as old as its first version.
Use keys to store facts that change, such as a user's timezone:

```ts
await memory.add({ scope, key: "timezone", content: "Timezone is Europe/Berlin." });
await memory.add({ scope, key: "timezone", content: "Timezone is Asia/Tokyo." });
// one memory, same id, new content
```

Keys are unique per exact scope: the same key under another agent, session
or entity is a different memory. Concurrent adds with one key end in one
memory. A key may appear only once per `addMany` call (`"VALIDATION"`).
With audit enabled, an add that updated a memory is recorded as
`memory.updated`.

## `search`

```ts
const results = await memory.search({
  scope,
  query: "How should I respond?",
  limit: 5,
  explain: true,
});
```

| Option | Default | Meaning |
|---|---|---|
| `limit` | `defaults.limit` or 10 | Maximum results; 1 to 1,000. |
| `minScore` | `defaults.minScore` or 0 | Drop results below this score; `[0, 1]`. |
| `kinds` | all | Only these kinds. |
| `tags` | none | Memories must have every listed tag. |
| `createdBefore`, `createdAfter` | none | Strict bounds on `createdAt` as it is returned, to the millisecond, like `prune`'s `createdBefore`. Passing a memory's own `createdAt` leaves that memory out. |
| `includeSuperseded` | `false` | Include memories replaced by consolidation. |
| `includeExpired` | `false` | Include memories past `expiresAt`. |
| `exactAgent`, `exactSession` | `false` | Leave out shared memories; see [scopes](#scopes). |
| `explain` | `false` | Attach a score breakdown to each result. |
| `trackAccess` | `retrieval.trackAccess` or `false` | Record access for this call's results. |

Search runs a vector search and a lexical (keyword) search, fuses the two
rankings and applies small recency and importance boosts (see
[retrieval tuning](#retrieval-tuning)). Each result carries `score` (0 to
1) and `scores`, plus `explanation` when `explain` is set.

With access tracking on (`retrieval.trackAccess: true`, or `trackAccess`
on the call), search increments `accessCount` and sets `lastAccessedAt` on
the returned memories. The write starts as search returns and search does
not wait for it, so the returned records show the values from before this
search. If it fails, search still succeeds and `onEvent` receives a
`"trackAccess"` error event. Memories deleted in the meantime are skipped.
`updatedAt` never changes on search, and access counts do not affect
ranking. `context` marks only the memories that fit in its text, not the
ones `maxTokens` left out. With tracking off, `accessCount` stays 0 and `lastAccessedAt`
stays null.

## `get`

```ts
const byId = await memory.get({ scope, id: preference.id });
const byKey = await memory.get({ scope, key: "timezone" });
```

Returns the memory or `null`. By `id`, any memory visible at the scope is
found; by `key`, only the exact scope is searched, because that is where
keys are unique. Pass exactly one of `id` and `key` (`"VALIDATION"`
otherwise).

## `list`

```ts
let cursor: string | undefined;
do {
  const page = await memory.list({ scope, limit: 50, cursor });
  for (const item of page.memories) {
    // ...
  }
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

Pages through the memories visible at the scope, newest first by
`createdAt`, then `id`. `limit` defaults to 50. `nextCursor` is an opaque
string, `null` on the last page; pass it back unchanged. A cursor stays
valid while memories are added or deleted, and a malformed one throws
`"VALIDATION"`. `list` accepts `kinds`, `tags`, `createdBefore`,
`createdAfter`, `includeSuperseded`, `includeExpired`, `exactAgent` and
`exactSession`, and calls no embedder. Keep the same filters on every page
of a cursor loop.

```ts
const lastWeek = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
const recent = await memory.list({ scope, createdAfter: lastWeek });
```

## `update`

```ts
await memory.update({
  scope,
  id: preference.id,
  content: "Likes concise answers with code samples.",
  tags: ["communication", "code"],
  expiresAt: null,
});
```

Changes the fields you pass and leaves the others. At least one field is
required. `content` re-embeds the memory; other fields do not call the
embedder. `key`, `source` and `expiresAt` accept `null` to clear them. The
scope cannot change: delete the memory and add it in the new scope.

- `"NOT_FOUND"` when no memory with that id is visible at the scope.
- `"CONFLICT"` when the new `key` is already used in the memory's scope.

The write is one statement, so a concurrent update or delete cannot leave
a half-applied change.

## `context`

```ts
const context = await memory.context({
  scope,
  query: "User communication preferences",
  format: "markdown",
  maxTokens: 500,
});
```

Runs a search and renders the results as a string to put in a prompt, or
returns `""` when no memory matches. It accepts search's `limit`,
`minScore`, `kinds`, `tags`, `createdBefore`, `createdAfter`,
`includeSuperseded`, `includeExpired`, `exactAgent`, `exactSession` and
`trackAccess`, with the same defaults; with `trackAccess` on, only the
memories in the text are marked as accessed. The filters apply in the search,
so `limit` and `maxTokens` are spent only on memories that match. It also
takes:

- `format`: `"markdown"` (default), `"plain"` or `"xml"`. Memory content
  cannot break out of its block: Markdown and plain text use a fence
  longer than any run in the content, and XML escapes it. The query is not
  repeated in the output; it is already in your prompt.
- `maxTokens`: positive integer, default 1200. The result always fits;
  when memories are left out, a line says how many. If nothing fits, the
  result is part of that line or an empty string.
- `tokenCounter`: `{ count(text): number }`. The default estimates one
  token per four characters; pass your model's tokenizer for exact
  budgets.

### With the memories it used (experimental)

```ts
const { context, memories, omitted } =
  await memory.experimental.contextWithMemories({
    scope,
    query: message,
    maxTokens: 500,
  });

const sources = memories.map((m) => ({ id: m.id, source: m.source }));
```

`experimental.contextWithMemories` takes the same input as `context` and
also tells you which memories are behind the text, so you can cite them
or see why one was left out. It returns:

- `context`: the same string `context` returns for that input.
- `memories`: the memories in the text, in the order they appear.
- `omitted`: memories that matched but did not fit `maxTokens`, best
  first. These are the ones the "omitted" line counts. With `trackAccess`
  on, they are not marked as accessed; `memories` are.

Each memory carries its `score` and `scores`, as in `search`. Together,
`memories` and `omitted` are the search results, in ranking order: the
text always holds the best ones. When nothing matches, the result is
`{ context: "", memories: [], omitted: [] }`.

It also takes `explain: true`, which adds the score breakdown to every
memory in both lists, like `search`'s `explain`. The text stays the same.

The bound client has it too: `user.experimental.contextWithMemories({
query })`. It is experimental, so its input and result may change in a
minor release.

## `delete` and `deleteScope`

```ts
await memory.delete({ scope, id: preference.id });

const { deletedCount } = await memory.deleteScope({
  scope: { namespace: "my-app", entityId: "user_123" },
});
```

`delete` removes one memory visible at the scope and throws `"NOT_FOUND"`
when there is none. When the memory is a consolidation survivor (other
memories' `supersededBy` points at it), `dependents` decides what happens
to those memories:

| `dependents` | Effect |
|---|---|
| `"reject"` (default) | Throws `"CONFLICT"` and deletes nothing. |
| `"restore"` | Deletes the survivor and makes the memories consolidated into it active again (`supersededBy` and `supersededAt` back to `null`). |
| `"delete"` | Deletes the survivor and every memory consolidated into it, including memories consolidated into those. |

```ts
const { deletedIds, restoredIds } = await memory.delete({
  scope,
  id: survivor.id,
  dependents: "restore",
});
```

`delete` resolves with what it changed. `deletedIds` holds the memory
first, then any memories deleted with it (`"delete"`) in id order.
`restoredIds` holds the memories made active again (`"restore"`) in id
order, and is empty with the other policies. A memory without dependents
gives `{ deletedIds: [id], restoredIds: [] }` under every policy.

With `"restore"` or `"delete"`, a dependent that is not visible at the
call's scope makes the call throw `"CONFLICT"` and change nothing; for
example, one agent's memory consolidated into a memory shared by all
agents, deleted at the entity scope. Each call is one statement on
Postgres.

`deleteScope` deletes every memory the scope selects, and the audit events
recorded for it, in one statement. An omitted `agentId` or `sessionId`
matches any value, so `{ namespace, entityId }` erases the entity across
all agents and sessions, which is what an erasure request needs. Add
`agentId` or `sessionId` to clear only that agent's or session's memories;
shared ones stay. Consolidation links between deleted memories do not
block it. It throws `"CONFLICT"` and deletes nothing when a memory outside
the selection still points at one inside it. The erasure itself records
no audit event; log it yourself if you need a record.

## `prune`

```ts
const preview = await memory.prune({
  scope: { namespace: "my-app", entityId: "user_123" },
  notAccessedSince: new Date(Date.now() - 30 * 24 * 3600 * 1000),
  maxImportance: "normal",
  dryRun: true,
});
// { matchedCount, deletedCount, dryRun }
```

`prune` needs a scope selector or `allNamespaces: true`, not both:

- `scope: { namespace }` covers every entity in the namespace;
  `entityId`, `agentId` and `sessionId` narrow it, each matching exactly.
- `allNamespaces: true` covers the whole installation.

Then at least one of these selectors, combined with AND:

| Selector | Matches |
|---|---|
| `expired: true` | Past `expiresAt`. |
| `superseded: true` | Replaced by consolidation. |
| `createdBefore` | Created before the date. |
| `notAccessedSince` | Last accessed before the date; never-accessed memories count from `createdAt`. |
| `kinds` | Any of these kinds. |
| `tags` | Every listed tag. |
| `maxImportance` | At or below this importance. |

`false` flags and empty arrays do not count. Input without a scope or
without a selector throws `"VALIDATION"` and deletes nothing; to delete a
whole scope, use `deleteScope`. `dryRun: true` only counts.

A prune that matches a consolidation survivor together with every memory
consolidated into it deletes them all. One that would leave such a memory
behind throws `"CONFLICT"` and deletes nothing, including the other
matches. A dry run reports such rows without failing. With audit enabled,
each affected entity gets one `memory.pruned` event.

## `findDuplicates`

```ts
const pairs = await memory.findDuplicates({ scope, threshold: 0.95, limit: 50 });
for (const { a, b, similarity } of pairs) {
  // ...
}
```

Returns pairs of memories visible at the scope whose cosine similarity is
at least `threshold` (default 0.95), most similar first, up to `limit`
(default 100). Each memory is compared with its `neighbors` nearest
memories (default 10, at most 100), so a pair is found when one of the two
is among the other's nearest. It accepts `kinds`, `tags`,
`includeSuperseded`, `includeExpired`, `exactAgent` and `exactSession`,
and modifies nothing.

On Postgres the neighbors come from the HNSW index when the scope is a
large part of the table. HNSW search is approximate, so a pair can
occasionally be missed; run `findDuplicates` again after consolidating to
catch the rest. The in-memory backend finds the exact nearest neighbors by
comparing every pair, and slows down noticeably past a few thousand
memories.

### In pages (experimental)

```ts
let cursor: string | undefined;
do {
  const page = await memory.experimental.findDuplicatesPage({ scope, cursor });
  for (const { a, b, similarity } of page.pairs) {
    // ...
  }
  cursor = page.nextCursor ?? undefined;
} while (cursor);
```

`experimental.findDuplicatesPage` runs `findDuplicates` over a large scope
in bounded calls that a job can resume, for example one page per queue
task. Each call compares the next `batchSize` memories (default 500, at
most 1,000), in id order, with every memory of the scope, and returns
`{ pairs, nextCursor, compared }`. Pass `nextCursor` back unchanged as
`cursor`, with the same other fields, until it is `null`. It takes the
same fields as `findDuplicates` except `limit`.

- A run of pages returns the same pairs as `findDuplicates` without a
  limit, each once, with the smaller id as `a`.
- Pairs are most similar first within a page, not across pages. For a
  global top N, collect the pages and sort by `similarity`.
- A page holds at most `batchSize × neighbors` pairs.
- Each page reads the scope again: memories added, changed or consolidated
  between pages can make a pair come twice or not at all. New memories
  have larger ids, so they are compared on a later page.
- A cursor that is not a `nextCursor` of this method throws
  `"VALIDATION"`.

It is experimental, so its input and result may change in a minor
release.

## `consolidate`

```ts
const result = await memory.consolidate({
  scope,
  survivorId: survivor.id,
  supersededIds: [duplicate.id],
  mergeTags: true,
});
// { survivorId, supersededCount, supersededIds }
```

Marks each memory in `supersededIds` as replaced by the survivor and, by
default, adds their tags to the survivor. Superseded memories are left out
of search, list, context and duplicate search unless `includeSuperseded`
is set.

- `supersededIds` must be non-empty and distinct, and must not contain the
  survivor (`"VALIDATION"`). Every id must be visible at the scope
  (`"NOT_FOUND"`).
- The survivor must be active: one that is itself superseded, already or
  by a concurrent call, throws `"CONFLICT"` with reason
  `"CONSOLIDATION_CHANGED"`.
- Repeating a call changes nothing for memories that already point to this
  survivor. A memory that points to a different survivor makes the whole
  call throw `"CONFLICT"` / `"CONSOLIDATION_CHANGED"`.
- The call is all or nothing: on any conflict, no memory, tag or audit
  event changes. Concurrent calls are safe.
- While a memory points to the survivor, `delete` keeps the survivor
  unless you pass `dependents` (see [`delete`](#delete-and-deletescope)).

## `listAuditLog`

Enable the audit log in the config:

```ts
const memory = createMemory({ embedder, audit: { enabled: true } });
```

Mnemocyte then records `memory.created`, `memory.updated`,
`memory.deleted`, `memory.pruned` (one per affected entity) and
`memory.superseded`, as each event's `type` (`AuditEventType`). Each event
also carries the `scope` it belongs to, `metadata` with the memory ids,
and a `timestamp`. A `delete` records one `memory.deleted` per deleted
memory; dependents deleted with it carry `deletedWith`, and the survivor's
event lists `restoredIds` when `dependents: "restore"` restored any.

```ts
const entity = { namespace: "my-app", entityId: "user_123" };

let cursor: string | undefined;
do {
  const page = await memory.listAuditLog({ scope: entity, limit: 100, cursor });
  for (const event of page.events) {
    console.log(event.timestamp, event.type, event.metadata.memoryId);
  }
  cursor = page.nextCursor ?? undefined;
} while (cursor);

// Every entity in the namespace, or every namespace:
await memory.listAuditLog({ scope: { namespace: "my-app" } });
await memory.listAuditLog({ allNamespaces: true });
```

Returns `{ events, nextCursor }`, events newest first by `timestamp`, then
`id`; `limit` defaults to 50. `nextCursor` is an opaque string, `null` on
the last page; pass it back unchanged, with the same scope and filters. A
cursor stays valid while events are added or deleted and includes events
that share a timestamp. A malformed one, or one from `list`, throws
`"VALIDATION"`.

The scope selects like `prune`: `{ namespace }` lists every entity in the
namespace, and `entityId`, `agentId` and `sessionId` narrow it.
`allNamespaces: true` lists every namespace. `before` and `after` are
strict timestamp filters: events at exactly that time are left out. Use
`after` to fetch only events newer than a time you have seen. An event has
one time, so these keep bare names; memory filters name their field
(`createdBefore`, `notAccessedSince`), since a memory has several.

On Postgres a page of one entity reads an index in order. A page of a
namespace, or of every namespace, sorts the events it selects, so on a
large log prefer an entity scope or narrow it with `before` / `after`.

### One memory's history

Pass `memoryId` to get the events about one memory: the ones whose
`metadata.memoryId` is that id.

```ts
const { events } = await memory.listAuditLog({ scope: entity, memoryId: id });
// Only the id at hand, from an admin tool:
await memory.listAuditLog({ allNamespaces: true, memoryId: id });
// A bound client:
await memory.for(entity).listAuditLog({ memoryId: id });
```

It works with every scope, `allNamespaces`, `before`, `after` and the
cursor. Events that mention the memory in another field are not part of
its history: a consolidation shows up on the loser (`supersededBy` names
the survivor), and a delete that restored dependents lists them in
`restoredIds` on the survivor's event. `memory.pruned` events carry no
memory id, so the filter never returns them. An id that is not a UUID
finds nothing on Postgres.

On Postgres it reads its own index at any scope, and needs migration
`0004_audit_memory_id`: before `mnemocyte migrate` has run, the call
throws `"MIGRATION"`. Everything else keeps working on the older schema.

Events are written together with the change they record: if the audit
write fails, the call rejects and neither the memory change nor the event
is written. An event's `timestamp` is the time of the write. Events stay
until `deleteScope` or `pruneAuditLog` deletes them.

## `pruneAuditLog`

```ts
const ninetyDaysAgo = new Date(Date.now() - 90 * 24 * 3600 * 1000);

const preview = await memory.pruneAuditLog({
  scope: { namespace: "my-app" },
  before: ninetyDaysAgo,
  dryRun: true,
});
// { matchedCount, deletedCount: 0, dryRun: true }

await memory.pruneAuditLog({ scope: { namespace: "my-app" }, before: ninetyDaysAgo });
```

Deletes the audit events strictly before `before` that a scope selector,
or `allNamespaces: true`, selects. `before` is the same filter as
`listAuditLog`'s, so `listAuditLog({ scope, before })` shows what would
go. The scope selects like `prune`: `{ namespace }` covers every entity,
and `entityId`, `agentId` and `sessionId` narrow it. Memories are not
touched, and the call records no audit event of its own; `dryRun: true`
only counts.

| Option | Default | |
|---|---|---|
| `before` | required | Delete events strictly before this `Date`. |
| `batchSize` | `1000` | Events per statement, 1 to 10,000. |
| `dryRun` | `false` | Count instead of deleting. |
| `signal` | | Checked before each batch. |

On Postgres the events go in batches: each statement deletes at most
`batchSize` events and commits on its own, so a large backlog never runs
as one long transaction. The call is therefore not all or nothing. An
abort stops it before the next batch and throws `"ABORTED"`, and the
batches already deleted stay deleted; run it again to finish. The
in-memory backend deletes everything in one step.

### Retention

Mnemocyte holds no timers, and a delete inside every write would make
writes pay for old history, so events stay until you prune them. Run
`pruneAuditLog` from a scheduled job, for example once a day:

```ts
// A daily job: keep 90 days of history in every namespace.
const cutoff = new Date(Date.now() - 90 * 24 * 3600 * 1000);
const { deletedCount } = await memory.pruneAuditLog({
  allNamespaces: true,
  before: cutoff,
});
```

- Pick the window from what you need the history for (debugging, support,
  a compliance period), and prune per namespace when tenants need
  different windows.
- Run it often. A daily run deletes one day of events; the first run on a
  large backlog deletes all of it, one batch at a time.
- Deleted rows leave dead tuples that autovacuum reclaims. The table does
  not shrink on disk, but new events reuse the space.
- To erase one person, use `deleteScope`, which deletes the memories and
  the events together.

## `stats`

```ts
const entity = await memory.stats({
  scope: { namespace: "my-app", entityId: "user_123" },
});
const app = await memory.stats({ scope: { namespace: "my-app" } });
const all = await memory.stats({ allNamespaces: true });
// { entityCount, memoryCount, activeMemoryCount, expiredMemoryCount, supersededMemoryCount }
```

Counts the memories a scope selector (or `allNamespaces: true`) selects,
with the same matching as `prune`. Active means neither expired nor
superseded. `entityCount` counts distinct entities per namespace.

Pass `signal` to cancel the count, on a bound client too:

```ts
const user = memory.for({ entityId: "user_123" });
const counts = await user.stats({ signal: AbortSignal.timeout(2_000) });
```

## `migrate`

```ts
import { migrate } from "mnemocyte";

const { applied, adopted, extensionCreated, schemaCreated } = await migrate({
  memory,                 // the client from createMemory()
  createExtension: true,  // optional; enable pgvector if it is missing
  textSearchConfig: "simple", // optional; keyword search language, english by default
  dryRun: false,          // optional; report what would happen, change nothing
  signal,                 // optional
});

// Without a memory client at hand, pass the database client and the
// dimensions instead:
await migrate({ store: sql, dimensions: 1536 });
```

Creates or upgrades the schema, on Postgres or libSQL
([libsql.md](./libsql.md#install-the-schema)); `pnpm exec mnemocyte migrate`
calls it.
`applied` lists the migrations this call ran, `adopted` those it found
already applied in a schema installed with `psql` or drizzle-kit and
recorded without running, `extensionCreated` says whether it ran
`CREATE EXTENSION vector`, and `schemaCreated` whether it ran
`CREATE SCHEMA` for the store's `schemaName`. Calling it again applies nothing, and
concurrent calls apply every migration once. What it does in each case,
and what enabling pgvector needs, is in
[postgres.md](./postgres.md#install-the-schema).

- Pass exactly one of `memory` and `store` (`"VALIDATION"` otherwise).
  With `memory`, the client's store is migrated and `embedder.dimensions`
  is the dimensions; a `dimensions` that differs from it throws
  `"CONFIG"`. An in-memory client has nothing to migrate.
- `dimensions` is an integer from 1 to 4,000 on Postgres and to 65,536 on
  libSQL. It is required when the database has no Mnemocyte tables
  (`"VALIDATION"` otherwise) and fixes the embedding column: on Postgres
  `vector` up to 2,000, `halfvec` above; on libSQL `F32_BLOB`. On an
  existing installation a different value throws `"CONFIG"` before
  anything runs.
- Without `createExtension`, a missing pgvector throws `"MIGRATION"`. With
  it, a role that may not create the extension, or a server without
  pgvector, throws `"MIGRATION"` and nothing is created.
- `textSearchConfig` names the keyword search language. On libSQL it is
  `porter` (the default) or `unicode61`
  ([libsql.md](./libsql.md#keyword-search-language)). On Postgres it is the
  text search configuration keyword search uses: `english` (the default),
  `simple`, `german` and so on (see
  [keyword search language](./postgres.md#keyword-search-language)). A
  fresh install builds the keyword column with it. On an existing
  installation it is optional, and a different configuration throws
  `"CONFIG"` before anything runs; `setTextSearchConfig` changes it. A name
  the database does not have throws `"VALIDATION"`.
- `dryRun: true` reads the database in one read-only transaction and
  returns what a run would return, changing nothing, the extension
  included.
- A failing migration rolls back and throws `"MIGRATION"` with the driver
  error as `cause`; migrations that committed before it stay applied.
- A schema that matches no migration throws `"MIGRATION"` and changes
  nothing.
- With a `schemaName`, a fresh install creates the schema when it is
  missing. It throws `"CONFIG"` (`INSTALLATION_ELSEWHERE`) instead when
  `search_path` already finds Mnemocyte tables in another schema; `migrate`
  does not move them
  ([postgres.md](./postgres.md#move-an-existing-installation)).
- An abort cancels the running statement and rolls back the current
  migration.

### `setTextSearchConfig`

```ts
import { setTextSearchConfig } from "mnemocyte";

const { previous, current, changed } = await setTextSearchConfig({
  memory,                     // or store, as migrate takes it
  textSearchConfig: "simple", // the configuration keyword search should use
  dryRun: false,              // optional; report what would change
  signal,                     // optional
});
// { previous: "english", current: "simple", changed: true }
```

Changes the keyword search language of an existing installation;
`pnpm exec mnemocyte text-search simple` calls it. On Postgres it rewrites
the memories table and rebuilds every index on it, the vector index
included, while reads and writes of memories wait, so run it in a quiet
moment. [postgres.md](./postgres.md#change-it-later) has the timings.

- Names come back as Postgres prints them. `changed` is false when the
  installation already uses that configuration, and nothing runs.
- Every migration must be applied first (`"MIGRATION"` otherwise), and the
  client needs interactive transactions, like `migrate`.
- Other running app processes keep the configuration they read at their
  first search until they restart; the client that made the change uses
  the new one at once. A process still on 1.1 searches with `english`
  whatever you pick, so update every process to 1.2 first.
- On libSQL it rebuilds the FTS5 keyword index in one write transaction,
  without rewriting memory rows; names are `porter` and `unicode61`.
- An in-memory client has no configuration and returns `null` names with
  `changed: false`.

### Switch embedding models (experimental)

```ts
const next = createMemory({ store, embedder: newEmbedder });

const result = await next.experimental.reembed({
  allNamespaces: true, // required: a switch changes every memory
  batchSize: 100,      // optional; memories per batch, 1–1,000
  maxBatches: 50,      // optional; stop after this many batches
  swap: true,          // optional; false stops before the swap
  dryRun: false,       // optional; count, change nothing
  onProgress,          // optional; called after each batch
  signal,              // optional
});
// { status: "done", from: { model: "text-embedding-3-small", dimensions: 1536 },
//   to: { model: "text-embedding-3-large", dimensions: 3072 },
//   reembedded: 12000, remaining: 0 }
```

Switches a Postgres or libSQL installation to the client's embedding
model, of the same size or another; `pnpm exec mnemocyte reembed` calls it.
Create a client with the new embedder for it. While the switch runs, the
installation keeps its old model: search uses the old embeddings, the app
keeps running on the old embedder, and the new client's other methods throw
`"CONFIG"`. [postgres.md](./postgres.md#switch-embedding-models) has the
steps and what they lock.

- `status` is `"done"` once the installation uses the new model,
  `"ready"` when `swap: false` stopped it with every memory re-embedded,
  `"partial"` when memories remain (after `maxBatches`, or when writes
  kept arriving), and `"planned"` for a dry run, which also returns
  `characters`, the length of the contents to embed.
- Call it again to continue: a run that stopped, for an embedder error,
  an abort or `maxBatches`, resumes with the memories still on the old
  model. `maxBatches` lets a scheduled function with a time limit do a
  share per call.
- When the installation already uses the client's model and size, it
  re-embeds only the memories still on another one.
- A switch to another model in progress throws `"CONFIG"`
  (`"REEMBED_IN_PROGRESS"`); finish it with its embedder, or cancel it.
- Memories exist but the installation records no model: `"MIGRATION"`
  (`"INSTALLATION_INVALID"`). Any `add` or `search` with the current
  embedder records it.
- The in-memory backend and custom stores throw `"CONFIG"`.
- It needs `allNamespaces: true` and is not on bound clients.

`experimental.cancelReembed({ allNamespaces: true })` drops the switch in
progress and returns `{ cancelled, target }`. Both are experimental, so
their inputs and results may change in a minor release.

## Retrieval tuning

```ts
const memory = createMemory({
  embedder,
  retrieval: {
    fusion: { k: 60, vector: 1, lexical: 1 },
    boosts: { recency: 0.1, importance: 0.1 },
    recencyHalfLifeDays: 90,
    candidateMultiplier: 3,
    trackAccess: false,
  },
});
```

The values above are the defaults. Ranking uses reciprocal rank fusion
(RRF): each search returns a ranked list, and a memory scores
`weight / (k + rank)` in each list it appears in. Positions are compared,
not raw scores, so keyword and vector scores never have to share a scale.

- `fusion.vector`, `fusion.lexical`: how much each list counts. Set one to
  0 to turn that search off.
- `fusion.k`: larger values make rank differences matter less.
- `boosts.recency`, `boosts.importance`: scale the fused score up for
  newer memories (halving every `recencyHalfLifeDays`) and for higher
  importance (low 0, normal 0.5, high 0.8, critical 1). They multiply, so
  they reorder close matches but never lift a poor match. Set one to 0 to
  turn it off.
- `candidateMultiplier`: each search fetches `limit × candidateMultiplier`
  memories before fusion.
- `trackAccess`: record `accessCount` and `lastAccessedAt` on search (see
  [search](#search)). `trackAccess` on a call overrides it.

`score` is between 0 and 1: 1 means first in both searches with full
boosts, and a memory found by only one search scores at most 0.5.
`confidence` and `accessCount` do not affect ranking.

`scores` on each result has `vectorRank` and `lexicalRank` (1-based,
`null` when the memory is not in that list), `vector` (cosine similarity)
and `lexical` (the backend's keyword score; `ts_rank` on Postgres), each
`null` when not in that list, and `fused`, `recency` and `importance`,
each between 0 and 1. With `explain: true`, `explanation` adds the
effective `fusion` and `boosts`, the `boostFactor` and `finalScore`.

Fusion weights, `k` and boosts must be finite and non-negative, and the
two fusion weights must not both be 0. Invalid values throw `"CONFIG"`.

## Errors

Every method throws `MnemocyteError`. Branch on `code` and `reason`, never
on the message. `isMnemocyteError(error)` narrows an `unknown`. It checks a
`Symbol.for("mnemocyte.error")` brand rather than `instanceof`, so it also
recognizes errors from a second installed copy of the package.
`isProviderError(error)` works the same way and narrows to a
`ProviderError`, with its `status` and `retryAfterMs` (see
[embedders.md](./embedders.md#provider-errors)). `cause` holds the
underlying driver or provider error when there is one.

```ts
import { isMnemocyteError } from "mnemocyte";

try {
  await memory.update({ scope, id, key: "favorite-color" });
} catch (error) {
  if (isMnemocyteError(error) && error.reason === "KEY_IN_USE") {
    // another memory in this scope already has that key
  }
  throw error;
}
```

| Code | Thrown when |
|---|---|
| `CONFIG` | Invalid configuration, or the embedder does not match the Postgres installation. Has a `reason`. |
| `VALIDATION` | Invalid method input, including a missing or malformed scope and a key the method or the scope does not take. Nothing was embedded or stored. |
| `EMBEDDING` | The embedder threw or returned invalid vectors. A provider's error status throws a `ProviderError` with `status` and the response body as `cause` (see [embedders.md](./embedders.md#provider-errors)). |
| `TIMEOUT` | An embedder attempt exceeded `provider.timeoutMs`, or `extractMemories` exceeded its `timeoutMs` (see [ai-sdk.md](./ai-sdk.md)). |
| `ABORTED` | The caller's `AbortSignal` fired. |
| `NOT_FOUND` | A referenced memory is not visible at the scope. |
| `CONFLICT` | A mutation conflicts with a key or a consolidation link. Has a `reason`. |
| `MIGRATION` | The schema, its metadata or pgvector is not usable. Has a `reason`. |
| `DB` | Any other database failure. |

`reason` is set on every `CONFIG`, `CONFLICT` and `MIGRATION` error and is
`undefined` on the other codes:

| Code | Reason | Thrown when |
|---|---|---|
| `CONFIG` | `INVALID_OPTION` | An option is missing, malformed or unknown (including `namespace`), the client or executor is not supported, `store` comes from another installed copy of mnemocyte with a different store contract, or `migrate`'s `dimensions` differs from the client's embedder. |
| | `DIMENSIONS_MISMATCH` | The embedder's dimensions, or `migrate`'s `dimensions`, differ from the installation's. |
| | `MODEL_MISMATCH` | The embedder's model differs from the one the installation recorded. |
| | `TEXT_SEARCH_CONFIG_MISMATCH` | `migrate`'s `textSearchConfig` differs from the installation's. |
| | `INSTALLATION_ELSEWHERE` | `migrate` would make a fresh install in `schemaName`, but the connection already finds Mnemocyte's tables in another schema. |
| | `REEMBED_IN_PROGRESS` | `experimental.reembed` runs with another embedder than the switch in progress. |
| `CONFLICT` | `KEY_IN_USE` | An update's key is already used in the memory's scope. |
| | `HAS_DEPENDENTS` | `delete` with `dependents: "reject"` (the default), `deleteScope` or `prune` would remove a memory that others are consolidated into. |
| | `HIDDEN_DEPENDENTS` | `dependents: "restore"` or `"delete"` meets a memory consolidated into the target that is not visible at the scope. |
| | `CONSOLIDATION_CHANGED` | `consolidate`'s survivor is no longer active, or a superseded memory already belongs to another survivor. |
| `MIGRATION` | `SCHEMA_MISSING` | Mnemocyte tables or columns are missing or out of date. Run `migrate`. |
| | `SCHEMA_UNRECOGNIZED` | The tables match no migration, `mnemocyte_migrations` has gaps, or the keyword column was changed by hand. |
| | `SCHEMA_NEWER` | A newer Mnemocyte migrated the database. |
| | `INSTALLATION_INVALID` | The `mnemocyte_meta` installation row holds a value Mnemocyte cannot use, or is missing while the embedding column has no size to write it from; or `experimental.reembed` finds memories but no recorded model. |
| | `MIXED_MODELS` | Stored memories hold more than one embedding model. |
| | `PGVECTOR_UNAVAILABLE` | pgvector is missing, older than 0.8.0, or cannot be created. |
| | `MIGRATION_FAILED` | A migration failed and was rolled back. |

`new MnemocyteError({ message, code, reason, cause })` takes one object,
for custom embedders and stores; `CONFIG`, `CONFLICT` and `MIGRATION`
require a `reason` of that code.

### Stability

Mnemocyte follows semantic versioning from 1.0: a breaking change to the
API documented in these guides waits for a major release. That covers the
client and its methods, the in-memory and Postgres backends with the four
built-in drivers, `postgresStore` and the documented `SqlExecutor`
interface, the libSQL backend and `libsqlStore`, `migrate`, every
embedder, `mnemocyte/ai-sdk`, the store contract in `mnemocyte/store`
(`MemoryStoreV1`, its types and `defineMemoryStore`), the options and
exports of `mnemocyte/store/test`, and the CLI's commands, flags and exit
codes, and the fields and codes of its
[`--json` output](./cli.md#json-output). It does not cover:

- anything under `experimental` (`experimental.findDuplicatesPage`,
  `experimental.contextWithMemories`, `experimental.reembed` and
  `experimental.cancelReembed`), which may change or go in a minor
  release, together with the types that describe it:
  `FindDuplicatesPageInput`, `BoundFindDuplicatesPageInput`,
  `DuplicatePage`, `ContextWithMemoriesInput`,
  `BoundContextWithMemoriesInput`, `ContextWithMemoriesResult`,
  `ReembedInput`, `ReembedProgress`, `ReembedResult`,
  `CancelReembedInput`, `CancelReembedResult`,
  `ExperimentalMemoryClient`, `BoundExperimentalMemoryClient`, and the
  `"findDuplicatesPage"`, `"contextWithMemories"`, `"reembed"` and
  `"cancelReembed"` members of `MnemocyteOperation`;
- error messages and the CLI's output text, including `message` in its
  JSON; branch on `code` and `reason`, and on exit codes;
- the exact wording of `context()` output. The formats, the guarantee that
  memory content cannot break out of its block, and the `maxTokens` budget
  are covered;
- the wording of the text `mnemocyte/ai-sdk` gives the model: the tool
  and field descriptions of `memoryTools`, the preamble line the middleware
  puts before the context, and the extraction prompt. A minor release may
  reword them, as it may `context()` output. Tool names, input fields and
  results are covered;
- `score` values and the order of results. A minor release may tune
  ranking; the shape of results and `scores` is covered;
- the tests the contract suite in `mnemocyte/store/test` runs. A minor
  release may add tests, or tighten one to match what the built-in
  backends already do, so a store that passed may fail after an update;
- the internal storage contract behind the built-in backends and modules
  not exported from a documented entry.

A minor release may add members to these unions, so a `switch` over them
needs a `default` branch: `MnemocyteErrorCode`, `MnemocyteErrorReason`,
`MnemocyteOperation` (observability events), `MnemocyteBackend`,
`AuditEventType` and `MemoryMiddlewareError.phase` (`"context"`,
`"save"`). The other unions (`MemoryKind`, `ImportanceLevel`,
`ContextFormat`, `DependentsPolicy`, `MnemocyteObservationPhase`,
`EmbeddingPurpose`) change only in a major.

`MemoryPrompt`, `MemoryLanguageModel`, `MemoryWrappedModel`,
`MemoryFinishReason` and `AiSdkProviderOptions` are derived from the
types of the `ai` peer dependency, and so are the `ai` types that other
types of `mnemocyte/ai-sdk` use (`Tool`, `LanguageModel`,
`EmbeddingModel`, `LanguageModelMiddleware`). They follow the `ai`
version you install within the supported range, not Mnemocyte's version.

A minor release may add optional input keys. Unknown keys throw, so code
that uses one fails on an older version with `"VALIDATION"` instead of
running without it.
