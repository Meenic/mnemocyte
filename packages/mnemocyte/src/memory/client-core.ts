import { buildContext } from "../context/builder.js";
import { MnemocyteError } from "../errors.js";
import {
	type ObservationMetadata,
	observe,
	observePrepared,
	scopeObservation,
} from "../observability.js";
import { throwIfAborted } from "../resilience.js";
import {
	compareScoredMemories,
	createScoringConfig,
	DEFAULT_CANDIDATE_MULTIPLIER,
	type FusionCandidate,
	rankByScore,
	toScoredMemory,
} from "../retrieval/scorer.js";
import type {
	AddInput,
	AddManyInput,
	ConsolidateResult,
	ContextWithMemoriesInput,
	ContextWithMemoriesResult,
	DuplicatePage,
	DuplicatePair,
	EmbeddingPurpose,
	Memory,
	MemoryClient,
	MemoryConfig,
	MemoryWithScore,
	NewMemory,
	SearchInput,
	UpdateInput,
} from "../types.js";
import {
	decodeAuditCursor,
	decodeDuplicateCursor,
	decodeListCursor,
	encodeAuditCursor,
	encodeDuplicateCursor,
	encodeListCursor,
} from "./cursor.js";
import {
	DEFAULT_AUDIT_LOG_LIMIT,
	DEFAULT_DUPLICATE_LIMIT,
	DEFAULT_DUPLICATE_NEIGHBORS,
	DEFAULT_DUPLICATE_THRESHOLD,
	DEFAULT_IMPORTANCE,
	DEFAULT_KIND,
	DEFAULT_LIMIT,
	DEFAULT_LIST_LIMIT,
	DEFAULT_MIN_SCORE,
} from "./defaults.js";
import { embedMany, embedOne } from "./embeddings.js";
import { snapshotMetadata } from "./json.js";
import { MAX_ADD_MANY } from "./limits.js";
import {
	cloneMemory,
	createId,
	normalizeTags,
	type StoredMemory,
} from "./records.js";
import {
	DEFAULT_REEMBED_BATCH_SIZE,
	MAX_REEMBED_BATCH_SIZE,
	runCancelReembed,
	runReembed,
} from "./reembed.js";
import type {
	MemoryStore,
	StoreDeleteResult,
	StoreMemoryFilter,
	StoreMemoryPatch,
	StoreScope,
	StoreVisibility,
} from "./store.js";
import {
	assertDistinctKeys,
	assertInputKeys,
	assertKey,
	assertLimit,
	assertMinScore,
	assertNewMemoryKeys,
	assertNonEmptyString,
	assertOptionalSignal,
	contextInputToSearchInput,
	type PreparedNewMemory,
	type PreparedUpdateFields,
	validateCancelReembedInput,
	validateConsolidateInput,
	validateContextInput,
	validateDeleteInput,
	validateEntitySelector,
	validateFindDuplicatesInput,
	validateFindDuplicatesPageInput,
	validateListAuditLogInput,
	validateListFilter,
	validateNewMemory,
	validatePruneAuditLogInput,
	validatePruneInput,
	validateReembedInput,
	validateScope,
	validateSearchInput,
	validateSelectorInput,
	validateUpdateFields,
	validateVisibility,
	writeVisibility,
} from "./validation.js";

function providerOptions(
	config: MemoryConfig,
	purpose: EmbeddingPurpose,
	signal: AbortSignal | undefined,
) {
	return {
		purpose,
		...(signal === undefined ? {} : { signal }),
		...(config.provider === undefined ? {} : { resilience: config.provider }),
	};
}

/** `signal` for a store input, left out when unset (store inputs are exact). */
function storeOptions(signal: AbortSignal | undefined) {
	return signal === undefined ? {} : { signal };
}

/**
 * The result of a delete, checked against the target it was asked for:
 * store results are not trusted.
 */
function deleteResultFor<Target extends StoreDeleteResult["target"]>(
	result: StoreDeleteResult,
	target: Target,
): Extract<StoreDeleteResult, { target: Target }> {
	if (result.target !== target) {
		throw new MnemocyteError({
			message: "Memory delete returned a result for another target.",
			code: "DB",
		});
	}
	// Checked above; TypeScript does not narrow a union by a generic tag.
	return result as Extract<StoreDeleteResult, { target: Target }>;
}

/**
 * Observation fields read from an unvalidated input's `scope`, so a
 * malformed input still produces its start and error events.
 */
function scopeMetadata(input: unknown): ObservationMetadata {
	if (typeof input !== "object" || input === null || !("scope" in input)) {
		return {};
	}
	const scope: unknown = input.scope;
	if (typeof scope !== "object" || scope === null) {
		return {};
	}
	const { namespace, entityId, agentId, sessionId } = scope as {
		namespace?: unknown;
		entityId?: unknown;
		agentId?: unknown;
		sessionId?: unknown;
	};
	return {
		...(typeof namespace === "string" ? { namespace } : {}),
		...(typeof entityId === "string" ? { entityId } : {}),
		...(typeof agentId === "string" ? { agentId } : {}),
		...(typeof sessionId === "string" ? { sessionId } : {}),
	};
}

function snapshotNewMemory(input: NewMemory): PreparedNewMemory {
	if (typeof input !== "object" || input === null) {
		throw new MnemocyteError({
			message: "Each memory must be an object.",
			code: "VALIDATION",
		});
	}
	return {
		content: input.content,
		...(input.key === undefined ? {} : { key: input.key }),
		...(input.kind === undefined ? {} : { kind: input.kind }),
		...(input.importance === undefined ? {} : { importance: input.importance }),
		...(input.tags === undefined
			? {}
			: { tags: Array.isArray(input.tags) ? [...input.tags] : input.tags }),
		...(input.source === undefined ? {} : { source: input.source }),
		metadata: snapshotMetadata(input.metadata ?? {}),
		...(input.confidence === undefined ? {} : { confidence: input.confidence }),
		...(input.expiresAt === undefined
			? {}
			: {
					expiresAt:
						input.expiresAt instanceof Date
							? new Date(input.expiresAt)
							: input.expiresAt,
				}),
	};
}

function snapshotUpdateFields(input: UpdateInput): PreparedUpdateFields {
	const fields: PreparedUpdateFields = {};
	if (input.content !== undefined) {
		fields.content = input.content;
	}
	if (input.key !== undefined) {
		fields.key = input.key;
	}
	if (input.kind !== undefined) {
		fields.kind = input.kind;
	}
	if (input.importance !== undefined) {
		fields.importance = input.importance;
	}
	if (input.tags !== undefined) {
		fields.tags = Array.isArray(input.tags) ? [...input.tags] : input.tags;
	}
	if (input.source !== undefined) {
		fields.source = input.source;
	}
	if (input.metadata !== undefined) {
		fields.metadata = snapshotMetadata(input.metadata);
	}
	if (input.confidence !== undefined) {
		fields.confidence = input.confidence;
	}
	if (input.expiresAt !== undefined) {
		fields.expiresAt =
			input.expiresAt instanceof Date
				? new Date(input.expiresAt)
				: input.expiresAt;
	}
	return fields;
}

function createStoredMemory(
	config: MemoryConfig,
	scope: StoreScope,
	input: PreparedNewMemory,
	embedding: number[],
	now: Date,
): StoredMemory {
	return {
		id: createId(),
		scope: { ...scope },
		key: input.key ?? null,
		content: input.content,
		kind: input.kind ?? DEFAULT_KIND,
		importance: input.importance ?? DEFAULT_IMPORTANCE,
		tags: normalizeTags(input.tags),
		source: input.source ?? null,
		metadata: input.metadata,
		confidence: input.confidence ?? 1,
		embeddingModel: config.embedder.model,
		embeddingDimensions: config.embedder.dimensions,
		supersededBy: null,
		supersededAt: null,
		expiresAt: input.expiresAt ?? null,
		lastAccessedAt: null,
		accessCount: 0,
		createdAt: now,
		updatedAt: now,
		embedding,
	};
}

interface InsertOutcome {
	memory: Memory;
	/** `false` when a keyed row updated an existing memory. */
	created: boolean;
}

/**
 * Match store results to prepared rows. Store order is untrusted: an inserted
 * row comes back with its prepared id, a keyed row that updated an existing
 * memory with that memory's id and the prepared key.
 */
function matchInsertResults(
	prepared: readonly StoredMemory[],
	returned: readonly Memory[],
): InsertOutcome[] {
	const byId = new Map<string, Memory>();
	const byKey = new Map<string, Memory>();
	for (const memory of returned) {
		if (byId.has(memory.id)) {
			throw new MnemocyteError({
				message: "Memory insert returned a duplicate ID.",
				code: "DB",
			});
		}
		byId.set(memory.id, memory);
		if (memory.key !== null) {
			byKey.set(memory.key, memory);
		}
	}
	const used = new Set<string>();
	const outcomes = prepared.map((row) => {
		const inserted = byId.get(row.id);
		const memory =
			inserted ?? (row.key === null ? undefined : byKey.get(row.key));
		if (!memory || used.has(memory.id)) {
			throw new MnemocyteError({
				message: "Memory insert did not return every requested row.",
				code: "DB",
			});
		}
		used.add(memory.id);
		return { memory, created: inserted !== undefined };
	});
	if (used.size !== returned.length) {
		throw new MnemocyteError({
			message: "Memory insert returned an unknown ID.",
			code: "DB",
		});
	}
	return outcomes;
}

function toDuplicatePair(pair: {
	a: Memory;
	b: Memory;
	similarity: number;
}): DuplicatePair {
	return {
		a: cloneMemory(pair.a),
		b: cloneMemory(pair.b),
		similarity: Math.max(0, Math.min(1, pair.similarity)),
	};
}

function memoryFilter(
	visibility: StoreVisibility,
	input: {
		kinds?: StoreMemoryFilter["kinds"] | undefined;
		tags?: StoreMemoryFilter["tags"] | undefined;
		createdBefore?: Date | undefined;
		createdAfter?: Date | undefined;
		includeSuperseded?: boolean | undefined;
		includeExpired?: boolean | undefined;
	},
): StoreMemoryFilter {
	return {
		visibility,
		...(input.kinds === undefined ? {} : { kinds: [...input.kinds] }),
		...(input.tags === undefined ? {} : { tags: [...input.tags] }),
		...(input.createdBefore === undefined
			? {}
			: { createdBefore: new Date(input.createdBefore) }),
		...(input.createdAfter === undefined
			? {}
			: { createdAfter: new Date(input.createdAfter) }),
		...(input.includeSuperseded === undefined
			? {}
			: { includeSuperseded: input.includeSuperseded }),
		...(input.includeExpired === undefined
			? {}
			: { includeExpired: input.includeExpired }),
	};
}

/**
 * The client methods that take a full scope. `createMemory` adds the
 * default namespace and `for()` on top (`memory/scope-binding.ts`).
 */
export type CoreMemoryClient = Omit<MemoryClient, "for">;

export function createMemoryClient(
	config: MemoryConfig,
	store: MemoryStore,
): CoreMemoryClient {
	async function ensureEmbeddingCompatibility(): Promise<void> {
		await store.ensureEmbeddingCompatibility({ embedder: config.embedder });
	}

	// Audit events are written by the store in the same statement or
	// transaction as the write they record, so a failed audit write fails the
	// call and leaves nothing written.
	const audit = config.audit?.enabled === true;

	/**
	 * Starts the access write for a search's results without waiting for it.
	 * The store call begins before search resolves, so the driver already has
	 * the statement; failures go to `onEvent` as `"trackAccess"` errors.
	 */
	function trackAccess(
		visibility: StoreVisibility,
		memoryIds: readonly string[],
	): void {
		if (memoryIds.length === 0) {
			return;
		}
		// Settled into a value at once, so a failure that lands before the
		// observed action awaits it is never an unhandled rejection.
		const outcome = store.markAccessed({ visibility, ids: memoryIds }).then(
			() => ({ ok: true as const }),
			(error: unknown) => ({ ok: false as const, error }),
		);
		observe(
			config,
			store.backend,
			"trackAccess",
			{ ...scopeObservation(visibility.scope), count: memoryIds.length },
			async () => {
				const result = await outcome;
				if (!result.ok) {
					throw result.error;
				}
			},
		).catch(() => {
			// Reported through onEvent; access tracking never fails a search.
		});
	}

	/** The visible memory with this id, or `null`. */
	async function getOne(
		visibility: StoreVisibility,
		id: string,
		signal: AbortSignal | undefined,
	): Promise<Memory | null> {
		const [memory] = await store.get({
			visibility,
			ids: [id],
			...storeOptions(signal),
		});
		return memory ?? null;
	}

	function add(input: AddInput): Promise<Memory> {
		return observePrepared(
			config,
			store.backend,
			"add",
			scopeMetadata(input),
			() => {
				assertInputKeys("add", input);
				return {
					scope: validateScope(input.scope),
					memory: snapshotNewMemory(input),
					signal: input.signal,
				};
			},
			async ({ scope, memory, signal }) => {
				validateNewMemory(memory);
				assertOptionalSignal(signal);
				await ensureEmbeddingCompatibility();
				const embedding = await embedOne(
					config.embedder,
					memory.content,
					providerOptions(config, "document", signal),
				);
				const stored = [
					createStoredMemory(config, scope, memory, embedding, new Date()),
				];
				const [outcome] = matchInsertResults(
					stored,
					await store.insert({ memories: stored, audit }),
				);
				if (!outcome) {
					throw new MnemocyteError({
						message: "Memory insert did not return the inserted row.",
						code: "DB",
					});
				}
				return outcome.memory;
			},
			(memory) => ({ memoryId: memory.id, count: 1 }),
		);
	}

	function addMany(input: AddManyInput): Promise<Memory[]> {
		const count = Array.isArray(input?.memories)
			? input.memories.length
			: undefined;
		return observePrepared(
			config,
			store.backend,
			"addMany",
			{ ...scopeMetadata(input), ...(count === undefined ? {} : { count }) },
			() => {
				assertInputKeys("addMany", input);
				const scope = validateScope(input.scope);
				if (!Array.isArray(input.memories)) {
					throw new MnemocyteError({
						message: "memories must be an array.",
						code: "VALIDATION",
					});
				}
				if (input.memories.length > MAX_ADD_MANY) {
					throw new MnemocyteError({
						message: `memories must contain at most ${MAX_ADD_MANY} items; split larger batches into several addMany calls.`,
						code: "VALIDATION",
					});
				}
				input.memories.forEach((memory: unknown, index) => {
					assertNewMemoryKeys(memory, `memories[${index}]`);
				});
				return {
					scope,
					memories: input.memories.map(snapshotNewMemory),
					signal: input.signal,
				};
			},
			async ({ scope, memories, signal }) => {
				assertOptionalSignal(signal);
				if (memories.length === 0) {
					return [];
				}
				for (const memory of memories) {
					validateNewMemory(memory);
				}
				assertDistinctKeys(memories);
				await ensureEmbeddingCompatibility();
				const embeddings = await embedMany(
					config.embedder,
					memories.map((memory) => memory.content),
					providerOptions(config, "document", signal),
				);
				const now = new Date();
				const stored = memories.map((memory, index) =>
					createStoredMemory(
						config,
						scope,
						memory,
						embeddings[index] as number[],
						now,
					),
				);
				// Every chunk was embedded above, outside any transaction; the
				// store writes all rows and their audit events in one
				// transaction, so a failure writes none of them.
				const outcomes = matchInsertResults(
					stored,
					await store.insert({
						memories: stored,
						audit,
						...storeOptions(signal),
					}),
				);
				return outcomes.map((outcome) => outcome.memory);
			},
			(result) => ({ count: result.length }),
		);
	}

	function search(input: SearchInput): Promise<MemoryWithScore[]> {
		return runSearch(input);
	}

	/**
	 * Search with `deferAccess`: when tracking is on, the access write is not
	 * started here; the search's visibility goes to `deferAccess`, and the
	 * caller marks only the results it used (see {@link buildTrackedContext}).
	 */
	function runSearch(
		input: SearchInput,
		deferAccess?: (visibility: StoreVisibility) => void,
	): Promise<MemoryWithScore[]> {
		return observe(
			config,
			store.backend,
			"search",
			scopeMetadata(input),
			async () => {
				const visibility = validateSearchInput(input);
				const limit = input.limit ?? config.defaults?.limit ?? DEFAULT_LIMIT;
				const minScore =
					input.minScore ?? config.defaults?.minScore ?? DEFAULT_MIN_SCORE;
				assertLimit(limit);
				assertMinScore(minScore);
				await ensureEmbeddingCompatibility();
				const queryEmbedding = await embedOne(
					config.embedder,
					input.query,
					providerOptions(config, "query", input.signal),
				);
				const candidateMultiplier =
					config.retrieval?.candidateMultiplier ?? DEFAULT_CANDIDATE_MULTIPLIER;
				const candidateLimit = Math.max(limit, limit * candidateMultiplier);
				const scoringConfig = createScoringConfig(config.retrieval);
				const filter = memoryFilter(visibility, input);
				// A list with weight 0 cannot change the fused score, so its
				// search is skipped instead of adding unranked candidates, and so
				// is the lexical list of a backend without keyword search.
				const searchVector = scoringConfig.fusion.vector > 0;
				const searchLexical =
					scoringConfig.fusion.lexical > 0 &&
					store.capabilities.lexicalSearch !== "none";
				const candidates =
					searchVector || searchLexical
						? await store.searchCandidates({
								...filter,
								...(searchVector
									? {
											vector: {
												embedding: queryEmbedding,
												limit: candidateLimit,
												minScore: 0,
											},
										}
									: {}),
								...(searchLexical
									? { lexical: { query: input.query, limit: candidateLimit } }
									: {}),
							})
						: { vector: [], lexical: [] };
				const vectorCandidates = searchVector ? candidates.vector : [];
				const lexicalCandidates = searchLexical ? candidates.lexical : [];
				const merged = new Map<string, FusionCandidate>();
				const vectorRanks = rankByScore(
					vectorCandidates.map((candidate) => candidate.vectorScore),
				);
				vectorCandidates.forEach((candidate, index) => {
					merged.set(candidate.memory.id, {
						memory: candidate.memory,
						vectorRank: vectorRanks[index] ?? null,
						lexicalRank: null,
						vectorScore: candidate.vectorScore,
						lexicalScore: null,
					});
				});
				const lexicalRanks = rankByScore(
					lexicalCandidates.map((candidate) => candidate.lexicalScore),
				);
				lexicalCandidates.forEach((candidate, index) => {
					const lexicalRank = lexicalRanks[index] ?? null;
					const existing = merged.get(candidate.memory.id);
					if (existing) {
						existing.lexicalRank = lexicalRank;
						existing.lexicalScore = candidate.lexicalScore;
						return;
					}
					merged.set(candidate.memory.id, {
						memory: candidate.memory,
						vectorRank: null,
						lexicalRank,
						vectorScore: null,
						lexicalScore: candidate.lexicalScore,
					});
				});
				const now = Date.now();
				const scored: MemoryWithScore[] = Array.from(merged.values())
					.map((candidate) =>
						toScoredMemory(candidate, input, scoringConfig, now),
					)
					.filter((memory) => memory.score >= minScore)
					.sort(compareScoredMemories)
					.slice(0, limit);
				if (input.trackAccess ?? config.retrieval?.trackAccess ?? false) {
					if (deferAccess) {
						deferAccess(visibility);
					} else {
						trackAccess(
							visibility,
							scored.map((memory) => memory.id),
						);
					}
				}
				return scored;
			},
			(result) => ({ count: result.length }),
		);
	}

	/**
	 * Build a context and, with tracking on, mark only the memories that made
	 * it into the text, not the ones the token budget left out. The write
	 * starts before the call resolves, as a tracked search's does.
	 */
	async function buildTrackedContext(
		input: ContextWithMemoriesInput,
	): Promise<ContextWithMemoriesResult> {
		let accessVisibility: StoreVisibility | undefined;
		const built = await buildContext({
			input,
			search: () =>
				runSearch(contextInputToSearchInput(input), (visibility) => {
					accessVisibility = visibility;
				}),
		});
		if (accessVisibility) {
			trackAccess(
				accessVisibility,
				built.memories.map((memory) => memory.id),
			);
		}
		return built;
	}

	const client: Omit<CoreMemoryClient, "experimental"> = {
		add,
		addMany,
		search,
		get(input) {
			return observe(
				config,
				store.backend,
				"get",
				scopeMetadata(input),
				async () => {
					assertInputKeys("get", input);
					const visibility = validateVisibility(input);
					assertOptionalSignal(input.signal);
					throwIfAborted(input.signal);
					const hasId = input.id !== undefined;
					const hasKey = input.key !== undefined;
					if (hasId === hasKey) {
						throw new MnemocyteError({
							message: "get requires exactly one of id or key.",
							code: "VALIDATION",
						});
					}
					if (hasId) {
						assertNonEmptyString(input.id, "id");
						return getOne(visibility, input.id, input.signal);
					}
					assertKey(input.key);
					const [memory] = await store.get({
						scope: visibility.scope,
						key: input.key,
						...storeOptions(input.signal),
					});
					return memory ?? null;
				},
				(memory) => ({
					count: memory ? 1 : 0,
					...(memory ? { memoryId: memory.id } : {}),
				}),
			);
		},
		list(input) {
			return observe(
				config,
				store.backend,
				"list",
				scopeMetadata(input),
				async () => {
					assertInputKeys("list", input);
					const visibility = validateVisibility(input);
					validateListFilter(input);
					throwIfAborted(input.signal);
					const limit = input.limit ?? DEFAULT_LIST_LIMIT;
					const position =
						input.cursor === undefined
							? undefined
							: decodeListCursor(input.cursor);
					// One extra row says whether another page exists.
					const rows = await store.list({
						...memoryFilter(visibility, input),
						limit: limit + 1,
						...(position === undefined ? {} : { position }),
						...storeOptions(input.signal),
					});
					const memories = rows.slice(0, limit);
					const last = memories.at(-1);
					return {
						memories,
						nextCursor:
							rows.length > limit && last
								? encodeListCursor({ createdAt: last.createdAt, id: last.id })
								: null,
					};
				},
				(result) => ({ count: result.memories.length }),
			);
		},
		update(input) {
			return observePrepared(
				config,
				store.backend,
				"update",
				{
					...scopeMetadata(input),
					...(typeof input?.id === "string" ? { memoryId: input.id } : {}),
				},
				() => {
					assertInputKeys("update", input);
					return {
						scope: validateScope(input.scope),
						fields: snapshotUpdateFields(input),
					};
				},
				async ({ scope, fields }) => {
					assertNonEmptyString(input.id, "id");
					validateUpdateFields(fields);
					assertOptionalSignal(input.signal);
					let embedding: number[] | undefined;
					if (fields.content !== undefined) {
						await ensureEmbeddingCompatibility();
						embedding = await embedOne(
							config.embedder,
							fields.content,
							providerOptions(config, "document", input.signal),
						);
					}
					throwIfAborted(input.signal);
					const patch: StoreMemoryPatch = {
						...fields,
						...(fields.tags === undefined
							? {}
							: { tags: normalizeTags(fields.tags) }),
						...(embedding === undefined
							? {}
							: {
									embedding,
									embeddingModel: config.embedder.model,
									embeddingDimensions: config.embedder.dimensions,
								}),
					};
					const memory = await store.update({
						visibility: writeVisibility(scope),
						id: input.id,
						patch,
						now: new Date(),
						...(audit ? { audit: { fields: Object.keys(fields).sort() } } : {}),
					});
					if (!memory) {
						throw new MnemocyteError({
							message: "Memory was not found.",
							code: "NOT_FOUND",
						});
					}
					return memory;
				},
				(memory) => ({ memoryId: memory.id, count: 1 }),
			);
		},
		delete(input) {
			return observe(
				config,
				store.backend,
				"delete",
				{
					...scopeMetadata(input),
					...(typeof input?.id === "string" ? { memoryId: input.id } : {}),
				},
				async () => {
					const { scope, dependents } = validateDeleteInput(input);
					throwIfAborted(input.signal);
					const result = deleteResultFor(
						await store.delete({
							target: "memory",
							visibility: writeVisibility(scope),
							memoryId: input.id,
							dependents,
							now: new Date(),
							audit,
							...storeOptions(input.signal),
						}),
						"memory",
					);
					if (!result.found) {
						throw new MnemocyteError({
							message: "Memory was not found.",
							code: "NOT_FOUND",
						});
					}
					return {
						deletedIds: [...result.deletedIds],
						restoredIds: [...result.restoredIds],
					};
				},
			);
		},
		deleteScope(input) {
			return observe(
				config,
				store.backend,
				"deleteScope",
				scopeMetadata(input),
				async () => {
					assertInputKeys("deleteScope", input);
					const selector = validateEntitySelector(input?.scope);
					assertOptionalSignal(input.signal);
					throwIfAborted(input.signal);
					const { deletedCount } = deleteResultFor(
						await store.delete({
							target: "scope",
							selector,
							...storeOptions(input.signal),
						}),
						"scope",
					);
					return { deletedCount };
				},
				(result) => ({ count: result.deletedCount }),
			);
		},
		context(input) {
			return observe(
				config,
				store.backend,
				"context",
				scopeMetadata(input),
				async () => {
					validateContextInput(input);
					const built = await buildTrackedContext(input);
					return built.context;
				},
			);
		},
		prune(input) {
			return observe(
				config,
				store.backend,
				"prune",
				scopeMetadata(input),
				async () => {
					throwIfAborted(input?.signal);
					const filter = validatePruneInput(input);
					const result = deleteResultFor(
						await store.delete({
							target: "filter",
							...filter,
							now: new Date(),
							audit,
							...storeOptions(input.signal),
						}),
						"filter",
					);
					return {
						matchedCount: result.matchedCount,
						deletedCount: result.deletedCount,
						dryRun: result.dryRun,
					};
				},
				(result) => ({ count: result.deletedCount }),
			);
		},
		findDuplicates(input) {
			return observe(
				config,
				store.backend,
				"findDuplicates",
				scopeMetadata(input),
				async () => {
					throwIfAborted(input?.signal);
					const visibility = validateFindDuplicatesInput(input);
					await ensureEmbeddingCompatibility();
					const result = await store.findDuplicates({
						mode: "top",
						...memoryFilter(visibility, input),
						threshold: input.threshold ?? DEFAULT_DUPLICATE_THRESHOLD,
						limit: input.limit ?? DEFAULT_DUPLICATE_LIMIT,
						neighbors: input.neighbors ?? DEFAULT_DUPLICATE_NEIGHBORS,
						...storeOptions(input.signal),
					});
					if (result.mode !== "top") {
						throw new MnemocyteError({
							message: "Duplicate search returned a page instead of pairs.",
							code: "DB",
						});
					}
					return result.pairs.map(toDuplicatePair);
				},
				(result) => ({ count: result.length }),
			);
		},
		listAuditLog(input) {
			return observe(
				config,
				store.backend,
				"listAuditLog",
				{
					...scopeMetadata(input),
					...(typeof input?.memoryId === "string"
						? { memoryId: input.memoryId }
						: {}),
				},
				async () => {
					throwIfAborted(input?.signal);
					const selector = validateListAuditLogInput(input);
					const limit = input.limit ?? DEFAULT_AUDIT_LOG_LIMIT;
					const position =
						input.cursor === undefined
							? undefined
							: decodeAuditCursor(input.cursor);
					// One extra event says whether another page exists.
					const entries = await store.listAudit({
						selector,
						limit: limit + 1,
						...(input.before === undefined ? {} : { before: input.before }),
						...(input.after === undefined ? {} : { after: input.after }),
						...(input.memoryId === undefined
							? {}
							: { memoryId: input.memoryId }),
						...(position === undefined ? {} : { position }),
						...storeOptions(input.signal),
					});
					const page = entries.slice(0, limit);
					const last = page.at(-1);
					return {
						events: page.map((entry) => entry.event),
						nextCursor:
							entries.length > limit && last
								? encodeAuditCursor(last.position)
								: null,
					};
				},
				(result) => ({ count: result.events.length }),
			);
		},
		pruneAuditLog(input) {
			return observe(
				config,
				store.backend,
				"pruneAuditLog",
				scopeMetadata(input),
				async () => {
					throwIfAborted(input?.signal);
					const prune = validatePruneAuditLogInput(input);
					return store.pruneAudit({ ...prune, ...storeOptions(input.signal) });
				},
				(result) => ({ count: result.deletedCount }),
			);
		},
		stats(input) {
			return observe(
				config,
				store.backend,
				"stats",
				scopeMetadata(input),
				async () => {
					assertInputKeys("stats", input);
					const selector = validateSelectorInput(input);
					assertOptionalSignal(input.signal);
					throwIfAborted(input.signal);
					return store.stats({
						selector,
						now: new Date(),
						...storeOptions(input.signal),
					});
				},
			);
		},
		consolidate(input) {
			return observe(
				config,
				store.backend,
				"consolidate",
				{
					...scopeMetadata(input),
					...(typeof input?.survivorId === "string"
						? { memoryId: input.survivorId }
						: {}),
				},
				async () => {
					throwIfAborted(input?.signal);
					const visibility = writeVisibility(validateConsolidateInput(input));
					const survivor = await getOne(
						visibility,
						input.survivorId,
						input.signal,
					);
					throwIfAborted(input.signal);
					if (!survivor) {
						throw new MnemocyteError({
							message: "Survivor memory was not found.",
							code: "NOT_FOUND",
						});
					}
					if (survivor.supersededBy !== null) {
						// The same state a concurrent consolidation leaves, found
						// before the write instead of during it.
						throw new MnemocyteError({
							message: "Survivor memory is itself superseded.",
							code: "CONFLICT",
							reason: "CONSOLIDATION_CHANGED",
						});
					}
					const targets = await store.get({
						visibility,
						ids: input.supersededIds,
						...storeOptions(input.signal),
					});
					throwIfAborted(input.signal);
					const foundIds = new Set(targets.map((target) => target.id));
					for (const id of input.supersededIds) {
						if (!foundIds.has(id)) {
							throw new MnemocyteError({
								message: "Superseded memory was not found.",
								code: "NOT_FOUND",
							});
						}
					}
					if (
						targets.some(
							(target) =>
								target.supersededBy !== null &&
								target.supersededBy !== survivor.id,
						)
					) {
						throw new MnemocyteError({
							message:
								"Superseded memory already belongs to a different survivor.",
							code: "CONFLICT",
							reason: "CONSOLIDATION_CHANGED",
						});
					}
					const losers = targets.filter(
						(target) => target.supersededBy === null,
					);
					if (losers.length === 0) {
						return {
							survivorId: survivor.id,
							supersededCount: 0,
							supersededIds: [],
						} satisfies ConsolidateResult;
					}
					const result = await store.consolidate({
						visibility,
						survivorId: survivor.id,
						supersededIds: input.supersededIds,
						mergeTags: input.mergeTags !== false,
						now: new Date(),
						auditEnabled: audit,
						...storeOptions(input.signal),
					});
					return {
						survivorId: survivor.id,
						supersededCount: result.supersededIds.length,
						supersededIds: result.supersededIds,
					} satisfies ConsolidateResult;
				},
				(result) => ({ count: result.supersededCount }),
			);
		},
	};
	return {
		...client,
		experimental: {
			contextWithMemories(input) {
				return observe(
					config,
					store.backend,
					"contextWithMemories",
					scopeMetadata(input),
					async () => {
						validateContextInput(input, "contextWithMemories");
						return buildTrackedContext(input);
					},
					(result) => ({ count: result.memories.length }),
				);
			},
			findDuplicatesPage(input) {
				return observe(
					config,
					store.backend,
					"findDuplicatesPage",
					scopeMetadata(input),
					async () => {
						throwIfAborted(input?.signal);
						const { visibility, batchSize } =
							validateFindDuplicatesPageInput(input);
						const afterId =
							input.cursor === undefined
								? undefined
								: decodeDuplicateCursor(input.cursor);
						await ensureEmbeddingCompatibility();
						const page = await store.findDuplicates({
							mode: "page",
							...memoryFilter(visibility, input),
							threshold: input.threshold ?? DEFAULT_DUPLICATE_THRESHOLD,
							neighbors: input.neighbors ?? DEFAULT_DUPLICATE_NEIGHBORS,
							batchSize,
							...(afterId === undefined ? {} : { afterId }),
							...storeOptions(input.signal),
						});
						if (
							page.mode !== "page" ||
							!Number.isInteger(page.compared) ||
							page.compared < 0 ||
							page.compared > batchSize ||
							page.compared > 0 !== (page.lastId !== null)
						) {
							throw new MnemocyteError({
								message: "Duplicate search returned an invalid page.",
								code: "DB",
							});
						}
						return {
							pairs: page.pairs.map(toDuplicatePair),
							nextCursor:
								page.compared === batchSize && page.lastId !== null
									? encodeDuplicateCursor(page.lastId)
									: null,
							compared: page.compared,
						} satisfies DuplicatePage;
					},
					(result) => ({ count: result.pairs.length }),
				);
			},
			reembed(input) {
				return observe(
					config,
					store.backend,
					"reembed",
					{},
					async () => {
						const options = validateReembedInput(
							input,
							MAX_REEMBED_BATCH_SIZE,
							DEFAULT_REEMBED_BATCH_SIZE,
						);
						return runReembed(store, config.embedder, {
							...options,
							...(input.signal === undefined ? {} : { signal: input.signal }),
							...(config.provider === undefined
								? {}
								: { provider: config.provider }),
						});
					},
					(result) => ({ count: result.reembedded }),
				);
			},
			cancelReembed(input) {
				return observe(config, store.backend, "cancelReembed", {}, async () => {
					validateCancelReembedInput(input);
					return runCancelReembed(store, input.signal);
				});
			},
		},
	};
}
