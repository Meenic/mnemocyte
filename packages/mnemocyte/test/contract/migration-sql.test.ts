import type { PGlite } from "@electric-sql/pglite";
import { migrate } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { afterEach, describe, expect, test } from "vitest";
import { MIGRATIONS } from "../../src/db/migrations/bundled.js";
import {
	type MigrationSql,
	planPostgresMigrationSql,
	renderInitialSchema,
} from "../../src/db/migrations/runner.js";
import { postgresTables } from "../../src/db/tables.js";
import { toSqlExecutor } from "../../src/sql/clients.js";
import { openPGlite } from "./pglite.js";

// `mnemocyte migrate --dry-run --sql`: the printed SQL, applied in one
// transaction, must leave the database as migrate() would.

const NAMES = MIGRATIONS.map((migration) => migration.name);

let open: PGlite[] = [];

afterEach(async () => {
	await Promise.all(open.map((db) => db.close()));
	open = [];
});

async function createDb(pgvector = true): Promise<PGlite> {
	const db = await openPGlite({ pgvector });
	open.push(db);
	return db;
}

function plan(
	db: PGlite,
	options: { schema?: string; dimensions?: number } = {},
): Promise<MigrationSql> {
	return planPostgresMigrationSql(toSqlExecutor(db), {
		tables: postgresTables(options.schema ?? null),
		createExtension: true,
		...(options.dimensions === undefined
			? {}
			: { dimensions: options.dimensions }),
	});
}

/** The statements in one transaction, as a migration tool would run them. */
async function apply(db: PGlite, sql: MigrationSql): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.exec(sql.statements.join("\n\n"));
	});
}

/**
 * The Mnemocyte tables in `schema`: columns, constraints, indexes, the
 * installation row and the tracking table's versions and names.
 */
async function readCatalog(db: PGlite, schema: string) {
	const tables = `n.nspname = $1 AND c.relkind = 'r'
		AND c.relname LIKE 'mnemocyte\\_%'`;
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
	const names = postgresTables(schema === "public" ? null : schema);
	const meta = await db.query(`SELECT * FROM ${names.meta} ORDER BY "key"`);
	const tracked = await db.query(
		`SELECT version, name FROM ${names.migrations} ORDER BY version`,
	);
	return {
		columns: columns.rows,
		constraints: constraints.rows,
		indexes: indexes.rows,
		meta: meta.rows,
		tracked: tracked.rows,
	};
}

/** Migrations `0000` up to `upTo`, run as files, with no tracking table. */
async function applyFiles(
	db: PGlite,
	upTo: number,
	schema?: string,
): Promise<void> {
	if (schema !== undefined) {
		await db.exec(
			`CREATE SCHEMA ${schema}; SET search_path TO ${schema}, public;`,
		);
	}
	for (const migration of MIGRATIONS.slice(0, upTo + 1)) {
		await db.exec(
			schema === undefined
				? migration.sql
				: migration.sql.replaceAll(
						'"public"."mnemocyte_memories"',
						`"${schema}"."mnemocyte_memories"`,
					),
		);
	}
	if (schema !== undefined) {
		await db.exec("RESET search_path;");
	}
}

/** Record `0000` up to `upTo` as migrate() would have. */
async function track(db: PGlite, upTo: number, schema?: string): Promise<void> {
	const table = postgresTables(schema ?? null).migrations;
	await db.exec(`CREATE TABLE ${table} (
		version integer PRIMARY KEY NOT NULL,
		name text NOT NULL,
		applied_at timestamp with time zone DEFAULT now() NOT NULL
	)`);
	for (const migration of MIGRATIONS.slice(0, upTo + 1)) {
		await db.query(`INSERT INTO ${table} (version, name) VALUES ($1, $2)`, [
			migration.version,
			migration.name,
		]);
	}
}

async function expectUpToDate(db: PGlite, schema?: string): Promise<void> {
	await expect(
		migrate({
			store: postgresStore({
				client: db,
				...(schema === undefined ? {} : { schemaName: schema }),
			}),
			dryRun: true,
		}),
	).resolves.toEqual({
		applied: [],
		adopted: [],
		extensionCreated: false,
		schemaCreated: false,
	});
	expect(
		(await plan(db, schema === undefined ? {} : { schema })).statements,
	).toEqual([]);
}

describe("migrate --dry-run --sql (PGlite)", () => {
	test("a fresh install matches migrate() and records every migration", async () => {
		const db = await createDb();
		const sql = await plan(db, { dimensions: 3 });
		expect(sql).toMatchObject({
			from: "fresh",
			installed: [],
			applied: NAMES,
			adopted: [],
		});
		expect(sql.statements[0]).toMatch(/^SELECT pg_advisory_xact_lock\(/);
		expect(sql.statements).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
		// Planning changed nothing.
		const { rows } = await db.query<{ found: string | null }>(
			"SELECT to_regclass('mnemocyte_migrations')::text AS found",
		);
		expect(rows[0]?.found).toBeNull();

		await apply(db, sql);
		const twin = await createDb();
		await migrate({ store: postgresStore({ client: twin }), dimensions: 3 });
		expect(await readCatalog(db, "public")).toEqual(
			await readCatalog(twin, "public"),
		);
		await expectUpToDate(db);
	});

	test("a fresh install in a schema works on another empty database without pgvector", async () => {
		const planned = await createDb();
		const sql = await plan(planned, { schema: "memory", dimensions: 3 });
		expect(sql.from).toBe("fresh");

		const target = await createDb(false);
		await apply(target, sql);
		const twin = await createDb(false);
		await migrate({
			store: postgresStore({ client: twin, schemaName: "memory" }),
			dimensions: 3,
			createExtension: true,
		});
		expect(await readCatalog(target, "memory")).toEqual(
			await readCatalog(twin, "memory"),
		);
		await expectUpToDate(target, "memory");
	});

	test("outside one transaction, a schema's SQL stops at the guard", async () => {
		const planned = await createDb();
		const sql = await plan(planned, { schema: "memory", dimensions: 3 });
		const db = await createDb();
		let failure: unknown;
		try {
			for (const statement of sql.statements) {
				await db.exec(statement);
			}
		} catch (error) {
			failure = error;
		}
		expect(String(failure)).toMatch(/Apply this SQL in one transaction/);
		const { rows } = await db.query(
			"SELECT 1 FROM pg_class WHERE relname = 'mnemocyte_memories'",
		);
		expect(rows).toEqual([]);
	});

	test("an untracked older schema is adopted, then upgraded", async () => {
		const db = await createDb();
		await applyFiles(db, 3);
		const twin = await createDb();
		await applyFiles(twin, 3);

		const sql = await plan(db);
		expect(sql).toMatchObject({
			from: "untracked",
			installed: NAMES.slice(0, 4),
			adopted: NAMES.slice(0, 4),
			applied: NAMES.slice(4),
		});
		await apply(db, sql);
		await migrate({ store: postgresStore({ client: twin }) });
		expect(await readCatalog(db, "public")).toEqual(
			await readCatalog(twin, "public"),
		);
		await expectUpToDate(db);
	});

	test("a current untracked schema only gets recorded", async () => {
		const db = await createDb();
		await db.exec(renderInitialSchema(3));
		const sql = await plan(db);
		expect(sql).toMatchObject({
			from: "untracked",
			installed: NAMES,
			adopted: NAMES,
			applied: [],
		});
		expect(sql.statements).toHaveLength(3);
		await apply(db, sql);
		await expectUpToDate(db);
	});

	test("a tracked schema in a schema gets the pending migration and its row", async () => {
		const db = await createDb();
		await applyFiles(db, 3, "memory");
		await track(db, 3, "memory");
		const twin = await createDb();
		await applyFiles(twin, 3, "memory");
		await track(twin, 3, "memory");

		const sql = await plan(db, { schema: "memory" });
		expect(sql).toMatchObject({
			from: "tracked",
			installed: NAMES.slice(0, 4),
			adopted: [],
			applied: NAMES.slice(4),
		});
		expect(sql.statements.join("\n")).not.toMatch(/CREATE EXTENSION/);
		await apply(db, sql);
		await migrate({
			store: postgresStore({ client: twin, schemaName: "memory" }),
		});
		expect(await readCatalog(db, "memory")).toEqual(
			await readCatalog(twin, "memory"),
		);
		await expectUpToDate(db, "memory");
	});

	test("the plan matches migrate()'s dry run", async () => {
		const db = await createDb();
		await applyFiles(db, 1);
		const sql = await plan(db);
		const dryRun = await migrate({
			store: postgresStore({ client: db }),
			dryRun: true,
		});
		expect({ applied: sql.applied, adopted: sql.adopted }).toEqual({
			applied: dryRun.applied,
			adopted: dryRun.adopted,
		});
	});
});
