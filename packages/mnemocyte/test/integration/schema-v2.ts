import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type postgres from "postgres";

/**
 * Apply `0003_schema_v2.sql`, `0004_audit_memory_id.sql` and
 * `0005_scope_key_expression_index.sql`, each unless it already ran. A
 * multi-statement `unsafe` call runs as one implicit transaction, so a
 * second run fails on its first statement (`42701`, the column it adds
 * exists, or `42P07`, the index does) and changes nothing.
 */
export async function applySchemaV2Migration(
	sql: ReturnType<typeof postgres>,
): Promise<void> {
	for (const [file, rerun] of [
		["0003_schema_v2.sql", "42701"],
		["0004_audit_memory_id.sql", "42701"],
		["0005_scope_key_expression_index.sql", "42P07"],
	] as const) {
		try {
			await sql.unsafe(await readFile(resolve("migrations", file), "utf8"));
		} catch (error) {
			const code =
				error && typeof error === "object" && "code" in error
					? error.code
					: undefined;
			if (code !== rerun) {
				throw error;
			}
		}
	}
}
