import type {
	LibsqlExecutor,
	LibsqlStatement,
	LibsqlTransactionExecutor,
} from "./executor.js";
import { createLibsqlParams, LIBSQL_TABLES as T, toNumber } from "./sql.js";

/** The `mnemocyte_meta` key of the switch in progress. */
export const LIBSQL_REEMBED_META_KEY = "reembed";

/** The column a switch fills. */
export const LIBSQL_NEXT_EMBEDDING_COLUMN = "embedding_next";

export interface LibsqlReembedMeta {
	readonly model: string;
	readonly dimensions: number;
}

/** The switch in progress, or null. */
export async function getLibsqlReembedMeta(
	db: Pick<LibsqlExecutor, "execute">,
	signal?: AbortSignal,
): Promise<LibsqlReembedMeta | null> {
	const rows = await db.execute(
		{
			sql: `SELECT embedding_model AS "model", embedding_dimensions AS "dimensions" FROM ${T.meta} WHERE key = ?1 LIMIT 1`,
			args: [LIBSQL_REEMBED_META_KEY],
		},
		signal,
	);
	const row = rows[0];
	return row === undefined
		? null
		: { model: String(row.model), dimensions: toNumber(row.dimensions) };
}

/**
 * Memories with an embedding whose label is not `target`'s model and size;
 * the size counts too, for a switch that keeps the model name.
 */
export async function countLibsqlReembedPending(
	db: Pick<LibsqlExecutor, "execute">,
	target: { readonly model: string; readonly dimensions: number },
	signal?: AbortSignal,
): Promise<{ memories: number; characters: number }> {
	const rows = await db.execute(
		{
			sql: `SELECT count(*) AS "memories", coalesce(sum(length("content")), 0) AS "characters" FROM ${T.memories} WHERE "embedding" IS NOT NULL AND ("embedding_model" <> ?1 OR "embedding_dimensions" <> ?2)`,
			args: [target.model, target.dimensions],
		},
		signal,
	);
	return {
		memories: toNumber(rows[0]?.memories ?? 0),
		characters: toNumber(rows[0]?.characters ?? 0),
	};
}

/** Whether any memory has an embedding. */
export async function hasLibsqlEmbeddedMemories(
	db: LibsqlExecutor,
	signal?: AbortSignal,
): Promise<boolean> {
	const rows = await db.execute(
		{
			sql: `SELECT EXISTS (SELECT 1 FROM ${T.memories} WHERE "embedding" IS NOT NULL) AS "found"`,
			args: [],
		},
		signal,
	);
	return toNumber(rows[0]?.found ?? 0) === 1;
}

/**
 * Up to `limit` memories with an embedding whose label is not `target`'s
 * model and size, in id order after `afterId`. Ids are lower-case UUID text, whose text order is
 * their order.
 */
export async function listLibsqlReembedPending(
	db: LibsqlExecutor,
	input: {
		readonly target: { readonly model: string; readonly dimensions: number };
		readonly afterId?: string;
		readonly limit: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<{ id: string; content: string }[]> {
	const params = createLibsqlParams();
	const model = params.add(input.target.model);
	const dimensions = params.add(input.target.dimensions);
	const after =
		input.afterId === undefined
			? ""
			: `AND "id" > ${params.add(input.afterId.toLowerCase())}`;
	const rows = await db.execute(
		{
			sql: `SELECT "id" AS "id", "content" AS "content" FROM ${T.memories} WHERE "embedding" IS NOT NULL AND ("embedding_model" <> ${model} OR "embedding_dimensions" <> ${dimensions}) ${after} ORDER BY "id" LIMIT ${params.add(input.limit)}`,
			args: params.values,
		},
		input.signal,
	);
	return rows.map((row) => ({
		id: String(row.id),
		content: String(row.content),
	}));
}

/**
 * Add the switch's column and its `mnemocyte_meta` row in one write batch.
 * SQLite adds a nullable column without rewriting the table.
 */
export async function startLibsqlReembed(
	db: LibsqlExecutor,
	input: {
		readonly model: string;
		readonly dimensions: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<void> {
	await db.batch(
		[
			{
				sql: `ALTER TABLE ${T.memories} ADD COLUMN "${LIBSQL_NEXT_EMBEDDING_COLUMN}" F32_BLOB(${input.dimensions})`,
				args: [],
			},
			{
				sql: `INSERT INTO ${T.meta} (key, embedding_dimensions, embedding_model, vector_type) VALUES (?1, ?2, ?3, 'F32_BLOB')`,
				args: [LIBSQL_REEMBED_META_KEY, input.dimensions, input.model],
			},
		],
		"write",
		input.signal,
	);
}

/** Whether a start lost to another one: the column or the row exists. */
export function isLibsqlReembedStartConflict(error: unknown): boolean {
	const text = error instanceof Error ? error.message : String(error);
	return /duplicate column name|UNIQUE constraint failed/i.test(text);
}

/**
 * Write embeddings of `model` into `column` in one write batch, one
 * `UPDATE` per memory where the content is still the one embedded, and label
 * the rows with the model. Resolves with the number of memories written.
 */
export async function writeLibsqlReembedded(
	db: LibsqlExecutor,
	input: {
		readonly column: "embedding" | typeof LIBSQL_NEXT_EMBEDDING_COLUMN;
		readonly model: string;
		readonly dimensions: number;
		readonly rows: readonly {
			readonly id: string;
			readonly content: string;
			readonly embedding: readonly number[];
		}[];
		readonly signal?: AbortSignal | undefined;
	},
): Promise<number> {
	if (input.rows.length === 0) {
		return 0;
	}
	const statements: LibsqlStatement[] = input.rows.map((row) => {
		const params = createLibsqlParams();
		return {
			sql: `UPDATE ${T.memories} SET "${input.column}" = ${params.vector(row.embedding)}, "embedding_model" = ${params.add(input.model)}, "embedding_dimensions" = ${params.add(input.dimensions)} WHERE "id" = ${params.add(row.id.toLowerCase())} AND "content" = ${params.add(row.content)} AND "embedding" IS NOT NULL RETURNING "id"`,
			args: params.values,
		};
	});
	const results = await db.batch(statements, "write", input.signal);
	return results.reduce((total, rows) => total + rows.length, 0);
}

/**
 * Make the switch's column the installation's in one write transaction,
 * unless a memory with an embedding is still on another model: drop
 * `embedding` (SQLite rewrites the table to purge it), rename the switch's
 * column and record the model. Resolves with whether it swapped.
 */
export async function swapLibsqlReembed(
	db: LibsqlExecutor,
	input: {
		readonly model: string;
		readonly dimensions: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<boolean> {
	return db.transaction("write", async (tx: LibsqlTransactionExecutor) => {
		const pending = await tx.execute(
			{
				sql: `SELECT EXISTS (SELECT 1 FROM ${T.memories} WHERE "embedding" IS NOT NULL AND ("embedding_model" <> ?1 OR "embedding_dimensions" <> ?2)) AS "found"`,
				args: [input.model, input.dimensions],
			},
			input.signal,
		);
		if (toNumber(pending[0]?.found ?? 0) === 1) {
			return false;
		}
		for (const statement of [
			{ sql: `ALTER TABLE ${T.memories} DROP COLUMN "embedding"`, args: [] },
			{
				sql: `ALTER TABLE ${T.memories} RENAME COLUMN "${LIBSQL_NEXT_EMBEDDING_COLUMN}" TO "embedding"`,
				args: [],
			},
			{
				sql: `UPDATE ${T.meta} SET embedding_model = ?1, embedding_dimensions = ?2 WHERE key = 'installation'`,
				args: [input.model, input.dimensions],
			},
			{
				sql: `DELETE FROM ${T.meta} WHERE key = ?1`,
				args: [LIBSQL_REEMBED_META_KEY],
			},
		] satisfies LibsqlStatement[]) {
			await tx.execute(statement, input.signal);
		}
		return true;
	});
}

/**
 * Drop the switch's column, put the labels the fill changed back to the
 * installation's model, and delete the switch's row, in one write batch.
 */
export async function cancelLibsqlReembed(
	db: LibsqlExecutor,
	input: {
		readonly target: { readonly model: string; readonly dimensions: number };
		readonly installed: {
			readonly model: string | null;
			readonly dimensions: number;
		};
		readonly signal?: AbortSignal | undefined;
	},
): Promise<void> {
	await db.batch(
		[
			{
				sql: `ALTER TABLE ${T.memories} DROP COLUMN "${LIBSQL_NEXT_EMBEDDING_COLUMN}"`,
				args: [],
			},
			...(input.installed.model === null
				? []
				: [
						{
							sql: `UPDATE ${T.memories} SET "embedding_model" = ?1, "embedding_dimensions" = ?2 WHERE "embedding_model" = ?3 AND "embedding_dimensions" = ?4`,
							args: [
								input.installed.model,
								input.installed.dimensions,
								input.target.model,
								input.target.dimensions,
							],
						},
					]),
			{
				sql: `DELETE FROM ${T.meta} WHERE key = ?1`,
				args: [LIBSQL_REEMBED_META_KEY],
			},
		],
		"write",
		input.signal,
	);
}
