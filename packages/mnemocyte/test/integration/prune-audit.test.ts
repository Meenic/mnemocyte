import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createMemory } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import postgres from "postgres";
import { describe, test } from "vitest";
import { verifyNamespacePruneAudit } from "../fixtures/prune-audit.js";

const envPath = resolve(".env");
if (!process.env.DATABASE_URL && existsSync(envPath)) {
	process.loadEnvFile(envPath);
}

const databaseUrl = process.env.DATABASE_URL;

async function applyMigrations(sql: ReturnType<typeof postgres>) {
	for (const [file, ignoredCode] of [
		["0000_initial.sql", "42P07"],
		["0001_add_mnemocyte_meta.sql", "42P07"],
		["0002_add_embedding_model.sql", "42701"],
		["0003_schema_v2.sql", "42701"],
		["0004_audit_memory_id.sql", "42701"],
		["0005_scope_key_expression_index.sql", "42P07"],
		["0006_drop_old_scope_key_index.sql"],
	] as const) {
		try {
			await sql.unsafe(await readFile(resolve("migrations", file), "utf8"));
		} catch (error) {
			const code =
				error && typeof error === "object" && "code" in error
					? error.code
					: undefined;
			if (code !== ignoredCode) {
				throw error;
			}
		}
	}
}

function createEmbedding(seed: string): number[] {
	const values = Array.from({ length: 1536 }, () => 0);
	for (const char of seed) {
		const index = char.charCodeAt(0) % values.length;
		values[index] = (values[index] ?? 0) + 1;
	}
	return values;
}

describe("Postgres prune audit coverage", () => {
	test.skipIf(!databaseUrl)(
		"audits a namespace prune once per affected entity",
		async () => {
			const sql = postgres(databaseUrl ?? "", { max: 1 });
			const entityPrefix = `prune_audit_postgres_${Date.now()}_${Math.random().toString(36).slice(2)}`;
			await applyMigrations(sql);
			const client = createMemory({
				store: postgresStore({ client: sql }),
				embedder: {
					model: "mnemocyte-integration-test",
					dimensions: 1536,
					async embed(texts) {
						return texts.map(createEmbedding);
					},
				},
				audit: { enabled: true },
			});

			try {
				await verifyNamespacePruneAudit(client, entityPrefix);
			} finally {
				await sql`
					DELETE FROM mnemocyte_memories
					WHERE entity_id LIKE ${`${entityPrefix}%`}
				`;
				await sql`
					DELETE FROM mnemocyte_events
					WHERE entity_id LIKE ${`${entityPrefix}%`}
				`;
				await sql.end();
			}
		},
		60_000,
	);
});
