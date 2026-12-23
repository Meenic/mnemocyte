import { NoObjectGeneratedError } from "ai";
import {
	type BoundMemoryClient,
	createMemory,
	type MemoryClient,
	MnemocyteError,
} from "mnemocyte";
import {
	type ExtractMemoriesOptions,
	type MemoryMiddlewareError,
	memoryMiddleware,
} from "mnemocyte/ai-sdk";
import { describe, expect, test } from "vitest";
import {
	extractionModel,
	extractTurn,
	refOf,
	type ShownMemory,
} from "../fixtures/extraction-supersede.js";
import { expectDefined, expectMnemocyteError } from "../helpers.js";

function createClient(): MemoryClient<true> {
	return createMemory({
		namespace: "app",
		embedder: {
			model: "supersede-test",
			dimensions: 2,
			embed: async (texts) => texts.map(() => [1, 0]),
		},
	});
}

const BERLIN = "Lives in Berlin.";
const LISBON = "Lives in Lisbon.";
const MOVE = "I moved to Lisbon.";

/** Lisbon under `home_city`, replacing the shown memory with `content`. */
function lisbonReplacing(content: string) {
	return (shown: ShownMemory[]) => [
		{
			key: "home_city",
			content: LISBON,
			replaces: [refOf(shown, content)],
		},
	];
}

/** What the model is shown for a turn; it stores nothing. */
async function shownTo(
	memory: BoundMemoryClient,
	options?: Partial<ExtractMemoriesOptions>,
): Promise<ShownMemory[]> {
	let seen: ShownMemory[] = [];
	await extractTurn(
		memory,
		"Hi.",
		(shown) => {
			seen = shown;
			return [];
		},
		options,
	);
	return seen;
}

/** `bound` with `consolidate` replaced. */
function withConsolidate(
	bound: BoundMemoryClient,
	consolidate: BoundMemoryClient["consolidate"],
): BoundMemoryClient {
	return { ...bound, consolidate };
}

async function contents(memory: BoundMemoryClient): Promise<string[]> {
	const { memories } = await memory.list();
	return memories.map((item) => item.content).sort();
}

describe("extraction supersedes", () => {
	test("an extracted memory stored under another key", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const old = await alice.add({
			key: "extracted:lives_in_berlin",
			content: BERLIN,
			tags: ["old"],
		});
		const [stored] = await extractTurn(alice, MOVE, lisbonReplacing(BERLIN));
		expect(await contents(alice)).toEqual([LISBON]);
		expect(await alice.get({ id: old.id })).toMatchObject({
			supersededBy: stored?.id,
		});
		// Tags are not carried over, and the returned memory is current.
		expect(await alice.get({ id: expectDefined(stored).id })).toEqual(stored);
		expect(stored?.tags).toEqual([]);
	});

	test("shows ids only for what it may supersede", async () => {
		const memory = createClient();
		await memory.for({ entityId: "alice" }).add({ content: "Shared." });
		const agent = memory.for({ entityId: "alice", agentId: "support" });
		await agent.add({ key: "extracted:own", content: "Extracted." });
		await agent.add({ key: "plan", content: "App key." });
		await agent.add({ content: "Unkeyed." });
		await agent.add({ key: "extracted:long", content: "x".repeat(501) });

		const withIds = (shown: ShownMemory[]) =>
			shown.flatMap((item) => (item.id === undefined ? [] : [item.content]));
		const byDefault = await shownTo(agent);
		expect(byDefault).toHaveLength(5);
		expect(withIds(byDefault)).toEqual(["Extracted."]);
		const optedIn = await shownTo(agent, { supersedeUnkeyed: true });
		expect(withIds(optedIn).sort()).toEqual(["Extracted.", "Unkeyed."]);
		expect(new Set(optedIn.flatMap((item) => item.id ?? []))).toEqual(
			new Set(["m1", "m2"]),
		);
	});

	test("leaves memories alone when the model names an id it was not shown", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const own = await alice.add({ content: BERLIN });
		const stored = await extractTurn(alice, MOVE, () => [
			{
				key: "home_city",
				content: LISBON,
				replaces: [own.id, "m1", "m9", ""],
			},
		]);
		expect(stored).toHaveLength(1);
		expect(await contents(alice)).toEqual([BERLIN, LISBON]);
	});

	test("treats a missing replaces as empty and rejects a wrong type", async () => {
		const alice = createClient().for({ entityId: "alice" });
		for (const item of [{}, { replaces: null }]) {
			await extractTurn(alice, MOVE, () => [
				{ key: "home_city", content: LISBON, ...item },
			]);
		}
		expect(await contents(alice)).toEqual([LISBON]);
		for (const replaces of ["m1", [1]]) {
			const error = await extractTurn(alice, MOVE, () => [
				{ key: "job", content: "Works as a nurse.", replaces },
			]).catch((cause: unknown) => cause);
			expect(NoObjectGeneratedError.isInstance(error)).toBe(true);
		}
		expect(await contents(alice)).toEqual([LISBON]);
	});

	test("never supersedes a memory updated or restated in the same turn", async () => {
		const alice = createClient().for({ entityId: "alice" });
		await alice.add({ key: "extracted:home_city", content: BERLIN });
		await alice.add({ key: "extracted:job", content: "Works as a nurse." });
		await extractTurn(alice, MOVE, (shown) => {
			const city = refOf(shown, BERLIN);
			const job = refOf(shown, "Works as a nurse.");
			return [
				{ key: "home_city", content: LISBON, replaces: [city] },
				{ key: "job", content: "Works as a nurse.", replaces: [] },
				{ key: "pet", content: "Has a cat.", replaces: [city, job] },
			];
		});
		expect(await contents(alice)).toEqual([
			"Has a cat.",
			LISBON,
			"Works as a nurse.",
		]);
	});

	test("replaces with a memory that already holds the new fact", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const berlin = await alice.add({ content: BERLIN });
		// saveMemory stored the move earlier in the turn.
		const lisbon = await alice.add({ content: LISBON });
		await expect(
			extractTurn(alice, MOVE, lisbonReplacing(BERLIN), {
				supersedeUnkeyed: true,
			}),
		).resolves.toEqual([]);
		expect(await contents(alice)).toEqual([LISBON]);
		expect(await alice.get({ id: berlin.id })).toMatchObject({
			supersededBy: lisbon.id,
		});
	});

	test("supersedes the memory whose key is reused when the new fact is already stored", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const berlin = await alice.add({
			key: "extracted:home_city",
			content: BERLIN,
		});
		// saveMemory stored the move earlier in the turn, without a key.
		const lisbon = await alice.add({ content: LISBON });
		await expect(
			extractTurn(alice, MOVE, () => [
				{ key: "home_city", content: LISBON, replaces: [] },
			]),
		).resolves.toEqual([]);
		expect(await contents(alice)).toEqual([LISBON]);
		expect(await alice.get({ id: berlin.id })).toMatchObject({
			supersededBy: lisbon.id,
		});
	});

	test("stores its own copy to replace a memory when only a shared one holds the fact", async () => {
		const memory = createClient();
		const shared = await memory
			.for({ entityId: "alice" })
			.add({ content: LISBON });
		const support = memory.for({ entityId: "alice", agentId: "support" });
		await support.add({ key: "extracted:city", content: BERLIN });
		const [named] = await extractTurn(support, MOVE, lisbonReplacing(BERLIN));
		expect(await contents(support)).toEqual([LISBON, LISBON]);

		const sales = memory.for({ entityId: "alice", agentId: "sales" });
		const own = await sales.add({
			key: "extracted:home_city",
			content: BERLIN,
		});
		const [reused] = await extractTurn(sales, MOVE, () => [
			{ key: "home_city", content: LISBON, replaces: [] },
		]);
		expect(reused?.id).toBe(own.id);
		expect(await contents(sales)).toEqual([LISBON, LISBON]);
		// Nothing depends on the shared memory, so it can still be deleted.
		expect(named?.id).not.toBe(shared.id);
		await memory.for({ entityId: "alice" }).delete({ id: shared.id });
	});

	test("deleting a memory that replaced another needs dependents", async () => {
		const alice = createClient().for({ entityId: "alice" });
		await alice.add({ key: "extracted:lives_in", content: BERLIN });
		const [stored] = await extractTurn(alice, MOVE, lisbonReplacing(BERLIN));
		const { id } = expectDefined(stored);
		const error = await expectMnemocyteError(alice.delete({ id }), "CONFLICT");
		expect(error).toMatchObject({ reason: "HAS_DEPENDENTS" });
		await alice.delete({ id, dependents: "delete" });
		expect(await alice.stats()).toMatchObject({ memoryCount: 0 });
	});

	test("ignores a memory another call deleted, and supersedes the rest", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const gone = await alice.add({ key: "extracted:a", content: BERLIN });
		await alice.add({ key: "extracted:b", content: "Works in Berlin." });
		let raced = false;
		const racing = withConsolidate(alice, async (input) => {
			if (!raced) {
				raced = true;
				await alice.delete({ id: gone.id });
			}
			return alice.consolidate(input);
		});
		const stored = await extractTurn(racing, MOVE, (shown) => [
			{
				key: "home_city",
				content: LISBON,
				replaces: [refOf(shown, BERLIN), refOf(shown, "Works in Berlin.")],
			},
		]);
		expect(stored).toHaveLength(1);
		expect(await contents(alice)).toEqual([LISBON]);
	});

	test("keeps the new fact when superseding fails, and a retry finishes it", async () => {
		const alice = createClient().for({ entityId: "alice" });
		await alice.add({ key: "extracted:lives_in", content: BERLIN });
		const failure = new MnemocyteError({ message: "down", code: "DB" });
		const failing = withConsolidate(alice, () => Promise.reject(failure));
		await expect(
			extractTurn(failing, MOVE, lisbonReplacing(BERLIN)),
		).rejects.toBe(failure);
		expect(await contents(alice)).toEqual([BERLIN, LISBON]);

		await expect(
			extractTurn(alice, MOVE, lisbonReplacing(BERLIN)),
		).resolves.toEqual([]);
		expect(await contents(alice)).toEqual([LISBON]);
	});

	test("fails with TIMEOUT or ABORTED while superseding, with the fact saved", async () => {
		const memory = createClient();
		for (const code of ["TIMEOUT", "ABORTED"] as const) {
			const bound = memory.for({ entityId: code });
			await bound.add({ key: "extracted:lives_in", content: BERLIN });
			const controller = new AbortController();
			const blocked = withConsolidate(
				bound,
				(input) =>
					new Promise((_resolve, reject) => {
						input.signal?.addEventListener("abort", () =>
							reject(
								new MnemocyteError({ message: "aborted", code: "ABORTED" }),
							),
						);
						if (code === "ABORTED") {
							controller.abort();
						}
					}),
			);
			await expectMnemocyteError(
				extractTurn(blocked, MOVE, lisbonReplacing(BERLIN), {
					signal: controller.signal,
					...(code === "TIMEOUT" ? { timeoutMs: 200 } : {}),
				}),
				code,
			);
			expect(await contents(bound)).toEqual([BERLIN, LISBON]);
		}
	});

	test("rejects a supersedeUnkeyed that is not a boolean", async () => {
		const alice = createClient().for({ entityId: "alice" });
		const bad = { supersedeUnkeyed: "yes" } as never;
		await expectMnemocyteError(
			extractTurn(alice, MOVE, () => [], bad),
			"CONFIG",
		);
		const save = { model: extractionModel(() => []), ...(bad as object) };
		expect(() => memoryMiddleware({ memory: alice, save })).toThrow(
			"memoryMiddleware save supersedeUnkeyed must be a boolean.",
		);
	});

	test("the middleware passes supersedeUnkeyed on and reports a failure", async () => {
		const alice = createClient().for({ entityId: "alice" });
		await alice.add({ content: BERLIN, source: "saveMemory" });
		const errors: MemoryMiddlewareError[] = [];
		const run = async (bound: BoundMemoryClient) => {
			let done: Promise<void> | undefined;
			const middleware = memoryMiddleware({
				memory: bound,
				save: {
					model: extractionModel(lisbonReplacing(BERLIN)),
					supersedeUnkeyed: true,
					waitUntil: (promise) => {
						done = promise;
					},
				},
				onError: (error) => errors.push(error),
			});
			const chat = extractionModel(() => []);
			await middleware.wrapGenerate?.({
				doGenerate: async () => ({
					content: [{ type: "text", text: "Nice." }],
					finishReason: { unified: "stop", raw: undefined },
					usage: {
						inputTokens: {
							total: 1,
							noCache: 1,
							cacheRead: undefined,
							cacheWrite: undefined,
						},
						outputTokens: { total: 1, text: 1, reasoning: undefined },
					},
					warnings: [],
				}),
				doStream: () => Promise.reject(new Error("not used")),
				params: {
					prompt: [{ role: "user", content: [{ type: "text", text: MOVE }] }],
				},
				model: chat,
			});
			await done;
		};
		const failure = new MnemocyteError({ message: "down", code: "DB" });
		await run(withConsolidate(alice, () => Promise.reject(failure)));
		expect(errors).toEqual([{ phase: "save", error: failure }]);
		await run(alice);
		expect(errors).toHaveLength(1);
		expect(await contents(alice)).toEqual([LISBON]);
	});
});
