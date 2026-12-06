import { MnemocyteError } from "../errors.js";
import { throwIfAborted } from "../resilience.js";
import type {
	CancelReembedResult,
	Embedder,
	ProviderResilienceConfig,
	ReembedProgress,
	ReembedResult,
} from "../types.js";
import { embedMany } from "./embeddings.js";
import type {
	MemoryStore,
	StoreReembedding,
	StoreReembedState,
	StoreReembedTarget,
} from "./store.js";

/** Memories read, embedded and written per batch when the input sets none. */
export const DEFAULT_REEMBED_BATCH_SIZE = 100;

/** The largest `batchSize`, as for `addMany`. */
export const MAX_REEMBED_BATCH_SIZE = 1000;

/**
 * Passes over the memories before a run gives up on writes that keep
 * arriving: each pass embeds what the one before left, then tries the swap.
 */
const PASSES = 3;

/** Options of {@link runReembed}, validated. */
export interface ReembedRunOptions {
	readonly batchSize: number;
	readonly maxBatches?: number;
	readonly swap: boolean;
	readonly dryRun: boolean;
	readonly signal?: AbortSignal;
	readonly provider?: ProviderResilienceConfig;
	readonly onProgress?: (progress: ReembedProgress) => void;
}

/** The sentence a mismatch error adds while a switch is in progress. */
export function reembedInProgressNote(
	target: StoreReembedTarget,
	installedModel: string | null,
): string {
	return ` A switch to "${target.model}" (${target.dimensions} dimensions) is in progress; until mnemocyte reembed finishes it, the installation uses ${installedModel === null ? "its recorded model" : `"${installedModel}"`}.`;
}

/** A run whose embedder is not the target of the switch in progress. */
export function reembedInProgressError(
	target: StoreReembedTarget,
	embedder: StoreReembedTarget,
): MnemocyteError {
	return new MnemocyteError({
		message: `A switch to "${target.model}" (${target.dimensions} dimensions) is in progress, but the embedder is "${embedder.model}" (${embedder.dimensions} dimensions). Finish it with that embedder, or cancel it first.`,
		code: "CONFIG",
		reason: "REEMBED_IN_PROGRESS",
	});
}

/**
 * A switch cannot start while memories have embeddings but the installation
 * records no model: the labels the fill writes could not be told apart.
 */
export function noRecordedModelError(): MnemocyteError {
	return new MnemocyteError({
		message:
			"mnemocyte_meta records no embedding model, so the stored memories cannot be told apart from re-embedded ones. Record the current model first: run any add or search with the current embedder, or repair mixed models.",
		code: "MIGRATION",
		reason: "INSTALLATION_INVALID",
	});
}

/** The store's switch steps, or `"CONFIG"` for a store without them. */
export function reembeddingOf(store: MemoryStore): StoreReembedding {
	if (store.reembedding === undefined) {
		throw new MnemocyteError({
			message: `The ${store.backend} backend cannot switch embedding models; only Postgres and libSQL can.`,
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	return store.reembedding;
}

function sameTarget(a: StoreReembedTarget, b: StoreReembedTarget): boolean {
	return a.model === b.model && a.dimensions === b.dimensions;
}

/**
 * Switch the installation to `embedder`'s model, or re-embed the memories
 * on another model when it already uses it.
 *
 * A switch adds a column for the new model, fills it in batches, builds its
 * index and swaps it in. Each batch reads memories outside any transaction,
 * embeds them, then writes them in one statement where their content is
 * unchanged, so nothing holds a transaction across an embedder call. A
 * memory is pending while its `embedding_model` and `embedding_dimensions`
 * are not the new model's, so a
 * run that failed resumes where it stopped, and a write that arrives during
 * the switch (still on the old model) is pending again. Search uses the old
 * column until the swap.
 */
export async function runReembed(
	store: MemoryStore,
	embedder: Embedder,
	options: ReembedRunOptions,
): Promise<ReembedResult> {
	const steps = reembeddingOf(store);
	const { signal } = options;
	const call = signal === undefined ? {} : { signal };
	throwIfAborted(signal);
	const state: StoreReembedState = await steps.state(call);
	const from = { ...state.installed };
	const to: StoreReembedTarget = {
		model: embedder.model,
		dimensions: embedder.dimensions,
	};
	if (state.target !== null && !sameTarget(state.target, to)) {
		throw reembedInProgressError(state.target, to);
	}
	// The installation already uses the model: re-embed memories on another
	// one, such as writes of a process that kept the old model after a swap.
	const repair =
		state.target === null &&
		from.dimensions === to.dimensions &&
		(from.model === to.model || from.model === null);
	const result = (
		status: ReembedResult["status"],
		reembedded: number,
		remaining: number,
	): ReembedResult => ({ status, from, to, reembedded, remaining });

	if (options.dryRun) {
		const { memories, characters } = await steps.count({
			target: to,
			...call,
		});
		return { ...result("planned", 0, memories), characters };
	}
	if (!repair && state.target === null) {
		await steps.start({ target: to, installed: from, ...call });
	}

	const column = repair ? "current" : "next";
	const remaining = async () =>
		(await steps.count({ target: to, ...call })).memories;
	let reembedded = 0;
	let batches = 0;
	for (let pass = 1; ; pass += 1) {
		let afterId: string | undefined;
		for (;;) {
			if (options.maxBatches !== undefined && batches >= options.maxBatches) {
				return result("partial", reembedded, await remaining());
			}
			throwIfAborted(signal);
			const rows = await steps.pending({
				target: to,
				...(afterId === undefined ? {} : { afterId }),
				limit: options.batchSize,
				...call,
			});
			if (rows.length === 0) {
				break;
			}
			const embeddings = await embedMany(
				embedder,
				rows.map((row) => row.content),
				{
					purpose: "document",
					signal,
					resilience: options.provider,
				},
			);
			reembedded += await steps.write({
				target: to,
				column,
				rows: rows.map((row, index) => ({
					...row,
					embedding: embeddings[index] ?? [],
				})),
				...call,
			});
			batches += 1;
			afterId = rows.at(-1)?.id;
			options.onProgress?.({ phase: "embedding", reembedded });
			if (rows.length < options.batchSize) {
				break;
			}
		}
		if (repair || !options.swap) {
			const left = await remaining();
			if (left === 0) {
				return result(repair ? "done" : "ready", reembedded, 0);
			}
			if (pass >= PASSES) {
				return result("partial", reembedded, left);
			}
			continue;
		}
		options.onProgress?.({ phase: "indexing", reembedded });
		await steps.prepareSwap(call);
		options.onProgress?.({ phase: "swapping", reembedded });
		if (await steps.swap({ target: to, ...call })) {
			return result("done", reembedded, 0);
		}
		if (pass >= PASSES) {
			return result("partial", reembedded, await remaining());
		}
	}
}

/** Cancel the switch in progress, if any. */
export async function runCancelReembed(
	store: MemoryStore,
	signal: AbortSignal | undefined,
): Promise<CancelReembedResult> {
	const steps = reembeddingOf(store);
	const call = signal === undefined ? {} : { signal };
	throwIfAborted(signal);
	const state = await steps.state(call);
	if (state.target === null) {
		return { cancelled: false, target: null };
	}
	const cancelled = await steps.cancel(call);
	return {
		cancelled,
		target: cancelled ? { ...state.target } : null,
	};
}
