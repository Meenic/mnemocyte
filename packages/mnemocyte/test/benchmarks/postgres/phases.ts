import {
	createMemory,
	type Embedder,
	migrate,
	setTextSearchConfig,
} from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { expect } from "vitest";
import { MIGRATIONS } from "../../../src/db/migrations/bundled.js";
import { splitStatements } from "../../../src/db/migrations/runner.js";
import {
	buildNextIndex,
	listReembedPending,
	NEXT_EMBEDDING_INDEX,
	startReembed,
	swapReembed,
	writeReembedded,
} from "../../../src/db/queries/reembed.js";
import { selectMemoryColumns } from "../../../src/db/rows.js";
import { postgresScope } from "../../../src/db/scope.js";
import { createSqlParams } from "../../../src/db/sql.js";
import {
	DEFAULT_TABLES,
	LEGACY_SCOPE_KEY_INDEX,
	SCOPE_KEY_INDEX,
	sqlStringLiteral,
} from "../../../src/db/tables.js";
import { changeTextSearchStatements } from "../../../src/db/text-search.js";
import { encodeListCursor } from "../../../src/memory/cursor.js";
import type { SqlExecutor, SqlStatement } from "../../../src/sql/executor.js";
import { expectDefined } from "../../helpers.js";
import {
	capture,
	createRecorder,
	findStatement,
	type Measurement,
	measure,
	rolledBack,
	runRolledBack,
} from "./explain.js";
import type { Report } from "./report.js";
import {
	BENCH_MODEL,
	type EntitySpec,
	formatBytes,
	HOT_MEMORY,
	relationSizes,
	resetSchema,
	seedEvents,
	seedMemories,
} from "./seed.js";

export interface BenchContext {
	/** One connection: session settings and `random()`'s seed stay on it. */
	db: SqlExecutor;
	report: Report;
	/** Measured runs per case, after one warm-up run. */
	runs: number;
	/** Multiplies entity sizes and event counts; 1 is the documented dataset. */
	scale: number;
}

const NAMESPACE = "bench";
const LARGE = "large";
const MID = "mid";
const SMALL = "small_0042";
const QUERY = "w20";
const INDEX = {
	scope: "mnemocyte_memories_scope_idx",
	scopeKey: SCOPE_KEY_INDEX,
	legacyScopeKey: LEGACY_SCOPE_KEY_INDEX,
	superseded: "mnemocyte_memories_superseded_by_idx",
	tsv: "mnemocyte_memories_content_tsv_idx",
	hnsw: "mnemocyte_memories_embedding_hnsw_idx",
	events: "mnemocyte_events_scope_time_idx",
	eventMemory: "mnemocyte_events_memory_idx",
	pkey: "mnemocyte_memories_pkey",
} as const;
const drop = (index: string) => `DROP INDEX ${index}`;

/** mulberry32: a seeded generator in [0, 1). */
function generator(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function scaled(ctx: BenchContext, size: number, minimum = 1): number {
	return Math.max(minimum, Math.round(size * ctx.scale));
}

function entities(
	ctx: BenchContext,
	{
		large,
		mid,
		smallCount,
	}: { large: number; mid: number; smallCount: number },
): EntitySpec[] {
	return [
		{ entityId: LARGE, size: scaled(ctx, large, 20) },
		{ entityId: MID, size: scaled(ctx, mid, 20) },
		...Array.from(
			{ length: Math.max(50, Math.round(smallCount * ctx.scale)) },
			(_, n) => ({
				entityId: `small_${String(n).padStart(4, "0")}`,
				size: 100,
			}),
		),
	];
}

/**
 * A memory client over a recording executor. Every embedding it is asked
 * for is `base` plus the in-cluster noise of the seeded data, so a query
 * lands near one stored memory's cluster and an `addMany` writes vectors
 * that look like stored ones.
 */
function benchClient(
	ctx: BenchContext,
	dimensions: number,
	model: string = BENCH_MODEL,
) {
	const recorder = createRecorder(ctx.db);
	const random = generator(11);
	let base: number[] = Array.from({ length: dimensions }, () => 0);
	const embedder: Embedder = {
		model,
		dimensions,
		async embed(texts) {
			return texts.map(() => base.map((x) => x + (random() * 1.6 - 0.8)));
		},
	};
	const memory = createMemory({
		namespace: NAMESPACE,
		store: postgresStore({ client: recorder.executor }),
		embedder,
	});
	return {
		recorder,
		memory,
		setBase(vector: number[]) {
			base = vector;
		},
	};
}

async function storedVector(
	db: SqlExecutor,
	entityId: string,
	offset: number,
): Promise<number[]> {
	const [row] = await db.query<{ v: string }>(
		`SELECT embedding::text AS v FROM mnemocyte_memories
		WHERE namespace = $1 AND entity_id = $2 AND superseded_by IS NULL
		ORDER BY id
		OFFSET $3::int % (SELECT greatest(1, count(*)) FROM mnemocyte_memories
			WHERE namespace = $1 AND entity_id = $2 AND superseded_by IS NULL)
		LIMIT 1`,
		[NAMESPACE, entityId, offset],
	);
	if (!row) {
		throw new Error(`No memory at offset ${offset} of ${entityId}.`);
	}
	return JSON.parse(row.v) as number[];
}

async function memoryIdAt(
	db: SqlExecutor,
	entityId: string,
	where: string,
): Promise<string> {
	const [row] = await db.query<{ id: string }>(
		`SELECT id::text AS id FROM mnemocyte_memories
		WHERE namespace = $1 AND entity_id = $2 AND ${where}
		ORDER BY id LIMIT 1`,
		[NAMESPACE, entityId],
	);
	if (!row) {
		throw new Error(`No memory of ${entityId} where ${where}.`);
	}
	return row.id;
}

/** Server version and the settings that decide the plans and timings. */
export async function describeServer(ctx: BenchContext): Promise<void> {
	const [server] = await ctx.db.query<Record<string, string>>(
		`SELECT current_setting('server_version') AS postgres,
			coalesce(
				(SELECT extversion FROM pg_extension WHERE extname = 'vector'),
				(SELECT default_version FROM pg_available_extensions WHERE name = 'vector') || ' (available)'
			) AS pgvector,
			current_setting('shared_buffers') AS shared_buffers,
			current_setting('work_mem') AS work_mem,
			current_setting('maintenance_work_mem') AS maintenance_work_mem,
			current_setting('effective_cache_size') AS effective_cache_size,
			current_setting('max_parallel_workers_per_gather') AS parallel_per_gather,
			current_setting('max_parallel_maintenance_workers') AS parallel_maintenance,
			current_setting('jit') AS jit,
			current_setting('random_page_cost') AS random_page_cost`,
		[],
	);
	ctx.report.note(
		`Server: ${Object.entries(server ?? {})
			.map(([key, value]) => `${key} ${value}`)
			.join(", ")}`,
	);
}

async function noteSizes(ctx: BenchContext): Promise<void> {
	const sizes = await relationSizes(ctx.db);
	ctx.report.note(
		`Sizes: ${sizes.map((s) => `${s.name} ${formatBytes(s.bytes)}`).join(", ")}`,
	);
}

async function setupMemories(
	ctx: BenchContext,
	dimensions: number,
	specs: EntitySpec[],
): Promise<void> {
	const vectorType = dimensions > 2000 ? "halfvec" : "vector";
	await resetSchema(ctx.db);
	await migrate({
		store: postgresStore({ client: ctx.db }),
		dimensions,
		createExtension: true,
	});
	const seeded = await seedMemories(ctx.db, {
		namespace: NAMESPACE,
		dimensions,
		vectorType,
		entities: specs,
	});
	ctx.report.note(
		`${seeded.rows} memories at ${dimensions} dimensions (${vectorType}): ${specs
			.slice(0, 2)
			.map((s) => `${s.entityId} ${s.size}`)
			.join(
				", ",
			)}, ${specs.length - 2} entities of 100. Load ${(seeded.loadMs / 1000).toFixed(1)} s, VACUUM FULL ${(seeded.vacuumMs / 1000).toFixed(1)} s, HNSW build ${(seeded.hnswBuildMs / 1000).toFixed(1)} s (maintenance_work_mem 1GB).`,
	);
	await noteSizes(ctx);
}

type Client = ReturnType<typeof benchClient>;

interface SearchStatements {
	settings: SqlStatement;
	vector: SqlStatement;
	lexical: SqlStatement;
}

async function searchStatements(
	client: Client,
	entityId: string,
	extra: { kinds?: ["instruction"] } = {},
): Promise<SearchStatements> {
	client.recorder.clear();
	await client.memory.search({
		scope: { entityId },
		query: QUERY,
		limit: 10,
		...extra,
	});
	const { log } = client.recorder;
	return {
		settings: findStatement(log, "hnsw.iterative_scan"),
		vector: findStatement(log, '"vectorDistance"'),
		lexical: findStatement(log, '"lexicalScore"'),
	};
}

const EXACT: SqlStatement = {
	sql: "SET LOCAL enable_indexscan = off",
	params: [],
};

/** `hnsw.ef_search` values the search sweep compares with the library's. */
const EF_SEARCH_SWEEP = [40, 100, 150, 200, 300, 400] as const;

/**
 * Measured runs, after one warm-up, for `findDuplicates` on the HNSW path,
 * which takes about 30 s per run at full scale.
 */
const HNSW_DUPLICATE_RUNS = 3;

type IterativeScan = "strict_order" | "relaxed_order";
const ITERATIVE_SCANS: readonly IterativeScan[] = [
	"strict_order",
	"relaxed_order",
];

/** The library's settings statement with another `hnsw.iterative_scan`. */
function withIterativeScan(
	settings: SqlStatement,
	iterativeScan: IterativeScan,
): SqlStatement {
	const pattern = /'(strict|relaxed)_order'/;
	if (!pattern.test(settings.sql)) {
		throw new Error(`No iterative_scan value in: ${settings.sql}`);
	}
	return {
		sql: settings.sql.replace(pattern, `'${iterativeScan}'`),
		params: settings.params,
	};
}

/** The library's search vector statement: a query re-sorted outside its CTE. */
const RELAXED_SEARCH =
	/^WITH nearest AS MATERIALIZED \(([\s\S]*)\)\s*SELECT \* FROM nearest ORDER BY "vectorDistance" \+ 0$/;

/**
 * The search vector statement for `iterative_scan`: as the library sends it
 * for `relaxed_order` (in a materialized CTE whose rows are sorted again,
 * since a relaxed scan can return them slightly out of order); for
 * `strict_order` the query inside the CTE alone, as the library sent it
 * before it used `relaxed_order`.
 */
function vectorStatementFor(
	vector: SqlStatement,
	iterativeScan: IterativeScan,
): SqlStatement {
	const inner = RELAXED_SEARCH.exec(vector.sql.trim())?.[1];
	if (inner === undefined) {
		throw new Error(`Unexpected search vector statement: ${vector.sql}`);
	}
	return iterativeScan === "relaxed_order"
		? vector
		: { sql: inner.trim(), params: vector.params };
}

type SearchRow = { id: string; vectorDistance: number | string };

function sumDistance(rows: readonly SearchRow[]): number {
	return rows.reduce((sum, row) => sum + Number(row.vectorDistance), 0);
}

function percentile(values: readonly number[], p: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	return (
		sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0
	);
}

/**
 * Latency and recall of the search vector query per `hnsw.iterative_scan`
 * and `hnsw.ef_search`, over `queries` query vectors near stored memories of
 * the entity. For each ordering ({@link vectorStatementFor}) and each value
 * (the library's own first, then {@link EF_SEARCH_SWEEP}) one row: the
 * median and p90 over the queries of each query's median execution time
 * (`measure`, warm), the mean buffers, the share of the exact nearest rows
 * (index scans off, so the scope's rows are read and sorted) the index
 * returned, and how much farther the returned rows are on average (the mean
 * distance of the returned rows over that of the exact ones).
 */
async function searchSweep(
	ctx: BenchContext,
	client: Client,
	section: string,
	entityId: string,
	options: { queries: number; kinds?: ["instruction"] },
): Promise<void> {
	const label = options.kinds ? `${entityId}, kinds: instruction` : entityId;
	const extra = options.kinds ? { kinds: options.kinds } : {};
	const cases: Array<{
		settings: SqlStatement;
		vector: SqlStatement;
		exact: SearchRow[];
	}> = [];
	for (let n = 0; n < options.queries; n += 1) {
		client.setBase(await storedVector(ctx.db, entityId, n * 97));
		const { settings, vector } = await searchStatements(
			client,
			entityId,
			extra,
		);
		const exact = await runRolledBack<SearchRow>(ctx.db, vector, [
			settings,
			EXACT,
		]);
		cases.push({ settings, vector, exact });
	}
	const library = cases[0]?.settings.params[0];
	const values = ITERATIVE_SCANS.flatMap((iterativeScan) => [
		{
			variant: `${iterativeScan}, library (ef_search ${String(library)})`,
			iterativeScan,
			efSearch: undefined,
		},
		...EF_SEARCH_SWEEP.map((efSearch) => ({
			variant: `${iterativeScan}, ef_search ${efSearch}`,
			iterativeScan,
			efSearch,
		})),
	]);
	for (const { variant, iterativeScan, efSearch } of values) {
		const times: number[] = [];
		const plans = new Map<string, number>();
		let buffers = 0;
		let found = 0;
		let wanted = 0;
		let approximateDistance = 0;
		let exactDistance = 0;
		for (const { settings: own, vector: recorded, exact } of cases) {
			const ordered = withIterativeScan(own, iterativeScan);
			const settings =
				efSearch === undefined
					? ordered
					: { sql: ordered.sql, params: [String(efSearch)] };
			const vector = vectorStatementFor(recorded, iterativeScan);
			const m = await measure(ctx.db, vector, {
				prelude: [settings],
				runs: ctx.runs,
			});
			times.push(m.executionMs);
			const plan = [...m.scans, ...m.sorts].join(", ");
			plans.set(plan, (plans.get(plan) ?? 0) + 1);
			buffers += m.hit + m.read;
			const approximate = await runRolledBack<SearchRow>(ctx.db, vector, [
				settings,
			]);
			const ids = new Set(approximate.map((row) => row.id));
			wanted += exact.length;
			found += exact.filter((row) => ids.has(row.id)).length;
			approximateDistance += sumDistance(approximate);
			exactDistance += sumDistance(exact);
		}
		const gap = (approximateDistance / Math.max(1e-9, exactDistance) - 1) * 100;
		ctx.report.add(section, {
			case: `sweep, ${label}`,
			variant,
			note: `median ${percentile(times, 0.5).toFixed(2)} ms, p90 ${percentile(times, 0.9).toFixed(2)} ms, mean ${Math.round(buffers / cases.length)} buffers; ${found} of ${wanted} exact rows (${((found / Math.max(1, wanted)) * 100).toFixed(1)}%), ${gap.toFixed(2)}% farther; ${cases.length} queries; plans: ${[
				...plans,
			]
				.map(([plan, count]) => `${plan} ×${count}`)
				.join("; ")}`,
		});
	}
}

async function duplicateStatements(
	client: Client,
	entityId: string,
): Promise<{ settings: SqlStatement; pairs: SqlStatement }> {
	client.recorder.clear();
	await client.memory.findDuplicates({ scope: { entityId }, limit: 1000 });
	const { log } = client.recorder;
	return {
		settings: findStatement(log, "hnsw.iterative_scan"),
		pairs: findStatement(log, "CROSS JOIN LATERAL"),
	};
}

async function duplicates(
	ctx: BenchContext,
	client: Client,
	section: string,
	entityId: string,
	options: { runs: number; recall: boolean },
): Promise<{ measurement: Measurement; exact?: number }> {
	const { settings, pairs } = await duplicateStatements(client, entityId);
	const m = await measure(ctx.db, pairs, {
		prelude: [settings],
		runs: options.runs,
		cold: options.runs === 1,
	});
	ctx.report.add(section, {
		case: `findDuplicates, ${entityId}`,
		variant: "default",
		measurement: m,
	});
	if (options.recall) {
		const count = async (prelude: SqlStatement[]) =>
			(await runRolledBack(ctx.db, pairs, prelude)).length;
		const exact = await count([settings, EXACT]);
		for (const iterativeScan of ITERATIVE_SCANS) {
			const ordered = withIterativeScan(settings, iterativeScan);
			// Neighbors may come out of order under relaxed_order; the pairs
			// are thresholded, grouped and sorted afterwards, so no CTE.
			ctx.report.add(section, {
				case: `findDuplicates, ${entityId}`,
				variant: iterativeScan,
				measurement: await measure(ctx.db, pairs, {
					prelude: [ordered],
					runs: options.runs,
				}),
			});
			const approximate = await count([ordered]);
			ctx.report.add(section, {
				case: `findDuplicates, ${entityId}`,
				variant: `${iterativeScan}, recall`,
				note: `${approximate} pairs; exact (index scans off): ${exact}`,
			});
		}
		return { measurement: m, exact };
	}
	return { measurement: m };
}

/**
 * `experimental.findDuplicatesPage` over the whole entity through the
 * library, one page after another with the default batch size, timed by
 * wall clock (round trip included). Then the middle page's statement under
 * `EXPLAIN (ANALYZE, BUFFERS)`, and the same statement with the re-check
 * that keeps a cross-page pair once short-circuited (`true OR NOT EXISTS`,
 * so its parameters keep their types), which is what the re-check costs.
 * Returns the pairs of the run, best first, by pair key.
 */
async function duplicatePages(
	ctx: BenchContext,
	client: Client,
	section: string,
	entityId: string,
): Promise<string[]> {
	const times: number[] = [];
	const pairs: Array<{ key: string; similarity: number }> = [];
	const cursors: Array<string | undefined> = [];
	let compared = 0;
	let cursor: string | undefined;
	const started = performance.now();
	do {
		cursors.push(cursor);
		const pageStarted = performance.now();
		const page = await client.memory.experimental.findDuplicatesPage({
			scope: { entityId },
			...(cursor === undefined ? {} : { cursor }),
		});
		times.push(performance.now() - pageStarted);
		compared += page.compared;
		for (const pair of page.pairs) {
			pairs.push({
				key: `${pair.a.id} ${pair.b.id}`,
				similarity: pair.similarity,
			});
		}
		cursor = page.nextCursor ?? undefined;
	} while (cursor !== undefined);
	const total = performance.now() - started;
	const unique = new Set(pairs.map((pair) => pair.key)).size;
	ctx.report.add(section, {
		case: `findDuplicatesPage, ${entityId}`,
		variant: "all pages (wall clock)",
		note: `${times.length} pages, ${compared} memories compared; page median ${(percentile(times, 0.5) / 1000).toFixed(2)} s, slowest ${(Math.max(...times) / 1000).toFixed(2)} s; total ${(total / 1000).toFixed(1)} s; ${pairs.length} pairs, ${unique} distinct`,
	});
	expect(unique).toBe(pairs.length);

	client.recorder.clear();
	const middle = cursors[Math.floor((cursors.length - 1) / 2)];
	await client.memory.experimental.findDuplicatesPage({
		scope: { entityId },
		...(middle === undefined ? {} : { cursor: middle }),
	});
	const { log } = client.recorder;
	const settings = findStatement(log, "hnsw.iterative_scan");
	const statement = findStatement(log, "compared AS MATERIALIZED");
	const m = await measure(ctx.db, statement, {
		prelude: [settings],
		runs: HNSW_DUPLICATE_RUNS,
	});
	ctx.report.add(section, {
		case: `findDuplicatesPage, ${entityId}`,
		variant: "middle page",
		measurement: m,
	});
	if (ctx.scale === 1 && entityId === LARGE) {
		expect(m.indexes).toContain(INDEX.hnsw);
	}
	const owner = /neighbor_id > from_id(\s*OR NOT EXISTS)/;
	if (!owner.test(statement.sql)) {
		throw new Error(`No re-check in: ${statement.sql}`);
	}
	ctx.report.add(section, {
		case: `findDuplicatesPage, ${entityId}`,
		variant: "middle page, no re-check",
		measurement: await measure(
			ctx.db,
			{ sql: statement.sql.replace(owner, "true$1"), params: statement.params },
			{ prelude: [settings], runs: HNSW_DUPLICATE_RUNS },
		),
	});
	return pairs
		.sort(
			(x, y) =>
				y.similarity - x.similarity ||
				(x.key < y.key ? -1 : x.key > y.key ? 1 : 0),
		)
		.map((pair) => pair.key);
}

/** Search and duplicates on `halfvec(3072)`. */
export async function halfvecPhase(ctx: BenchContext): Promise<void> {
	const section = "halfvec(3072)";
	await setupMemories(
		ctx,
		3072,
		entities(ctx, { large: 30_000, mid: 2_000, smallCount: 100 }),
	);
	const client = benchClient(ctx, 3072);
	client.setBase(await storedVector(ctx.db, LARGE, 0));
	for (const entityId of [SMALL, LARGE]) {
		const { settings, vector } = await searchStatements(client, entityId);
		ctx.report.add(section, {
			case: `vector search, ${entityId}`,
			variant: "default",
			measurement: await measure(ctx.db, vector, {
				prelude: [settings],
				runs: ctx.runs,
			}),
		});
	}
	const { settings, vector } = await searchStatements(client, LARGE);
	ctx.report.add(section, {
		case: `vector search, ${LARGE}`,
		variant: "no HNSW",
		measurement: await measure(ctx.db, vector, {
			prelude: [settings],
			setup: [drop(INDEX.hnsw)],
			runs: ctx.runs,
		}),
	});
	await searchSweep(ctx, client, section, LARGE, { queries: 20 });
	await searchSweep(ctx, client, section, LARGE, {
		queries: 20,
		kinds: ["instruction"],
	});
	await duplicates(ctx, client, section, MID, { runs: ctx.runs, recall: true });
}

/** Every default index on `vector(1536)`, with and without it. */
export async function vectorPhase(ctx: BenchContext): Promise<void> {
	await setupMemories(
		ctx,
		1536,
		entities(ctx, { large: 30_000, mid: 2_000, smallCount: 1_000 }),
	);
	const client = benchClient(ctx, 1536);
	const { db, runs } = ctx;
	client.setBase(await storedVector(db, LARGE, 0));

	// Vector search: HNSW and the scope index.
	let section = "vector search";
	for (const entityId of [SMALL, MID, LARGE]) {
		const { settings, vector } = await searchStatements(client, entityId);
		const m = await measure(db, vector, { prelude: [settings], runs });
		ctx.report.add(section, {
			case: entityId,
			variant: "default",
			measurement: m,
		});
		if (entityId === SMALL && ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.scope);
		}
	}
	{
		const { settings, vector } = await searchStatements(client, LARGE);
		ctx.report.add(section, {
			case: LARGE,
			variant: "no HNSW",
			measurement: await measure(db, vector, {
				prelude: [settings],
				setup: [drop(INDEX.hnsw)],
				runs,
			}),
		});
		const filtered = await searchStatements(client, LARGE, {
			kinds: ["instruction"],
		});
		ctx.report.add(section, {
			case: `${LARGE}, kinds: instruction`,
			variant: "default",
			measurement: await measure(db, filtered.vector, {
				prelude: [filtered.settings],
				runs,
			}),
		});
		const small = await searchStatements(client, SMALL);
		ctx.report.add(section, {
			case: SMALL,
			variant: "no scope index",
			measurement: await measure(db, small.vector, {
				prelude: [small.settings],
				setup: [drop(INDEX.scope)],
				runs,
			}),
		});
		await searchSweep(ctx, client, section, LARGE, { queries: 20 });
		await searchSweep(ctx, client, section, LARGE, {
			queries: 20,
			kinds: ["instruction"],
		});
	}

	// Keyword search: the GIN index, and the rejected kind index.
	section = "keyword search";
	const kindIndex =
		"CREATE INDEX mnemocyte_bench_kind_idx ON mnemocyte_memories (namespace, entity_id, kind)";
	for (const entityId of [SMALL, LARGE]) {
		const { lexical } = await searchStatements(client, entityId);
		const m = await measure(db, lexical, { runs });
		ctx.report.add(section, {
			case: entityId,
			variant: "default",
			measurement: m,
		});
		if (entityId === LARGE && ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.tsv);
		}
		ctx.report.add(section, {
			case: entityId,
			variant: "no GIN",
			measurement: await measure(db, lexical, {
				setup: [drop(INDEX.tsv)],
				runs,
			}),
		});
		const filtered = await searchStatements(client, entityId, {
			kinds: ["instruction"],
		});
		ctx.report.add(section, {
			case: `${entityId}, kinds: instruction`,
			variant: "default",
			measurement: await measure(db, filtered.lexical, { runs }),
		});
		ctx.report.add(section, {
			case: `${entityId}, kinds: instruction`,
			variant: "+ (namespace, entity_id, kind)",
			measurement: await measure(db, filtered.lexical, {
				setup: [kindIndex],
				runs,
			}),
		});
	}

	// list pages and get by id. No index can serve the list order:
	// `date_trunc('milliseconds', created_at)` on a timestamptz is not
	// immutable, so it cannot be indexed.
	section = "list and get";
	const [middle] = await db.query<{ created_at: Date | string; id: string }>(
		`SELECT created_at, id::text AS id FROM mnemocyte_memories
		WHERE namespace = $1 AND entity_id = $2
		ORDER BY created_at DESC, id DESC OFFSET $3 LIMIT 1`,
		[NAMESPACE, LARGE, Math.floor(scaled(ctx, 30_000, 20) / 2)],
	);
	if (!middle) {
		throw new Error("No middle row in the large entity.");
	}
	const pages: Array<[string, string, string | undefined]> = [
		[`${SMALL}, first page`, SMALL, undefined],
		[`${LARGE}, first page`, LARGE, undefined],
		[
			`${LARGE}, middle page`,
			LARGE,
			encodeListCursor({
				createdAt: new Date(middle.created_at),
				id: middle.id,
			}),
		],
	];
	for (const [label, entityId, cursor] of pages) {
		client.recorder.clear();
		await client.memory.list({
			scope: { entityId },
			limit: 50,
			...(cursor ? { cursor } : {}),
		});
		const statement = findStatement(
			client.recorder.log,
			"FROM mnemocyte_memories",
		);
		const m = await measure(db, statement, { runs });
		ctx.report.add(section, {
			case: `list, ${label}`,
			variant: "default",
			measurement: m,
		});
		if (ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.scope);
		}
	}
	{
		const id = await memoryIdAt(db, SMALL, "superseded_by IS NULL");
		client.recorder.clear();
		await client.memory.get({ scope: { entityId: SMALL }, id });
		const statement = findStatement(
			client.recorder.log,
			"FROM mnemocyte_memories",
		);
		ctx.report.add(section, {
			case: "get by id",
			variant: "default",
			measurement: await measure(db, statement, { runs }),
		});
	}

	// Audit pages: the events scope index read backwards.
	section = "audit log";
	for (const entityId of [SMALL, LARGE]) {
		client.recorder.clear();
		await client.memory.listAuditLog({ scope: { entityId }, limit: 50 });
		const statement = findStatement(
			client.recorder.log,
			"FROM mnemocyte_events",
		);
		const m = await measure(db, statement, { runs });
		ctx.report.add(section, {
			case: `listAuditLog, ${entityId}`,
			variant: "default",
			measurement: m,
		});
		if (ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.events);
		}
		ctx.report.add(section, {
			case: `listAuditLog, ${entityId}`,
			variant: "no events index",
			measurement: await measure(db, statement, {
				setup: [drop(INDEX.events)],
				runs,
			}),
		});
	}

	// Duplicates: one HNSW scan per memory, or the scope index and a sort.
	section = "findDuplicates";
	await duplicates(ctx, client, section, SMALL, { runs, recall: true });
	const { exact } = await duplicates(ctx, client, section, MID, {
		runs,
		recall: true,
	});
	{
		// Without the scope index the planner has only HNSW for the lateral
		// kNN, which shows what that path costs for a mid-sized scope and
		// where the iterative scan's ordering matters: the scope filter runs
		// after each index scan. Exact pairs do not depend on indexes, so
		// they come from the run above. Each ordering gets a warm-up run, so
		// the second does not start with the first one's cache.
		const { settings, pairs } = await duplicateStatements(client, MID);
		for (const iterativeScan of ITERATIVE_SCANS) {
			const ordered = withIterativeScan(settings, iterativeScan);
			ctx.report.add(section, {
				case: `findDuplicates, ${MID}`,
				variant: `no scope index (HNSW path), ${iterativeScan}`,
				measurement: await measure(db, pairs, {
					prelude: [ordered],
					setup: [drop(INDEX.scope)],
					runs: HNSW_DUPLICATE_RUNS,
				}),
			});
			const found = await rolledBack(db, async (tx) => {
				await tx.query(drop(INDEX.scope), []);
				await tx.query(ordered.sql, ordered.params);
				return (await tx.query(pairs.sql, pairs.params)).length;
			});
			ctx.report.add(section, {
				case: `findDuplicates, ${MID}`,
				variant: `no scope index, ${iterativeScan}, recall`,
				note: `${found} pairs; exact (index scans off): ${exact ?? "not measured"}`,
			});
		}
	}
	await duplicates(ctx, client, section, LARGE, { runs: 1, recall: false });

	// Pages: each call bounded, every pair once. The mid entity's pairs are
	// compared with the exact ones; the large entity's best 1,000 with one
	// findDuplicates call, the most it returns.
	{
		const pages = await duplicatePages(ctx, client, section, MID);
		ctx.report.add(section, {
			case: `findDuplicatesPage, ${MID}`,
			variant: "recall",
			note: `${pages.length} pairs; exact (index scans off): ${exact ?? "not measured"}`,
		});
	}
	{
		const pages = await duplicatePages(ctx, client, section, LARGE);
		const started = performance.now();
		const whole = await client.memory.findDuplicates({
			scope: { entityId: LARGE },
			limit: 1000,
		});
		const ms = performance.now() - started;
		const best = new Set(pages.slice(0, whole.length));
		const shared = whole.filter((pair) =>
			best.has(`${pair.a.id} ${pair.b.id}`),
		).length;
		ctx.report.add(section, {
			case: `findDuplicatesPage, ${LARGE}`,
			variant: "against findDuplicates",
			note: `${pages.length} pairs in all pages; findDuplicates (limit 1000, ${(ms / 1000).toFixed(1)} s wall clock) returned ${whole.length}, ${shared} of them among the pages' best ${best.size}`,
		});
	}

	// Deletes: the superseded_by index serves the foreign-key check and the
	// dependents check.
	section = "delete and prune";
	{
		const id = await memoryIdAt(
			db,
			LARGE,
			`superseded_by IS NULL AND key IS NULL AND NOT EXISTS (
				SELECT 1 FROM mnemocyte_memories AS d
				WHERE d.superseded_by = mnemocyte_memories.id)`,
		);
		client.recorder.block((s) =>
			s.sql.includes("DELETE FROM mnemocyte_memories"),
		);
		const statement = await capture(() =>
			client.memory.delete({ scope: { entityId: LARGE }, id }),
		);
		client.recorder.block(undefined);
		const m = await measure(db, statement, { runs });
		ctx.report.add(section, {
			case: `delete one, ${LARGE}`,
			variant: "default",
			measurement: m,
		});
		if (ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.superseded);
		}
		// The foreign-key trigger fires only when the row was deleted.
		expect(m.triggerMs).toBeGreaterThan(0);
		ctx.report.add(section, {
			case: `delete one, ${LARGE}`,
			variant: "no superseded_by index",
			measurement: await measure(db, statement, {
				setup: [drop(INDEX.superseded)],
				runs,
			}),
		});
	}
	{
		client.recorder.block((s) =>
			s.sql.includes("DELETE FROM mnemocyte_memories"),
		);
		const statement = await capture(() =>
			client.memory.prune({ scope: { entityId: LARGE }, superseded: true }),
		);
		client.recorder.block(undefined);
		ctx.report.add(section, {
			case: `prune superseded, ${LARGE}`,
			variant: "default",
			measurement: await measure(db, statement, { runs }),
		});
		ctx.report.add(section, {
			case: `prune superseded, ${LARGE}`,
			variant: "no superseded_by index",
			measurement: await measure(db, statement, {
				setup: [drop(INDEX.superseded)],
				runs: 1,
				cold: true,
			}),
		});
	}

	// Writes: what each index costs a 250-row addMany chunk, and the keyed
	// upsert's arbiter.
	section = "writes";
	{
		client.recorder.block((s) =>
			s.sql.includes("INSERT INTO mnemocyte_memories"),
		);
		const upsert = await capture(() =>
			client.memory.add({
				scope: { entityId: LARGE },
				key: "k3",
				content: "w20 w35 keyed",
			}),
		);
		const chunk = await capture(() =>
			client.memory.addMany({
				scope: { entityId: LARGE },
				memories: Array.from({ length: 250 }, (_, n) => ({
					content: `w${n % 50} w${(n * 7) % 300} benchmark insert ${n}`,
					tags: [`t${n % 20}`],
				})),
			}),
		);
		client.recorder.block(undefined);
		const m = await measure(db, upsert, { runs });
		ctx.report.add(section, {
			case: "keyed add (existing key)",
			variant: "default",
			measurement: m,
		});
		if (ctx.scale === 1) {
			expect(m.arbiters).toContain(
				INDEX.scopeKey.replace("mnemocyte_memories_", ""),
			);
		}
		const variants: Array<[string, string[]]> = [
			["default", []],
			["no HNSW", [drop(INDEX.hnsw)]],
			["no GIN", [drop(INDEX.tsv)]],
			["no scope index", [drop(INDEX.scope)]],
			["no superseded_by index", [drop(INDEX.superseded)]],
			[
				"no HNSW, GIN or btrees but the key",
				[
					drop(INDEX.hnsw),
					drop(INDEX.tsv),
					drop(INDEX.scope),
					drop(INDEX.superseded),
				],
			],
		];
		for (const [variant, setup] of variants) {
			ctx.report.add(section, {
				case: "addMany, 250 rows",
				variant,
				measurement: await measure(db, chunk, { setup, runs }),
			});
		}
	}
}

/**
 * `pruneAuditLog` over a large backlog: whole runs, and the middle batch of
 * each, measured in a rolled-back transaction before it runs for real, so it
 * sees the dead index entries of the batches before it.
 */
export async function auditPhase(ctx: BenchContext): Promise<void> {
	const section = "pruneAuditLog";
	const total = scaled(ctx, 1_000_000, 10_000);
	await resetSchema(ctx.db);
	await migrate({ store: postgresStore({ client: ctx.db }), dimensions: 1536 });
	const recorder = createRecorder(ctx.db);
	const memory = createMemory({
		store: postgresStore({ client: recorder.executor }),
		embedder: {
			model: BENCH_MODEL,
			dimensions: 1536,
			async embed(texts) {
				return texts.map(() => []);
			},
		},
	});
	// Audit pages over the full log before any batch deletes from it: one
	// entity reads the scope index backwards; a namespace or every namespace
	// has no index in that order, so Postgres sorts the selected events. The
	// second page continues from the first page's cursor.
	{
		const loadMs = await seedEvents(ctx.db, {
			total,
			namespaces: 10,
			entitiesPerNamespace: 100,
			days: 180,
		});
		const selectors: Array<{
			label: string;
			input:
				| { allNamespaces: true }
				| { scope: { namespace: string; entityId?: string } };
		}> = [
			{
				label: "one entity",
				input: { scope: { namespace: "audit_3", entityId: "entity_42" } },
			},
			{ label: "one namespace", input: { scope: { namespace: "audit_3" } } },
			{ label: "all namespaces", input: { allNamespaces: true } },
		];
		for (const { label, input } of selectors) {
			let cursor: string | undefined;
			for (const page of ["first page", "second page"]) {
				recorder.clear();
				const result = await memory.listAuditLog({
					...input,
					limit: 50,
					...(cursor === undefined ? {} : { cursor }),
				});
				cursor = result.nextCursor ?? undefined;
				const m = await measure(
					ctx.db,
					findStatement(recorder.log, "FROM mnemocyte_events"),
					{ runs: ctx.runs },
				);
				ctx.report.add("audit pages", {
					case: `listAuditLog, ${label}, ${page} of 50 (${total} events)`,
					variant: "default",
					measurement: m,
				});
				if (ctx.scale === 1 && label === "one entity") {
					expect(m.indexes).toContain(INDEX.events);
				}
			}
		}
		ctx.report.add("audit pages", {
			case: `${total} events loaded`,
			variant: "default",
			note: `load ${(loadMs / 1000).toFixed(1)} s`,
		});
	}
	const timeIndex =
		"CREATE INDEX mnemocyte_bench_events_time_idx ON mnemocyte_events (timestamp)";
	const cases: Array<{
		label: string;
		variant: string;
		input:
			| { allNamespaces: true }
			| { scope: { namespace: string; entityId?: string } };
		setup?: string;
	}> = [
		{
			label: "all namespaces",
			variant: "default",
			input: { allNamespaces: true },
		},
		{
			label: "one namespace",
			variant: "default",
			input: { scope: { namespace: "audit_3" } },
		},
		{
			label: "one entity",
			variant: "default",
			input: { scope: { namespace: "audit_3", entityId: "entity_42" } },
		},
		{
			label: "all namespaces",
			variant: "+ (timestamp) index",
			input: { allNamespaces: true },
			setup: timeIndex,
		},
	];
	const before = new Date(Date.now() - 90 * 24 * 3600 * 1000);
	for (const entry of cases) {
		const loadMs = await seedEvents(ctx.db, {
			total,
			namespaces: 10,
			entitiesPerNamespace: 100,
			days: 180,
		});
		if (entry.setup) {
			await ctx.db.query(entry.setup, []);
			await ctx.db.query("ANALYZE mnemocyte_events", []);
		}
		const { matchedCount: count } = await memory.pruneAuditLog({
			...entry.input,
			before,
			dryRun: true,
		});
		const batches = Math.ceil((count + 1) / 1000);
		const middle = Math.max(1, Math.ceil(batches / 2));
		let seen = 0;
		let middleBatch: Measurement | undefined;
		recorder.before(async (statement) => {
			if (!statement.sql.includes("DELETE FROM mnemocyte_events")) {
				return;
			}
			seen += 1;
			if (seen === middle) {
				middleBatch = await measure(ctx.db, statement, { runs: ctx.runs });
			}
		});
		const start = performance.now();
		const result = await memory.pruneAuditLog({
			...entry.input,
			before,
			batchSize: 1000,
		});
		const wallMs = performance.now() - start;
		recorder.before(undefined);
		if (entry.setup) {
			await ctx.db.query("DROP INDEX mnemocyte_bench_events_time_idx", []);
		}
		ctx.report.add(section, {
			case: `${entry.label}: ${result.deletedCount} of ${total} events`,
			variant: entry.variant,
			note: `whole run ${(wallMs / 1000).toFixed(2)} s in ${seen} batches (load ${(loadMs / 1000).toFixed(1)} s)`,
		});
		if (middleBatch) {
			ctx.report.add(section, {
				case: `${entry.label}: batch ${middle} of ${seen}`,
				variant: entry.variant,
				measurement: middleBatch,
			});
			if (ctx.scale === 1 && !entry.setup) {
				expect(middleBatch.indexes).toContain(INDEX.events);
			}
		}
	}
	await noteSizes(ctx);
}

/** Milliseconds `fn` takes. */
async function elapsed(fn: () => Promise<unknown>): Promise<number> {
	const start = performance.now();
	await fn();
	return performance.now() - start;
}

/**
 * `listAuditLog({ memoryId })` and migration 0004 on the retention dataset
 * (1,000,000 events, 10 namespaces of 100 entities): the migration as
 * shipped against a plain column filled by `UPDATE`, history pages with the
 * default index, without it and with the other shapes considered, and what
 * the generated column and its index cost an insert.
 */
export async function auditHistoryPhase(ctx: BenchContext): Promise<void> {
	const section = "audit history";
	const total = scaled(ctx, 1_000_000, 10_000);
	await resetSchema(ctx.db);
	await migrate({ store: postgresStore({ client: ctx.db }), dimensions: 1536 });
	// Load at the 1.0 schema, then migrate it the way an upgrade does.
	await ctx.db.query("ALTER TABLE mnemocyte_events DROP COLUMN memory_id", []);
	await ctx.db.query("VACUUM FULL mnemocyte_events", []);
	const loadMs = await seedEvents(ctx.db, {
		total,
		namespaces: 10,
		entitiesPerNamespace: 100,
		days: 180,
		memoryIds: true,
	});
	const tableBefore =
		(await relationSizes(ctx.db)).find(
			(size) => size.name === "mnemocyte_events",
		)?.bytes ?? 0;
	ctx.report.add(section, {
		case: `${total} events loaded at the 1.0 schema`,
		variant: "default",
		note: `load ${(loadMs / 1000).toFixed(1)} s, table ${formatBytes(tableBefore)}`,
	});

	// The alternative: a plain column filled by one UPDATE, then the index.
	const alternative = await rolledBack(ctx.db, async (tx) => {
		const add = await elapsed(() =>
			tx.query("ALTER TABLE mnemocyte_events ADD COLUMN memory_id uuid", []),
		);
		const update = await elapsed(() =>
			tx.query(
				`UPDATE mnemocyte_events SET memory_id = CASE
					WHEN metadata->>'memoryId' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
					THEN (metadata->>'memoryId')::uuid END`,
				[],
			),
		);
		const index = await elapsed(() =>
			tx.query(
				'CREATE INDEX mnemocyte_bench_memory_idx ON mnemocyte_events ("memory_id","timestamp","id")',
				[],
			),
		);
		const [size] = await tx.query<{ bytes: string | number }>(
			"SELECT pg_table_size('mnemocyte_events') AS bytes",
			[],
		);
		return { add, update, index, table: Number(size?.bytes ?? 0) };
	});
	ctx.report.add(section, {
		case: "upgrade: plain column, UPDATE backfill, index (rolled back)",
		variant: "alternative",
		note: `ADD COLUMN ${alternative.add.toFixed(0)} ms, UPDATE ${(alternative.update / 1000).toFixed(2)} s, CREATE INDEX ${(alternative.index / 1000).toFixed(2)} s; table ${formatBytes(alternative.table)} before VACUUM`,
	});

	// 0004 as shipped: the rewrite that adds the generated column, then the
	// index, each statement timed.
	const migration = MIGRATIONS[4];
	if (migration?.name !== "0004_audit_memory_id") {
		throw new Error("Expected migration 0004_audit_memory_id.");
	}
	const timings: number[] = [];
	for (const statement of splitStatements(migration.sql)) {
		timings.push(await elapsed(() => ctx.db.query(statement, [])));
	}
	await ctx.db.query("ANALYZE mnemocyte_events", []);
	const sizes = await relationSizes(ctx.db);
	const sizeOf = (name: string) =>
		formatBytes(sizes.find((size) => size.name === name)?.bytes ?? 0);
	ctx.report.add(section, {
		case: "upgrade: 0004 as shipped (generated column, index)",
		variant: "default",
		note: `ADD COLUMN … STORED ${((timings[0] ?? 0) / 1000).toFixed(2)} s, CREATE INDEX ${((timings[1] ?? 0) / 1000).toFixed(2)} s; table ${sizeOf("mnemocyte_events")}, ${INDEX.eventMemory} ${sizeOf(INDEX.eventMemory)}, ${INDEX.events} ${sizeOf(INDEX.events)}`,
	});

	const [memories] = await ctx.db.query<{ hot: string; typical: string }>(
		`SELECT md5('audit_3/entity_42/${HOT_MEMORY}')::uuid::text AS hot,
			md5('audit_3/entity_42/1')::uuid::text AS typical`,
		[],
	);
	if (!memories) {
		throw new Error("No memory ids.");
	}
	const [counts] = await ctx.db.query<{ hot: number; typical: number }>(
		`SELECT count(*) FILTER (WHERE memory_id = $1::uuid)::int AS hot,
			count(*) FILTER (WHERE memory_id = $2::uuid)::int AS typical
		FROM mnemocyte_events`,
		[memories.hot, memories.typical],
	);

	const recorder = createRecorder(ctx.db);
	const memory = createMemory({
		store: postgresStore({ client: recorder.executor }),
		embedder: {
			model: BENCH_MODEL,
			dimensions: 1536,
			async embed(texts) {
				return texts.map(() => []);
			},
		},
	});
	const dropDefault = drop(INDEX.eventMemory);
	const benchIndex =
		"CREATE INDEX mnemocyte_bench_memory_idx ON mnemocyte_events";
	const shapes: Array<{ variant: string; setup: string[] }> = [
		{ variant: "default (memory_id, timestamp, id)", setup: [] },
		{ variant: "no memory index", setup: [dropDefault] },
		{
			variant: "(memory_id)",
			setup: [dropDefault, `${benchIndex} (memory_id)`],
		},
		{
			variant: "(namespace, memory_id, timestamp, id)",
			setup: [
				dropDefault,
				`${benchIndex} (namespace, memory_id, timestamp, id)`,
			],
		},
		{
			variant: "partial, WHERE memory_id IS NOT NULL",
			setup: [
				dropDefault,
				`${benchIndex} (memory_id, timestamp, id) WHERE memory_id IS NOT NULL`,
			],
		},
	];
	const selectors: Array<{
		label: string;
		input:
			| { allNamespaces: true }
			| { scope: { namespace: string; entityId?: string } };
	}> = [
		{
			label: "one entity",
			input: { scope: { namespace: "audit_3", entityId: "entity_42" } },
		},
		{ label: "one namespace", input: { scope: { namespace: "audit_3" } } },
		{ label: "all namespaces", input: { allNamespaces: true } },
	];
	const cases = [
		{
			label: "typical memory",
			memoryId: memories.typical,
			events: counts?.typical ?? 0,
		},
		{
			label: "long history",
			memoryId: memories.hot,
			events: counts?.hot ?? 0,
		},
	];
	for (const { label: memoryLabel, memoryId, events } of cases) {
		for (const { label, input } of selectors) {
			let cursor: string | undefined;
			const pages =
				events > 50 ? ["first page", "second page"] : ["first page"];
			for (const page of pages) {
				recorder.clear();
				const result = await memory.listAuditLog({
					...input,
					memoryId,
					limit: 50,
					...(cursor === undefined ? {} : { cursor }),
				});
				cursor = result.nextCursor ?? undefined;
				const statement = findStatement(recorder.log, "FROM mnemocyte_events");
				for (const shape of shapes) {
					const m = await measure(ctx.db, statement, {
						runs: ctx.runs,
						setup: shape.setup,
					});
					ctx.report.add(section, {
						case: `history, ${memoryLabel} (${events} events), ${label}, ${page} of 50`,
						variant: shape.variant,
						measurement: m,
					});
					// Within one entity the planner may combine the memory index
					// with the scope index and sort what remains (a few hundred
					// rows at most), so only the index is required.
					if (ctx.scale === 1 && shape.setup.length === 0) {
						expect(m.indexes).toContain(INDEX.eventMemory);
					}
				}
			}
		}
	}

	// Index sizes of the other shapes.
	for (const shape of shapes.slice(2)) {
		const bytes = await rolledBack(ctx.db, async (tx) => {
			for (const ddl of shape.setup) {
				await tx.query(ddl, []);
			}
			const [row] = await tx.query<{ bytes: string | number }>(
				"SELECT pg_relation_size('mnemocyte_bench_memory_idx') AS bytes",
				[],
			);
			return Number(row?.bytes ?? 0);
		});
		ctx.report.add(section, {
			case: "index size",
			variant: shape.variant,
			note: formatBytes(bytes),
		});
	}

	// What an audited write pays: 1,000 events in one statement, as an
	// addMany chunk's audit step inserts them.
	const insert: SqlStatement = {
		sql: `INSERT INTO mnemocyte_events (id, namespace, entity_id, description, metadata, timestamp)
			SELECT gen_random_uuid(), 'audit_3', 'entity_' || (g % 100), 'memory.created',
				jsonb_build_object('memoryId', gen_random_uuid()::text, 'kind', 'fact', 'importance', 'normal'),
				now()
			FROM generate_series(1, 1000) AS g`,
		params: [],
	};
	const writes: Array<{ variant: string; setup: string[] }> = [
		{ variant: "default", setup: [] },
		{ variant: "no memory index", setup: [dropDefault] },
		{
			variant: "no memory_id column (1.0)",
			setup: ["ALTER TABLE mnemocyte_events DROP COLUMN memory_id"],
		},
	];
	for (const { variant, setup } of writes) {
		ctx.report.add(section, {
			case: "insert 1,000 audit events",
			variant,
			measurement: await measure(ctx.db, insert, { runs: ctx.runs, setup }),
		});
	}
	await noteSizes(ctx);
}

/**
 * `setTextSearchConfig` on the main dataset: how long the rewrite of
 * `mnemocyte_memories` takes (it rebuilds every index, HNSW included), with
 * the server's `maintenance_work_mem` and with 1 GB, on this server's
 * statement and on the drop and re-add Postgres 15/16 run; then keyword
 * search under the new configuration, which reads `$n::regconfig`.
 */
export async function textSearchPhase(ctx: BenchContext): Promise<void> {
	const section = "text search configuration";
	await setupMemories(
		ctx,
		1536,
		entities(ctx, { large: 30_000, mid: 2_000, smallCount: 1_000 }),
	);
	const client = benchClient(ctx, 1536);
	const { db, runs } = ctx;
	client.setBase(await storedVector(db, LARGE, 0));

	const keyword = async (variant: string) => {
		for (const entityId of [SMALL, LARGE]) {
			const { lexical } = await searchStatements(client, entityId);
			expect(lexical.sql).toContain("::regconfig");
			const m = await measure(db, lexical, { runs });
			ctx.report.add(section, {
				case: `keyword search, ${entityId}`,
				variant,
				measurement: m,
			});
			if (entityId === LARGE && ctx.scale === 1) {
				expect(m.indexes).toContain(INDEX.tsv);
			}
		}
	};
	await keyword("english");

	const [server] = await db.query<{ version: number | string; mwm: string }>(
		`SELECT current_setting('server_version_num')::int AS "version",
			current_setting('maintenance_work_mem') AS "mwm"`,
		[],
	);
	const version = Number(server?.version ?? 0);
	const timedRewrite = (statements: string[], settings: string[]) =>
		rolledBack(db, async (tx) => {
			for (const setting of settings) {
				await tx.query(setting, []);
			}
			const timings: number[] = [];
			for (const statement of statements) {
				timings.push(await elapsed(() => tx.query(statement, [])));
			}
			return timings;
		});
	const describeTimings = (statements: string[], timings: number[]) =>
		statements
			.map((statement, index) => {
				const verb = statement.startsWith("ANALYZE")
					? "ANALYZE"
					: statement.startsWith("CREATE INDEX")
						? "CREATE INDEX"
						: statement.includes("SET EXPRESSION")
							? "SET EXPRESSION"
							: "DROP + ADD COLUMN";
				return `${verb} ${((timings[index] ?? 0) / 1000).toFixed(1)} s`;
			})
			.join(", ");
	const oneGb = ["SET LOCAL maintenance_work_mem = '1GB'"];
	for (const [label, statements] of [
		[`server ${version}`, changeTextSearchStatements("simple", version)],
		["Postgres 15/16 statements", changeTextSearchStatements("simple", 160000)],
	] as const) {
		const timings = await timedRewrite([...statements], oneGb);
		ctx.report.add(section, {
			case: `change english → simple, ${label} (rolled back)`,
			variant: "maintenance_work_mem 1GB",
			note: describeTimings([...statements], timings),
		});
	}

	// The shipped path, at the server's settings: setTextSearchConfig itself.
	const ms = await elapsed(() =>
		setTextSearchConfig({
			store: postgresStore({ client: db }),
			textSearchConfig: "simple",
		}),
	);
	ctx.report.add(section, {
		case: "setTextSearchConfig english → simple",
		variant: `maintenance_work_mem ${server?.mwm ?? "?"}`,
		note: `${(ms / 1000).toFixed(1)} s in total`,
	});
	await noteSizes(ctx);

	// The bench client read english before the change; a new one reads simple.
	const after = benchClient(ctx, 1536);
	after.setBase(await storedVector(db, LARGE, 0));
	for (const entityId of [SMALL, LARGE]) {
		const { lexical } = await searchStatements(after, entityId);
		expect(lexical.params).toContain("simple");
		const m = await measure(db, lexical, { runs });
		ctx.report.add(section, {
			case: `keyword search, ${entityId}`,
			variant: "simple",
			measurement: m,
		});
		if (entityId === LARGE && ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.tsv);
		}
	}
}

/**
 * Migration 0005 and the queries its index serves, on memories without
 * embeddings (a 1536-dimension vector is stored out of line in TOAST, so
 * the heap a btree build reads is about the same with them): one entity of
 * 30,000 and 100-memory entities up to 1,000,000, in random heap order, a
 * third each with no agent, an agent, and an agent and session, all keyed,
 * as extraction keys every memory it saves (the partial index then holds
 * every row, the slowest build). The table starts as 1.5 left it, with
 * 0003's key index, so the timed build is the migration's own statement.
 * Then `getMemoryByKey` as 1.5 wrote it (`agent_id IS NULL`,
 * `agent_id = $3`) and as it is now (`coalesce(agent_id, '') = $3`), with
 * both key indexes (after 0005) and with 0005's alone (a fresh install, or
 * after the old one is dropped), as custom and generic plans, and the
 * keyed upsert's arbiter.
 */
export async function keyIndexPhase(ctx: BenchContext): Promise<void> {
	const section = "scope key index";
	const { db, runs } = ctx;
	const total = scaled(ctx, 1_000_000, 10_000);
	const large = scaled(ctx, 30_000, 100);
	await resetSchema(db);
	await migrate({ store: postgresStore({ client: db }), dimensions: 1536 });
	const legacy = splitStatements(expectDefined(MIGRATIONS[3]).sql).find(
		(statement) => statement.includes(INDEX.legacyScopeKey),
	);
	await db.query(expectDefined(legacy), []);
	await db.query(drop(INDEX.scopeKey), []);
	await db.query(
		"UPDATE mnemocyte_meta SET embedding_model = $1 WHERE key = 'installation'",
		[BENCH_MODEL],
	);
	const loadMs = await elapsed(() =>
		db.query(
			`INSERT INTO mnemocyte_memories (
				id, namespace, entity_id, agent_id, session_id, key, content,
				embedding_model, embedding_dimensions
			)
			SELECT gen_random_uuid(), $1,
				CASE WHEN n < $2 THEN $3 ELSE 'e' || ((n - $2) / 100) END,
				CASE WHEN n % 3 > 0 THEN 'agent' END,
				CASE WHEN n % 3 = 2 THEN 'session' END,
				'k' || n,
				'memory ' || n, $4, 1536
			FROM generate_series(0, $5::int - 1) AS n
			ORDER BY md5(n::text)`,
			[NAMESPACE, large, LARGE, BENCH_MODEL, total],
		),
	);
	await db.query("VACUUM ANALYZE mnemocyte_memories", []);
	const migration = expectDefined(MIGRATIONS[5]);
	if (migration.name !== "0005_scope_key_expression_index") {
		throw new Error("Expected migration 0005_scope_key_expression_index.");
	}
	const buildMs = await elapsed(async () => {
		for (const statement of splitStatements(migration.sql)) {
			await db.query(statement, []);
		}
	});
	await db.query("ANALYZE mnemocyte_memories", []);
	const sizes = await db.query<{ name: string; bytes: string | number }>(
		`SELECT relname AS name, pg_relation_size(oid) AS bytes
		FROM pg_catalog.pg_class
		WHERE relname IN ('mnemocyte_memories', $1, $2)
		ORDER BY relname`,
		[INDEX.legacyScopeKey, INDEX.scopeKey],
	);
	ctx.report.add(section, {
		case: `0005 on ${total} memories (${large} in ${LARGE})`,
		variant: "default",
		note: `load ${(loadMs / 1000).toFixed(1)} s; CREATE UNIQUE INDEX ${(buildMs / 1000).toFixed(2)} s; ${sizes.map((size) => `${size.name.replace(/^mnemocyte_memories_?/, "") || "table"} ${formatBytes(Number(size.bytes))}`).join(", ")}`,
	});

	const client = benchClient(ctx, 1536);
	const indexSetups: Array<[string, string[]]> = [
		["both key indexes", []],
		["0005's index only", [drop(INDEX.legacyScopeKey)]],
	];
	const scopes: Array<
		[string, { entityId: string; agentId?: string; sessionId?: string }, string]
	> = [
		["no agent or session", { entityId: LARGE }, "k3"],
		["agent", { entityId: LARGE, agentId: "agent" }, "k13"],
		[
			"agent and session",
			{ entityId: LARGE, agentId: "agent", sessionId: "session" },
			"k23",
		],
	];
	let generic = 0;
	for (const [label, scope, key] of scopes) {
		client.recorder.clear();
		const found = await client.memory.get({ scope, key });
		expect(found?.key).toBe(key);
		const current = findStatement(
			client.recorder.log,
			"FROM mnemocyte_memories",
		);
		const params = createSqlParams();
		const previous: SqlStatement = {
			sql: `SELECT ${selectMemoryColumns()}
			FROM mnemocyte_memories
			WHERE ${postgresScope.visibilityConditions(params, {
				scope: {
					namespace: NAMESPACE,
					entityId: LARGE,
					agentId: scope.agentId ?? null,
					sessionId: scope.sessionId ?? null,
				},
				exactAgent: true,
				exactSession: true,
			})} AND key = ${params.add(key)}
			LIMIT 1`,
			params: params.values,
		};
		for (const [variant, setup] of indexSetups) {
			const now = await measure(db, current, { runs, setup });
			ctx.report.add(section, {
				case: `getMemoryByKey, ${label}`,
				variant,
				measurement: now,
			});
			const before = await measure(db, previous, { runs, setup });
			ctx.report.add(section, {
				case: `getMemoryByKey as 1.5 wrote it, ${label}`,
				variant,
				measurement: before,
			});
			// A prepared statement planned once for any parameters, as a
			// driver's named statement is after five runs.
			generic += 1;
			const name = `mnemocyte_bench_key_${generic}`;
			const types = current.params.map(() => "text").join(", ");
			const args = current.params
				.map((value) => sqlStringLiteral(String(value)))
				.join(", ");
			const prepared = await measure(
				db,
				{ sql: `EXECUTE ${name}(${args})`, params: [] },
				{
					runs,
					setup: [
						...setup,
						"SET LOCAL plan_cache_mode = force_generic_plan",
						`PREPARE ${name}(${types}) AS ${current.sql}`,
					],
				},
			);
			await db.query(`DEALLOCATE ${name}`, []);
			ctx.report.add(section, {
				case: `getMemoryByKey, ${label}, generic plan`,
				variant,
				measurement: prepared,
			});
			if (ctx.scale === 1) {
				expect(now.indexes).toContain(INDEX.scopeKey);
				expect(prepared.indexes).toContain(INDEX.scopeKey);
			}
		}
	}

	client.recorder.block((s) =>
		s.sql.includes("INSERT INTO mnemocyte_memories"),
	);
	const upsert = await capture(() =>
		client.memory.add({
			scope: { entityId: LARGE, agentId: "agent" },
			key: "k13",
			content: "keyed again",
		}),
	);
	client.recorder.block(undefined);
	for (const [variant, setup] of indexSetups) {
		const m = await measure(db, upsert, { runs, setup });
		ctx.report.add(section, {
			case: "keyed add (existing key)",
			variant,
			measurement: m,
		});
		expect(m.arbiters).toEqual([
			INDEX.scopeKey.replace("mnemocyte_memories_", ""),
		]);
	}
	await noteSizes(ctx);
}

const REEMBED_MODEL = "mnemocyte-bench-next";
const REEMBED_BATCH = 100;

/**
 * One switch of the installation to `to` dimensions with the library's
 * statements, on a dataset already seeded at `from`: the reads and writes of
 * a batch measured, the fill done in SQL (each memory's old vector, repeated
 * to the new size), the index build timed as shipped (`CREATE INDEX
 * CONCURRENTLY` at the server's `maintenance_work_mem`) and at 1 GB, a plain
 * `CREATE INDEX` for comparison (rolled back), the swap's check measured and
 * the swap timed, and vector search before and after.
 */
async function reembedSwitch(
	ctx: BenchContext,
	section: string,
	from: number,
	to: number,
): Promise<void> {
	const { db, runs } = ctx;
	const tables = DEFAULT_TABLES;
	const variant = `${from} → ${to}`;
	const nextType = to > 2000 ? "halfvec" : "vector";

	const before = benchClient(ctx, from);
	before.setBase(await storedVector(db, LARGE, 0));
	{
		const { settings, vector } = await searchStatements(before, LARGE);
		ctx.report.add(section, {
			case: `vector search, ${LARGE}, before the switch`,
			variant,
			measurement: await measure(db, vector, { prelude: [settings], runs }),
		});
	}

	const startMs = await elapsed(() =>
		startReembed(db, tables, { model: REEMBED_MODEL, dimensions: to }),
	);
	ctx.report.add(section, {
		case: "start: ADD COLUMN and the switch's row",
		variant,
		note: `${startMs.toFixed(1)} ms`,
	});

	// The pending read of the first batch and of one in the middle.
	const recorder = createRecorder(db);
	const target = { model: REEMBED_MODEL, dimensions: to };
	const first = await listReembedPending(recorder.executor, tables, {
		target,
		limit: REEMBED_BATCH,
	});
	const firstRead = findStatement(recorder.log, "ORDER BY m.id");
	const [middle] = await db.query<{ id: string }>(
		`SELECT id::text AS id FROM mnemocyte_memories ORDER BY id
		OFFSET (SELECT count(*) / 2 FROM mnemocyte_memories) LIMIT 1`,
		[],
	);
	recorder.clear();
	await listReembedPending(recorder.executor, tables, {
		target,
		afterId: expectDefined(middle).id,
		limit: REEMBED_BATCH,
	});
	const middleRead = findStatement(recorder.log, "ORDER BY m.id");
	for (const [label, statement] of [
		["first batch", firstRead],
		["batch after the middle id", middleRead],
	] as const) {
		const m = await measure(db, statement, { runs });
		ctx.report.add(section, {
			case: `pending read, ${label} (${REEMBED_BATCH} rows)`,
			variant,
			measurement: m,
		});
		if (ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.pkey);
		}
	}

	// One batch's write, rolled back.
	const random = generator(5);
	recorder.clear();
	recorder.block((statement) => statement.sql.startsWith("UPDATE"));
	const write = await capture(() =>
		writeReembedded(recorder.executor, tables, {
			column: "embedding_next",
			vectorType: nextType,
			model: REEMBED_MODEL,
			dimensions: to,
			rows: first.map((row) => ({
				...row,
				embedding: Array.from({ length: to }, () => random() * 2 - 1),
			})),
		}),
	);
	recorder.block(undefined);
	ctx.report.add(section, {
		case: `write of one batch (${first.length} rows)`,
		variant,
		measurement: await measure(db, write, { runs }),
	});

	// The fill, in SQL rather than through an embedder.
	const repeat = to / from;
	const fill = `UPDATE mnemocyte_memories SET embedding_next = (${Array.from({ length: repeat }, () => "embedding::real[]").join(" || ")})::${nextType}(${to}), embedding_model = ${sqlStringLiteral(REEMBED_MODEL)}, embedding_dimensions = ${to} WHERE embedding IS NOT NULL`;
	const fillMs = await elapsed(() => db.query(fill, []));
	ctx.report.add(section, {
		case: "fill in one UPDATE (not the shipped path)",
		variant,
		note: `${(fillMs / 1000).toFixed(1)} s`,
	});
	await db.query("VACUUM ANALYZE mnemocyte_memories", []);

	// A resumed run reads from the first id, past every filled memory.
	ctx.report.add(section, {
		case: "pending read from the start, only the last 100 ids pending",
		variant,
		measurement: await measure(db, firstRead, {
			runs,
			setup: [
				`UPDATE mnemocyte_memories SET embedding_model = ${sqlStringLiteral(BENCH_MODEL)} WHERE id IN (SELECT id FROM mnemocyte_memories ORDER BY id DESC LIMIT 100)`,
			],
		}),
	});

	// The index build: shipped, then at 1 GB, then a plain build for comparison.
	const [server] = await db.query<{ mwm: string }>(
		"SELECT current_setting('maintenance_work_mem') AS mwm",
		[],
	);
	const shippedMs = await elapsed(() => buildNextIndex(db, tables, nextType));
	const [size] = await db.query<{ bytes: string }>(
		`SELECT pg_relation_size('${NEXT_EMBEDDING_INDEX}')::text AS bytes`,
		[],
	);
	ctx.report.add(section, {
		case: "CREATE INDEX CONCURRENTLY on the new column",
		variant: `${variant}, maintenance_work_mem ${server?.mwm ?? "?"}`,
		note: `${(shippedMs / 1000).toFixed(1)} s, index ${formatBytes(Number(size?.bytes ?? 0))}`,
	});
	await db.query(`DROP INDEX ${NEXT_EMBEDDING_INDEX}`, []);
	await db.query("SET maintenance_work_mem = '1GB'", []);
	const oneGbMs = await elapsed(() => buildNextIndex(db, tables, nextType));
	ctx.report.add(section, {
		case: "CREATE INDEX CONCURRENTLY on the new column",
		variant: `${variant}, maintenance_work_mem 1GB`,
		note: `${(oneGbMs / 1000).toFixed(1)} s`,
	});
	const plainMs = await rolledBack(db, async (tx) =>
		elapsed(async () => {
			await tx.query(`DROP INDEX ${NEXT_EMBEDDING_INDEX}`, []);
			await tx.query(
				`CREATE INDEX ${NEXT_EMBEDDING_INDEX} ON mnemocyte_memories USING hnsw (embedding_next ${nextType}_cosine_ops)`,
				[],
			);
		}),
	);
	ctx.report.add(section, {
		case: "plain CREATE INDEX, for comparison (rolled back)",
		variant: `${variant}, maintenance_work_mem 1GB`,
		note: `${(plainMs / 1000).toFixed(1)} s, holding a SHARE lock that blocks writes`,
	});
	await db.query("RESET maintenance_work_mem", []);

	// The swap's check reads every row under ACCESS EXCLUSIVE.
	const check: SqlStatement = {
		sql: "SELECT EXISTS (SELECT 1 FROM mnemocyte_memories WHERE embedding IS NOT NULL AND (embedding_model <> $1 OR embedding_dimensions <> $2::int)) AS found",
		params: [REEMBED_MODEL, to],
	};
	ctx.report.add(section, {
		case: "the swap's check, nothing pending",
		variant,
		measurement: await measure(db, check, { runs }),
	});
	let swapped = false;
	const swapMs = await elapsed(async () => {
		swapped = await swapReembed(db, tables, {
			model: REEMBED_MODEL,
			dimensions: to,
		});
	});
	expect(swapped).toBe(true);
	ctx.report.add(section, {
		case: "swap: the check, DROP and RENAME COLUMN, RENAME INDEX",
		variant,
		note: `${swapMs.toFixed(0)} ms`,
	});
	await noteSizes(ctx);

	const after = benchClient(ctx, to, REEMBED_MODEL);
	after.setBase((await storedVector(db, LARGE, 0)).slice(0, to));
	for (const entityId of [SMALL, LARGE]) {
		const { settings, vector } = await searchStatements(after, entityId);
		const m = await measure(db, vector, { prelude: [settings], runs });
		ctx.report.add(section, {
			case: `vector search, ${entityId}, after the swap`,
			variant,
			measurement: m,
		});
		if (entityId === LARGE && ctx.scale === 1) {
			expect(m.indexes).toContain(INDEX.hnsw);
		}
	}
}

/**
 * Re-embedding (`experimental.reembed`): a switch of the 132,000-memory
 * dataset to another model of the same size, and of the 42,000-memory one
 * from 1,536 to 3,072 dimensions (`halfvec`).
 */
export async function reembedPhase(ctx: BenchContext): Promise<void> {
	await setupMemories(
		ctx,
		1536,
		entities(ctx, { large: 30_000, mid: 2_000, smallCount: 1_000 }),
	);
	await reembedSwitch(ctx, "reembed, same size", 1536, 1536);
	await setupMemories(
		ctx,
		1536,
		entities(ctx, { large: 30_000, mid: 2_000, smallCount: 100 }),
	);
	await reembedSwitch(ctx, "reembed, to halfvec", 1536, 3072);
}
