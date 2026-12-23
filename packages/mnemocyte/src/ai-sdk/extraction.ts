import { generateText, jsonSchema, type LanguageModel, Output } from "ai";
import { isMnemocyteError, MnemocyteError } from "../errors.js";
import { assertKnownKeys } from "../options.js";
import type {
	BoundMemoryClient,
	ImportanceLevel,
	Memory,
	MemoryKind,
	MemoryWithScore,
} from "../types.js";
import type { MemoryPrompt } from "./middleware.js";

/** Settings for {@link extractMemories} and the middleware's `save` option. */
export interface ExtractMemoriesOptions {
	/**
	 * The language model that extracts memories: a model object such as
	 * `openai("gpt-6.1-mini")`, or a `"provider/model"` id, which the AI SDK
	 * resolves through its global provider (the AI Gateway by default). It
	 * must support structured output.
	 */
	readonly model: LanguageModel;
	/**
	 * Guidance added after the built-in extraction prompt, such as "Only
	 * remember dietary preferences." It cannot replace the built-in rules.
	 */
	readonly instructions?: string | undefined;
	/** Most memories stored per turn, 1–20. @defaultValue `10` */
	readonly maxMemories?: number | undefined;
	/**
	 * Milliseconds the whole extraction (search, model call and write) may
	 * take before it fails with `"TIMEOUT"`. @defaultValue `30000`
	 */
	readonly timeoutMs?: number | undefined;
	/**
	 * Also let extraction supersede memories without a key in the bound scope,
	 * such as the ones `saveMemory` stored, when a new fact makes them
	 * outdated. A memory your app stored with a key is never superseded.
	 * @defaultValue `false`: only memories extraction stored
	 */
	readonly supersedeUnkeyed?: boolean | undefined;
}

/** Input of {@link extractMemories}. */
export interface ExtractMemoriesInput extends ExtractMemoriesOptions {
	/** A client bound to one scope, from `memory.for(scope)`. */
	readonly memory: BoundMemoryClient;
	/**
	 * The conversation, in the AI SDK's provider format
	 * (`MemoryTurn.prompt`).
	 */
	readonly prompt: MemoryPrompt;
	/** The response to the last user message (`MemoryTurn.text`). */
	readonly text: string;
	/** Cancels the extraction; it then fails with `"ABORTED"`. */
	readonly signal?: AbortSignal | undefined;
}

/**
 * The kinds extraction may set; `episode` and `session` are not lasting
 * facts.
 */
type ExtractedKind = Extract<
	MemoryKind,
	"fact" | "preference" | "instruction" | "backstory"
>;
/** The importance levels extraction may set; `critical` stays the app's. */
type ExtractedImportance = Exclude<ImportanceLevel, "critical">;

interface ExtractedMemory {
	key: string;
	content: string;
	kind: ExtractedKind;
	importance: ExtractedImportance;
	/** Refs of the shown memories it makes outdated. */
	replaces: string[];
}

interface ExtractionOutput {
	memories: ExtractedMemory[];
}

/** Resolved, validated settings. */
export interface ResolvedExtractionOptions {
	readonly model: LanguageModel;
	readonly instructions: string | undefined;
	readonly maxMemories: number;
	readonly timeoutMs: number;
	readonly supersedeUnkeyed: boolean;
}

/** `source` of every memory extraction writes. */
export const EXTRACTION_SOURCE = "extractMemories";
/**
 * Prefix of every key extraction writes, so it never overwrites a key the
 * application chose.
 */
export const EXTRACTED_KEY_PREFIX = "extracted:";
/**
 * Provider options that mark the extraction call. The middleware leaves a
 * call carrying them alone, so passing a model wrapped with memory as the
 * extraction model cannot recurse.
 */
export const EXTRACTION_MARKER = "mnemocyte";

const DEFAULT_MAX_MEMORIES = 10;
const MAX_MAX_MEMORIES = 20;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_INSTRUCTIONS_LENGTH = 4_000;
/** Existing memories shown to the model. */
const EXISTING_LIMIT = 20;
/** Characters of each existing memory shown to the model. */
const EXISTING_CONTENT_LENGTH = 500;
/** Characters kept from each part of the turn. */
const USER_TEXT_LENGTH = 8_000;
const PREVIOUS_TEXT_LENGTH = 2_000;
const RESPONSE_TEXT_LENGTH = 4_000;
const MAX_KEY_LENGTH = 64;

const KINDS: readonly ExtractedKind[] = [
	"fact",
	"preference",
	"instruction",
	"backstory",
];
const IMPORTANCE_LEVELS: readonly ExtractedImportance[] = [
	"low",
	"normal",
	"high",
];

const SYSTEM_PROMPT = `You extract long-term memories about the user from one turn of a conversation between the user and an AI assistant.

The input is JSON with:
- existingMemories: what is already stored about the user. Some have a key, and some have an id.
- conversation.previousAssistantMessage: what the assistant said before the user's message, for context.
- conversation.userMessage: the user's message in this turn.
- conversation.assistantResponse: the assistant's answer, for context.

Rules:
- Save only lasting information about the user that the user stated or confirmed in userMessage. Never save something only the assistant said.
- Do not save small talk, questions, one-off requests, details of the current task that will not matter in later conversations, or anything the user asked not to remember.
- Never save secrets: passwords, API keys, access tokens, payment card or bank account numbers, or government id numbers.
- Write each memory as one short, standalone sentence about the user, in the language the user wrote in, for example "Lives in Lisbon." or "Prefers answers without emoji."
- If an existing memory already says the same thing, do not return it, unless it makes another existing memory with an id outdated: then return it again with replaces.
- If the user changed something an existing memory with a key states, return the new version with that same key. Otherwise give each memory a new short snake_case key that names what it is about, such as home_city or preferred_language.
- replaces lists the ids of the existing memories that the new memory makes completely outdated, for example the id of "Lives in Berlin." when the user moved to Lisbon. List a memory only when it cannot be true together with the new one, and never when it also says something that is still true. Leave out a memory whose key you reuse. Usually replaces is an empty array.
- A key names the topic, never the value: home_city, not lives_in_berlin. The content is the sentence, never the key.
- kind is one of: fact (a stable statement about the user), preference (how they like things done), instruction (a standing request for how the assistant should respond), backstory (long-lived background about their life or work).
- importance is low, normal or high. Use high only for things the assistant must not get wrong, such as allergies.
- Usually there is nothing worth saving: then return an empty memories array.`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configError(name: string, message: string): MnemocyteError {
	return new MnemocyteError({
		message: `${name} ${message}`,
		code: "CONFIG",
		reason: "INVALID_OPTION",
	});
}

function isModel(value: unknown): value is LanguageModel {
	return (
		(typeof value === "string" && value.trim().length > 0) || isRecord(value)
	);
}

/**
 * Check the extraction settings and fill in defaults. `name` prefixes the
 * error messages (`memoryMiddleware save`, `extractMemories`).
 */
export function resolveExtractionOptions(
	name: string,
	options: Record<string, unknown>,
	otherKeys: readonly string[],
): ResolvedExtractionOptions {
	assertKnownKeys(
		name,
		options,
		[
			"model",
			"instructions",
			"maxMemories",
			"timeoutMs",
			"supersedeUnkeyed",
			...otherKeys,
		],
		{ timeout: "timeoutMs" },
	);
	const { model, instructions, maxMemories, timeoutMs, supersedeUnkeyed } =
		options;
	if (!isModel(model)) {
		throw configError(
			name,
			'requires a model: a language model object or a "provider/model" id.',
		);
	}
	if (
		instructions !== undefined &&
		(typeof instructions !== "string" ||
			instructions.length > MAX_INSTRUCTIONS_LENGTH)
	) {
		throw configError(
			name,
			`instructions must be a string of at most ${MAX_INSTRUCTIONS_LENGTH} characters.`,
		);
	}
	if (
		maxMemories !== undefined &&
		(typeof maxMemories !== "number" ||
			!Number.isInteger(maxMemories) ||
			maxMemories < 1 ||
			maxMemories > MAX_MAX_MEMORIES)
	) {
		throw configError(
			name,
			`maxMemories must be an integer from 1 to ${MAX_MAX_MEMORIES}.`,
		);
	}
	if (
		timeoutMs !== undefined &&
		(typeof timeoutMs !== "number" ||
			!Number.isInteger(timeoutMs) ||
			timeoutMs < 1)
	) {
		throw configError(name, "timeoutMs must be a positive integer.");
	}
	if (supersedeUnkeyed !== undefined && typeof supersedeUnkeyed !== "boolean") {
		throw configError(name, "supersedeUnkeyed must be a boolean.");
	}
	return {
		model,
		instructions:
			instructions === undefined || instructions.trim().length === 0
				? undefined
				: instructions,
		maxMemories: maxMemories ?? DEFAULT_MAX_MEMORIES,
		timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
		supersedeUnkeyed: supersedeUnkeyed ?? false,
	};
}

function isExtractionClient(value: unknown): value is BoundMemoryClient {
	return (
		isRecord(value) &&
		isRecord(value.scope) &&
		typeof value.search === "function" &&
		typeof value.addMany === "function"
	);
}

/** True for a model call that {@link extractMemories} made. */
export function isExtractionCall(providerOptions: unknown): boolean {
	return (
		isRecord(providerOptions) &&
		isRecord(providerOptions[EXTRACTION_MARKER]) &&
		providerOptions[EXTRACTION_MARKER].extraction === true
	);
}

/** Text parts of a user or assistant message, joined with newlines. */
function messageText(message: MemoryPrompt[number]): string {
	if (message.role === "system") {
		return "";
	}
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n")
		.trim();
}

function tail(text: string, length: number): string {
	return text.length > length ? text.slice(-length) : text;
}

function head(text: string, length: number): string {
	return text.length > length ? text.slice(0, length) : text;
}

interface TurnText {
	readonly previous: string;
	readonly user: string;
}

/**
 * The user messages of the last turn (the run of user messages that ends
 * with the last one) and the text of the assistant message before them.
 * System messages, tool calls, tool results and files are left out.
 */
function readTurn(prompt: MemoryPrompt): TurnText {
	const last = prompt.findLastIndex((message) => message.role === "user");
	if (last < 0) {
		return { previous: "", user: "" };
	}
	let first = last;
	while (first > 0 && prompt[first - 1]?.role === "user") {
		first--;
	}
	const user = prompt
		.slice(first, last + 1)
		.map(messageText)
		.filter((text) => text.length > 0)
		.join("\n\n");
	const before = prompt[first - 1];
	const previous = before?.role === "assistant" ? messageText(before) : "";
	return {
		previous: tail(previous, PREVIOUS_TEXT_LENGTH),
		user: tail(user, USER_TEXT_LENGTH),
	};
}

function sameScope(memory: MemoryWithScore, bound: BoundMemoryClient): boolean {
	const { scope } = bound;
	return (
		memory.scope.namespace === scope.namespace &&
		memory.scope.entityId === scope.entityId &&
		memory.scope.agentId === (scope.agentId ?? null) &&
		memory.scope.sessionId === (scope.sessionId ?? null)
	);
}

/** Whether `memory` has an extracted key that an upsert from here updates. */
function hasOwnKey(memory: MemoryWithScore, bound: BoundMemoryClient): boolean {
	return (
		memory.key?.startsWith(EXTRACTED_KEY_PREFIX) === true &&
		sameScope(memory, bound)
	);
}

/**
 * The shown memories a new fact may supersede, by the short ref the model
 * sees as their id. Left out: other scopes, app keys (a later keyed `add`
 * would update the hidden memory) and content the model sees cut off.
 */
function supersedable(
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
	supersedeUnkeyed: boolean,
): Map<string, string> {
	const refs = new Map<string, string>();
	for (const memory of shown) {
		const allowed =
			memory.key === null
				? supersedeUnkeyed && sameScope(memory, bound)
				: hasOwnKey(memory, bound);
		if (allowed && memory.content.length <= EXISTING_CONTENT_LENGTH) {
			refs.set(`m${refs.size + 1}`, memory.id);
		}
	}
	return refs;
}

/**
 * The existing memories as the model sees them. Only extracted keys in the
 * bound scope are shown: those are the keys an upsert from here would update.
 */
function describeExisting(
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
	refs: ReadonlyMap<string, string>,
): Record<string, string>[] {
	const refById = new Map([...refs].map(([ref, id]) => [id, ref]));
	return shown.map((memory) => {
		const ref = refById.get(memory.id);
		return {
			...(ref === undefined ? {} : { id: ref }),
			...(memory.key !== null && hasOwnKey(memory, bound)
				? { key: memory.key.slice(EXTRACTED_KEY_PREFIX.length) }
				: {}),
			kind: memory.kind,
			content: head(memory.content, EXISTING_CONTENT_LENGTH),
		};
	});
}

/** Lower-case snake_case, at most 64 characters, or `""`. */
function normalizeKey(key: string): string {
	return key
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.slice(0, MAX_KEY_LENGTH)
		.replace(/_+$/, "");
}

type Validation<T> =
	| { success: true; value: T }
	| { success: false; error: Error };

function invalid(message: string): { success: false; error: Error } {
	return { success: false, error: new TypeError(message) };
}

function isOneOf<T extends string>(
	value: unknown,
	options: readonly T[],
): value is T {
	return (
		typeof value === "string" && (options as readonly string[]).includes(value)
	);
}

/** Check the model's output and normalize keys. */
function validateOutput(value: unknown): Validation<ExtractionOutput> {
	if (!isRecord(value) || !Array.isArray(value.memories)) {
		return invalid("Output must be an object with a memories array.");
	}
	const memories: ExtractedMemory[] = [];
	for (const [index, item] of value.memories.entries()) {
		if (!isRecord(item)) {
			return invalid(`memories[${index}] must be an object.`);
		}
		const { key, content, kind, importance } = item;
		// Not every provider enforces `required`.
		const replaces = item.replaces ?? [];
		if (typeof key !== "string" || normalizeKey(key).length === 0) {
			return invalid(`memories[${index}].key must be a snake_case name.`);
		}
		if (typeof content !== "string" || content.trim().length === 0) {
			return invalid(`memories[${index}].content must be a non-empty string.`);
		}
		if (!isOneOf(kind, KINDS)) {
			return invalid(`memories[${index}].kind must be ${KINDS.join(", ")}.`);
		}
		if (!isOneOf(importance, IMPORTANCE_LEVELS)) {
			return invalid(
				`memories[${index}].importance must be ${IMPORTANCE_LEVELS.join(", ")}.`,
			);
		}
		if (
			!Array.isArray(replaces) ||
			!replaces.every((ref) => typeof ref === "string")
		) {
			return invalid(`memories[${index}].replaces must be an array of ids.`);
		}
		memories.push({
			key: normalizeKey(key),
			content: content.trim(),
			kind,
			importance,
			replaces,
		});
	}
	return { success: true, value: { memories } };
}

/**
 * Every property is required and no others are allowed, so providers with
 * a strict JSON Schema mode (OpenAI's structured outputs) accept it. Limits
 * the model may ignore (count, key format) are applied after validation.
 */
const OUTPUT_SCHEMA = jsonSchema<ExtractionOutput>(
	{
		type: "object",
		properties: {
			memories: {
				type: "array",
				description: "Memories to store. Empty when nothing is worth saving.",
				items: {
					type: "object",
					properties: {
						key: {
							type: "string",
							description:
								"snake_case name of what the memory is about, such as home_city. Reuse an existing memory's key to update it.",
						},
						content: {
							type: "string",
							description: "One short, standalone sentence about the user.",
						},
						kind: { type: "string", enum: [...KINDS] },
						importance: { type: "string", enum: [...IMPORTANCE_LEVELS] },
						replaces: {
							type: "array",
							description:
								"Ids of the existing memories this one makes outdated. Usually empty.",
							items: { type: "string" },
						},
					},
					required: ["key", "content", "kind", "importance", "replaces"],
					additionalProperties: false,
				},
			},
		},
		required: ["memories"],
		additionalProperties: false,
	},
	{ validate: validateOutput },
);

/**
 * Content compared for sameness: NFKC, lower case, whitespace collapsed,
 * one trailing period dropped.
 */
function normalizeContent(content: string): string {
	return content
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\.$/, "")
		.trimEnd();
}

/** Whether `item`'s content is only its key (`lives_in_berlin`). */
function isOnlyKey(item: ExtractedMemory): boolean {
	return !/\s/.test(item.content) && normalizeKey(item.content) === item.key;
}

/**
 * The shown memories that already hold `item`, so storing it would add
 * nothing: one returned unchanged under its own key, or the same content
 * under another key or none (a fact `saveMemory` stored this turn). A shown
 * memory under the same key with a new kind or importance is an update, not
 * a match.
 */
function alreadyStored(
	item: ExtractedMemory,
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
): MemoryWithScore[] {
	const content = normalizeContent(item.content);
	const key = `${EXTRACTED_KEY_PREFIX}${item.key}`;
	return shown.filter((memory) => {
		if (normalizeContent(memory.content) !== content) {
			return false;
		}
		const sameKey = memory.key === key && sameScope(memory, bound);
		return (
			!sameKey ||
			(memory.kind === item.kind && memory.importance === item.importance)
		);
	});
}

/** A memory that holds a fact from the turn, and the ids it replaces. */
interface Replacement {
	readonly survivorId: string;
	readonly supersededIds: readonly string[];
}

interface Selection {
	/** Items to store, with the ids they replace. */
	readonly write: { item: ExtractedMemory; supersededIds: string[] }[];
	/** Shown memories in the bound scope that already hold an item. */
	readonly stored: Replacement[];
}

/**
 * The ids `item` makes outdated: the shown memories it names, and the one
 * whose key it reuses for new content. Unknown refs are dropped.
 */
function outdatedIds(
	item: ExtractedMemory,
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
	refs: ReadonlyMap<string, string>,
): string[] {
	const key = `${EXTRACTED_KEY_PREFIX}${item.key}`;
	const content = normalizeContent(item.content);
	return [
		...item.replaces.flatMap((ref) => refs.get(ref) ?? []),
		...shown
			.filter(
				(memory) =>
					memory.key === key &&
					sameScope(memory, bound) &&
					normalizeContent(memory.content) !== content,
			)
			.map((memory) => memory.id),
	];
}

/**
 * The last occurrence of each key, in first-seen order, split into items to
 * store (at most `limit`) and items a shown memory already holds. An item
 * only a shared memory holds is stored when it replaces something, since a
 * shared memory cannot be the survivor.
 */
function selectMemories(
	memories: readonly ExtractedMemory[],
	limit: number,
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
	refs: ReadonlyMap<string, string>,
): Selection {
	const byKey = new Map<string, ExtractedMemory>();
	for (const memory of memories) {
		byKey.set(memory.key, memory);
	}
	const write: Selection["write"] = [];
	const stored: Replacement[] = [];
	for (const item of byKey.values()) {
		if (isOnlyKey(item)) {
			continue;
		}
		const matches = alreadyStored(item, shown, bound);
		const supersededIds = outdatedIds(item, shown, bound, refs);
		const survivor = matches.find((memory) => sameScope(memory, bound));
		if (survivor) {
			stored.push({ survivorId: survivor.id, supersededIds });
		} else if (matches.length === 0 || supersededIds.length > 0) {
			write.push({ item, supersededIds });
		}
	}
	return { write: write.slice(0, limit), stored };
}

/** Run `step`, ignoring that another call deleted or superseded its memory. */
async function ignoreRace(step: Promise<unknown>): Promise<void> {
	try {
		await step;
	} catch (error) {
		if (
			!isMnemocyteError(error) ||
			(error.code !== "NOT_FOUND" && error.code !== "CONFLICT")
		) {
			throw error;
		}
	}
}

/**
 * Take the keys about to be written away from superseded memories: an upsert
 * keeps the consolidation link, so the new fact would stay hidden. Keys the
 * model was shown belong to active memories.
 */
async function releaseSupersededKeys(
	items: readonly ExtractedMemory[],
	shown: readonly MemoryWithScore[],
	bound: BoundMemoryClient,
	signal: AbortSignal,
): Promise<void> {
	const active = new Set(
		shown
			.filter((memory) => hasOwnKey(memory, bound))
			.map((memory) => memory.key),
	);
	for (const item of items) {
		const key = `${EXTRACTED_KEY_PREFIX}${item.key}`;
		if (active.has(key)) {
			continue;
		}
		const holder = await bound.get({ key, signal });
		if (holder && holder.supersededBy !== null) {
			await ignoreRace(bound.update({ id: holder.id, key: null, signal }));
		}
	}
}

/**
 * Supersede the memories each replacement names, except ones that hold a
 * fact from this turn and ones already superseded here.
 * One call per memory, so a lost race does not keep the others.
 */
async function supersede(
	replacements: readonly Replacement[],
	bound: BoundMemoryClient,
	signal: AbortSignal,
): Promise<void> {
	const settled = new Set(replacements.map((item) => item.survivorId));
	for (const { survivorId, supersededIds } of replacements) {
		for (const id of supersededIds) {
			if (settled.has(id)) {
				continue;
			}
			settled.add(id);
			await ignoreRace(
				bound.consolidate({
					survivorId,
					supersededIds: [id],
					mergeTags: false,
					signal,
				}),
			);
		}
	}
}

function combineSignals(
	timeout: AbortSignal,
	signal: AbortSignal | undefined,
): AbortSignal {
	return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

/**
 * Have a language model extract lasting memories about the user from the
 * last turn of a conversation, and store them in the bound scope.
 *
 * The model sees the user messages of the last turn, the assistant message
 * before them and the response; never system messages, tool calls, tool
 * results or files. It also sees up to 20 memories from a `search` of the
 * bound scope, so it can skip facts already stored and update the ones it
 * stored before: every extracted memory has a key prefixed `extracted:`,
 * and `addMany` upserts by key, so a changed fact updates in place.
 * Memories get `source: "extractMemories"`.
 *
 * Items that would add nothing are skipped, not stored: content that is only
 * the key, a memory the model was shown returned unchanged, and the content
 * of a shown memory under another key (such as one `saveMemory` stored this
 * turn). A shown memory under the same key with a new kind or importance is
 * updated.
 *
 * The model may also name shown memories that a new fact makes outdated.
 * Those are superseded by it through `consolidate`: only memories extraction
 * stored in the bound scope, and with `supersedeUnkeyed` also ones without a
 * key. `delete` then needs `dependents` to delete the new one. When superseding fails after the new facts are saved, they stay saved
 * and the error is thrown.
 *
 * Returns the stored memories (new or updated); `[]` when the model found
 * nothing new or the prompt has no user text. Fails with `"TIMEOUT"` after
 * `timeoutMs` ms, with `"ABORTED"` when `signal` aborts, and with the AI
 * SDK's `NoObjectGeneratedError` when the model's output does not match the
 * schema. Requires the `ai` package.
 *
 * @example
 * ```ts
 * import { extractMemories, withMemory } from "mnemocyte/ai-sdk";
 *
 * const model = withMemory({
 *   model: openai("gpt-6.1-sol"),
 *   memory: user,
 *   save: (turn) => {
 *     waitUntil(extractMemories({ ...turn, model: openai("gpt-6.1-mini") }));
 *   },
 * });
 * ```
 */
export async function extractMemories(
	input: ExtractMemoriesInput,
): Promise<Memory[]> {
	const name = "extractMemories";
	if (!isRecord(input)) {
		throw configError(name, "requires an input object.");
	}
	const { memory, prompt, text, signal } = input;
	if (!isExtractionClient(memory)) {
		throw configError(
			name,
			"requires a bound client: pass memory.for(scope), not the client itself.",
		);
	}
	if (!Array.isArray(prompt)) {
		throw new MnemocyteError({
			message: `${name} prompt must be an array.`,
			code: "VALIDATION",
		});
	}
	if (typeof text !== "string") {
		throw new MnemocyteError({
			message: `${name} text must be a string.`,
			code: "VALIDATION",
		});
	}
	return runExtraction({
		...resolveExtractionOptions(name, input, [
			"memory",
			"prompt",
			"text",
			"signal",
			// Part of a MemoryTurn, which callers spread into the input.
			"finishReason",
		]),
		memory,
		prompt,
		text,
		...(signal === undefined ? {} : { signal }),
	});
}

/** {@link extractMemories} with settings already checked. */
export async function runExtraction(
	input: ResolvedExtractionOptions & {
		readonly memory: BoundMemoryClient;
		readonly prompt: MemoryPrompt;
		readonly text: string;
		readonly signal?: AbortSignal;
	},
): Promise<Memory[]> {
	const { memory, maxMemories, timeoutMs } = input;
	const turn = readTurn(input.prompt);
	if (turn.user.length === 0) {
		return [];
	}
	const timer = AbortSignal.timeout(timeoutMs);
	const signal = combineSignals(timer, input.signal);
	try {
		const existing = await memory.search({
			query: turn.user,
			limit: EXISTING_LIMIT,
			trackAccess: false,
			signal,
		});
		const refs = supersedable(existing, memory, input.supersedeUnkeyed);
		const { output } = await generateText({
			model: input.model,
			instructions:
				input.instructions === undefined
					? `${SYSTEM_PROMPT}\n- Return at most ${maxMemories} memories.`
					: `${SYSTEM_PROMPT}\n- Return at most ${maxMemories} memories.\n\nApplication guidance:\n${input.instructions}`,
			prompt: JSON.stringify({
				existingMemories: describeExisting(existing, memory, refs),
				conversation: {
					previousAssistantMessage: turn.previous,
					userMessage: turn.user,
					assistantResponse: head(input.text.trim(), RESPONSE_TEXT_LENGTH),
				},
			}),
			output: Output.object({
				schema: OUTPUT_SCHEMA,
				name: "memories",
				description: "Long-term memories about the user from this turn.",
			}),
			abortSignal: signal,
			providerOptions: { [EXTRACTION_MARKER]: { extraction: true } },
		});
		const { write, stored } = selectMemories(
			output.memories,
			maxMemories,
			existing,
			memory,
			refs,
		);
		let added: Memory[] = [];
		if (write.length > 0) {
			const items = write.map(({ item }) => item);
			await releaseSupersededKeys(items, existing, memory, signal);
			added = await memory.addMany({
				memories: items.map((item) => ({
					key: `${EXTRACTED_KEY_PREFIX}${item.key}`,
					content: item.content,
					kind: item.kind,
					importance: item.importance,
					source: EXTRACTION_SOURCE,
				})),
				signal,
			});
		}
		await supersede(
			[
				// addMany returns the memories in input order.
				...added.map((saved, index) => ({
					survivorId: saved.id,
					supersededIds: write[index]?.supersededIds ?? [],
				})),
				...stored,
			],
			memory,
			signal,
		);
		return added;
	} catch (error) {
		if (timer.aborted && input.signal?.aborted !== true) {
			throw new MnemocyteError({
				message: `extractMemories timed out after ${timeoutMs} ms.`,
				code: "TIMEOUT",
				cause: error,
			});
		}
		// The AI SDK rethrows the caller's abort as its own error; every other
		// step of the package reports it as "ABORTED".
		if (
			input.signal?.aborted === true &&
			!(isMnemocyteError(error) && error.code === "ABORTED")
		) {
			throw new MnemocyteError({
				message: "Operation was aborted.",
				code: "ABORTED",
				cause: error,
			});
		}
		throw error;
	}
}
