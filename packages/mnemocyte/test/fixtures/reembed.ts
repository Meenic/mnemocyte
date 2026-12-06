import {
	createMemory,
	type Embedder,
	type Memory,
	type MemoryClient,
	migrate,
} from "mnemocyte";
import { describe, expect, test } from "vitest";
import { expectDefined, expectMnemocyteError } from "../helpers.js";

type StoreInput = NonNullable<Parameters<typeof createMemory>[0]["store"]>;

/** One backend under test. */
export interface ReembedHarness {
	/** A new database with no Mnemocyte tables, as `createMemory`'s store. */
	open(): Promise<{ store: StoreInput; close(): Promise<void> }>;
}

/**
 * An embedder whose vectors count words into buckets chosen by a hash of
 * the word and `seed`: two seeds put the same text in unrelated directions,
 * so a query only scores 1 against a memory embedded by the same model.
 */
export function wordEmbedder(
	model: string,
	dimensions: number,
	seed: number,
	options: { failOnCall?: number; calls?: { count: number } } = {},
): Embedder {
	const calls = options.calls ?? { count: 0 };
	return {
		model,
		dimensions,
		maxBatch: 4,
		async embed(texts) {
			calls.count += 1;
			if (calls.count === options.failOnCall) {
				throw new Error("embedder down");
			}
			return texts.map((text) => {
				const vector = Array.from({ length: dimensions }, () => 0);
				for (const word of text.toLowerCase().split(/\W+/).filter(Boolean)) {
					let hash = seed;
					for (const char of word) {
						hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
					}
					const index = hash % dimensions;
					vector[index] = (vector[index] ?? 0) + 1;
				}
				return vector;
			});
		},
	};
}

const WORDS = [
	"amber",
	"birch",
	"cobalt",
	"dune",
	"ember",
	"fjord",
	"garnet",
	"harbor",
	"indigo",
	"jasper",
	"kelp",
	"lagoon",
	"marble",
	"nectar",
	"onyx",
];

/** Thirty memories over two namespaces, each with two words of its own. */
async function seed(memory: MemoryClient): Promise<Memory[]> {
	const added: Memory[] = [];
	for (let index = 0; index < 30; index += 1) {
		const namespace = index % 2 === 0 ? "app-a" : "app-b";
		added.push(
			await memory.add({
				scope: { namespace, entityId: `user-${index % 3}` },
				content: `${WORDS[index % WORDS.length]} ${WORDS[(index * 7 + 3) % WORDS.length]} note ${index}`,
			}),
		);
	}
	return added;
}

/** The vector score of `memory` when searched by its own content. */
async function ownScore(client: MemoryClient, memory: Memory) {
	const results = await client.search({
		scope: {
			namespace: memory.scope.namespace,
			entityId: memory.scope.entityId,
		},
		query: memory.content,
		limit: 10,
	});
	return results.find((result) => result.id === memory.id)?.scores.vector;
}

export interface ReembedSizes {
	/** The installation's size. */
	readonly from: number;
	/** The size of the model it switches to. */
	readonly to: number;
}

/** Register the switch scenarios for one backend and pair of sizes. */
export function describeReembed(
	name: string,
	harness: ReembedHarness,
	sizes: ReembedSizes,
): void {
	const sameSize = sizes.from === sizes.to;

	async function setUp() {
		const { store, close } = await harness.open();
		const old = createMemory({
			store,
			embedder: wordEmbedder("model-a", sizes.from, 7),
		});
		await migrate({ memory: old });
		const memories = await seed(old);
		const client = (embedder: Embedder) => createMemory({ store, embedder });
		return { store, close, old, memories, client };
	}

	describe(`${name}: reembed ${sizes.from} → ${sizes.to}`, () => {
		test("search stays on the old model until the swap, then uses the new one", async () => {
			const { close, old, memories, client } = await setUp();
			try {
				const next = client(wordEmbedder("model-b", sizes.to, 11));
				const first = await next.experimental.reembed({
					allNamespaces: true,
					batchSize: 5,
					maxBatches: 2,
				});
				expect(first).toMatchObject({
					status: "partial",
					from: { model: "model-a", dimensions: sizes.from },
					to: { model: "model-b", dimensions: sizes.to },
					reembedded: 10,
					remaining: 20,
				});

				// The old model still finds everything; the new one is refused.
				const filled = expectDefined(memories[0]);
				expect(await ownScore(old, filled)).toBeCloseTo(1, 5);
				const error = await expectMnemocyteError(
					next.search({
						scope: { namespace: "app-a", entityId: "user-0" },
						query: "amber",
					}),
					"CONFIG",
					sameSize ? "MODEL_MISMATCH" : "DIMENSIONS_MISMATCH",
				);
				expect(error.message).toContain('switch to "model-b"');

				// Writes during the switch: a new memory, and a changed one
				// that was already re-embedded.
				const added = await old.add({
					scope: { namespace: "app-a", entityId: "user-9" },
					content: "pumice quartz written during the switch",
				});
				const changed = await old.update({
					scope: {
						namespace: filled.scope.namespace,
						entityId: filled.scope.entityId,
					},
					id: filled.id,
					content: "russet sienna changed during the switch",
				});
				expect(changed.embeddingModel).toBe("model-a");

				const second = await next.experimental.reembed({
					allNamespaces: true,
					batchSize: 5,
				});
				expect(second).toMatchObject({
					status: "done",
					reembedded: 22,
					remaining: 0,
				});

				for (const memory of [added, changed, expectDefined(memories[29])]) {
					expect(await ownScore(next, memory)).toBeCloseTo(1, 5);
					const read = expectDefined(
						await next.get({
							scope: {
								namespace: memory.scope.namespace,
								entityId: memory.scope.entityId,
							},
							id: memory.id,
						}),
					);
					expect(read.embeddingModel).toBe("model-b");
					expect(read.embeddingDimensions).toBe(sizes.to);
				}
				// A process started after the swap on the old model is refused.
				await expectMnemocyteError(
					client(wordEmbedder("model-a", sizes.from, 7)).search({
						scope: { namespace: "app-a", entityId: "user-0" },
						query: "amber",
					}),
					"CONFIG",
					sameSize ? "MODEL_MISMATCH" : "DIMENSIONS_MISMATCH",
				);
				const stats = await next.stats({ allNamespaces: true });
				expect(stats.memoryCount).toBe(31);
			} finally {
				await close();
			}
		});

		test("a run that fails resumes where it stopped", async () => {
			const { close, client } = await setUp();
			try {
				const calls = { count: 0 };
				// maxBatch 4: the batch of 5 takes two calls; the third fails.
				const failing = client(
					wordEmbedder("model-b", sizes.to, 11, { failOnCall: 3, calls }),
				);
				await expectMnemocyteError(
					failing.experimental.reembed({ allNamespaces: true, batchSize: 5 }),
					"EMBEDDING",
				);
				const resumed = await client(
					wordEmbedder("model-b", sizes.to, 11),
				).experimental.reembed({ allNamespaces: true, batchSize: 5 });
				// The first batch of five was written before the failure.
				expect(resumed).toMatchObject({
					status: "done",
					reembedded: 25,
					remaining: 0,
				});
			} finally {
				await close();
			}
		});

		test("dryRun counts, swap: false stops before the swap, cancel undoes", async () => {
			const { close, old, memories, client } = await setUp();
			try {
				const next = client(wordEmbedder("model-b", sizes.to, 11));
				const plan = await next.experimental.reembed({
					allNamespaces: true,
					dryRun: true,
				});
				expect(plan).toMatchObject({
					status: "planned",
					reembedded: 0,
					remaining: 30,
					characters: memories.reduce(
						(total, memory) => total + memory.content.length,
						0,
					),
				});
				expect(
					await next.experimental.cancelReembed({ allNamespaces: true }),
				).toEqual({ cancelled: false, target: null });

				const ready = await next.experimental.reembed({
					allNamespaces: true,
					swap: false,
				});
				expect(ready).toMatchObject({ status: "ready", reembedded: 30 });
				// Still the old installation.
				expect(await ownScore(old, expectDefined(memories[3]))).toBeCloseTo(
					1,
					5,
				);

				// Another model cannot take over a switch in progress.
				await expectMnemocyteError(
					client(wordEmbedder("model-c", sizes.to, 13)).experimental.reembed({
						allNamespaces: true,
					}),
					"CONFIG",
					"REEMBED_IN_PROGRESS",
				);

				expect(
					await next.experimental.cancelReembed({ allNamespaces: true }),
				).toEqual({
					cancelled: true,
					target: { model: "model-b", dimensions: sizes.to },
				});
				const fresh = client(wordEmbedder("model-a", sizes.from, 7));
				const memory = expectDefined(memories[3]);
				expect(await ownScore(fresh, memory)).toBeCloseTo(1, 5);
				const read = expectDefined(
					await fresh.get({
						scope: {
							namespace: memory.scope.namespace,
							entityId: memory.scope.entityId,
						},
						id: memory.id,
					}),
				);
				expect(read.embeddingModel).toBe("model-a");
				expect(read.embeddingDimensions).toBe(sizes.from);

				// After a cancel the switch starts over.
				const again = await next.experimental.reembed({ allNamespaces: true });
				expect(again).toMatchObject({ status: "done", reembedded: 30 });
			} finally {
				await close();
			}
		});

		if (!sameSize) {
			test("a switch that keeps the model name and changes the size", async () => {
				const { close, memories, client } = await setUp();
				try {
					// A model that takes a dimensions option keeps its name.
					const next = client(wordEmbedder("model-a", sizes.to, 11));
					const memory = expectDefined(memories[4]);
					const scope = {
						namespace: memory.scope.namespace,
						entityId: memory.scope.entityId,
					};
					expect(
						await next.experimental.reembed({
							allNamespaces: true,
							batchSize: 5,
							maxBatches: 1,
						}),
					).toMatchObject({ status: "partial", reembedded: 5, remaining: 25 });
					await next.experimental.cancelReembed({ allNamespaces: true });
					const old = client(wordEmbedder("model-a", sizes.from, 7));
					const restored = expectDefined(
						await old.get({ scope, id: memory.id }),
					);
					expect(restored.embeddingDimensions).toBe(sizes.from);
					expect(await ownScore(old, memory)).toBeCloseTo(1, 5);

					expect(
						await next.experimental.reembed({ allNamespaces: true }),
					).toMatchObject({ status: "done", reembedded: 30, remaining: 0 });
					expect(await ownScore(next, memory)).toBeCloseTo(1, 5);
					const read = expectDefined(await next.get({ scope, id: memory.id }));
					expect(read.embeddingDimensions).toBe(sizes.to);
					await expectMnemocyteError(
						client(wordEmbedder("model-a", sizes.from, 7)).search({
							scope,
							query: memory.content,
						}),
						"CONFIG",
						"DIMENSIONS_MISMATCH",
					);
				} finally {
					await close();
				}
			});
		}

		if (sameSize) {
			test("memories a stale process writes after the swap are re-embedded", async () => {
				const { close, old, client } = await setUp();
				try {
					const next = client(wordEmbedder("model-b", sizes.to, 11));
					// `old` checked its model before the swap and keeps it.
					await old.search({
						scope: { namespace: "app-a", entityId: "user-0" },
						query: "amber",
					});
					await next.experimental.reembed({ allNamespaces: true });
					const stale = await old.add({
						scope: { namespace: "app-a", entityId: "user-0" },
						content: "tundra written by a stale process",
					});
					expect(stale.embeddingModel).toBe("model-a");
					const repair = await next.experimental.reembed({
						allNamespaces: true,
					});
					expect(repair).toMatchObject({
						status: "done",
						from: { model: "model-b" },
						reembedded: 1,
					});
					expect(await ownScore(next, stale)).toBeCloseTo(1, 5);
				} finally {
					await close();
				}
			});
		}
	});
}
