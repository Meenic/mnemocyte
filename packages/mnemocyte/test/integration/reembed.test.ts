import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createMemory, migrate } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import postgres from "postgres";
import { afterAll, describe, expect, test } from "vitest";
import { describeReembed, wordEmbedder } from "../fixtures/reembed.js";

const envPath = resolve(".env");
if (!process.env.DATABASE_URL && existsSync(envPath)) {
	process.loadEnvFile(envPath);
}

const databaseUrl = process.env.DATABASE_URL;
const open: postgres.Sql[] = [];
let databaseCount = 0;

/**
 * A database of its own on the server at `DATABASE_URL`, with pgvector and
 * no Mnemocyte tables, dropped when closed: a switch changes the memories
 * table, which the other integration files share.
 */
async function openDatabase(): Promise<{
	sql: postgres.Sql;
	close(): Promise<void>;
}> {
	const admin = postgres(databaseUrl ?? "", { max: 1, onnotice() {} });
	databaseCount += 1;
	const name = `mnemocyte_reembed_${process.pid}_${databaseCount}`;
	await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
	await admin.unsafe(`CREATE DATABASE ${name}`);
	const url = new URL(databaseUrl ?? "");
	url.pathname = `/${name}`;
	const sql = postgres(url.toString(), { max: 4, onnotice() {} });
	open.push(sql);
	await sql`CREATE EXTENSION IF NOT EXISTS vector`;
	return {
		sql,
		async close() {
			await sql.end({ timeout: 5 });
			await admin.unsafe(`DROP DATABASE IF EXISTS ${name}`);
			await admin.end({ timeout: 5 });
		},
	};
}

afterAll(async () => {
	await Promise.all(open.map((sql) => sql.end({ timeout: 5 })));
});

const harness = {
	async open() {
		const db = await openDatabase();
		return { store: db.sql, close: () => db.close() };
	},
};

describe.skipIf(!databaseUrl)("reembed on Postgres (postgres.js)", () => {
	describeReembed("postgres.js", harness, { from: 8, to: 8 });
	describeReembed("postgres.js", harness, { from: 1536, to: 3072 });

	test("a connection that ran statements before the swap keeps working after it", async () => {
		const db = await openDatabase();
		try {
			const old = createMemory({
				store: postgresStore({ client: db.sql }),
				embedder: wordEmbedder("model-a", 8, 7),
			});
			await migrate({ memory: old });
			const scope = { namespace: "app", entityId: "u" };
			await old.add({ scope, content: "amber birch" });
			const next = createMemory({
				store: postgresStore({ client: db.sql }),
				embedder: wordEmbedder("model-b", 2048, 11),
			});
			// Prepared statements on every pooled connection, before the swap
			// changes the embedding column's type.
			await Promise.all(
				Array.from({ length: 4 }, () =>
					old.list({ scope }).then(() => old.get({ scope, key: "missing" })),
				),
			);
			expect(
				await next.experimental.reembed({ allNamespaces: true }),
			).toMatchObject({ status: "done" });
			for (let round = 0; round < 4; round += 1) {
				const results = await next.search({ scope, query: "amber birch" });
				expect(results[0]?.scores.vector).toBeCloseTo(1, 5);
				expect((await next.list({ scope })).memories).toHaveLength(1);
			}
			// One row: the planner would scan the table unless told not to.
			const plan = await db.sql.begin(async (tx) => {
				await tx`SET LOCAL enable_seqscan = off`;
				return tx`
					EXPLAIN (FORMAT TEXT)
					SELECT id FROM mnemocyte_memories
					ORDER BY embedding <=> ${`[${Array.from({ length: 2048 }, (_v, i) => (i === 0 ? 1 : 0)).join(",")}]`}::halfvec
					LIMIT 5`;
			});
			expect(JSON.stringify(plan)).toContain(
				"mnemocyte_memories_embedding_hnsw_idx",
			);
		} finally {
			await db.close();
		}
	});
});
