import { MnemocyteError } from "../errors.js";
import { assertKnownKeys, unknownKeyMessage } from "../options.js";
import { resolveBoosts, resolveFusion } from "../retrieval/scorer.js";
import type {
	AddInput,
	AddManyInput,
	CancelReembedInput,
	ConsolidateInput,
	ContextInput,
	ContextWithMemoriesInput,
	DeleteInput,
	DeleteScopeInput,
	DependentsPolicy,
	Embedder,
	FindDuplicatesInput,
	FindDuplicatesPageInput,
	GetInput,
	ImportanceLevel,
	ListAuditLogInput,
	ListInput,
	MemoryConfig,
	MemoryKind,
	MemoryScope,
	MigrateInput,
	MnemocyteOperation,
	NewMemory,
	ProviderResilienceConfig,
	PruneAuditLogInput,
	PruneInput,
	ReembedInput,
	ReembedProgress,
	RetrievalConfig,
	ScopedReadOptions,
	SearchInput,
	SetTextSearchConfigInput,
	StatsInput,
	UpdateInput,
} from "../types.js";
import {
	DEFAULT_AUDIT_PRUNE_BATCH,
	DEFAULT_DEPENDENTS_POLICY,
	DEFAULT_DUPLICATE_BATCH_SIZE,
} from "./defaults.js";
import type { OwnedJsonObject } from "./json.js";
import {
	MAX_AUDIT_PRUNE_BATCH,
	MAX_CONTENT_LENGTH,
	MAX_DUPLICATE_BATCH_SIZE,
	MAX_DUPLICATE_NEIGHBORS,
	MAX_KEY_BYTES,
	MAX_LIMIT,
	MAX_SCOPE_FIELD_BYTES,
	MAX_TAG_LENGTH,
	MAX_TAGS,
	utf8Length,
} from "./limits.js";
import {
	assertPruneFilterHasSelector,
	type StoreAuditPruneInput,
	type StoreEntitySelector,
	type StoreScope,
	type StoreSelector,
	type StoreVisibility,
	type ValidatedPruneFilter,
} from "./store.js";

const MEMORY_KINDS = [
	"fact",
	"preference",
	"instruction",
	"backstory",
	"episode",
	"session",
] as const satisfies readonly MemoryKind[];

const IMPORTANCE_LEVELS = [
	"low",
	"normal",
	"high",
	"critical",
] as const satisfies readonly ImportanceLevel[];

/** A {@link NewMemory} snapshot whose metadata is an owned deep copy. */
export interface PreparedNewMemory extends Omit<NewMemory, "metadata"> {
	metadata: OwnedJsonObject;
}

function isMemoryKind(value: unknown): value is MemoryKind {
	return (
		typeof value === "string" &&
		(MEMORY_KINDS as readonly string[]).includes(value)
	);
}

function isImportanceLevel(value: unknown): value is ImportanceLevel {
	return (
		typeof value === "string" &&
		(IMPORTANCE_LEVELS as readonly string[]).includes(value)
	);
}

function assertMemoryKind(
	value: unknown,
	field: string,
): asserts value is MemoryKind {
	if (!isMemoryKind(value)) {
		throw new MnemocyteError({
			message: `${field} must be a known memory kind.`,
			code: "VALIDATION",
		});
	}
}

function assertImportanceLevel(
	value: unknown,
	field: string,
): asserts value is ImportanceLevel {
	if (!isImportanceLevel(value)) {
		throw new MnemocyteError({
			message: `${field} must be a known importance level.`,
			code: "VALIDATION",
		});
	}
}

function assertMemoryKindArray(
	value: unknown,
	field: string,
): asserts value is readonly MemoryKind[] {
	if (!Array.isArray(value)) {
		throw new MnemocyteError({
			message: `${field} must be an array.`,
			code: "VALIDATION",
		});
	}
	for (const item of value) {
		if (!isMemoryKind(item)) {
			throw new MnemocyteError({
				message: `${field} must contain only known memory kinds.`,
				code: "VALIDATION",
			});
		}
	}
}

/**
 * A `"VALIDATION"` error for a call input, or an `"INVALID_OPTION"` one when
 * the same check runs on configuration.
 */
function inputError(
	message: string,
	code: "CONFIG" | "VALIDATION",
): MnemocyteError {
	return code === "CONFIG"
		? new MnemocyteError({ message, code, reason: "INVALID_OPTION" })
		: new MnemocyteError({ message, code });
}

/** Every key of `T`, including those of each member of a union. */
type AllKeys<T> = T extends unknown ? keyof T : never;

/**
 * The keys a method input takes. The record type makes the compiler reject a
 * key the input type lacks and require each one it has, so the list follows
 * the type.
 */
function inputKeys<T>(keys: Record<AllKeys<T>, true>): readonly string[] {
	return Object.freeze(Object.keys(keys));
}

/**
 * Throw `"VALIDATION"` when `value` has a key that is not in `accepted`.
 *
 * TypeScript flags a misspelled key only in an object literal; from
 * JavaScript, or with an input built elsewhere, an ignored `kind` filter or
 * scope `sessionId` would make the call match more than asked, and a
 * `deleteScope` or `prune` delete more. A key set to `undefined` still
 * counts. `name` prefixes the message (`search`, `scope`, `memories[2]`);
 * `renamed` maps a key an earlier version took to its current name.
 */
export function assertKnownInputKeys(
	name: string,
	value: unknown,
	accepted: readonly string[],
	renamed: Readonly<Record<string, string>> = {},
): void {
	const message = unknownKeyMessage(name, value, accepted, renamed, "key");
	if (message !== undefined) {
		throw new MnemocyteError({ message, code: "VALIDATION" });
	}
}

const SCOPE_KEYS = inputKeys<MemoryScope>({
	namespace: true,
	entityId: true,
	agentId: true,
	sessionId: true,
});

const NEW_MEMORY_FIELDS = {
	content: true,
	key: true,
	kind: true,
	importance: true,
	tags: true,
	source: true,
	metadata: true,
	confidence: true,
	expiresAt: true,
} as const satisfies Record<keyof NewMemory, true>;

const NEW_MEMORY_KEYS = inputKeys<NewMemory>(NEW_MEMORY_FIELDS);

const READ_SCOPE_FIELDS = {
	scope: true,
	exactAgent: true,
	exactSession: true,
} as const;

const FILTER_FIELDS = {
	kinds: true,
	tags: true,
	includeSuperseded: true,
	includeExpired: true,
} as const;

/** The `createdAt` bounds of `search`, `list` and `context`. */
const CREATED_FIELDS = {
	createdBefore: true,
	createdAfter: true,
} as const;

/** The methods whose input {@link assertInputKeys} checks. */
export type CheckedInput =
	| Exclude<MnemocyteOperation, "trackAccess">
	| "migrate"
	| "setTextSearchConfig";

/** The keys each method input takes, by method name. */
const INPUT_KEYS: Readonly<Record<CheckedInput, readonly string[]>> = {
	add: inputKeys<AddInput>({ ...NEW_MEMORY_FIELDS, scope: true, signal: true }),
	addMany: inputKeys<AddManyInput>({
		scope: true,
		memories: true,
		signal: true,
	}),
	search: inputKeys<SearchInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		...CREATED_FIELDS,
		query: true,
		limit: true,
		minScore: true,
		explain: true,
		trackAccess: true,
		signal: true,
	}),
	get: inputKeys<GetInput>({
		...READ_SCOPE_FIELDS,
		id: true,
		key: true,
		signal: true,
	}),
	list: inputKeys<ListInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		...CREATED_FIELDS,
		limit: true,
		cursor: true,
		signal: true,
	}),
	update: inputKeys<UpdateInput>({
		...NEW_MEMORY_FIELDS,
		scope: true,
		id: true,
		signal: true,
	}),
	delete: inputKeys<DeleteInput>({
		scope: true,
		id: true,
		dependents: true,
		signal: true,
	}),
	deleteScope: inputKeys<DeleteScopeInput>({ scope: true, signal: true }),
	context: inputKeys<ContextInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		...CREATED_FIELDS,
		query: true,
		format: true,
		maxTokens: true,
		limit: true,
		minScore: true,
		trackAccess: true,
		tokenCounter: true,
		signal: true,
	}),
	contextWithMemories: inputKeys<ContextWithMemoriesInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		...CREATED_FIELDS,
		query: true,
		format: true,
		maxTokens: true,
		limit: true,
		minScore: true,
		trackAccess: true,
		tokenCounter: true,
		explain: true,
		signal: true,
	}),
	prune: inputKeys<PruneInput>({
		scope: true,
		allNamespaces: true,
		expired: true,
		superseded: true,
		createdBefore: true,
		notAccessedSince: true,
		kinds: true,
		tags: true,
		maxImportance: true,
		dryRun: true,
		signal: true,
	}),
	findDuplicates: inputKeys<FindDuplicatesInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		threshold: true,
		limit: true,
		neighbors: true,
		signal: true,
	}),
	findDuplicatesPage: inputKeys<FindDuplicatesPageInput>({
		...READ_SCOPE_FIELDS,
		...FILTER_FIELDS,
		threshold: true,
		neighbors: true,
		batchSize: true,
		cursor: true,
		signal: true,
	}),
	listAuditLog: inputKeys<ListAuditLogInput>({
		scope: true,
		allNamespaces: true,
		limit: true,
		cursor: true,
		before: true,
		after: true,
		memoryId: true,
		signal: true,
	}),
	pruneAuditLog: inputKeys<PruneAuditLogInput>({
		scope: true,
		allNamespaces: true,
		before: true,
		batchSize: true,
		dryRun: true,
		signal: true,
	}),
	stats: inputKeys<StatsInput>({
		scope: true,
		allNamespaces: true,
		signal: true,
	}),
	reembed: inputKeys<ReembedInput>({
		allNamespaces: true,
		batchSize: true,
		maxBatches: true,
		swap: true,
		dryRun: true,
		onProgress: true,
		signal: true,
	}),
	cancelReembed: inputKeys<CancelReembedInput>({
		allNamespaces: true,
		signal: true,
	}),
	consolidate: inputKeys<ConsolidateInput>({
		scope: true,
		survivorId: true,
		supersededIds: true,
		mergeTags: true,
		signal: true,
	}),
	migrate: inputKeys<MigrateInput>({
		memory: true,
		store: true,
		dimensions: true,
		createExtension: true,
		textSearchConfig: true,
		dryRun: true,
		signal: true,
	}),
	setTextSearchConfig: inputKeys<SetTextSearchConfigInput>({
		memory: true,
		store: true,
		textSearchConfig: true,
		dryRun: true,
		signal: true,
	}),
};

/** Keys `search` took before 1.0, by their current name. */
const RENAMED_SEARCH_FILTERS: Readonly<Record<string, string>> = {
	before: "createdBefore",
	after: "createdAfter",
};

/**
 * Throw `"VALIDATION"` when the input of `method` is not an object or has a
 * key the method does not take. `search` names the replacement of `before`
 * and `after`. It runs first, so a `null` input never reaches code that
 * reads its fields.
 */
export function assertInputKeys(method: CheckedInput, input: unknown): void {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		throw new MnemocyteError({
			message: `${method} input must be an object.`,
			code: "VALIDATION",
		});
	}
	assertKnownInputKeys(
		method,
		input,
		INPUT_KEYS[method],
		method === "search" ? RENAMED_SEARCH_FILTERS : {},
	);
}

/** Throw `"VALIDATION"` when a memory of `addMany` has an unknown key. */
export function assertNewMemoryKeys(value: unknown, field: string): void {
	assertKnownInputKeys(field, value, NEW_MEMORY_KEYS);
}

function assertValidDate(value: unknown, field: string): asserts value is Date {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
		throw new MnemocyteError({
			message: `${field} must be a valid Date.`,
			code: "VALIDATION",
		});
	}
}

export function assertNonEmptyString(
	value: unknown,
	field: string,
	code: "CONFIG" | "VALIDATION" = "VALIDATION",
): asserts value is string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw inputError(`${field} must be a non-empty string.`, code);
	}
}

export function assertOptionalSignal(signal: AbortSignal | undefined): void {
	if (
		signal !== undefined &&
		(typeof signal !== "object" ||
			signal === null ||
			typeof signal.aborted !== "boolean" ||
			typeof signal.addEventListener !== "function" ||
			typeof signal.removeEventListener !== "function")
	) {
		throw new MnemocyteError({
			message: "signal must be an AbortSignal.",
			code: "VALIDATION",
		});
	}
}

export function assertLimit(value: number): void {
	if (!Number.isInteger(value) || value < 1 || value > MAX_LIMIT) {
		throw new MnemocyteError({
			message: `limit must be an integer from 1 to ${MAX_LIMIT}.`,
			code: "VALIDATION",
		});
	}
}

/** A non-empty string of at most {@link MAX_CONTENT_LENGTH} characters. */
export function assertContent(
	value: unknown,
	field: string,
): asserts value is string {
	assertNonEmptyString(value, field);
	if (value.length > MAX_CONTENT_LENGTH) {
		throw new MnemocyteError({
			message: `${field} must be at most ${MAX_CONTENT_LENGTH} characters.`,
			code: "VALIDATION",
		});
	}
}

function assertMaxBytes(
	value: string,
	field: string,
	max: number,
	code: "CONFIG" | "VALIDATION" = "VALIDATION",
): void {
	// Each UTF-16 code unit takes at most 3 UTF-8 bytes, so short strings
	// skip the encoding.
	if (value.length * 3 > max && utf8Length(value) > max) {
		throw inputError(`${field} must be at most ${max} bytes in UTF-8.`, code);
	}
}

/** A non-empty key of at most {@link MAX_KEY_BYTES} UTF-8 bytes. */
export function assertKey(
	value: unknown,
	field = "key",
): asserts value is string {
	assertNonEmptyString(value, field);
	assertMaxBytes(value, field, MAX_KEY_BYTES);
}

/** A non-empty scope field of at most {@link MAX_SCOPE_FIELD_BYTES} bytes. */
function assertScopeField(
	value: unknown,
	field: string,
	code: "CONFIG" | "VALIDATION" = "VALIDATION",
): asserts value is string {
	assertNonEmptyString(value, field, code);
	assertMaxBytes(value, field, MAX_SCOPE_FIELD_BYTES, code);
}

/**
 * Check `createMemory({ namespace })`: absent, or a scope field. Throws
 * `"CONFIG"`, since it is configuration rather than a call input.
 */
export function validateDefaultNamespace(value: unknown): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	assertScopeField(value, "namespace", "CONFIG");
	return value;
}

export function assertMinScore(value: number): void {
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new MnemocyteError({
			message: "minScore must be a number between 0 and 1.",
			code: "VALIDATION",
		});
	}
}

export function assertEmbedder(embedder: Embedder): void {
	if (!embedder || typeof embedder.embed !== "function") {
		throw new MnemocyteError({
			message: "embedder with an embed function is required.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	assertNonEmptyString(embedder.model, "embedder.model", "CONFIG");
	if (!Number.isInteger(embedder.dimensions) || embedder.dimensions < 1) {
		throw new MnemocyteError({
			message: "embedder.dimensions must be a positive integer.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	if (
		embedder.maxBatch !== undefined &&
		(!Number.isInteger(embedder.maxBatch) || embedder.maxBatch < 1)
	) {
		throw new MnemocyteError({
			message: "embedder.maxBatch must be a positive integer.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
}

function assertPositiveFiniteConfigValue(value: number, field: string): void {
	if (!Number.isFinite(value) || value <= 0) {
		throw new MnemocyteError({
			message: `${field} must be a positive finite number.`,
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
}

function assertNonNegativeFiniteConfigValue(
	value: number,
	field: string,
): void {
	if (!Number.isFinite(value) || value < 0) {
		throw new MnemocyteError({
			message: `${field} must be a non-negative finite number.`,
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
}

/**
 * Reject a key `createMemory` does not take, in the config and in each
 * nested settings object. Free-form values (the embedder, the store) are
 * not looked into.
 */
export function assertKnownConfigKeys(config: MemoryConfig): void {
	assertKnownKeys("createMemory config", config, [
		"namespace",
		"store",
		"embedder",
		"defaults",
		"retrieval",
		"observability",
		"provider",
		"audit",
	]);
	assertKnownKeys("createMemory defaults", config.defaults ?? {}, [
		"limit",
		"minScore",
	]);
	assertKnownKeys("createMemory retrieval", config.retrieval ?? {}, [
		"fusion",
		"boosts",
		"recencyHalfLifeDays",
		"candidateMultiplier",
		"trackAccess",
	]);
	assertKnownKeys(
		"createMemory retrieval.fusion",
		config.retrieval?.fusion ?? {},
		["k", "vector", "lexical"],
	);
	assertKnownKeys(
		"createMemory retrieval.boosts",
		config.retrieval?.boosts ?? {},
		["recency", "importance"],
	);
	assertKnownKeys("createMemory observability", config.observability ?? {}, [
		"onEvent",
		"onError",
	]);
	assertKnownKeys("createMemory provider", config.provider ?? {}, [
		"timeoutMs",
		"retries",
		"baseDelayMs",
		"maxDelayMs",
		"maxRetryAfterMs",
		"shouldRetry",
	]);
	assertKnownKeys("createMemory audit", config.audit ?? {}, ["enabled"]);
}

export function validateRetrievalConfig(
	config: RetrievalConfig | undefined,
): void {
	if (config === undefined) {
		return;
	}

	const fusion = resolveFusion(config.fusion);
	for (const key of ["k", "vector", "lexical"] as const) {
		assertNonNegativeFiniteConfigValue(fusion[key], `retrieval.fusion.${key}`);
	}
	if (fusion.vector + fusion.lexical === 0) {
		throw new MnemocyteError({
			message:
				"retrieval.fusion.vector and retrieval.fusion.lexical must not both be zero.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	const boosts = resolveBoosts(config.boosts);
	for (const key of ["recency", "importance"] as const) {
		assertNonNegativeFiniteConfigValue(boosts[key], `retrieval.boosts.${key}`);
	}

	if (config.recencyHalfLifeDays !== undefined) {
		assertPositiveFiniteConfigValue(
			config.recencyHalfLifeDays,
			"retrieval.recencyHalfLifeDays",
		);
	}
	if (
		config.trackAccess !== undefined &&
		typeof config.trackAccess !== "boolean"
	) {
		throw new MnemocyteError({
			message: "retrieval.trackAccess must be a boolean.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	if (
		config.candidateMultiplier !== undefined &&
		(!Number.isInteger(config.candidateMultiplier) ||
			config.candidateMultiplier < 1)
	) {
		throw new MnemocyteError({
			message:
				"retrieval.candidateMultiplier must be an integer greater than or equal to 1.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
}

export function validateProviderResilienceConfig(
	config: ProviderResilienceConfig | undefined,
): void {
	if (config === undefined) {
		return;
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		throw new MnemocyteError({
			message: "provider must be an object.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}

	for (const [field, value] of [
		["provider.timeoutMs", config.timeoutMs],
		["provider.baseDelayMs", config.baseDelayMs],
		["provider.maxDelayMs", config.maxDelayMs],
		["provider.maxRetryAfterMs", config.maxRetryAfterMs],
	] as const) {
		if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
			throw new MnemocyteError({
				message: `${field} must be a non-negative finite number.`,
				code: "CONFIG",
				reason: "INVALID_OPTION",
			});
		}
	}
	if (
		config.retries !== undefined &&
		(!Number.isInteger(config.retries) || config.retries < 0)
	) {
		throw new MnemocyteError({
			message: "provider.retries must be a non-negative integer.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	if (
		config.shouldRetry !== undefined &&
		typeof config.shouldRetry !== "function"
	) {
		throw new MnemocyteError({
			message: "provider.shouldRetry must be a function.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
}

function assertObject(value: unknown, field: string): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new MnemocyteError({
			message: `${field} must be an object.`,
			code: "VALIDATION",
		});
	}
}

function optionalScopeField(value: unknown, field: string): string | null {
	if (value === undefined) {
		return null;
	}
	assertScopeField(value, field);
	return value;
}

/**
 * Validate a {@link MemoryScope} and return a detached copy, with `null` for
 * an omitted agent or session.
 */
export function validateScope(value: unknown, field = "scope"): StoreScope {
	assertObject(value, field);
	assertKnownInputKeys(field, value, SCOPE_KEYS);
	const scope = value as Record<string, unknown>;
	assertScopeField(scope.namespace, `${field}.namespace`);
	assertScopeField(scope.entityId, `${field}.entityId`);
	return {
		namespace: scope.namespace,
		entityId: scope.entityId,
		agentId: optionalScopeField(scope.agentId, `${field}.agentId`),
		sessionId: optionalScopeField(scope.sessionId, `${field}.sessionId`),
	};
}

function assertOptionalBoolean(value: unknown, field: string): void {
	if (value !== undefined && typeof value !== "boolean") {
		throw new MnemocyteError({
			message: `${field} must be a boolean.`,
			code: "VALIDATION",
		});
	}
}

/** What a read at `scope` sees; see {@link StoreVisibility}. */
export function validateVisibility(
	input: ScopedReadOptions & { scope: unknown },
): StoreVisibility {
	const scope = validateScope(input.scope);
	assertOptionalBoolean(input.exactAgent, "exactAgent");
	assertOptionalBoolean(input.exactSession, "exactSession");
	return {
		scope,
		exactAgent: input.exactAgent === true,
		exactSession: input.exactSession === true,
	};
}

/** Visibility for a write by id: shared rows included. */
export function writeVisibility(scope: StoreScope): StoreVisibility {
	return { scope, exactAgent: false, exactSession: false };
}

function selectorFromScope(
	value: unknown,
	field: string,
	requireEntity: boolean,
): StoreSelector {
	assertObject(value, field);
	assertKnownInputKeys(field, value, SCOPE_KEYS);
	const scope = value as Record<string, unknown>;
	assertScopeField(scope.namespace, `${field}.namespace`);
	if (requireEntity || scope.entityId !== undefined) {
		assertScopeField(scope.entityId, `${field}.entityId`);
	}
	const agentId = optionalScopeField(scope.agentId, `${field}.agentId`);
	const sessionId = optionalScopeField(scope.sessionId, `${field}.sessionId`);
	return {
		namespace: scope.namespace,
		...(scope.entityId === undefined
			? {}
			: { entityId: scope.entityId as string }),
		...(agentId === null ? {} : { agentId }),
		...(sessionId === null ? {} : { sessionId }),
	};
}

/** Validate a scope used as a selector for one entity (`deleteScope`). */
export function validateEntitySelector(value: unknown): StoreEntitySelector {
	// selectorFromScope checked namespace and entityId as non-empty strings.
	return selectorFromScope(value, "scope", true) as StoreEntitySelector;
}

/**
 * Validate `{ scope }` or `{ allNamespaces: true }`: exactly one of them.
 * `allNamespaces` selects every namespace (a null namespace).
 */
export function validateSelectorInput(input: {
	scope?: unknown;
	allNamespaces?: unknown;
}): StoreSelector {
	assertObject(input, "input");
	if (input.allNamespaces !== undefined && input.allNamespaces !== true) {
		throw new MnemocyteError({
			message: "allNamespaces must be true.",
			code: "VALIDATION",
		});
	}
	if (input.allNamespaces === true) {
		if (input.scope !== undefined) {
			throw new MnemocyteError({
				message: "Pass either scope or allNamespaces: true, not both.",
				code: "VALIDATION",
			});
		}
		return { namespace: null };
	}
	if (input.scope === undefined) {
		throw new MnemocyteError({
			message:
				"A scope (at least a namespace) or allNamespaces: true is required.",
			code: "VALIDATION",
		});
	}
	return selectorFromScope(input.scope, "scope", false);
}

function assertTags(value: unknown, field = "tags"): void {
	if (!Array.isArray(value)) {
		throw new MnemocyteError({
			message: `${field} must be an array.`,
			code: "VALIDATION",
		});
	}
	if (value.length > MAX_TAGS) {
		throw new MnemocyteError({
			message: `${field} must contain at most ${MAX_TAGS} tags.`,
			code: "VALIDATION",
		});
	}
	for (const tag of value as readonly unknown[]) {
		if (typeof tag !== "string") {
			throw new MnemocyteError({
				message: `${field} must contain only strings.`,
				code: "VALIDATION",
			});
		}
		if (tag.length > MAX_TAG_LENGTH) {
			throw new MnemocyteError({
				message: `${field} must contain tags of at most ${MAX_TAG_LENGTH} characters.`,
				code: "VALIDATION",
			});
		}
	}
}

function assertConfidence(value: unknown): void {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < 0 ||
		value > 1
	) {
		throw new MnemocyteError({
			message: "confidence must be a number between 0 and 1.",
			code: "VALIDATION",
		});
	}
}

export function validateNewMemory(input: PreparedNewMemory): void {
	assertContent(input.content, "content");
	if (input.key !== undefined) {
		assertKey(input.key);
	}
	if (input.kind !== undefined) {
		assertMemoryKind(input.kind, "kind");
	}
	if (input.importance !== undefined) {
		assertImportanceLevel(input.importance, "importance");
	}
	if (input.tags !== undefined) {
		assertTags(input.tags);
	}
	if (input.source !== undefined && typeof input.source !== "string") {
		throw new MnemocyteError({
			message: "source must be a string.",
			code: "VALIDATION",
		});
	}
	if (input.confidence !== undefined) {
		assertConfidence(input.confidence);
	}
	if (input.expiresAt !== undefined) {
		assertValidDate(input.expiresAt, "expiresAt");
	}
}

/**
 * Keys must be distinct in one batch: one statement cannot update a row
 * twice.
 */
export function assertDistinctKeys(memories: readonly NewMemory[]): void {
	const seen = new Set<string>();
	for (const memory of memories) {
		if (memory.key === undefined) {
			continue;
		}
		if (seen.has(memory.key)) {
			throw new MnemocyteError({
				message: "memories must not repeat a key within one addMany call.",
				code: "VALIDATION",
			});
		}
		seen.add(memory.key);
	}
}

/**
 * The strict `createdAt` bounds of `search` and `list`; `context` passes
 * them to `search`, which checks them with its other filters.
 */
function validateCreatedFilters(input: {
	createdBefore?: unknown;
	createdAfter?: unknown;
}): void {
	if (input.createdBefore !== undefined) {
		assertValidDate(input.createdBefore, "createdBefore");
	}
	if (input.createdAfter !== undefined) {
		assertValidDate(input.createdAfter, "createdAfter");
	}
}

/** Shared filter fields of search, list, context and duplicate scans. */
function validateMemoryFilterFields(input: {
	kinds?: unknown;
	tags?: unknown;
	includeSuperseded?: unknown;
	includeExpired?: unknown;
}): void {
	if (input.kinds !== undefined) {
		assertMemoryKindArray(input.kinds, "kinds");
	}
	if (input.tags !== undefined) {
		assertTags(input.tags);
	}
	assertOptionalBoolean(input.includeSuperseded, "includeSuperseded");
	assertOptionalBoolean(input.includeExpired, "includeExpired");
}

export function validateSearchInput(input: SearchInput): StoreVisibility {
	assertInputKeys("search", input);
	const visibility = validateVisibility(input);
	assertContent(input.query, "query");
	if (input.limit !== undefined) {
		assertLimit(input.limit);
	}
	if (input.minScore !== undefined) {
		assertMinScore(input.minScore);
	}
	validateMemoryFilterFields(input);
	validateCreatedFilters(input);
	assertOptionalBoolean(input.explain, "explain");
	assertOptionalTrackAccess(input.trackAccess);
	assertOptionalSignal(input.signal);
	return visibility;
}

export function validateListFilter(input: {
	limit?: number | undefined;
	kinds?: unknown;
	tags?: unknown;
	createdBefore?: unknown;
	createdAfter?: unknown;
	includeSuperseded?: unknown;
	includeExpired?: unknown;
	signal?: AbortSignal | undefined;
}): void {
	if (input.limit !== undefined) {
		assertLimit(input.limit);
	}
	validateMemoryFilterFields(input);
	validateCreatedFilters(input);
	assertOptionalSignal(input.signal);
}

/**
 * Check the fields `context` adds to its search; the search checks the rest.
 * `experimental.contextWithMemories` passes its own name for the key check,
 * since it also takes `explain`.
 */
export function validateContextInput(
	input: ContextInput,
	method: "context" | "contextWithMemories" = "context",
): void {
	assertInputKeys(method, input);
	assertOptionalTrackAccess(input.trackAccess);
	if (
		input.format !== undefined &&
		input.format !== "markdown" &&
		input.format !== "plain" &&
		input.format !== "xml"
	) {
		throw new MnemocyteError({
			message: 'format must be "markdown", "plain" or "xml".',
			code: "VALIDATION",
		});
	}
	if (
		input.maxTokens !== undefined &&
		(!Number.isInteger(input.maxTokens) || input.maxTokens < 1)
	) {
		throw new MnemocyteError({
			message: "maxTokens must be a positive integer when supplied.",
			code: "VALIDATION",
		});
	}
}

function assertOptionalTrackAccess(value: unknown): void {
	if (value !== undefined && typeof value !== "boolean") {
		throw new MnemocyteError({
			message: "trackAccess must be a boolean.",
			code: "VALIDATION",
		});
	}
}

export function contextInputToSearchInput(
	input: ContextWithMemoriesInput,
): SearchInput {
	return {
		scope: input.scope,
		query: input.query,
		...(input.exactAgent === undefined ? {} : { exactAgent: input.exactAgent }),
		...(input.exactSession === undefined
			? {}
			: { exactSession: input.exactSession }),
		...(input.limit === undefined ? {} : { limit: input.limit }),
		...(input.minScore === undefined ? {} : { minScore: input.minScore }),
		...(input.kinds === undefined ? {} : { kinds: input.kinds }),
		...(input.tags === undefined ? {} : { tags: input.tags }),
		...(input.createdBefore === undefined
			? {}
			: { createdBefore: input.createdBefore }),
		...(input.createdAfter === undefined
			? {}
			: { createdAfter: input.createdAfter }),
		...(input.includeSuperseded === undefined
			? {}
			: { includeSuperseded: input.includeSuperseded }),
		...(input.includeExpired === undefined
			? {}
			: { includeExpired: input.includeExpired }),
		...(input.trackAccess === undefined
			? {}
			: { trackAccess: input.trackAccess }),
		...(input.explain === undefined ? {} : { explain: input.explain }),
		...(input.signal === undefined ? {} : { signal: input.signal }),
	};
}

/** The fields of an `update` call, snapshotted. */
export interface PreparedUpdateFields {
	content?: string;
	key?: string | null;
	kind?: MemoryKind;
	importance?: ImportanceLevel;
	tags?: readonly string[];
	source?: string | null;
	metadata?: OwnedJsonObject;
	confidence?: number;
	expiresAt?: Date | null;
}

export function validateUpdateFields(input: PreparedUpdateFields): void {
	if (input.content !== undefined) {
		assertContent(input.content, "content");
	}
	if (input.key !== undefined && input.key !== null) {
		assertKey(input.key);
	}
	if (input.kind !== undefined) {
		assertMemoryKind(input.kind, "kind");
	}
	if (input.importance !== undefined) {
		assertImportanceLevel(input.importance, "importance");
	}
	if (input.tags !== undefined) {
		assertTags(input.tags);
	}
	if (
		input.source !== undefined &&
		input.source !== null &&
		typeof input.source !== "string"
	) {
		throw new MnemocyteError({
			message: "source must be a string or null.",
			code: "VALIDATION",
		});
	}
	if (input.confidence !== undefined) {
		assertConfidence(input.confidence);
	}
	if (input.expiresAt !== undefined && input.expiresAt !== null) {
		assertValidDate(input.expiresAt, "expiresAt");
	}
	if (Object.values(input).every((value) => value === undefined)) {
		throw new MnemocyteError({
			message: "update requires at least one field to change.",
			code: "VALIDATION",
		});
	}
}

/**
 * Validate and normalize a {@link PruneInput}. Throws a `"VALIDATION"`
 * {@link MnemocyteError} for malformed fields, a missing scope, or when
 * normalization leaves no selector besides the scope.
 */
export function validatePruneInput(input: PruneInput): ValidatedPruneFilter {
	assertInputKeys("prune", input);
	const selector = validateSelectorInput(input);
	for (const [field, value] of [
		["expired", input.expired],
		["superseded", input.superseded],
		["dryRun", input.dryRun],
	] as const) {
		assertOptionalBoolean(value, field);
	}
	for (const [field, value] of [
		["createdBefore", input.createdBefore],
		["notAccessedSince", input.notAccessedSince],
	] as const) {
		if (value !== undefined) {
			assertValidDate(value, field);
		}
	}
	let kinds: readonly MemoryKind[] | undefined;
	if (input.kinds !== undefined) {
		assertMemoryKindArray(input.kinds, "kinds");
		const normalized = new Set<MemoryKind>(input.kinds);
		if (normalized.size > 0) {
			kinds = [...normalized];
		}
	}
	let tags: readonly string[] | undefined;
	if (input.tags !== undefined) {
		if (!Array.isArray(input.tags)) {
			throw new MnemocyteError({
				message: "tags must be an array.",
				code: "VALIDATION",
			});
		}
		const normalized = new Set<string>();
		for (const value of input.tags as readonly unknown[]) {
			if (typeof value !== "string" || value.trim().length === 0) {
				throw new MnemocyteError({
					message: "tags must contain only non-empty strings.",
					code: "VALIDATION",
				});
			}
			normalized.add(value.trim());
		}
		if (normalized.size > 0) {
			tags = [...normalized];
		}
	}
	if (input.maxImportance !== undefined) {
		assertImportanceLevel(input.maxImportance, "maxImportance");
	}
	assertOptionalSignal(input.signal);
	const filter: ValidatedPruneFilter = {
		selector,
		...(input.expired === true ? { expired: true as const } : {}),
		...(input.superseded === true ? { superseded: true as const } : {}),
		...(input.createdBefore === undefined
			? {}
			: { createdBefore: new Date(input.createdBefore) }),
		...(input.notAccessedSince === undefined
			? {}
			: { notAccessedSince: new Date(input.notAccessedSince) }),
		...(kinds === undefined ? {} : { kinds }),
		...(tags === undefined ? {} : { tags }),
		...(input.maxImportance === undefined
			? {}
			: { maxImportance: input.maxImportance }),
		dryRun: input.dryRun === true,
	};
	assertPruneFilterHasSelector(filter);
	return filter;
}

/**
 * Validate a {@link PruneAuditLogInput}: a selector (or `allNamespaces`), a
 * valid `before`, and a `batchSize` from 1 to {@link MAX_AUDIT_PRUNE_BATCH}.
 */
export function validatePruneAuditLogInput(
	input: PruneAuditLogInput,
): StoreAuditPruneInput {
	assertInputKeys("pruneAuditLog", input);
	const selector = validateSelectorInput(input);
	if (input.before === undefined) {
		throw new MnemocyteError({
			message:
				"before is required: pruneAuditLog deletes events older than it.",
			code: "VALIDATION",
		});
	}
	assertValidDate(input.before, "before");
	const batchSize = input.batchSize ?? DEFAULT_AUDIT_PRUNE_BATCH;
	if (
		!Number.isInteger(batchSize) ||
		batchSize < 1 ||
		batchSize > MAX_AUDIT_PRUNE_BATCH
	) {
		throw new MnemocyteError({
			message: `batchSize must be an integer from 1 to ${MAX_AUDIT_PRUNE_BATCH}.`,
			code: "VALIDATION",
		});
	}
	assertOptionalBoolean(input.dryRun, "dryRun");
	assertOptionalSignal(input.signal);
	return {
		selector,
		before: new Date(input.before),
		batchSize,
		dryRun: input.dryRun === true,
	};
}

/** {@link ReembedInput}, validated. */
export interface ValidatedReembedInput {
	readonly batchSize: number;
	readonly maxBatches?: number;
	readonly swap: boolean;
	readonly dryRun: boolean;
	readonly onProgress?: (progress: ReembedProgress) => void;
}

/** Throw `"VALIDATION"` unless `allNamespaces` is `true`. */
function assertAllNamespaces(value: unknown, method: string): void {
	if (value !== true) {
		throw new MnemocyteError({
			message: `${method} needs allNamespaces: true: a switch changes every memory of the installation.`,
			code: "VALIDATION",
		});
	}
}

/**
 * Validate a {@link ReembedInput}: `allNamespaces: true`, a `batchSize`
 * from 1 to `maxBatchSize`, a positive integer `maxBatches`.
 */
export function validateReembedInput(
	input: ReembedInput,
	maxBatchSize: number,
	defaultBatchSize: number,
): ValidatedReembedInput {
	assertInputKeys("reembed", input);
	assertAllNamespaces(input.allNamespaces, "reembed");
	const batchSize = input.batchSize ?? defaultBatchSize;
	if (
		!Number.isInteger(batchSize) ||
		batchSize < 1 ||
		batchSize > maxBatchSize
	) {
		throw new MnemocyteError({
			message: `batchSize must be an integer from 1 to ${maxBatchSize}.`,
			code: "VALIDATION",
		});
	}
	if (
		input.maxBatches !== undefined &&
		(!Number.isInteger(input.maxBatches) || input.maxBatches < 1)
	) {
		throw new MnemocyteError({
			message: "maxBatches must be a positive integer.",
			code: "VALIDATION",
		});
	}
	assertOptionalBoolean(input.swap, "swap");
	assertOptionalBoolean(input.dryRun, "dryRun");
	if (
		input.onProgress !== undefined &&
		typeof input.onProgress !== "function"
	) {
		throw new MnemocyteError({
			message: "onProgress must be a function.",
			code: "VALIDATION",
		});
	}
	assertOptionalSignal(input.signal);
	return {
		batchSize,
		...(input.maxBatches === undefined ? {} : { maxBatches: input.maxBatches }),
		swap: input.swap !== false,
		dryRun: input.dryRun === true,
		...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
	};
}

/** Validate a {@link CancelReembedInput}. */
export function validateCancelReembedInput(input: CancelReembedInput): void {
	assertInputKeys("cancelReembed", input);
	assertAllNamespaces(input.allNamespaces, "cancelReembed");
	assertOptionalSignal(input.signal);
}

/** Validate a {@link FindDuplicatesInput} and return its visibility. */
export function validateFindDuplicatesInput(
	input: FindDuplicatesInput,
): StoreVisibility {
	assertInputKeys("findDuplicates", input);
	const visibility = validateDuplicateSearch(input);
	if (input.limit !== undefined) {
		assertLimit(input.limit);
	}
	return visibility;
}

/**
 * Validate a {@link FindDuplicatesPageInput} and return its visibility and
 * batch size. The cursor is decoded by the caller.
 */
export function validateFindDuplicatesPageInput(
	input: FindDuplicatesPageInput,
): { visibility: StoreVisibility; batchSize: number } {
	assertInputKeys("findDuplicatesPage", input);
	const visibility = validateDuplicateSearch(input);
	const batchSize = input.batchSize ?? DEFAULT_DUPLICATE_BATCH_SIZE;
	if (
		!Number.isInteger(batchSize) ||
		batchSize < 1 ||
		batchSize > MAX_DUPLICATE_BATCH_SIZE
	) {
		throw new MnemocyteError({
			message: `batchSize must be an integer from 1 to ${MAX_DUPLICATE_BATCH_SIZE}.`,
			code: "VALIDATION",
		});
	}
	return { visibility, batchSize };
}

/** The fields `findDuplicates` and `findDuplicatesPage` share. */
function validateDuplicateSearch(
	input: Omit<FindDuplicatesInput, "limit">,
): StoreVisibility {
	const visibility = validateVisibility(input);
	if (input.threshold !== undefined) {
		if (
			!Number.isFinite(input.threshold) ||
			input.threshold < 0 ||
			input.threshold > 1
		) {
			throw new MnemocyteError({
				message: "threshold must be a number between 0 and 1.",
				code: "VALIDATION",
			});
		}
	}
	if (
		input.neighbors !== undefined &&
		(!Number.isInteger(input.neighbors) ||
			input.neighbors < 1 ||
			input.neighbors > MAX_DUPLICATE_NEIGHBORS)
	) {
		throw new MnemocyteError({
			message: `neighbors must be an integer from 1 to ${MAX_DUPLICATE_NEIGHBORS}.`,
			code: "VALIDATION",
		});
	}
	validateMemoryFilterFields(input);
	assertOptionalSignal(input.signal);
	return visibility;
}

const DEPENDENTS_POLICIES: ReadonlySet<unknown> = new Set<DependentsPolicy>([
	"reject",
	"restore",
	"delete",
]);

/**
 * Validate a {@link DeleteInput} and return its scope and dependents
 * policy.
 */
export function validateDeleteInput(input: DeleteInput): {
	scope: StoreScope;
	dependents: DependentsPolicy;
} {
	assertInputKeys("delete", input);
	const scope = validateScope(input.scope);
	assertNonEmptyString(input.id, "id");
	if (
		input.dependents !== undefined &&
		!DEPENDENTS_POLICIES.has(input.dependents)
	) {
		throw new MnemocyteError({
			message: 'dependents must be "reject", "restore" or "delete".',
			code: "VALIDATION",
		});
	}
	assertOptionalSignal(input.signal);
	return {
		scope,
		dependents: input.dependents ?? DEFAULT_DEPENDENTS_POLICY,
	};
}

/**
 * Validate a {@link ConsolidateInput} (non-empty, distinct `supersededIds`
 * without the survivor) and return its scope.
 */
export function validateConsolidateInput(input: ConsolidateInput): StoreScope {
	assertInputKeys("consolidate", input);
	const scope = validateScope(input.scope);
	assertNonEmptyString(input.survivorId, "survivorId");
	if (!Array.isArray(input.supersededIds)) {
		throw new MnemocyteError({
			message: "supersededIds must be an array.",
			code: "VALIDATION",
		});
	}
	if (input.supersededIds.length === 0) {
		throw new MnemocyteError({
			message: "supersededIds must contain at least one memory id.",
			code: "VALIDATION",
		});
	}
	if (input.supersededIds.includes(input.survivorId)) {
		throw new MnemocyteError({
			message: "survivorId must not appear in supersededIds.",
			code: "VALIDATION",
		});
	}
	const seenIds = new Set<string>();
	for (const id of input.supersededIds) {
		assertNonEmptyString(id, "supersededIds[*]");
		if (seenIds.has(id)) {
			throw new MnemocyteError({
				message: "supersededIds must not contain duplicate memory ids.",
				code: "VALIDATION",
			});
		}
		seenIds.add(id);
	}
	assertOptionalBoolean(input.mergeTags, "mergeTags");
	assertOptionalSignal(input.signal);
	return scope;
}

/**
 * Validate a {@link ListAuditLogInput}: a selector (or `allNamespaces`), a
 * `limit`, valid `before` / `after` dates and a non-empty `memoryId`. The
 * cursor is decoded by the caller.
 */
export function validateListAuditLogInput(
	input: ListAuditLogInput,
): StoreSelector {
	assertInputKeys("listAuditLog", input);
	const selector = validateSelectorInput(input);
	if (input.limit !== undefined) {
		assertLimit(input.limit);
	}
	if (input.before !== undefined) {
		assertValidDate(input.before, "before");
	}
	if (input.after !== undefined) {
		assertValidDate(input.after, "after");
	}
	if (input.memoryId !== undefined) {
		assertNonEmptyString(input.memoryId, "memoryId");
	}
	assertOptionalSignal(input.signal);
	return selector;
}

// pgvector's HNSW index holds `halfvec` up to 4,000 dimensions, the largest
// column a migration can create.
const MAX_MIGRATE_DIMENSIONS = 4000;

/**
 * Validate a {@link MigrateInput} and throw a `"VALIDATION"`
 * {@link MnemocyteError} when malformed.
 */
export function validateMigrateInput(input: MigrateInput): void {
	if (typeof input !== "object" || input === null) {
		throw new MnemocyteError({
			message: "migrate requires an input object.",
			code: "VALIDATION",
		});
	}
	assertInputKeys("migrate", input);
	const hasMemory = input.memory !== undefined;
	const hasStore = input.store !== undefined;
	if (hasMemory === hasStore) {
		throw new MnemocyteError({
			message:
				"migrate takes either memory (a client from createMemory()) or store, not both and not neither.",
			code: "VALIDATION",
		});
	}
	assertOptionalBoolean(input.createExtension, "createExtension");
	assertOptionalBoolean(input.dryRun, "dryRun");
	if (input.dimensions !== undefined) {
		assertPositiveDimensions(input.dimensions, "dimensions");
	}
	if (input.textSearchConfig !== undefined) {
		assertTextSearchConfigName(input.textSearchConfig, "textSearchConfig");
	}
	assertOptionalSignal(input.signal);
}

/**
 * A Postgres name is at most 63 bytes, so a schema-qualified, quoted one
 * fits in 256; anything longer cannot resolve.
 */
const MAX_TEXT_SEARCH_CONFIG_BYTES = 256;

/**
 * Throw `"VALIDATION"` unless `value` can name a text search configuration:
 * a non-empty string of at most 256 UTF-8 bytes without a NUL character.
 * Whether it exists is the database's call.
 */
export function assertTextSearchConfigName(
	value: unknown,
	field: string,
): asserts value is string {
	assertNonEmptyString(value, field);
	assertMaxBytes(value, field, MAX_TEXT_SEARCH_CONFIG_BYTES);
	if (value.includes("\u0000")) {
		throw new MnemocyteError({
			message: `${field} must not contain a NUL character.`,
			code: "VALIDATION",
		});
	}
}

export function validateSetTextSearchConfigInput(
	input: SetTextSearchConfigInput,
): void {
	if (typeof input !== "object" || input === null) {
		throw new MnemocyteError({
			message: "setTextSearchConfig requires an input object.",
			code: "VALIDATION",
		});
	}
	assertInputKeys("setTextSearchConfig", input);
	if ((input.memory !== undefined) === (input.store !== undefined)) {
		throw new MnemocyteError({
			message:
				"setTextSearchConfig takes either memory (a client from createMemory()) or store, not both and not neither.",
			code: "VALIDATION",
		});
	}
	assertTextSearchConfigName(input.textSearchConfig, "textSearchConfig");
	assertOptionalBoolean(input.dryRun, "dryRun");
	assertOptionalSignal(input.signal);
}

/**
 * Throw `"VALIDATION"` unless `dimensions` fits a column a migration can
 * create. `field` names where the value came from. `maxDimensions` is the
 * store's (`capabilities.maxDimensions`); left out, it is Postgres's 4,000,
 * which the CLI's `--dimensions` and `sql` use. An infinite one (the
 * in-memory store, which has no column) keeps the Postgres limit.
 */
export function assertMigrateDimensions(
	dimensions: number,
	field: string,
	maxDimensions: number = MAX_MIGRATE_DIMENSIONS,
): void {
	const max = Number.isFinite(maxDimensions)
		? maxDimensions
		: MAX_MIGRATE_DIMENSIONS;
	if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > max) {
		throw new MnemocyteError({
			message:
				max === MAX_MIGRATE_DIMENSIONS
					? `${field} must be an integer from 1 to ${MAX_MIGRATE_DIMENSIONS}, the largest halfvec an HNSW index holds.`
					: `${field} must be an integer from 1 to ${max}, the largest vector this store holds.`,
			code: "VALIDATION",
		});
	}
}

/**
 * Throw `"VALIDATION"` unless `dimensions` is a positive integer; the
 * store's own limit is checked once the store is known.
 */
export function assertPositiveDimensions(
	dimensions: number,
	field: string,
): void {
	if (!Number.isInteger(dimensions) || dimensions < 1) {
		throw new MnemocyteError({
			message: `${field} must be a positive integer.`,
			code: "VALIDATION",
		});
	}
}
