import { describe, expect, test } from "vitest";
import { createPostgresClient } from "../../src/memory/postgres.js";
import type { SqlExecutor } from "../../src/sql/executor.js";
import type { MemoryConfig } from "../../src/types.js";
import { expectMnemocyteError, testScope } from "../helpers.js";

interface FakeMetaRow {
	key: string;
	embeddingDimensions: number;
	embeddingModel: string | null;
	vectorType: "vector" | "halfvec";
}

interface FakeHandle {
	handle: SqlExecutor;
	getDistinctSelectCount(): number;
	getExecuteCount(): number;
	getMeta(): FakeMetaRow | null;
	getInsertCount(): number;
	getSelectCount(): number;
	getUpdateCount(): number;
}

/**
 * An executor that answers the installation-metadata statements from memory
 * and counts everything else as an "execute" (recall, duplicates, stats).
 */
function createFakeHandle(options: {
	metaRows?: FakeMetaRow[];
	storedModels?: string[];
	/** The embedding column the catalog reports. @defaultValue vector(1536) */
	column?: { dimensions: number; vectorType: string } | null;
	/** A row another process writes just before this one's INSERT. */
	concurrentRow?: FakeMetaRow;
	error?: unknown;
	executeError?: unknown;
}): FakeHandle {
	const metaRows = options.metaRows?.map((row) => ({ ...row })) ?? [];
	let distinctSelectCount = 0;
	let executeCount = 0;
	let insertCount = 0;
	let selectCount = 0;
	let updateCount = 0;
	const handle: SqlExecutor = {
		async query<Row>(sql: string, params: readonly unknown[]): Promise<Row[]> {
			if (sql.includes("FROM mnemocyte_meta")) {
				selectCount += 1;
				if (options.error) {
					throw options.error;
				}
				return metaRows.map((row) => ({ ...row })) as Row[];
			}
			if (sql.includes("a.atttypmod")) {
				const column =
					options.column === undefined
						? { dimensions: 1536, vectorType: "vector" }
						: options.column;
				return (column === null ? [] : [column]) as Row[];
			}
			if (sql.includes("INSERT INTO mnemocyte_meta")) {
				insertCount += 1;
				if (options.concurrentRow && metaRows.length === 0) {
					metaRows.push({ ...options.concurrentRow });
				}
				if (metaRows.some((row) => row.key === "installation")) {
					return [];
				}
				const [key, embeddingDimensions, embeddingModel, vectorType] = params;
				const row = {
					key,
					embeddingDimensions,
					embeddingModel,
					vectorType,
				} as FakeMetaRow;
				metaRows.push(row);
				return [{ ...row }] as Row[];
			}
			if (sql.includes("FROM pg_extension")) {
				return [{ version: "0.8.7" }] as Row[];
			}
			if (sql.includes("pg_get_expr")) {
				// content_tsv's generated expression, read before keyword search.
				return [
					{ expression: "to_tsvector('english'::regconfig, content)" },
				] as Row[];
			}
			if (sql.includes("SELECT DISTINCT embedding_model")) {
				distinctSelectCount += 1;
				return (options.storedModels ?? []).map((embeddingModel) => ({
					embeddingModel,
				})) as Row[];
			}
			if (sql.includes("UPDATE mnemocyte_meta")) {
				updateCount += 1;
				const embeddingModel = params[0];
				const meta = metaRows.find(
					(row) => row.key === "installation" && row.embeddingModel === null,
				);
				if (!meta || typeof embeddingModel !== "string") {
					return [];
				}
				meta.embeddingModel = embeddingModel;
				return [{ ...meta }] as Row[];
			}
			executeCount += 1;
			if (options.executeError) {
				throw options.executeError;
			}
			return [];
		},
		async transaction(fn) {
			return fn(handle);
		},
	};
	return {
		handle,
		getDistinctSelectCount() {
			return distinctSelectCount;
		},
		getExecuteCount() {
			return executeCount;
		},
		getMeta() {
			const meta = metaRows[0];
			return meta ? { ...meta } : null;
		},
		getInsertCount() {
			return insertCount;
		},
		getSelectCount() {
			return selectCount;
		},
		getUpdateCount() {
			return updateCount;
		},
	};
}

function createConfig(
	dimensions: number,
	embedCalls: string[],
	model = "metadata-test",
): MemoryConfig {
	return {
		embedder: {
			model,
			dimensions,
			async embed(texts) {
				embedCalls.push(...texts);
				return texts.map(() =>
					Array.from({ length: dimensions }, (_value, index) =>
						index === 0 ? 1 : 0,
					),
				);
			},
		},
	};
}

function installationMeta(
	embeddingDimensions: number,
	embeddingModel: string | null = "metadata-test",
): FakeMetaRow {
	return {
		key: "installation",
		embeddingDimensions,
		embeddingModel,
		vectorType: "vector",
	};
}

describe("Postgres metadata validation", () => {
	test("allows matching metadata and caches the successful check", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768)],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls),
			fake.handle,
		);

		await expect(
			client.search({ scope: testScope("alice"), query: "hello" }),
		).resolves.toEqual([]);
		expect(embedCalls).toEqual(["hello"]);
		expect(fake.getSelectCount()).toBe(1);

		await expect(
			client.search({ scope: testScope("alice"), query: "again" }),
		).resolves.toEqual([]);
		expect(embedCalls).toEqual(["hello", "again"]);
		expect(fake.getSelectCount()).toBe(1);
	});

	test("rejects mismatched dimensions before remember calls the embedder", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(1536)],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls),
			fake.handle,
		);

		const error = await expectMnemocyteError(
			client.add({ scope: testScope("alice"), content: "hello" }),
			"CONFIG",
			"DIMENSIONS_MISMATCH",
		);
		expect(error.message).toContain("768");
		expect(error.message).toContain("1536");
		expect(embedCalls).toEqual([]);
		// The installation row, then the switch in progress for the message.
		expect(fake.getSelectCount()).toBe(2);
	});

	test("rejects a mismatched model before write embedders are called", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, "recorded-model")],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "configured-model"),
			fake.handle,
		);

		const rememberError = await expectMnemocyteError(
			client.add({ scope: testScope("alice"), content: "hello" }),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(rememberError.message).toContain("configured-model");
		expect(rememberError.message).toContain("recorded-model");
		await expectMnemocyteError(
			client.addMany({
				scope: testScope("alice"),
				memories: [{ content: "batch" }],
			}),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(embedCalls).toEqual([]);
		expect(fake.getExecuteCount()).toBe(0);
	});

	test("rejects a mismatched model before recall calls the embedder", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, "recorded-model")],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "configured-model"),
			fake.handle,
		);

		await expectMnemocyteError(
			client.search({ scope: testScope("alice"), query: "hello" }),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(embedCalls).toEqual([]);
		expect(fake.getExecuteCount()).toBe(0);
	});

	test("rejects a mismatched model before duplicate SQL", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, "recorded-model")],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "configured-model"),
			fake.handle,
		);

		await expectMnemocyteError(
			client.findDuplicates({ scope: testScope("alice") }),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(embedCalls).toEqual([]);
		expect(fake.getExecuteCount()).toBe(0);
	});

	test("records the configured model for an empty installation", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, null)],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "first-model"),
			fake.handle,
		);

		await expect(
			client.search({ scope: testScope("alice"), query: "hello" }),
		).resolves.toEqual([]);
		expect(fake.getMeta()?.embeddingModel).toBe("first-model");
		expect(fake.getDistinctSelectCount()).toBe(1);
		expect(fake.getUpdateCount()).toBe(1);
		expect(embedCalls).toEqual(["hello"]);
	});

	test("infers and records a single historical model", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, null)],
			storedModels: ["historical-model"],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "historical-model"),
			fake.handle,
		);

		await expect(
			client.search({ scope: testScope("alice"), query: "hello" }),
		).resolves.toEqual([]);
		expect(fake.getMeta()?.embeddingModel).toBe("historical-model");
		expect(embedCalls).toEqual(["hello"]);
	});

	test("records one historical model before rejecting a different configured model", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, null)],
			storedModels: ["historical-model"],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "configured-model"),
			fake.handle,
		);

		await expectMnemocyteError(
			client.search({ scope: testScope("alice"), query: "hello" }),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(fake.getMeta()?.embeddingModel).toBe("historical-model");
		expect(embedCalls).toEqual([]);
	});

	test("rejects mixed historical models as a migration error", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(768, null)],
			storedModels: ["model-a", "model-b"],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "model-a"),
			fake.handle,
		);

		const error = await expectMnemocyteError(
			client.findDuplicates({ scope: testScope("alice") }),
			"MIGRATION",
			"MIXED_MODELS",
		);
		expect(error.message).toContain("multiple");
		expect(fake.getMeta()?.embeddingModel).toBeNull();
		expect(fake.getUpdateCount()).toBe(0);
		expect(embedCalls).toEqual([]);
		expect(fake.getExecuteCount()).toBe(0);
	});

	test("allows non-embedding operations when metadata is incompatible", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({
			metaRows: [installationMeta(1536, "recorded-model")],
		});
		const client = createPostgresClient(
			createConfig(768, embedCalls, "configured-model"),
			fake.handle,
		);

		await expect(
			client.stats({ scope: testScope("alice") }),
		).resolves.toMatchObject({
			entityCount: 0,
			memoryCount: 0,
		});
		expect(embedCalls).toEqual([]);
		expect(fake.getSelectCount()).toBe(0);
	});

	test("reports missing or outdated metadata as a migration error before embedding", async () => {
		for (const code of ["42P01", "42703"]) {
			const embedCalls: string[] = [];
			const fake = createFakeHandle({ error: { code } });
			const client = createPostgresClient(
				createConfig(1536, embedCalls),
				fake.handle,
			);

			const error = await expectMnemocyteError(
				client.search({ scope: testScope("alice"), query: "hello" }),
				"MIGRATION",
				"SCHEMA_MISSING",
			);
			expect(error.message).toContain("Run mnemocyte migrate");
			expect(error.message).not.toContain(".sql");
			expect(error.cause).toEqual({ code });
			expect(embedCalls).toEqual([]);
		}
	});

	test("writes a missing installation row from the embedding column", async () => {
		const embedCalls: string[] = [];
		const fake = createFakeHandle({ metaRows: [] });
		const client = createPostgresClient(
			createConfig(1536, embedCalls),
			fake.handle,
		);

		await client.search({ scope: testScope("alice"), query: "hello" });
		await client.search({ scope: testScope("alice"), query: "again" });
		expect(fake.getMeta()).toEqual(installationMeta(1536));
		expect(fake.getInsertCount()).toBe(1);
		expect(embedCalls).toEqual(["hello", "again"]);
	});

	test("writes halfvec and the stored memories' model", async () => {
		const fake = createFakeHandle({
			metaRows: [],
			column: { dimensions: 3072, vectorType: "halfvec" },
			storedModels: ["metadata-test"],
		});
		const client = createPostgresClient(createConfig(3072, []), fake.handle);

		await client.search({ scope: testScope("alice"), query: "hello" });
		expect(fake.getMeta()).toEqual({
			...installationMeta(3072),
			vectorType: "halfvec",
		});
	});

	test("writes no row when the embedder or the stored memories do not fit", async () => {
		const wrongSize = createFakeHandle({ metaRows: [] });
		const sizeEmbeds: string[] = [];
		await expectMnemocyteError(
			createPostgresClient(
				createConfig(768, sizeEmbeds),
				wrongSize.handle,
			).search({ scope: testScope("alice"), query: "hello" }),
			"CONFIG",
			"DIMENSIONS_MISMATCH",
		);
		expect(wrongSize.getInsertCount()).toBe(0);
		expect(sizeEmbeds).toEqual([]);

		const mixed = createFakeHandle({
			metaRows: [],
			storedModels: ["a", "b"],
		});
		await expectMnemocyteError(
			createPostgresClient(createConfig(1536, []), mixed.handle).search({
				scope: testScope("alice"),
				query: "hello",
			}),
			"MIGRATION",
			"MIXED_MODELS",
		);
		expect(mixed.getInsertCount()).toBe(0);

		// One stored model that is not the embedder's: the row records it.
		const other = createFakeHandle({ metaRows: [], storedModels: ["other"] });
		await expectMnemocyteError(
			createPostgresClient(createConfig(1536, []), other.handle).search({
				scope: testScope("alice"),
				query: "hello",
			}),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(other.getMeta()).toEqual(installationMeta(1536, "other"));
	});

	test("reports a missing row over a column without a size before embedding", async () => {
		for (const column of [
			{ dimensions: -1, vectorType: "vector" },
			{ dimensions: -1, vectorType: "bytea" },
		]) {
			const embedCalls: string[] = [];
			const fake = createFakeHandle({ metaRows: [], column });
			const client = createPostgresClient(
				createConfig(1536, embedCalls),
				fake.handle,
			);

			const error = await expectMnemocyteError(
				client.search({ scope: testScope("alice"), query: "hello" }),
				"MIGRATION",
				"INSTALLATION_INVALID",
			);
			expect(error.message).toContain('no "installation" row');
			expect(error.message).toContain(column.vectorType);
			expect(fake.getInsertCount()).toBe(0);
			expect(embedCalls).toEqual([]);
		}
	});

	test("a missing memories table is a missing schema", async () => {
		const fake = createFakeHandle({ metaRows: [], column: null });
		await expectMnemocyteError(
			createPostgresClient(createConfig(1536, []), fake.handle).search({
				scope: testScope("alice"),
				query: "hello",
			}),
			"MIGRATION",
			"SCHEMA_MISSING",
		);
	});

	test("reads back the row another process wrote first", async () => {
		const fake = createFakeHandle({
			metaRows: [],
			concurrentRow: installationMeta(1536, "first-writer"),
		});
		await expectMnemocyteError(
			createPostgresClient(createConfig(1536, []), fake.handle).search({
				scope: testScope("alice"),
				query: "hello",
			}),
			"CONFIG",
			"MODEL_MISMATCH",
		);
		expect(fake.getMeta()).toEqual(installationMeta(1536, "first-writer"));
	});

	test("wraps expected query failures in MnemocyteError", async () => {
		const embedCalls: string[] = [];
		const migrationFailure = createFakeHandle({
			metaRows: [installationMeta(1536)],
			executeError: { code: "42P01" },
		});
		const migrationClient = createPostgresClient(
			createConfig(1536, embedCalls),
			migrationFailure.handle,
		);
		await expectMnemocyteError(
			migrationClient.search({ scope: testScope("alice"), query: "hello" }),
			"MIGRATION",
			"SCHEMA_MISSING",
		);

		const dbFailure = createFakeHandle({
			metaRows: [installationMeta(1536)],
			executeError: { code: "57P01" },
		});
		const dbClient = createPostgresClient(
			createConfig(1536, embedCalls),
			dbFailure.handle,
		);
		await expectMnemocyteError(
			dbClient.search({ scope: testScope("alice"), query: "hello" }),
			"DB",
		);
	});
});
