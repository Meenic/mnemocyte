# AI SDK integration

`mnemocyte/ai-sdk` (`src/ai-sdk.ts`) is the only entry that imports `ai`,
an optional peer at `^7.0.135`; `src/ai-sdk.ts` and the files in
`src/ai-sdk/` are the only source files that do. It exports
`aiSdkEmbedder` (see [embedders.md](./embedders.md#aisdkembedder)),
`memoryTools` (`src/ai-sdk/tools.ts`), `memoryMiddleware` and `withMemory`
(`src/ai-sdk/middleware.ts`), and `extractMemories`
(`src/ai-sdk/extraction.ts`). The user guide is
[guide/ai-sdk.md](../guide/ai-sdk.md); decisions 24, 26, 27 and 28 in
[DECISIONS.md](../DECISIONS.md) record the choices below.

## Memory tools

`memoryTools({ memory })` returns `{ searchMemories, saveMemory,
forgetMemory }`, each built with the AI SDK's `tool()`. It takes only a
`BoundMemoryClient`, recognised by its `scope` object and its `search`,
`add` and `delete` methods; the unbound client has no `scope`, so it fails
the check with `"CONFIG"`, as does a missing or non-object input.

The bound client is the security boundary. Every tool calls it, so each
call is scoped to `memory.for(scope)` on the server, and no input schema has
a scope field. A model that sends one anyway (`entityId`, `namespace`,
`agentId`, `sessionId`, `scope`, `allNamespaces`) fails input validation
with a message saying the scope is fixed; the AI SDK returns that to the
model as a tool error. Even if a field slipped through, the bound client
rejects `scope` and `allNamespaces` itself (`"VALIDATION"`).

### Schemas

Input schemas are JSON Schema through the AI SDK's `jsonSchema()`, not zod,
so the package adds no peer and no zod major to support. `jsonSchema()`
without `validate` checks nothing (`safeValidateTypes` returns the value
unchanged), so each tool has its own `validate`: an object with only the
known fields, the right types and enum values, and a copy of the input with
undefined fields dropped. The JSON Schemas set `additionalProperties: false`
and list the same enums, so models that honour schemas never send the
fields `validate` rejects. Sizes (content length, query length) are left to
the client's own validation, which throws `"VALIDATION"` from `execute`.

`strict` is not set: OpenAI's strict mode needs every property to be
required, and our optional fields would break it.

`MemoryTools` is a type alias, not an interface, so it is assignable to the
AI SDK's `ToolSet` (`Record<string, Tool>`); an interface has no implicit
index signature.

### Behaviour

- `searchMemories` calls `search` with `limit` (default 5, at most 20) and
  `kinds` (an empty array is dropped). Results become `FoundMemory` objects
  of JSON values: `createdAt` as an ISO string, `score` rounded to three
  decimals. Scope, key, source, metadata, embedding fields, access counts
  and `explanation` stay out of the model's context.
- `saveMemory` calls `add` with `content`, `kind`, `importance` and a fixed
  `source: "saveMemory"`. No key: a model-chosen key could overwrite a keyed
  memory the app wrote in the same exact scope. Tags, metadata, confidence
  and expiry stay the app's. The description asks for one fact per call,
  saved when the user asks or states it, never a guess (decision 107).
- `forgetMemory` reads the memory with `get`, then calls `delete` by id
  with `dependents: "delete"`, and returns `{ forgotten: true, content }`
  (decision 105): `delete` returns ids only, and the content lets the
  model see a wrong id. Search shows only consolidation survivors, so with
  the default `"reject"` the model could not forget any memory that
  duplicates were merged into. Those duplicates are deleted with it. When
  `get` finds nothing (including a non-UUID id) the tool returns
  `{ forgotten: false, message }` without deleting, the message telling
  the model to search for the id (decision 106); a `"NOT_FOUND"` from
  `delete`, when another call removed the memory in between, does the
  same. Any other error is rethrown. Both calls use the bound client's
  visibility, so shared memories of the entity are reachable.
- Each `execute` passes `options.abortSignal` as the client's `signal`. The
  AI SDK merges the call's `abortSignal` with any per-tool timeout into that
  signal. Errors are not caught: the AI SDK turns a thrown error into a
  `tool-error` part whose message goes back to the model, and the call
  continues.

Tool-level `needsApproval` is deprecated in AI SDK 7; approval is
configured with `toolApproval` on `generateText` / `streamText`, so the
tools set nothing and the guide shows `toolApproval: { forgetMemory:
"user-approval" }`.

## Memory middleware

`memoryMiddleware(options)` returns a `LanguageModelMiddleware` (the `ai`
type: `LanguageModelV4Middleware` without `specificationVersion`, which
`wrapLanguageModel` fills in). `withMemory({ model, ...options })` returns
`wrapLanguageModel({ model, middleware })`. Both validate their options
eagerly and throw `"CONFIG"` for: a missing options object; a value without
an object `scope` and a `context` method (the unbound client has no
`scope`); a `placement` other than `"user"` or `"system"`; a non-object
`context` or one with `query`, `signal`, `scope` or `allNamespaces`; a
`query` or `onError` that is not a function; and a `save` that is neither a
function nor valid extraction options (see [Extraction](#extraction)). `withMemory` also
rejects a string or non-object `model`: `wrapLanguageModel` only accepts
model objects, and resolving strings ourselves would copy the AI SDK's
internal global-provider lookup. The `context` options are copied
shallowly at creation; their values are validated by `context()` on each
call.

Types come from `ai` alone (`@ai-sdk/provider` is not a dependency):
`MemoryPrompt` is `transformParams`'s `params.prompt`, `MemoryFinishReason`
is the generate result's `finishReason.unified`, and `MemoryLanguageModel`
and `MemoryWrappedModel` are `wrapLanguageModel`'s parameter and return
types.

### Context

`transformParams` runs before every model call, `generate` or `stream`,
and in a multi-step call once per step:

1. The query is `options.query({ prompt })`, by default the text parts of
   the last user message joined with newlines, cut to its last 32,000
   characters (`MAX_CONTENT_LENGTH`, the `context()` query limit).
   `undefined` or a blank string returns `params` unchanged.
2. `memory.context({ ...options.context, query, signal })`, with
   `params.abortSignal` as `signal`. The last result is cached by query
   string in the middleware's closure, so the steps of one tool loop embed
   once. A failure is cached too, as `{ query, failed: true }`: it is
   reported to `onError` once, and the AI SDK's retries of the model call
   (`maxRetries`, 2 by default) and the later steps return `params`
   unchanged without calling `context()` again, which with the embedder
   down would pay the client's embed retries on every attempt. A new query
   replaces the entry; an abort is never cached.
3. `""` (no memory matched; see
   [retrieval.md](./retrieval.md#context)) returns `params` unchanged.
   Otherwise the block is a fixed preamble line, a blank line and the
   context.
4. `"user"` placement copies the last user message with the block as its
   first text part; a prompt with no user message falls back to
   `"system"`. `"system"` placement inserts `{ role: "system" }` after the
   leading run of system messages, since Anthropic and Google reject system
   messages later in the prompt.

The returned params are a new object; the original prompt is kept in a
`WeakMap` keyed by it, which the save hook reads. Nothing changes the
caller's messages.

If the query callback or `context()` throws, the error is rethrown when
`params.abortSignal` is aborted or it is an `"ABORTED"` `MnemocyteError`;
anything else goes to `onError({ phase: "context", error })` and `params`
are returned unchanged (fail open). The client's own `onEvent` already
reports the failed `"context"` operation. `onError` is called in a
`try`/`catch`, so a throwing handler cannot fail the call.

### Save hook

Without `save` the middleware has only `transformParams`. With it (a
function, or `{ model }`, which becomes the extraction hook described in
[Extraction](#extraction)),
`wrapGenerate` awaits `doGenerate()` and `wrapStream` pipes the stream
through a pass-through `TransformStream` that joins `text-delta` parts,
records the `finish` part's reason and notes any `error` part; its
`flush()` fires the hook. The hook fires when the reason is not
`"tool-calls"`, `"error"` or `"interrupted"`, and for a stream only when a
`finish` part arrived and no `error` part did, so a tool loop's
intermediate steps and failed or aborted calls never save.

The hook gets `{ memory, prompt, text, finishReason }`, where `prompt` is
the original prompt from the `WeakMap` (or `params.prompt` when nothing
was added). It is started without being awaited: a synchronous throw and a
rejected promise both go to `onError({ phase: "save", error })`.

## Extraction

`extractMemories({ model, memory, prompt, text })` and
`save: { model, ...options }` on the middleware share `runExtraction`
(`src/ai-sdk/extraction.ts`). The middleware checks the options when it is
created (`resolveExtractionOptions`, `"CONFIG"` with the
`memoryMiddleware save` or `withMemory save` prefix) and turns them into a
hook; `extractMemories` checks them on each call and rejects with
`"CONFIG"`, or `"VALIDATION"` for a `prompt` that is not an array or a
`text` that is not a string. The settings:

| Option | Check | Default |
|---|---|---|
| `model` | a non-blank string or an object; `generateText` resolves it | required |
| `instructions` | a string of at most 4,000 characters | none |
| `maxMemories` | an integer from 1 to 20 | 10 |
| `timeoutMs` | a positive integer, in ms | 30,000 |
| `supersedeUnkeyed` | a boolean | `false` |
| `waitUntil` (middleware only) | a function | none |

Unlike `withMemory`'s `model`, a `"provider/model"` string is accepted:
`generateText` resolves it, so no AI SDK internals are copied.

### Steps

1. **The turn.** `readTurn` takes the run of user messages that ends with
   the last one (their text parts, joined with blank lines, last 8,000
   characters), and the text of the assistant message right before that run
   (last 2,000). The response `text` is cut to its first 4,000. System
   messages, tool calls, tool results, files and reasoning parts are never
   read: tool results carry third-party text, the main way an injection
   would reach memory. A turn with no user text returns `[]` without any
   call.
2. **Existing memories.** `memory.search({ query: userText, limit: 20,
   trackAccess: false })` with the bound client's default visibility, so
   shared memories are included. Each is shown as `{ kind, content }`
   (content cut to 500 characters), plus `key` without the prefix when the
   key starts with `extracted:` and the memory is in the exact bound scope:
   only those keys are ones an upsert from here would update. App keys
   stay hidden, so the model cannot copy one. A memory the model may
   supersede also has a short `id` (see [Superseding](#superseding)).
3. **The model call.** `generateText` with `instructions` (the built-in
   prompt, a "return at most N" line, then any `instructions` under
   "Application guidance:"), a JSON `prompt` of `{ existingMemories,
   conversation: { previousAssistantMessage, userMessage,
   assistantResponse } }` (JSON, so text in a message cannot close a
   section), `output: Output.object({ schema, name: "memories" })` and
   `providerOptions: { mnemocyte: { extraction: true } }`. AI SDK 7
   deprecates `generateObject` for `generateText` with `output`. The AI
   SDK's default retries (2) apply.
4. **Validation.** The schema is `jsonSchema()` with our `validate`, as for
   the tools. Every property is required and `additionalProperties` is
   false, so OpenAI's strict mode accepts it; `maxItems` and `pattern` are
   left out because not every provider accepts them. `validate` rejects a
   non-object, a kind other than `fact`, `preference`, `instruction` or
   `backstory`, an importance other than `low`, `normal` or `high`, blank
   content, a key with no letters or digits, or a `replaces` that is not an
   array of strings; the AI SDK then throws `NoObjectGeneratedError`. A
   missing or `null` `replaces` counts as empty, since not every provider
   enforces `required`. Keys are lower-cased and every run of other
   characters becomes `_` (at most 64 characters), and content is trimmed.
5. **Skip.** The last item per key is kept, in first-seen order. Items
   that would add nothing are not written (`selectMemories`): content with
   no whitespace that normalizes to the key (`lives_in_berlin`); and an item
   whose content equals a search result's content after NFKC, lower
   casing, collapsing whitespace and dropping one final period, unless the
   result has the item's own `extracted:` key in the exact bound scope and
   a different kind or importance (an update). That covers a shown memory
   returned unchanged, which `addMany` would re-embed and touch, and a fact
   `saveMemory` stored this turn without a key. Only the results the model
   was shown are compared, so no extra read runs. Then the list is cut to
   `maxMemories`, so a skipped item does not take the place of a new one.
6. **Write.** `releaseSupersededKeys` first frees keys that superseded
   memories hold (see [Superseding](#superseding)). Then one `addMany`
   stores them with key `extracted:<key>` and `source: "extractMemories"`.
   The keyed upsert (`ON CONFLICT … DO UPDATE` on Postgres; see
   [scopes.md](./scopes.md)) updates a memory with that key in the exact
   scope in place, keeping its id, so concurrent extractions of one fact end in one memory. An empty
   list writes nothing.
7. **Supersede.** The memories each item's `replaces` names are superseded
   by it; see [Superseding](#superseding).

One `AbortSignal.timeout(timeoutMs)`, combined with the caller's `signal`
through `AbortSignal.any`, covers the search, the model call, the write and
the superseding. When the timer fired and the caller's signal did not, the
error becomes a `"TIMEOUT"` `MnemocyteError` with the original as `cause`.
When the caller's signal aborted, an error that is not already `"ABORTED"` (the AI
SDK rethrows the abort from the model call as its own error) becomes
`"ABORTED"` with the original as `cause`, as the search and the write
already report it.

No similarity threshold is used to match facts. `search` embeds its query
with `purpose: "query"`, and for asymmetric embedders (Cohere, Google,
nomic) a query-to-document cosine is not comparable to the
document-to-document cosine of `findDuplicates`; a cut-off also differs
from one embedding model to another, and a check-then-insert races where
the keyed upsert does not.

### Superseding

Each item's `replaces` lists the ids of shown memories the new fact makes
outdated (decision 116). `supersedable` picks the memories that get an id:

- in the exact bound scope, never a shared one;
- with an `extracted:` key, or without a key when `supersedeUnkeyed` is
  set. An app's key never qualifies, because the app's next keyed `add`
  would update the superseded memory and leave it hidden;
- at most 500 characters long, so the model has seen all of what it
  replaces.

The ids are `m1`, `m2` and so on, mapped back to the real ones in our code,
so a model can name only what it was shown; anything else in `replaces` is
ignored. The prompt asks for a memory only when all of it is outdated: one
that also says something still true stays.

After the write, `supersede` calls `consolidate({ survivorId,
supersededIds: [id], mergeTags: false })` once per outdated memory. The
survivor is the memory just written. When a shown memory in the exact scope
already holds the fact (`saveMemory` stored the move earlier in the turn,
or a retry after a failure), that memory is the survivor and nothing is
written. It then also supersedes the shown memory whose key the item
reuses, which an upsert would have overwritten, whatever its length. A
shared memory is never the survivor: a delete at the entity scope could
then fail on a dependent it cannot see. When only a shared memory holds the
fact, an item that replaces something is written to the exact scope
instead of skipped. A memory written or restated in this turn is never
superseded, whatever `replaces` says, and each memory is superseded once.
Tags are not merged.

One call per memory means a lost race stops only that memory:
`"NOT_FOUND"` and `"CONFLICT"` are ignored, since another call deleted or
superseded a memory first (the client's `onEvent` still reports the failed
`"consolidate"`). Any other error rejects the extraction with the new
facts saved. The version of the old memory is not checked, so a change the
app makes to it during the model call is superseded with it.

A keyed upsert keeps the consolidation link
([scopes.md](./scopes.md)), so writing a key that a superseded memory still
holds would leave the new fact hidden. `releaseSupersededKeys` looks up
each key about to be written that the model was not shown (one `get` per
key) and sets the key of a superseded holder to `null`; the fact then gets
a memory of its own. This also covers extracted memories an app
consolidated itself. A memory superseded between that lookup and the write
is not caught.

### In the middleware

`save: { model }` becomes a hook that starts `runExtraction` with the
turn's `memory`, `prompt` (the original, without the added context) and
`text`, under the same final-step rule as a `save` function. A failure goes
to `onError({ phase: "save", error })`; the promise handed to `waitUntil`
settles after that and never rejects. The request's `abortSignal` is not
passed: the response has finished by then. The store calls report to the
client's `onEvent` as any call does; extraction adds no operation of its
own.

In Next.js, `waitUntil: (promise) => after(() => promise)` runs when the
response may already be closed. Next.js's `after` page on its canary docs
does not cover that case. Reading Next.js 16.4.6's `after-context.js`
(source, not docs) shows it runs callbacks added after the request closed,
and with `next start` the callback ran and saved the memory. The same
source also accepts a promise, but the docs name only a callback, so the
recipe keeps `() => promise`. Not tried on Vercel.

`isExtractionCall(params.providerOptions)` makes `transformParams`,
`wrapGenerate` and `wrapStream` pass an extraction call through untouched,
so a model wrapped with `withMemory` (or any memory middleware) given as
the extraction model neither adds context to the extraction prompt nor
starts another extraction. Providers read only their own key in
`providerOptions`, so they ignore the `mnemocyte` key.

## Tests

`test/ai-sdk/middleware.test.ts` runs on the in-memory backend with
`MockLanguageModelV4`: the `"CONFIG"` checks; `"user"` placement through
`generateText` with `instructions` and history; `"system"` placement after
two leading system messages; `context` options (`format: "xml"`) and an
unchanged prompt for an entity with no memories; the `query` option and a
`query` that returns `undefined`; one query embedding with a signal across
a three-step tool loop; fail-open with `onError` (and a throwing
`onError`); one recall and one `onError` across two retried model calls
and two tool steps, the same query staying without memory and a new one
trying again; an aborted recall not kept; an abort that throws without calling the model; an invalid
`maxTokens` reaching `onError` as `"VALIDATION"`; the save hook once after
a tool loop with the original prompt, after `streamText` finishes, not
after a tool-call step or an errored stream, and failing hooks reported
without affecting the response.

`test/ai-sdk/extraction.test.ts` runs on the in-memory backend with
`MockLanguageModelV4`: stored memories with prefixed, normalized keys,
`source` and trimmed content; the request (`responseFormat`, the marker,
the conversation without system messages or tool results); a changed fact
updated in place with the same id and its key shown to the model; an app
key never overwritten and shown without its key; a shared memory shown
without its key to an agent-bound client; no write for an empty result and
no call without user text; the last item per key, `maxMemories` and
`instructions`; schema rejections (`episode`, `critical`, a key without
letters, blank content) as `NoObjectGeneratedError`; `"TIMEOUT"`; `"ABORTED"` for a caller abort
during the model call and before the search; skipped items (a shown memory
returned unchanged, whose `updatedAt` stays, and a `saveMemory` fact under
a new key), an importance change still updating, and content that is only
the key; the `"CONFIG"` and `"VALIDATION"` checks. Through the middleware: `save`
option checks; a response that returns while the extraction model is
still blocked, then the stored memory and the `waitUntil` promise; one
extraction after a tool loop and one after `streamText`; a failing
extraction reaching `onError`; and a `withMemory` model as the extraction
model, which makes exactly one extraction call with no added context
(the test fails with the guard removed).

`test/ai-sdk/extraction-supersede.test.ts` covers superseding on the
in-memory backend: an extracted memory under another key; which memories
get an id, with and without `supersedeUnkeyed`; unknown ids; a missing or
malformed `replaces`; memories updated or restated in the same turn; a
memory that already holds the fact as the survivor, for named memories and
for a reused key; a fact only a shared memory holds; deleting a survivor;
a lost race; a failure, `"TIMEOUT"` and `"ABORTED"` with the fact saved,
and a retry; and the option through the middleware.
`test/fixtures/extraction-supersede.ts` runs the 1.5 real-app case (a
`saveMemory` "Alice lives in Berlin.", then a move to Lisbon), with the
audit event, another entity and `forgetMemory`, and the reuse of a
superseded memory's key, on PGlite and libSQL (`contract`) and on Postgres
(`integration`). The model is a mock in all of them.

`test/ai-sdk/tools.test.ts` runs on the in-memory backend: schemas and
descriptions, the `"CONFIG"` checks, save, search and forget at the bound
scope, isolation between two entities (search finds nothing, forget returns
`false` and leaves the memory), every `validate` rejection, abort signals
reaching the embedder (aborted mid-call) and rethrown errors. Two tests run
`generateText` with `MockLanguageModelV4`: a three-step call that saves and
searches, and a model that sends `entityId`, which ends as a `tool-error`.
A third aborts `generateText` while a tool is embedding.

`test/package/exports.test.ts` checks the built entry,
`test/package/lazy-postgres.test.ts` runs `searchMemories`, a
`withMemory` `generateText` call and an `extractMemories` call from the
packed tarball with `ai` linked in, and
`test/package/exports-types.test-d.ts` checks the exported types,
`ToolSet` assignability, that the middleware fits `wrapLanguageModel` and
`withMemory`'s result is a `LanguageModel`, that `save` takes a hook or
extraction options with a model id or object, and that the unbound client
(for the tools, the middleware and `extractMemories`), a `key`, a scope
field, a string model for `withMemory`, `context.query`, an unknown
placement and extraction options without a model are type errors.
