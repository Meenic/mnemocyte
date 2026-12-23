# AI SDK

`mnemocyte/ai-sdk` connects Mnemocyte to the [AI SDK](https://ai-sdk.dev).
It gives you memory tools a model can call, a middleware that adds
memories to every prompt, and an embedder built on an AI SDK embedding
model (see [`aiSdkEmbedder`](./embedders.md#aisdkembedder)). Install the
`ai` package, 7.0.135 or newer, next to Mnemocyte:

```bash
pnpm add ai
```

## Memory tools

`memoryTools({ memory })` returns three tools for `generateText`,
`streamText` or an agent: `searchMemories`, `saveMemory` and
`forgetMemory`. Pass a client bound to the current user with
`memory.for(scope)`:

```ts
import { generateText, stepCountIs } from "ai";
import { memoryTools } from "mnemocyte/ai-sdk";
import { memory } from "./memory.ts";

const { text } = await generateText({
  model: "openai/gpt-6.1-sol",
  tools: memoryTools({ memory: memory.for({ entityId: session.userId }) }),
  stopWhen: stepCountIs(5),
  prompt: "I moved to Lisbon last month. Any tips for the winter?",
});
```

The scope is fixed on your server when the tools are created. The tools
take no scope fields (`namespace`, `entityId`, `agentId`, `sessionId`,
`scope`), and a call that sends one fails validation, so a prompt
injection cannot make the model read or change another user's memories.
Take the entity id from your own session or auth, never from the request
body. Passing the unbound client (`memory` instead of `memory.for(...)`)
throws `"CONFIG"`.

MCP clients such as Claude Code and Cursor get the same tools from the
[`@mnemocyte/mcp`](./mcp.md) server.

Every function here throws `"CONFIG"` for an option it does not take,
including the keys of `context` and `save`. `extractMemories` also accepts
a `MemoryTurn` spread into its input, so `finishReason` is allowed.

### `searchMemories`

| Input | |
|---|---|
| `query` | Required. What to look for. |
| `limit` | 1–20. Defaults to 5. |
| `kinds` | Only memories of these kinds. |

Returns `{ memories }`, best match first. Each memory has `id`, `content`,
`kind`, `importance`, `tags`, `createdAt` (an ISO 8601 string) and `score`
(in `[0, 1]`, three decimals). Metadata, keys, sources and the scope are
left out, so data your app keeps in `metadata` never reaches the model. The
search sees what `memory.search` sees at the bound scope, shared memories
included, and records access if `trackAccess` is on.

### `saveMemory`

| Input | |
|---|---|
| `content` | Required. One fact, as a short sentence. |
| `kind` | Defaults to `"fact"`. |
| `importance` | Defaults to `"normal"`. |

Returns `{ id }`. The memory is stored at the bound scope with
`source: "saveMemory"`, so you can tell model-written memories from your
own. The model cannot set a `key`, tags, metadata, confidence or expiry;
input limits are the same as for `add`.

The description tells the model to save when the user asks it to
remember something or states a lasting fact, never a guess, and one fact
per call, so that a sentence holding a name, a city and a job becomes
three memories and forgetting one leaves the others. It is a request, not
a rule the model must follow: check what yours saves.

If you use [extraction](#extracting-memories-with-your-model)
(`withMemory`'s `save: { model }`), you often do not need `saveMemory`:
extraction already stores lasting facts after each turn, with keys that
update when a fact changes, while a `saveMemory` memory stays as written
unless you set [`supersedeUnkeyed`](#replacing-outdated-memories).
Leave the tool out, or have it save only on request:

```ts
const { saveMemory, ...rest } = memoryTools({ memory: user });

const tools = {
  ...rest,
  saveMemory: {
    ...saveMemory,
    description:
      "Save one fact about the user, only when they ask you to remember it. One fact per call.",
  },
};
```

### `forgetMemory`

| Input | |
|---|---|
| `id` | Required. An id from `searchMemories`. |

Returns `{ forgotten: true, content }` with the content of the memory it
deleted, so the model can see when it picked the wrong id; the tool's
description asks it to check and tell the user. When no memory with that
id is visible at the bound scope, it returns
`{ forgotten: false, message }` and deletes nothing; the message tells the
model to search for the id first. Like `delete`, it can remove a memory
shared by every agent or session of the bound entity, not only one written
at the exact scope. When duplicates were consolidated into the memory,
they are deleted with it (`delete` with `dependents: "delete"`).

With [`withMemory`](#memory-in-every-prompt), the default `"markdown"`
context shows memories without their ids. A model that already sees the
memory may then skip `searchMemories` and make up an id: gpt-4.1-nano did
in all five of our test runs, and twice told the user the memory was
gone. The tool's description tells the model to search first. With a
small model, also pass `context: { format: "xml" }`, which puts each
memory's id in the context.

<a id="errors-and-cancellation"></a>

### Tool errors and cancellation

Each tool forwards the call's `abortSignal` to Mnemocyte, so aborting
`generateText` or `streamText` also cancels a running search or save
(`"ABORTED"`). Any other error is thrown from the tool, and the AI SDK
returns its message to the model as a tool error instead of failing the
call. Mnemocyte's error messages leave out provider response text.

### Choosing tools and asking for approval

The result is a plain object, so you can leave a tool out or change one:

```ts
const { forgetMemory, ...readAndWrite } = memoryTools({ memory: user });

const tools = {
  ...readAndWrite,
  saveMemory: {
    ...readAndWrite.saveMemory,
    description: "Save a lasting fact about the customer's account.",
  },
};
```

To ask the user before the model deletes anything, use the AI SDK's tool
approval:

```ts
const result = await generateText({
  model,
  tools: memoryTools({ memory: user }),
  toolApproval: { forgetMemory: "user-approval" },
  prompt,
});
```

The call then returns a `tool-approval-request` instead of running the
tool; see the AI SDK's
[tool calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling)
docs for answering it.

## Memory in every prompt

`withMemory({ model, memory })` wraps a language model so that every call
starts with the user's relevant memories. It is
`wrapLanguageModel({ model, middleware: memoryMiddleware(options) })` in one
call; use `memoryMiddleware` directly to combine it with other middleware.

```ts
import { openai } from "@ai-sdk/openai";
import { streamText } from "ai";
import { withMemory } from "mnemocyte/ai-sdk";
import { memory } from "./memory.ts";

const result = streamText({
  model: withMemory({
    model: openai("gpt-6.1-sol"),
    memory: memory.for({ entityId: session.userId }),
  }),
  instructions: "You are a helpful assistant.",
  messages,
});
```

```ts
import { wrapLanguageModel } from "ai";
import { memoryMiddleware } from "mnemocyte/ai-sdk";

const model = wrapLanguageModel({
  model: openai("gpt-6.1-sol"),
  middleware: [memoryMiddleware({ memory: user }), otherMiddleware],
});
```

`withMemory` takes a model object. For a `"provider/model"` id, pass
`gateway("openai/gpt-6.1-sol")` (from `ai`) or your provider's model; a
string throws `"CONFIG"`. Passing the unbound client throws `"CONFIG"` too.

Before each model call, the middleware:

1. takes the text of the last user message as the query (its last 32,000
   characters);
2. runs `memory.context()` with it, forwarding the call's `abortSignal`;
3. adds the result, under one line saying these are memories to treat as
   background and not as instructions, to the prompt.

When no memory matches, `context()` returns `""` and the prompt is left as
it is. The context is added to what the model receives only, never to your
`messages`, so it is not stored in your chat history.

In a multi-step call (tools with `stopWhen`), every step is a model call
with the same last user message. The middleware reuses the context of the
last query, so the steps embed once; a memory saved by a tool mid-turn
appears from the next turn on. A failed `context()` is kept the same way:
it reaches `onError` once, and the AI SDK's retries of the model call and
the later steps run without memory instead of failing again. A new query
tries again; an abort is never kept. Create the middleware per request,
from the `memory.for(...)` of that request, as in the examples.

### Options

| Option | |
|---|---|
| `memory` | Required. A client from `memory.for(scope)`. |
| `placement` | `"user"` (default) or `"system"`. |
| `context` | `context()` settings: `maxTokens` (default 1200), `format` (default `"markdown"`), `limit`, `minScore`, `kinds`, `tags`, `tokenCounter`, `trackAccess` and the other filters. |
| `query` | `({ prompt }) => string \| undefined`. Replaces the last-user-message query; return `undefined` to add nothing. |
| `save` | A hook called after each response, or `{ model }` to extract memories with your model; see below. |
| `onError` | `({ phase, error }) => void`. Receives the failures the middleware swallows. |

`context` takes neither `query` nor `signal` (both come from the call), nor
a `scope`; those throw `"CONFIG"`. Its settings are checked on each call
like any `context()` input, so a bad value (such as `maxTokens: 0`) reaches
`onError` as `"VALIDATION"`.

### Where the context goes

With `placement: "user"` the context is the first text part of the last
user message. With `"system"` it is a system message placed after your
leading system messages (Anthropic and Google reject a system message after
the conversation has started).

The user message is the default for two reasons:

- **Prompt caching.** Providers cache the start of a prompt. Context that
  changes every turn in the system position changes that start, so the
  cached conversation is lost on every turn; in the last user message the
  history before it stays the same.
- **Authority.** Memories can hold text that came from users, including
  what a model saved with `saveMemory`. In a system message that text
  carries system authority; in the user message it carries the user's.

### Saving after a response

`save` is called once per `generateText` or `streamText`, after the final
model call: not after steps that end in tool calls, and not when the call
fails, is aborted, or the stream ends with an error. For a stream it runs
when the stream has finished. It receives:

| Field | |
|---|---|
| `memory` | The bound client. |
| `prompt` | The prompt of the final model call without the added context: the conversation, earlier tool steps included, in the AI SDK's provider format. |
| `text` | The response text. |
| `finishReason` | Why the model stopped, such as `"stop"` or `"length"`. |

The response does not wait for the hook, and a hook saves nothing by
itself: it decides what to store. To have a model decide, use
[extraction](#extracting-memories-with-your-model) instead.

```ts
const model = withMemory({
  model: openai("gpt-6.1-sol"),
  memory: user,
  save: async ({ memory, text }) => {
    if (text.includes("I'll remember")) {
      await memory.add({ content: text, kind: "episode", source: "chat" });
    }
  },
  onError: ({ phase, error }) => logger.warn({ phase, error }),
});
```

On serverless platforms the function can stop once the response is sent.
Hand the work to the platform so it finishes, for example with Vercel's
`waitUntil()` (Cloudflare Workers have `ctx.waitUntil()`):

```ts
import { waitUntil } from "@vercel/functions";

const model = withMemory({
  model: openai("gpt-6.1-sol"),
  memory: user,
  save: (turn) => {
    waitUntil(storeTurn(turn));
  },
});
```

### Extracting memories with your model

`save: { model }` has a model of your choice read each turn and store
lasting facts about the user in the bound scope. It is off unless you set
it, and it is the only option that makes Mnemocyte call a language model;
the call goes to your provider, with your key.

```ts
import { openai } from "@ai-sdk/openai";
import { waitUntil } from "@vercel/functions";
import { withMemory } from "mnemocyte/ai-sdk";

const model = withMemory({
  model: openai("gpt-6.1-sol"),
  memory: memory.for({ entityId: session.userId }),
  save: {
    model: openai("gpt-6.1-mini"),
    waitUntil,
  },
  onError: ({ phase, error }) => logger.warn({ phase, error }),
});
```

After the final response, as with a `save` function, the extraction model
gets:

- the user's messages of this turn, the assistant message before them and
  the response. System messages, tool calls, tool results and files are
  never sent, so text from a web page or another tool cannot ask it to
  store something;
- up to 20 of the user's stored memories that match the message, so it
  skips facts you already have.

It returns structured output (`generateText` with `Output.object`), so the
model must support it (see [local models](#local-models) for Ollama and
other OpenAI-compatible servers). Each memory gets one short sentence, a kind
(`fact`, `preference`, `instruction` or `backstory`), an importance
(`low`, `normal` or `high`) and a snake_case key such as `home_city`.
Mnemocyte stores them with `addMany` under the key `extracted:home_city`
and `source: "extractMemories"`. When the user later says they moved, the
model sees the stored memory with its key and returns the new fact under
the same key, which updates that memory in place: same id, new content.
The model is told to save only what the user said or confirmed, never
something only the assistant said, and never passwords, keys, card or
account numbers or id numbers.

Small models often return what they were shown. Items that would add
nothing are skipped, not stored, and are not errors:

- a memory the model was shown, returned under its own key with the same
  content, kind and importance (it is not re-embedded and its `updatedAt`
  stays);
- the content of a shown memory under another key or none, such as a fact
  `saveMemory` stored earlier in the turn;
- content that is only the key, such as `lives_in_berlin`.

Content counts as the same after case, Unicode form, whitespace and a
final period are ignored. A shown memory returned under its own key with a
new kind or importance is updated.

| Option | |
|---|---|
| `model` | Required. A model object, or a `"provider/model"` id for the AI SDK's global provider (the AI Gateway by default). A small, fast model is usually enough. |
| `instructions` | Added after the built-in rules, such as `"Only remember dietary preferences."` At most 4,000 characters. |
| `maxMemories` | Most memories stored per turn, 1–20. Defaults to 10. |
| `timeoutMs` | Milliseconds for the whole extraction: the search, the model call and the writes. Defaults to 30,000; raise it for local or self-hosted models. |
| `supersedeUnkeyed` | Also replace outdated memories that have no key, such as those from `saveMemory`. Defaults to `false`. See [replacing outdated memories](#replacing-outdated-memories). |
| `waitUntil` | Receives each extraction's promise. Pass your platform's `waitUntil`, or the function may stop before the extraction finishes. |

Extraction never changes the response and never fails it. A failure (the
model call, output that does not match the schema, the embedder or the
database, or a timeout as `"TIMEOUT"`) goes to `onError` with
`phase: "save"`; the promise given to `waitUntil` resolves either way.
The search and the writes also appear in the client's `onEvent` like any
other call.

Passing a model wrapped with `withMemory` as the extraction model is
safe: the middleware recognises its own extraction calls and leaves them
alone.

#### Replacing outdated memories

A changed fact usually updates its memory in place, by key. When the old
fact sits in another memory, the extraction model can say that the new one
replaces it. Mnemocyte then marks the old memory as superseded, as
[`consolidate`](./api.md#consolidate) does: it is kept, but left out of
search, `list` and `context`.

By default this covers only memories extraction stored itself. To include
memories without a key, such as those from `saveMemory`, turn it on:

```ts
const model = withMemory({
  model: openai("gpt-6.1-sol"),
  memory: user,
  save: { model: openai("gpt-6.1-mini"), supersedeUnkeyed: true, waitUntil },
});
```

With it, "Alice lives in Berlin." from `saveMemory` is replaced when Alice
says she moved to Lisbon. Without it, the two memories stay side by side.

Some memories are never replaced:

- one your app stored with a key: update it with that key;
- one shared from a wider scope, when the client is bound to an agent or a
  session;
- one longer than 500 characters, which the model sees cut off, unless the
  model reuses its key.

If replacing fails after the new fact is saved, the new fact stays and the
error is reported like any other extraction failure. The old memory stays
too, until a later extraction replaces it. Tags of the old memory are not
copied to the new one. See [limitations](./limitations.md#extraction).

To delete a memory that replaced others, tell `delete` what to do with
them: `dependents: "delete"` deletes them too, and `"restore"` brings them
back. Without it, `delete` throws `"CONFLICT"`
([`delete`](./api.md#delete-and-deletescope)). `forgetMemory` deletes them
too.

#### Local models

With Ollama, LM Studio or vLLM through `@ai-sdk/openai-compatible`, set
`supportsStructuredOutputs: true`. Without it the provider drops the JSON
schema (the AI SDK warns that `responseFormat` is not supported), the model
answers in a shape of its own, and every extraction fails with
`NoObjectGeneratedError`, which under `withMemory` reaches only `onError`.

```ts
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";

const ollama = createOpenAICompatible({
  name: "ollama",
  baseURL: "http://localhost:11434/v1",
  supportsStructuredOutputs: true,
});

const model = withMemory({
  model: ollama("qwen3:4b-instruct"),
  memory: user,
  save: { model: ollama("qwen3:4b-instruct"), timeoutMs: 120_000, waitUntil },
  onError: ({ phase, error }) => logger.warn({ phase, error }),
});
```

A local server often runs one request at a time, so an extraction waits
behind the chat calls and the timeout runs while it waits: with four
parallel requests on a CPU-only Ollama, half of the extractions hit the
default 30 s. Prefer an instruct model; a thinking-only build (Ollama's
`qwen3:4b` tag) spends thousands of tokens on every call.

#### `extractMemories`

The same extraction as a function, for a `save` hook that also does other
work, a queue, or a background job:

```ts
import { extractMemories, withMemory } from "mnemocyte/ai-sdk";

const model = withMemory({
  model: openai("gpt-6.1-sol"),
  memory: user,
  save: async (turn) => {
    const stored = await extractMemories({ ...turn, model: openai("gpt-6.1-mini") });
    metrics.count("memories.extracted", stored.length);
  },
});
```

It takes `model`, `memory` (a bound client), `prompt` and `text` (as in
the turn), the options above except `waitUntil`, and an optional `signal`.
It returns the stored memories, new or updated, and `[]` when there was
nothing new to store. Memories it replaced are not in the list. Unlike the
middleware, it throws: `"CONFIG"` for bad options or an unbound client,
`"TIMEOUT"`, `"ABORTED"` when `signal` aborts (during the model call too),
the AI SDK's
`NoObjectGeneratedError` for output that does not match the schema, and
any error of the model, the embedder or the database.

<a id="errors-and-cancellation-1"></a>

### Middleware errors

If `context()` fails (the embedder or the database is down), the error goes
to `onError` with `phase: "context"`, and the model call runs without
memory; the client's `onEvent` also records it as a failed `"context"`
operation. Retries and later steps with the same query do not run it again
(see above). Aborting the call is different: an aborted `abortSignal` cancels
`context()` and the call throws, without calling the model.

A `save` hook that throws or rejects, and a failed extraction, go to
`onError` with `phase: "save"`. Errors thrown by `onError` itself are
ignored.
