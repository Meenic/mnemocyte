import type { PGlite } from "@electric-sql/pglite";
import { createMemory, type Embedder, migrate } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { afterEach, describe, expect, test } from "vitest";
import { MIGRATIONS } from "../../src/db/migrations/bundled.js";
import { LEGACY_SCOPE_KEY_INDEX } from "../../src/db/tables.js";
import { expectMnemocyteError } from "../helpers.js";
import { openPGlite } from "./pglite.js";

let open: PGlite[] = [];

afterEach(async () => {
	await Promise.all(open.map((db) => db.close()));
	open = [];
});

/** A database as 1.6 left an upgraded one: migrations 0000 to 0005, not tracked. */
async function createDbBefore0006(): Promise<PGlite> {
	const db = await openPGlite({ pgvector: true });
	open.push(db);
	for (const migration of MIGRATIONS.slice(0, 6)) {
		await db.exec(migration.sql);
	}
	return db;
}

/** The schemas that hold 0003's key index. */
async function oldIndexSchemas(db: PGlite): Promise<string[]> {
	const result = await db.query<{ schema: string }>(
		"SELECT schemaname AS schema FROM pg_catalog.pg_indexes WHERE indexname = $1 ORDER BY 1",
		[LEGACY_SCOPE_KEY_INDEX],
	);
	return result.rows.map((row) => row.schema);
}

const embedder: Embedder = {
	model: "scope-key-index",
	dimensions: 1536,
	async embed(texts) {
		return texts.map((text) =>
			Array.from({ length: 1536 }, (_value, index) =>
				index === 0 ? text.length : index === 1 ? 1 : 0,
			),
		);
	},
};

// The 1.5 keyed insert, whose target infers 0003's index only.
const OLD_KEYED_INSERT = `INSERT INTO mnemocyte_memories (
		id, namespace, entity_id, key, content, embedding_model, embedding_dimensions
	)
	VALUES (gen_random_uuid(), 'app', 'u', 'drink', 'milk', 'scope-key-index', 1536)
	ON CONFLICT (namespace, entity_id, agent_id, session_id, key)
		WHERE key IS NOT NULL
		DO UPDATE SET content = EXCLUDED.content`;

describe("0006 drops 0003's key index (PGlite)", () => {
	// An app that upgrades the package before running mnemocyte migrate.
	test("keyed writes work on a 1.6 schema, then on the migrated one", async () => {
		const db = await createDbBefore0006();
		const memory = createMemory({
			store: db,
			embedder,
			audit: { enabled: true },
		});
		const shared = { namespace: "app", entityId: "u" };
		const agent = { ...shared, agentId: "a", sessionId: "s" };

		await memory.add({ scope: shared, content: "no key" });
		for (const scope of [shared, agent]) {
			const first = await memory.add({ scope, key: "drink", content: "tea" });
			const again = await memory.add({
				scope,
				key: "drink",
				content: "coffee",
			});
			expect(again.id).toBe(first.id);
		}
		expect(await oldIndexSchemas(db)).toEqual(["public"]);

		await expect(
			migrate({ store: postgresStore({ client: db }) }),
		).resolves.toMatchObject({
			adopted: MIGRATIONS.slice(0, 6).map((migration) => migration.name),
			applied: ["0006_drop_old_scope_key_index"],
		});
		expect(await oldIndexSchemas(db)).toEqual([]);
		for (const scope of [shared, agent]) {
			const first = await memory.get({ scope, key: "drink" });
			const again = await memory.add({ scope, key: "drink", content: "juice" });
			expect(again.id).toBe(first?.id);
		}
		expect((await memory.stats({ scope: shared })).memoryCount).toBe(3);

		// 1.5's insert names a target no index matches any more.
		await expect(db.query(OLD_KEYED_INSERT)).rejects.toMatchObject({
			code: "42P10",
		});
	});

	// 1.6 retried with 0003's target on 42P10; 1.7 reports the schema as
	// behind.
	test("a keyed add on a 1.5 schema throws MIGRATION", async () => {
		const db = await openPGlite({ pgvector: true });
		open.push(db);
		for (const migration of MIGRATIONS.slice(0, 5)) {
			await db.exec(migration.sql);
		}
		const memory = createMemory({ store: db, embedder });
		const scope = { namespace: "app", entityId: "u" };

		await memory.add({ scope, content: "no key" });
		const error = await expectMnemocyteError(
			memory.add({ scope, key: "drink", content: "tea" }),
			"MIGRATION",
			"SCHEMA_MISSING",
		);
		expect(error.cause).toMatchObject({ code: "42P10" });
	});

	// The bare name would resolve through search_path to another
	// installation's index when this one has none.
	test("drops the index of its own installation only", async () => {
		const db = await openPGlite({ pgvector: true });
		open.push(db);
		const store = postgresStore({ client: db, schemaName: "memory" });
		await migrate({ store, dimensions: 1536 });
		for (const migration of MIGRATIONS.slice(0, 6)) {
			await db.exec(migration.sql);
		}
		await db.exec("DELETE FROM memory.mnemocyte_migrations WHERE version = 6");
		expect(await oldIndexSchemas(db)).toEqual(["public"]);

		await expect(migrate({ store })).resolves.toMatchObject({
			applied: ["0006_drop_old_scope_key_index"],
		});
		expect(await oldIndexSchemas(db)).toEqual(["public"]);

		await db.exec(
			`DELETE FROM memory.mnemocyte_migrations WHERE version = 6;
			CREATE UNIQUE INDEX "${LEGACY_SCOPE_KEY_INDEX}" ON memory.mnemocyte_memories USING btree (namespace, entity_id, agent_id, session_id, key) NULLS NOT DISTINCT WHERE key IS NOT NULL;`,
		);
		expect(await oldIndexSchemas(db)).toEqual(["memory", "public"]);
		await migrate({ store });
		expect(await oldIndexSchemas(db)).toEqual(["public"]);
	});
});
