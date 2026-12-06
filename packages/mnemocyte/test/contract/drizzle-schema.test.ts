import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import {
	generateDrizzleJson,
	generateMigration,
	pushSchema,
} from "drizzle-kit/api";
import { drizzle } from "drizzle-orm/pglite";
import { createMemory, type Embedder, migrate } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { evaluateInstallation } from "../../src/cli/check.js";
import {
	DRIZZLE_PGVECTOR_SQL,
	renderDrizzleSchema,
	renderDrizzleTextSearchIndexSql,
} from "../../src/cli/drizzle.js";
import { MIGRATIONS } from "../../src/db/migrations/bundled.js";
import {
	type InstallationReport,
	inspectPostgresInstallation,
} from "../../src/db/migrations/inspect.js";
import {
	splitStatements,
	vectorTypeFor,
} from "../../src/db/migrations/runner.js";
import { EMBEDDING_INDEX } from "../../src/db/queries/reembed.js";
import {
	LEGACY_SCOPE_KEY_INDEX,
	postgresTables,
	SCOPE_KEY_INDEX,
} from "../../src/db/tables.js";
import { toSqlExecutor } from "../../src/sql/clients.js";
import { wordEmbedder } from "../fixtures/reembed.js";
import { expectDefined } from "../helpers.js";
import { openPGlite } from "./pglite.js";

/**
 * The generated files import drizzle-orm, so they are written under the
 * repository's node_modules, where Node and Vite resolve it.
 */
let folder: string;

beforeAll(async () => {
	const cache = resolve("node_modules/.cache");
	await mkdir(cache, { recursive: true });
	folder = await mkdtemp(join(cache, "mnemocyte-drizzle-"));
});

afterAll(async () => {
	await rm(folder, { recursive: true, force: true });
});

let open: PGlite[] = [];

afterEach(async () => {
	await Promise.all(open.map((db) => db.close()));
	open = [];
});

/** An in-process Postgres 18 without pgvector or tables. */
async function createDb(): Promise<PGlite> {
	const db = await openPGlite({ pgvector: false });
	open.push(db);
	return db;
}

interface Variant {
	readonly dimensions: number;
	readonly textSearchConfig?: string;
	readonly schema?: string;
}

let fileCount = 0;

/** Write `source` as a schema module and import it. */
async function importSchema(source: string): Promise<Record<string, unknown>> {
	fileCount += 1;
	const file = join(folder, `schema-${fileCount}.ts`);
	await writeFile(file, source);
	return (await import(pathToFileURL(file).href)) as Record<string, unknown>;
}

/** Write the schema for `variant` and import it. */
async function loadSchema(
	variant: Variant,
): Promise<{ source: string; module: Record<string, unknown> }> {
	const source = renderDrizzleSchema({ ...variant, version: "0.0.0-test" });
	return { source, module: await importSchema(source) };
}

/**
 * What a drizzle-kit app runs: the custom migration for pgvector, then
 * `drizzle-kit generate` from an empty snapshot.
 */
async function drizzleKitStatements(
	module: Record<string, unknown>,
): Promise<string[]> {
	const empty = generateDrizzleJson({});
	const current = generateDrizzleJson(module, empty.id);
	const generated = await generateMigration(empty, current);
	return [...splitStatements(DRIZZLE_PGVECTOR_SQL), ...generated];
}

async function installWithDrizzleKit(
	db: PGlite,
	variant: Variant,
): Promise<{ statements: string[]; module: Record<string, unknown> }> {
	const { module } = await loadSchema(variant);
	const statements = await drizzleKitStatements(module);
	for (const statement of statements) {
		await db.exec(statement);
	}
	return { statements, module };
}

/**
 * The file 1.5.0's `generate --adapter drizzle --dimensions 1536` wrote,
 * rendered by that release's code, and the custom migration it printed
 * after `drizzle-kit generate` (the installation row aside, which the
 * client writes).
 */
/** What drizzle-kit writes for the key index of the current schema file. */
const KEY_INDEX_SQL = `CREATE UNIQUE INDEX "${SCOPE_KEY_INDEX}" ON "mnemocyte_memories" USING btree ("namespace","entity_id",coalesce("agent_id", ''),coalesce("session_id", ''),"key") WHERE "key" IS NOT NULL;`;

const RELEASE_1_5_0 = {
	schema: "drizzle-schema-1.5.0.ts.txt",
	keyIndex: `CREATE UNIQUE INDEX "${LEGACY_SCOPE_KEY_INDEX}" ON "mnemocyte_memories" USING btree ("namespace","entity_id","agent_id","session_id","key") NULLS NOT DISTINCT WHERE "key" IS NOT NULL;`,
};

/** The file 1.6.0's `generate --adapter drizzle --dimensions 1536` wrote. */
const RELEASE_1_6_0_SCHEMA = "drizzle-schema-1.6.0.ts.txt";

/**
 * The custom migration 0006's `### Schema` entry gives drizzle-kit users:
 * drizzle-kit never knew 0003's index, so it cannot drop it.
 */
const DROP_OLD_KEY_INDEX_SQL = `DROP INDEX IF EXISTS "${LEGACY_SCOPE_KEY_INDEX}";`;

async function installWithMigrate(db: PGlite, variant: Variant) {
	await migrate({
		store: postgresStore({
			client: db,
			...(variant.schema === undefined ? {} : { schemaName: variant.schema }),
		}),
		dimensions: variant.dimensions,
		createExtension: true,
		...(variant.textSearchConfig === undefined
			? {}
			: { textSearchConfig: variant.textSearchConfig }),
	});
}

/**
 * The compatibility check of a client's first add or search, which writes a
 * missing `installation` row and records the model on both installs.
 */
async function firstUse(db: PGlite, variant: Variant): Promise<void> {
	const memory = createMemory({
		store: postgresStore({
			client: db,
			...(variant.schema === undefined ? {} : { schemaName: variant.schema }),
		}),
		embedder: unitEmbedder(variant.dimensions),
	});
	await memory.search({
		scope: { namespace: "drizzle", entityId: "u" },
		query: "first",
	});
}

/**
 * The catalog of the Mnemocyte tables in `schema`, without the tracking
 * table, which drizzle-kit does not create: columns in order, defaults and
 * generated expressions, constraints, indexes and the installation row.
 */
async function readCatalog(db: PGlite, schema: string) {
	const tables = `n.nspname = $1 AND c.relkind = 'r'
		AND c.relname LIKE 'mnemocyte\\_%'
		AND c.relname <> 'mnemocyte_migrations'`;
	const columns = await db.query(
		`SELECT c.relname AS "table", a.attname AS "column",
			pg_catalog.format_type(a.atttypid, a.atttypmod) AS "type",
			a.attnotnull AS "notNull",
			a.attgenerated::text AS "generated",
			pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "expression"
		FROM pg_catalog.pg_attribute a
		JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_catalog.pg_attrdef d
			ON d.adrelid = a.attrelid AND d.adnum = a.attnum
		WHERE ${tables} AND a.attnum > 0 AND NOT a.attisdropped
		ORDER BY c.relname, a.attnum`,
		[schema],
	);
	const constraints = await db.query(
		`SELECT c.relname AS "table", k.conname AS "name",
			k.contype::text AS "type",
			pg_catalog.pg_get_constraintdef(k.oid, true) AS "definition"
		FROM pg_catalog.pg_constraint k
		JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE ${tables}
		ORDER BY c.relname, k.conname`,
		[schema],
	);
	const indexes = await db.query(
		`SELECT c.relname AS "table", i.relname AS "name",
			pg_catalog.pg_get_indexdef(x.indexrelid) AS "definition"
		FROM pg_catalog.pg_index x
		JOIN pg_catalog.pg_class c ON c.oid = x.indrelid
		JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
		JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
		WHERE ${tables}
		ORDER BY c.relname, i.relname`,
		[schema],
	);
	const meta = await db.query(
		`SELECT * FROM ${postgresTables(schema).meta} ORDER BY "key"`,
	);
	return {
		columns: columns.rows,
		constraints: constraints.rows,
		indexes: indexes.rows,
		meta: meta.rows,
	};
}

/**
 * The files on disk of the memories table and its HNSW index: a rewrite or
 * an index build gives a new `relfilenode`.
 */
async function readFiles(db: PGlite) {
	const files = await db.query(
		`SELECT relname AS "name", relfilenode AS "file" FROM pg_catalog.pg_class
		WHERE relname IN ('mnemocyte_memories', $1) ORDER BY relname`,
		[EMBEDDING_INDEX],
	);
	expect(files.rows).toHaveLength(2);
	return files.rows;
}

const VARIANTS: readonly Variant[] = [
	{ dimensions: 1536 },
	{ dimensions: 3072 },
	{ dimensions: 3, textSearchConfig: "simple" },
	{ dimensions: 1536, schema: "memory" },
];

const embedder: Embedder = {
	model: "drizzle-schema",
	dimensions: 3,
	async embed(texts) {
		return texts.map((text) => [text.length, 1, 0]);
	},
};

/** The same model at any size, embedding every text as one unit vector. */
function unitEmbedder(dimensions: number): Embedder {
	return {
		model: embedder.model,
		dimensions,
		async embed(texts) {
			return texts.map(() =>
				Array.from({ length: dimensions }, (_value, index) =>
					index === 0 ? 1 : 0,
				),
			);
		},
	};
}

describe("generate --adapter drizzle through drizzle-kit (PGlite)", () => {
	for (const variant of VARIANTS) {
		test(`matches a fresh install: ${JSON.stringify(variant)}`, async () => {
			const kit = await createDb();
			const fresh = await createDb();
			await installWithDrizzleKit(kit, variant);
			await installWithMigrate(fresh, variant);
			const schema = variant.schema ?? "public";
			// drizzle-kit writes no installation row; the client writes it.
			expect((await readCatalog(kit, schema)).meta).toEqual([]);
			await firstUse(kit, variant);
			await firstUse(fresh, variant);
			const expected = await readCatalog(fresh, schema);
			expect(expected.columns).toHaveLength(37);
			expect(expected.meta).toHaveLength(1);
			expect(await readCatalog(kit, schema)).toEqual(expected);
		});
	}

	test("check reports the installation as untracked and current", async () => {
		const db = await createDb();
		await installWithDrizzleKit(db, { dimensions: 3 });
		const report: InstallationReport = await inspectPostgresInstallation(
			toSqlExecutor(db),
		);
		expect(report.migrations.state).toBe("untracked");
		const verdict = evaluateInstallation(report, { dimensions: 3 });
		expect(verdict.problems).toEqual([]);
		expect(verdict.notes.map((note) => note.code)).toEqual([
			"SCHEMA_UNTRACKED",
			"INSTALLATION_ROW_MISSING",
		]);
	});

	test("the client works on it, keyed writes included", async () => {
		const db = await createDb();
		await installWithDrizzleKit(db, { dimensions: 3 });
		const memory = createMemory({ store: db, embedder });
		// No agentId: the key index's coalesce(agent_id, '') makes the second
		// add update the first.
		const scope = { namespace: "drizzle", entityId: "u" };
		const first = await memory.add({ scope, key: "drink", content: "tea" });
		const second = await memory.add({ scope, key: "drink", content: "coffee" });
		expect(second.id).toBe(first.id);
		expect((await memory.stats({ scope })).memoryCount).toBe(1);
		const results = await memory.search({ scope, query: "coffee" });
		expect(results.map((result) => result.id)).toEqual([first.id]);
	});

	// drizzle-kit drops content_tsv and adds it back, which drops its GIN
	// index; generate prints the index and ANALYZE to add to that migration.
	test("a new text search configuration through drizzle-kit, plus the printed index, matches a fresh install", async () => {
		for (const schema of [undefined, "memory"]) {
			const before: Variant = {
				dimensions: 3,
				...(schema === undefined ? {} : { schema }),
			};
			const after: Variant = { ...before, textSearchConfig: "simple" };
			const kit = await createDb();
			const { module } = await installWithDrizzleKit(kit, before);
			const english = generateDrizzleJson(module);
			const simple = generateDrizzleJson(
				(await loadSchema(after)).module,
				english.id,
			);
			const generated = await generateMigration(english, simple);
			const table = `${schema === undefined ? "" : `"${schema}".`}"mnemocyte_memories"`;
			expect(generated).toEqual([
				`ALTER TABLE ${table} drop column "content_tsv";`,
				`ALTER TABLE ${table} ADD COLUMN "content_tsv" "tsvector" GENERATED ALWAYS AS (to_tsvector('simple'::regconfig, "content")) STORED;`,
			]);
			for (const statement of [
				...generated,
				...splitStatements(
					renderDrizzleTextSearchIndexSql({ schema: schema ?? null }),
				),
			]) {
				await kit.exec(statement);
			}

			const fresh = await createDb();
			await installWithMigrate(fresh, after);
			await firstUse(kit, after);
			await firstUse(fresh, after);
			const name = schema ?? "public";
			expect(await readCatalog(kit, name)).toEqual(
				await readCatalog(fresh, name),
			);
		}
	});

	// The statements of 0005's ### Schema entry in the changelog: what a 1.5
	// installation's next drizzle-kit generate writes after mnemocyte
	// generate. Then 0006's custom migration drops the old index.
	test("the 1.5.0 schema file upgrades to the expression key index", async () => {
		const variant: Variant = { dimensions: 1536 };
		const kit = await createDb();
		const released = await importSchema(
			await readFile(new URL(RELEASE_1_5_0.schema, import.meta.url), "utf8"),
		);
		for (const statement of [
			...(await drizzleKitStatements(released)),
			RELEASE_1_5_0.keyIndex,
		]) {
			await kit.exec(statement);
		}
		const before = generateDrizzleJson(released);
		const after = generateDrizzleJson(
			(await loadSchema(variant)).module,
			before.id,
		);
		const generated = await generateMigration(before, after);
		expect(generated).toEqual([KEY_INDEX_SQL]);
		// The same statement as Mnemocyte's own migration.
		expect(splitStatements(expectDefined(MIGRATIONS[5]).sql)).toEqual(
			generated,
		);
		for (const statement of generated) {
			await kit.exec(statement);
		}

		const fresh = await createDb();
		await installWithMigrate(fresh, variant);
		await firstUse(kit, variant);
		await firstUse(fresh, variant);
		// drizzle-kit never knew the custom migration's index, so it stays
		// until the custom migration of 0006 drops it.
		expect((await readCatalog(kit, "public")).indexes).toContainEqual({
			table: "mnemocyte_memories",
			name: LEGACY_SCOPE_KEY_INDEX,
			definition: expect.stringContaining("NULLS NOT DISTINCT"),
		});
		// check reads it as level 5 until then.
		const pending = async () =>
			(await inspectPostgresInstallation(toSqlExecutor(kit))).migrations;
		expect(await pending()).toMatchObject({
			state: "untracked",
			pending: ["0006_drop_old_scope_key_index"],
		});
		await kit.exec(DROP_OLD_KEY_INDEX_SQL);
		expect(await pending()).toMatchObject({ pending: [] });
		expect(await readCatalog(kit, "public")).toEqual(
			await readCatalog(fresh, "public"),
		);

		const memory = createMemory({
			store: kit,
			embedder: unitEmbedder(variant.dimensions),
		});
		for (const scope of [
			{ namespace: "drizzle", entityId: "u" },
			{ namespace: "drizzle", entityId: "u", agentId: "a", sessionId: "s" },
		]) {
			const first = await memory.add({ scope, key: "drink", content: "tea" });
			const second = await memory.add({
				scope,
				key: "drink",
				content: "coffee",
			});
			expect(second.id).toBe(first.id);
			expect((await memory.get({ scope, key: "drink" }))?.content).toBe(
				"coffee",
			);
		}
	});

	// 0006's ### Schema entry: drizzle-kit has nothing to write, because
	// 1.6's schema file already declared only the new key index.
	test("the 1.6.0 schema file needs no drizzle-kit migration", async () => {
		const released = generateDrizzleJson(
			await importSchema(
				await readFile(new URL(RELEASE_1_6_0_SCHEMA, import.meta.url), "utf8"),
			),
		);
		const current = generateDrizzleJson(
			(await loadSchema({ dimensions: 1536 })).module,
			released.id,
		);
		expect(await generateMigration(released, current)).toEqual([]);
	});

	// The steps generate prints after a size change: reembed switches the
	// database first, then drizzle-kit's migration from the replaced file
	// changes nothing once its index statements are deleted.
	for (const [from, to] of [
		[8, 12],
		[1536, 3072],
	] as const) {
		test(`a switch from ${from} to ${to} dimensions, then drizzle-kit, matches a fresh install but for column order`, async () => {
			const kit = await createDb();
			const { module } = await installWithDrizzleKit(kit, { dimensions: from });
			const scope = { namespace: "drizzle", entityId: "u" };
			const old = createMemory({
				store: kit,
				embedder: wordEmbedder("model-a", from, 7),
			});
			for (const content of ["amber birch", "cobalt dune"]) {
				await old.add({ scope, content });
			}
			const next = createMemory({
				store: kit,
				embedder: wordEmbedder("model-b", to, 11),
			});
			expect(
				await next.experimental.reembed({ allNamespaces: true }),
			).toMatchObject({ status: "done", reembedded: 2 });
			const switched = await readFiles(kit);

			const before = generateDrizzleJson(module);
			const after = generateDrizzleJson(
				(await loadSchema({ dimensions: to })).module,
				before.id,
			);
			const generated = await generateMigration(before, after);
			const alter = `ALTER TABLE "mnemocyte_memories" ALTER COLUMN "embedding" SET DATA TYPE ${vectorTypeFor(to)}(${to});`;
			if (vectorTypeFor(from) === vectorTypeFor(to)) {
				expect(generated).toEqual([alter]);
			} else {
				expect(generated).toEqual([
					`DROP INDEX "${EMBEDDING_INDEX}";`,
					alter,
					`CREATE INDEX "${EMBEDDING_INDEX}" ON "mnemocyte_memories" USING hnsw ("embedding" halfvec_cosine_ops);`,
				]);
			}
			// The guide deletes the index statements and keeps the ALTER.
			const kept = generated.filter(
				(statement) => !statement.includes("INDEX"),
			);
			expect(kept).toEqual([alter]);
			for (const statement of kept) {
				await kit.exec(statement);
			}
			// No table rewrite and no index build: the same files on disk.
			expect(await readFiles(kit)).toEqual(switched);

			const fresh = await createDb();
			await installWithMigrate(fresh, { dimensions: to });
			await firstUse(fresh, { dimensions: to });
			const expected = await readCatalog(fresh, "public");
			const actual = await readCatalog(kit, "public");
			// After a swap the embedding column is the table's last column.
			const unordered = (columns: unknown[]) =>
				columns.map((column) => JSON.stringify(column)).sort();
			expect(unordered(actual.columns)).toEqual(unordered(expected.columns));
			expect(actual.constraints).toEqual(expected.constraints);
			expect(actual.indexes).toEqual(expected.indexes);
			expect(actual.meta).toEqual([
				expect.objectContaining({
					key: "installation",
					embedding_model: "model-b",
					embedding_dimensions: to,
					vector_type: vectorTypeFor(to),
				}),
			]);
			const results = await next.search({ scope, query: "amber" });
			expect(results[0]?.content).toBe("amber birch");
		});
	}

	// Why the steps say to run reembed first: with memories on the old size
	// the ALTER fails.
	test("drizzle-kit's migration for a new size fails before reembed", async () => {
		const kit = await createDb();
		const { module } = await installWithDrizzleKit(kit, { dimensions: 1536 });
		await createMemory({
			store: kit,
			embedder: wordEmbedder("model-a", 1536, 7),
		}).add({
			scope: { namespace: "drizzle", entityId: "u" },
			content: "amber birch",
		});
		const before = generateDrizzleJson(module);
		const generated = await generateMigration(
			before,
			generateDrizzleJson(
				(await loadSchema({ dimensions: 3072 })).module,
				before.id,
			),
		);
		await expect(
			kit.transaction(async (tx) => {
				for (const statement of generated) {
					await tx.exec(statement);
				}
			}),
		).rejects.toThrow("expected 3072 dimensions, not 1536");
		const catalog = await readCatalog(kit, "public");
		expect(catalog.indexes).toContainEqual(
			expect.objectContaining({ name: EMBEDDING_INDEX }),
		);
		expect(catalog.columns).toContainEqual(
			expect.objectContaining({ column: "embedding", type: "vector(1536)" }),
		);
	});

	// Why the guide says not to push these tables: drizzle-kit 0.31 reads an
	// index mixing columns and expressions back as all expressions
	// (drizzle-orm issue #6386), so every push drops the key index and
	// builds it again, and keyed writes between the two statements have no
	// ON CONFLICT arbiter. It also reads the text[] default back differently
	// and sets it again, which changes nothing.
	test("drizzle-kit push rebuilds the key index on every run", async () => {
		const db = await createDb();
		const { module } = await installWithDrizzleKit(db, { dimensions: 3 });
		for (let run = 0; run < 2; run += 1) {
			const { statementsToExecute } = await pushSchema(module, drizzle(db));
			expect(statementsToExecute).toEqual([
				`DROP INDEX "${SCOPE_KEY_INDEX}";`,
				`ALTER TABLE "mnemocyte_memories" ALTER COLUMN "tags" SET DEFAULT '{}';`,
				KEY_INDEX_SQL,
			]);
			for (const statement of statementsToExecute) {
				await db.exec(statement);
			}
		}
	});
});
