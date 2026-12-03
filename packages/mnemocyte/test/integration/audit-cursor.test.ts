import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createMemory } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import postgres from "postgres";
import { describe, test } from "vitest";
import {
	verifyAuditMemoryHistory,
	verifyAuditPages,
} from "../../src/store-test/fixtures/audit-cursor.js";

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

describe("Postgres audit cursor pagination", () => {
	test.skipIf(!databaseUrl)(
		"pages entity, namespace and all-namespace selectors, and one memory's history",
		async () => {
			const sql = postgres(databaseUrl ?? "", { max: 1 });
			const suffix = `${Date.now()}_${Math.random().toString(36).slice(2)}`;
			const namespaces = [
				`audit_pages_${suffix}`,
				`audit_pages_other_${suffix}`,
			];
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
				const scopes = {
					client,
					scopeFor: (entityId: string, extra = {}) => ({
						namespace: namespaces[0] ?? "",
						entityId,
						...extra,
					}),
					otherScopeFor: (entityId: string, extra = {}) => ({
						namespace: namespaces[1] ?? "",
						entityId,
						...extra,
					}),
				};
				await verifyAuditPages(scopes);
				await verifyAuditMemoryHistory(scopes);
			} finally {
				for (const namespace of namespaces) {
					await sql`DELETE FROM mnemocyte_memories WHERE namespace = ${namespace}`;
					await sql`DELETE FROM mnemocyte_events WHERE namespace = ${namespace}`;
				}
				await sql.end();
			}
		},
		60_000,
	);
});
