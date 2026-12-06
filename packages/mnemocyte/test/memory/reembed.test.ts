import { createMemory, type MnemocyteObservation } from "mnemocyte";
import { describe, expect, test } from "vitest";
import { createInMemoryStore } from "../../src/memory/in-memory.js";
import { runReembed } from "../../src/memory/reembed.js";
import type {
	MemoryStore,
	StoreReembedding,
	StoreReembedRow,
} from "../../src/memory/store.js";
import { wordEmbedder } from "../fixtures/reembed.js";
import { expectMnemocyteError } from "../helpers.js";

/**
 * A store whose switch steps keep `rows` pending, and whose swap fails
 * while `writesKeepArriving` says a new write came in.
 */
function fakeStore(options: { rows: number; writesKeepArriving: number }): {
	store: MemoryStore;
	calls: string[];
} {
	const calls: string[] = [];
	let pending: StoreReembedRow[] = Array.from(
		{ length: options.rows },
		(_value, index) => ({
			id: `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`,
			content: `memory ${index}`,
		}),
	);
	let arriving = options.writesKeepArriving;
	let started = false;
	const reembedding: StoreReembedding = {
		async state() {
			return {
				installed: { model: "old", dimensions: 8 },
				target: started ? { model: "new", dimensions: 8 } : null,
			};
		},
		async count() {
			return {
				memories: pending.length,
				characters: pending.reduce((sum, row) => sum + row.content.length, 0),
			};
		},
		async start() {
			calls.push("start");
			started = true;
		},
		async pending({ afterId, limit }) {
			return pending
				.filter((row) => afterId === undefined || row.id > afterId)
				.slice(0, limit);
		},
		async write({ rows, column }) {
			calls.push(`write ${column} ${rows.length}`);
			const written = new Set(rows.map((row) => row.id));
			pending = pending.filter((row) => !written.has(row.id));
			return rows.length;
		},
		async prepareSwap() {
			calls.push("index");
		},
		async swap() {
			calls.push("swap");
			if (arriving > 0) {
				arriving -= 1;
				pending.push({
					id: `00000000-0000-7000-9000-${String(arriving).padStart(12, "0")}`,
					content: "arrived",
				});
				return false;
			}
			return true;
		},
		async cancel() {
			return false;
		},
	};
	return {
		store: { ...createInMemoryStore(), reembedding },
		calls,
	};
}

const run = (store: MemoryStore, swap = true) =>
	runReembed(store, wordEmbedder("new", 8, 3), {
		batchSize: 2,
		swap,
		dryRun: false,
	});

describe("runReembed", () => {
	test("writes that arrive before the swap are embedded, then it swaps", async () => {
		const { store, calls } = fakeStore({ rows: 3, writesKeepArriving: 1 });
		const result = await run(store);
		expect(result).toMatchObject({ status: "done", reembedded: 4 });
		expect(calls).toEqual([
			"start",
			"write next 2",
			"write next 1",
			"index",
			"swap",
			"write next 1",
			"index",
			"swap",
		]);
	});

	test("stops with partial when writes keep arriving", async () => {
		const { store, calls } = fakeStore({ rows: 1, writesKeepArriving: 5 });
		const result = await run(store);
		expect(result).toMatchObject({ status: "partial", remaining: 1 });
		expect(calls.filter((call) => call === "swap")).toHaveLength(3);
	});

	test("swap: false stops at ready without building the index", async () => {
		const { store, calls } = fakeStore({ rows: 3, writesKeepArriving: 0 });
		const result = await run(store, false);
		expect(result).toMatchObject({ status: "ready", remaining: 0 });
		expect(calls).not.toContain("index");
	});
});

describe("experimental.reembed input", () => {
	const memory = createMemory({ embedder: wordEmbedder("m", 8, 1) });

	test("needs allNamespaces: true", async () => {
		await expectMnemocyteError(
			memory.experimental.reembed(
				{} as Parameters<typeof memory.experimental.reembed>[0],
			),
			"VALIDATION",
		);
		await expectMnemocyteError(
			memory.experimental.cancelReembed(
				{} as Parameters<typeof memory.experimental.cancelReembed>[0],
			),
			"VALIDATION",
		);
	});

	test.each([
		[{ batchSize: 0 }],
		[{ batchSize: 1001 }],
		[{ maxBatches: 0 }],
		[{ swap: "yes" }],
		[{ onProgress: 1 }],
		[{ scope: { namespace: "a", entityId: "b" } }],
	])("rejects %j", async (extra) => {
		await expectMnemocyteError(
			memory.experimental.reembed({
				allNamespaces: true,
				...(extra as object),
			}),
			"VALIDATION",
		);
	});

	test("emits reembed observations", async () => {
		const events: MnemocyteObservation[] = [];
		const observed = createMemory({
			embedder: wordEmbedder("m", 8, 1),
			observability: {
				onEvent: (event) => {
					events.push(event);
				},
			},
		});
		await expect(
			observed.experimental.reembed({ allNamespaces: true }),
		).rejects.toMatchObject({ code: "CONFIG" });
		expect(events.map((event) => [event.operation, event.phase])).toEqual([
			["reembed", "start"],
			["reembed", "error"],
		]);
	});

	test("is not on a bound client", () => {
		const bound = memory.for({ namespace: "a", entityId: "b" });
		expect("reembed" in bound.experimental).toBe(false);
	});
});
