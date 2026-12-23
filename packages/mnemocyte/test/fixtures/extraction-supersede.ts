import { MockLanguageModelV4 } from "ai/test";
import {
	type BoundMemoryClient,
	createMemory,
	type MemoryClient,
	migrate,
} from "mnemocyte";
import {
	type ExtractMemoriesOptions,
	extractMemories,
	memoryTools,
} from "mnemocyte/ai-sdk";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { expectDefined } from "../helpers.js";
import { wordEmbedder } from "./reembed.js";

type StoreInput = NonNullable<Parameters<typeof createMemory>[0]["store"]>;

/** An existing memory as the extraction prompt shows it. */
export interface ShownMemory {
	id?: string;
	key?: string;
	kind: string;
	content: string;
}

/** The id the model sees for the shown memory with `content`. */
export function refOf(shown: readonly ShownMemory[], content: string): string {
	return expectDefined(
		shown.find((memory) => memory.content === content)?.id,
		`No id shown for "${content}".`,
	);
}

/** A mock extraction model that answers from the memories it was shown. */
export function extractionModel(
	answer: (shown: ShownMemory[]) => Record<string, unknown>[],
): MockLanguageModelV4 {
	return new MockLanguageModelV4({
		doGenerate: async ({ prompt }) => {
			const message = expectDefined(prompt[1]);
			const part = message.role === "user" ? message.content[0] : undefined;
			if (part?.type !== "text") {
				throw new Error("Expected the extraction input as text.");
			}
			const memories = answer(JSON.parse(part.text).existingMemories).map(
				(item) => ({ kind: "fact", importance: "normal", ...item }),
			);
			return {
				content: [{ type: "text", text: JSON.stringify({ memories }) }],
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
			};
		},
	});
}

/** Extract from one user message with {@link extractionModel}. */
export function extractTurn(
	memory: BoundMemoryClient,
	message: string,
	answer: (shown: ShownMemory[]) => Record<string, unknown>[],
	options: Partial<ExtractMemoriesOptions> & { signal?: AbortSignal } = {},
) {
	return extractMemories({
		model: extractionModel(answer),
		memory,
		prompt: [{ role: "user", content: [{ type: "text", text: message }] }],
		text: "Noted.",
		...options,
	});
}

/**
 * Superseding during extraction on one database backend. `open` gives a
 * database that is empty or whose namespace `extraction-supersede` is.
 */
export function describeExtractionSupersede(
	name: string,
	open: () => Promise<{ store: StoreInput; close(): Promise<void> }>,
): void {
	describe(`extraction supersedes (${name})`, () => {
		let database: Awaited<ReturnType<typeof open>> | undefined;
		let memory: MemoryClient<true>;

		beforeAll(async () => {
			database = await open();
			memory = createMemory({
				namespace: "extraction-supersede",
				store: database.store,
				// The model the shared integration database records.
				embedder: wordEmbedder("mnemocyte-integration-test", 1536, 7),
				audit: { enabled: true },
			});
			await migrate({ memory });
		});

		afterAll(async () => {
			await database?.close();
		});

		test("a move replaces the city saveMemory stored, and forgetting it removes both", async () => {
			const alice = memory.for({ entityId: "alice" });
			const tools = memoryTools({ memory: alice });
			const callOptions = {
				toolCallId: "call_1",
				messages: [],
				context: undefined,
			};
			await tools.saveMemory.execute?.(
				{ content: "Alice lives in Berlin." },
				callOptions as never,
			);
			const berlin = expectDefined((await alice.list()).memories[0]);
			expect(berlin.source).toBe("saveMemory");
			const bob = memory.for({ entityId: "bob" });
			await bob.add({ content: "Alice lives in Berlin." });

			const [lisbon] = await extractTurn(
				alice,
				"I moved, Alice lives in Lisbon now.",
				(shown) => [
					{
						key: "home_city",
						content: "Alice lives in Lisbon.",
						replaces: [refOf(shown, "Alice lives in Berlin.")],
					},
				],
				{ supersedeUnkeyed: true },
			);

			const survivor = expectDefined(lisbon);
			expect((await alice.list()).memories.map((item) => item.id)).toEqual([
				survivor.id,
			]);
			expect(
				(await alice.search({ query: "Where does Alice lives in" })).map(
					(item) => item.content,
				),
			).toEqual(["Alice lives in Lisbon."]);
			expect(await alice.get({ id: berlin.id })).toMatchObject({
				content: "Alice lives in Berlin.",
				supersededBy: survivor.id,
			});
			expect((await bob.list()).memories).toHaveLength(1);
			const { events } = await alice.listAuditLog({ memoryId: berlin.id });
			expect(events[0]).toMatchObject({
				type: "memory.superseded",
				metadata: { memoryId: berlin.id, supersededBy: survivor.id },
			});

			await tools.forgetMemory.execute?.(
				{ id: survivor.id },
				callOptions as never,
			);
			expect((await alice.stats()).memoryCount).toBe(0);
		});

		test("a key whose memory was superseded stores a new, active memory", async () => {
			const carol = memory.for({ entityId: "carol" });
			await extractTurn(carol, "Carol lives in Berlin.", () => [
				{ key: "lives_in", content: "Carol lives in Berlin.", replaces: [] },
			]);
			const [lisbon] = await extractTurn(
				carol,
				"Carol lives in Lisbon.",
				(shown) => [
					{
						key: "home_city",
						content: "Carol lives in Lisbon.",
						replaces: [refOf(shown, "Carol lives in Berlin.")],
					},
				],
			);
			const [porto] = await extractTurn(
				carol,
				"Carol lives in Porto.",
				(shown) => [
					{
						key: "lives_in",
						content: "Carol lives in Porto.",
						replaces: [refOf(shown, "Carol lives in Lisbon.")],
					},
				],
			);
			expect(porto).toMatchObject({
				key: "extracted:lives_in",
				supersededBy: null,
			});
			expect((await carol.list()).memories.map((item) => item.content)).toEqual(
				["Carol lives in Porto."],
			);
			const all = await carol.list({ includeSuperseded: true });
			expect(
				all.memories.map(({ content, supersededBy }) => ({
					content,
					supersededBy,
				})),
			).toEqual([
				{ content: "Carol lives in Porto.", supersededBy: null },
				{ content: "Carol lives in Lisbon.", supersededBy: porto?.id },
				{ content: "Carol lives in Berlin.", supersededBy: lisbon?.id },
			]);
		});
	});
}
