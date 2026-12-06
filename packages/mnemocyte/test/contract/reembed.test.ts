import { createMemory, migrate } from "mnemocyte";
import { describe, expect, test } from "vitest";
import { describeReembed, wordEmbedder } from "../fixtures/reembed.js";
import { openLibsql } from "./libsql.js";
import { openPGlite } from "./pglite.js";

const pglite = {
	async open() {
		const db = await openPGlite({ pgvector: true });
		return { store: db, close: () => db.close() };
	},
};

const libsql = {
	async open() {
		const db = await openLibsql();
		return { store: db.client, close: () => db.close() };
	},
};

describeReembed("PGlite", pglite, { from: 8, to: 8 });
describeReembed("PGlite", pglite, { from: 8, to: 12 });
describeReembed("PGlite", pglite, { from: 8, to: 2048 });
describeReembed("libSQL", libsql, { from: 8, to: 8 });
describeReembed("libSQL", libsql, { from: 8, to: 12 });

describe("reembed on Postgres (PGlite): the catalog after a swap", () => {
	test("the new column and index replace the old ones, as a fresh install has them", async () => {
		const db = await openPGlite({ pgvector: true });
		try {
			const old = createMemory({
				store: db,
				embedder: wordEmbedder("model-a", 8, 7),
			});
			await migrate({ memory: old });
			await old.add({
				scope: { namespace: "app", entityId: "u" },
				content: "amber birch",
			});
			const next = createMemory({
				store: db,
				embedder: wordEmbedder("model-b", 2048, 11),
			});
			await next.experimental.reembed({ allNamespaces: true, swap: false });
			const during = await db.query<{ name: string; type: string }>(
				`SELECT attname AS name, format_type(atttypid, atttypmod) AS type
				FROM pg_attribute
				WHERE attrelid = 'mnemocyte_memories'::regclass AND attname LIKE 'embedding%' AND NOT attisdropped
				ORDER BY attnum`,
			);
			expect(during.rows).toEqual([
				{ name: "embedding", type: "vector(8)" },
				{ name: "embedding_model", type: "text" },
				{ name: "embedding_dimensions", type: "integer" },
				{ name: "embedding_next", type: "halfvec(2048)" },
			]);

			await next.experimental.reembed({ allNamespaces: true });
			const after = await db.query<{ name: string; type: string }>(
				`SELECT attname AS name, format_type(atttypid, atttypmod) AS type
				FROM pg_attribute
				WHERE attrelid = 'mnemocyte_memories'::regclass AND attname LIKE 'embedding%' AND NOT attisdropped
				ORDER BY attname`,
			);
			expect(after.rows).toEqual([
				{ name: "embedding", type: "halfvec(2048)" },
				{ name: "embedding_dimensions", type: "integer" },
				{ name: "embedding_model", type: "text" },
			]);
			const indexes = await db.query<{ name: string; definition: string }>(
				`SELECT indexname AS name, indexdef AS definition FROM pg_indexes
				WHERE tablename = 'mnemocyte_memories' AND indexdef LIKE '%hnsw%'`,
			);
			expect(indexes.rows).toEqual([
				{
					name: "mnemocyte_memories_embedding_hnsw_idx",
					definition:
						"CREATE INDEX mnemocyte_memories_embedding_hnsw_idx ON public.mnemocyte_memories USING hnsw (embedding halfvec_cosine_ops)",
				},
			]);
			const meta = await db.query(
				"SELECT key, embedding_dimensions, embedding_model, vector_type FROM mnemocyte_meta ORDER BY key",
			);
			expect(meta.rows).toEqual([
				{
					key: "installation",
					embedding_dimensions: 2048,
					embedding_model: "model-b",
					vector_type: "halfvec",
				},
			]);
		} finally {
			await db.close();
		}
	});
});

describe("reembed without a switchable store", () => {
	test("the in-memory backend throws CONFIG", async () => {
		const memory = createMemory({ embedder: wordEmbedder("m", 8, 1) });
		await expect(
			memory.experimental.reembed({ allNamespaces: true }),
		).rejects.toMatchObject({ code: "CONFIG", reason: "INVALID_OPTION" });
	});
});
