import type { PGlite } from "@electric-sql/pglite";
import { createMemory, type Embedder, migrate } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { afterEach, describe, expect, test } from "vitest";
import { MIGRATIONS } from "../../src/db/migrations/bundled.js";
import { openPGlite } from "./pglite.js";

let open: PGlite[] = [];

afterEach(async () => {
	await Promise.all(open.map((db) => db.close()));
	open = [];
});

/** A database as 1.5 left it: migrations 0000 to 0004, not tracked. */
async function createDbBefore0005(): Promise<PGlite> {
	const db = await openPGlite({ pgvector: true });
	open.push(db);
	for (const migration of MIGRATIONS.slice(0, 5)) {
		await db.exec(migration.sql);
	}
	return db;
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

// An app that upgrades the package before running mnemocyte migrate: the
// keyed insert's target matches no index until 0005 runs (42P10), so it
// runs again with 1.5's target, and an insert without keys names none.
describe("keyed writes before and after 0005 (PGlite)", () => {
	test("work on a 1.5 schema, then on the migrated one", async () => {
		const db = await createDbBefore0005();
		const memory = createMemory({
			store: db,
			embedder,
			audit: { enabled: true },
		});
		const shared = { namespace: "app", entityId: "u" };
		const agent = { ...shared, agentId: "a", sessionId: "s" };
		const scopes = [shared, agent] as const;

		const plain = await memory.add({ scope: shared, content: "no key" });
		expect(plain.key).toBeNull();
		for (const scope of scopes) {
			const first = await memory.add({ scope, key: "drink", content: "tea" });
			const again = await memory.add({
				scope,
				key: "drink",
				content: "coffee",
			});
			expect(again.id).toBe(first.id);
			expect((await memory.get({ scope, key: "drink" }))?.content).toBe(
				"coffee",
			);
		}
		const mixed = await memory.addMany({
			scope: shared,
			memories: [
				{ content: "plain again" },
				{ key: "drink", content: "water" },
			],
		});
		expect((await memory.get({ scope: shared, key: "drink" }))?.id).toBe(
			mixed[1]?.id,
		);

		await expect(
			migrate({ store: postgresStore({ client: db }) }),
		).resolves.toMatchObject({ applied: ["0005_scope_key_expression_index"] });
		const updated = await memory.add({
			scope: agent,
			key: "drink",
			content: "juice",
		});
		const stats = await memory.stats({ scope: agent });
		expect(stats.memoryCount).toBe(1);
		expect((await memory.get({ scope: agent, key: "drink" }))?.id).toBe(
			updated.id,
		);
	});
});
