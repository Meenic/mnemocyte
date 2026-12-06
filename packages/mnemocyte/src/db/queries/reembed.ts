import { MnemocyteError } from "../../errors.js";
import type { SqlExecutor, SqlQueryOptions } from "../../sql/executor.js";
import { runAtomically } from "../atomic.js";
import { postgresErrorCode } from "../errors.js";
import { MIGRATION_LOCK_KEY, vectorTypeFor } from "../migrations/runner.js";
import { assertCurrentSchema } from "../migrations/text-search.js";
import type { VectorType } from "../rows.js";
import { createSqlParams } from "../sql.js";
import {
	type PostgresTables,
	regclass,
	scopeKeyIndexName,
	sqlStringLiteral,
} from "../tables.js";
import { formatVector } from "../vector.js";
import { INSTALLATION_META_KEY } from "./meta.js";

/** The `mnemocyte_meta` key of the switch in progress. */
export const REEMBED_META_KEY = "reembed";

/** The column a switch fills. */
export const NEXT_EMBEDDING_COLUMN = "embedding_next";

/** The vector index on {@link NEXT_EMBEDDING_COLUMN}. */
export const NEXT_EMBEDDING_INDEX =
	"mnemocyte_memories_embedding_next_hnsw_idx";

/** The vector index every installation has on `embedding`. */
export const EMBEDDING_INDEX = "mnemocyte_memories_embedding_hnsw_idx";

/** What the swap's check raises when a memory is still on another model. */
const PENDING_MARKER = "mnemocyte_reembed_pending";

const MIGRATE_FIRST =
	"Run mnemocyte migrate first; the embedding model can change only on an up-to-date schema.";

export interface ReembedMetaRow {
	readonly model: string;
	readonly dimensions: number;
	readonly vectorType: VectorType;
}

function queryOptions(signal: AbortSignal | undefined): SqlQueryOptions {
	return signal === undefined ? {} : { signal };
}

/** The switch in progress, or null. */
export async function getReembedMeta(
	db: SqlExecutor,
	tables: PostgresTables,
	signal?: AbortSignal,
): Promise<ReembedMetaRow | null> {
	const rows = await db.query<{
		model: string;
		dimensions: number | string;
		vectorType: VectorType;
	}>(
		`SELECT embedding_model AS "model", embedding_dimensions AS "dimensions", vector_type AS "vectorType"
		FROM ${tables.meta}
		WHERE key = $1
		LIMIT 1`,
		[REEMBED_META_KEY],
		queryOptions(signal),
	);
	const row = rows[0];
	return row === undefined
		? null
		: {
				model: row.model,
				dimensions: Number(row.dimensions),
				vectorType: row.vectorType,
			};
}

/**
 * Memories with an embedding whose label is not `target`'s model and size.
 * The size counts too: a switch may keep the model name (a model that
 * takes a `dimensions` option) and change only the size.
 */
export async function countReembedPending(
	db: SqlExecutor,
	tables: PostgresTables,
	target: { readonly model: string; readonly dimensions: number },
	signal?: AbortSignal,
): Promise<{ memories: number; characters: number }> {
	const rows = await db.query<{
		memories: number | string;
		characters: number | string;
	}>(
		`SELECT count(*) AS "memories", coalesce(sum(char_length(content)), 0) AS "characters"
		FROM ${tables.memories}
		WHERE embedding IS NOT NULL
			AND (embedding_model <> $1 OR embedding_dimensions <> $2::int)`,
		[target.model, target.dimensions],
		queryOptions(signal),
	);
	return {
		memories: Number(rows[0]?.memories ?? 0),
		characters: Number(rows[0]?.characters ?? 0),
	};
}

/**
 * Up to `limit` memories with an embedding whose label is not `target`'s
 * model and size, in id order after `afterId`: a keyset read of the
 * primary key.
 */
export async function listReembedPending(
	db: SqlExecutor,
	tables: PostgresTables,
	input: {
		readonly target: { readonly model: string; readonly dimensions: number };
		readonly afterId?: string;
		readonly limit: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<{ id: string; content: string }[]> {
	const params = createSqlParams();
	const model = params.add(input.target.model);
	const dimensions = params.add(input.target.dimensions);
	const after =
		input.afterId === undefined
			? ""
			: `AND m.id > ${params.uuid(input.afterId)}`;
	// `m.id`, not `id`: ORDER BY would take the text alias and sort.
	return db.query<{ id: string; content: string }>(
		`SELECT m.id::text AS id, m.content
		FROM ${tables.memories} AS m
		WHERE m.embedding IS NOT NULL
			AND (m.embedding_model <> ${model} OR m.embedding_dimensions <> ${dimensions}::int)
			${after}
		ORDER BY m.id
		LIMIT ${params.add(input.limit)}`,
		params.values,
		queryOptions(input.signal),
	);
}

/**
 * Add the switch's column and its `mnemocyte_meta` row in one transaction,
 * under the migration lock. Adding a nullable column without a default
 * changes the catalog only, but takes an `ACCESS EXCLUSIVE` lock that waits
 * for running statements on the table.
 */
export async function startReembed(
	db: SqlExecutor,
	tables: PostgresTables,
	input: {
		readonly model: string;
		readonly dimensions: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<void> {
	const options = queryOptions(input.signal);
	await assertCurrentSchema(db, tables, options, MIGRATE_FIRST);
	const vectorType = vectorTypeFor(input.dimensions);
	await runAtomically(
		db,
		[
			{
				sql: `SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`,
				params: [],
			},
			{
				sql: `ALTER TABLE ${tables.memories} ADD COLUMN ${NEXT_EMBEDDING_COLUMN} ${vectorType}(${input.dimensions})`,
				params: [],
			},
			{
				sql: `INSERT INTO ${tables.meta} (key, embedding_dimensions, embedding_model, vector_type)
				VALUES ($1, $2::integer, $3, $4)`,
				params: [REEMBED_META_KEY, input.dimensions, input.model, vectorType],
			},
		],
		options,
	);
}

/** Whether any memory has an embedding. */
export async function hasEmbeddedMemories(
	db: SqlExecutor,
	tables: PostgresTables,
	signal?: AbortSignal,
): Promise<boolean> {
	const rows = await db.query<{ found: boolean }>(
		`SELECT EXISTS (SELECT 1 FROM ${tables.memories} WHERE embedding IS NOT NULL) AS "found"`,
		[],
		queryOptions(signal),
	);
	return rows[0]?.found === true;
}

/** Whether a start lost to another one: the column or the row exists. */
export function isReembedStartConflict(error: unknown): boolean {
	const code = postgresErrorCode(error);
	return code === "42701" || code === "23505";
}

/**
 * Write embeddings of `model` into `column` in one statement, where the
 * content is still the one embedded, and label the rows with the model.
 * Resolves with the number of memories written.
 */
export async function writeReembedded(
	db: SqlExecutor,
	tables: PostgresTables,
	input: {
		readonly column: "embedding" | typeof NEXT_EMBEDDING_COLUMN;
		readonly vectorType: VectorType;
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
	const params = createSqlParams();
	const model = params.add(input.model);
	const dimensions = `${params.add(input.dimensions)}::int`;
	const values = input.rows
		.map(
			(row) =>
				`(${params.uuid(row.id)}, ${params.add(row.content)}::text, ${params.add(formatVector(row.embedding))}::text)`,
		)
		.join(", ");
	const rows = await db.query<{ id: string }>(
		`UPDATE ${tables.memories} AS m
		SET ${input.column} = v.embedding::${input.vectorType}, embedding_model = ${model}, embedding_dimensions = ${dimensions}
		FROM (VALUES ${values}) AS v(id, content, embedding)
		WHERE m.id = v.id AND m.content = v.content AND m.embedding IS NOT NULL
		RETURNING m.id::text AS id`,
		params.values,
		queryOptions(input.signal),
	);
	return rows.length;
}

/** The index on the switch's column: valid, invalid (a failed build) or none. */
async function nextIndexState(
	db: SqlExecutor,
	tables: PostgresTables,
	options: SqlQueryOptions,
): Promise<"valid" | "invalid" | "none"> {
	const rows = await db.query<{ valid: boolean }>(
		`SELECT i.indisvalid AS "valid"
		FROM pg_catalog.pg_index i
		JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
		WHERE i.indrelid = ${regclass(tables.memories)}
			AND c.relname = $1`,
		[NEXT_EMBEDDING_INDEX],
		options,
	);
	const row = rows[0];
	return row === undefined ? "none" : row.valid ? "valid" : "invalid";
}

/**
 * Build the HNSW index on the switch's column with `CREATE INDEX
 * CONCURRENTLY`, which lets writes go on (`SHARE UPDATE EXCLUSIVE`) and
 * cannot run inside a transaction block. A build that failed left an invalid
 * index; it is dropped and built again.
 */
export async function buildNextIndex(
	db: SqlExecutor,
	tables: PostgresTables,
	vectorType: VectorType,
	signal?: AbortSignal,
): Promise<void> {
	const options = queryOptions(signal);
	const state = await nextIndexState(db, tables, options);
	if (state === "valid") {
		return;
	}
	try {
		if (state === "invalid") {
			await db.query(
				`DROP INDEX CONCURRENTLY ${scopeKeyIndexName(tables, NEXT_EMBEDDING_INDEX)}`,
				[],
				options,
			);
		}
		await db.query(
			`CREATE INDEX CONCURRENTLY ${NEXT_EMBEDDING_INDEX} ON ${tables.memories} USING hnsw (${NEXT_EMBEDDING_COLUMN} ${vectorType}_cosine_ops)`,
			[],
			options,
		);
	} catch (error) {
		if (postgresErrorCode(error) === "25001") {
			throw new MnemocyteError({
				message:
					"Building the new vector index needs CREATE INDEX CONCURRENTLY, which cannot run inside a transaction block. Run the switch on a client that is not inside a transaction, or with mnemocyte reembed.",
				code: "CONFIG",
				reason: "INVALID_OPTION",
				cause: error,
			});
		}
		throw error;
	}
}

/**
 * Make the switch's column the installation's, in one transaction under an
 * `ACCESS EXCLUSIVE` lock: unless a memory with an embedding is still on
 * another model, drop `embedding` (and its index with it), rename the
 * switch's column and index, and record the model. Resolves with whether it
 * swapped; a memory still on another model rolls everything back.
 */
export async function swapReembed(
	db: SqlExecutor,
	tables: PostgresTables,
	input: {
		readonly model: string;
		readonly dimensions: number;
		readonly signal?: AbortSignal | undefined;
	},
): Promise<boolean> {
	// A DO block takes no parameters, so the model is a literal inside it.
	if (input.model.includes("$mnemocyte$")) {
		throw new MnemocyteError({
			message: "embedder.model must not contain $mnemocyte$.",
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	const vectorType = vectorTypeFor(input.dimensions);
	// LOCK TABLE inside the block: a top-level one fails with 25P01 in the
	// implicit transaction of a pipelined batch (postgres.js on Postgres 17).
	const check = `DO $mnemocyte$ BEGIN
		LOCK TABLE ${tables.memories} IN ACCESS EXCLUSIVE MODE;
		IF EXISTS (
			SELECT 1 FROM ${tables.memories}
			WHERE embedding IS NOT NULL
				AND (embedding_model <> ${sqlStringLiteral(input.model)} OR embedding_dimensions <> ${input.dimensions})
		) THEN
			RAISE EXCEPTION '${PENDING_MARKER}';
		END IF;
	END $mnemocyte$`;
	try {
		await runAtomically(
			db,
			[
				{
					sql: `SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`,
					params: [],
				},
				{ sql: check, params: [] },
				{
					sql: `ALTER TABLE ${tables.memories} DROP COLUMN embedding`,
					params: [],
				},
				{
					sql: `ALTER TABLE ${tables.memories} RENAME COLUMN ${NEXT_EMBEDDING_COLUMN} TO embedding`,
					params: [],
				},
				{
					sql: `ALTER INDEX ${scopeKeyIndexName(tables, NEXT_EMBEDDING_INDEX)} RENAME TO ${EMBEDDING_INDEX}`,
					params: [],
				},
				{
					sql: `UPDATE ${tables.meta}
					SET embedding_model = $1, embedding_dimensions = $2::integer, vector_type = $3
					WHERE key = $4`,
					params: [
						input.model,
						input.dimensions,
						vectorType,
						INSTALLATION_META_KEY,
					],
				},
				{
					sql: `DELETE FROM ${tables.meta} WHERE key = $1`,
					params: [REEMBED_META_KEY],
				},
			],
			queryOptions(input.signal),
		);
		return true;
	} catch (error) {
		if (isPendingError(error)) {
			return false;
		}
		throw error;
	}
}

/** The swap's check found a memory still on another model. */
function isPendingError(error: unknown): boolean {
	let current: unknown = error;
	// Batch drivers may wrap the statement's error.
	for (let depth = 0; depth < 4 && current !== undefined; depth += 1) {
		if (
			postgresErrorCode(current) === "P0001" &&
			current instanceof Error &&
			current.message.includes(PENDING_MARKER)
		) {
			return true;
		}
		current =
			typeof current === "object" && current !== null && "cause" in current
				? current.cause
				: undefined;
	}
	return false;
}

/**
 * Drop the switch's column (and its index with it), put the labels the fill
 * changed back to the installation's model, and delete the switch's row, in
 * one transaction under the migration lock.
 */
export async function cancelReembed(
	db: SqlExecutor,
	tables: PostgresTables,
	input: {
		readonly target: { readonly model: string; readonly dimensions: number };
		readonly installed: {
			readonly model: string | null;
			readonly dimensions: number;
		};
		readonly signal?: AbortSignal | undefined;
	},
): Promise<void> {
	await runAtomically(
		db,
		[
			{
				sql: `SELECT pg_advisory_xact_lock(${MIGRATION_LOCK_KEY})`,
				params: [],
			},
			{
				sql: `ALTER TABLE ${tables.memories} DROP COLUMN IF EXISTS ${NEXT_EMBEDDING_COLUMN}`,
				params: [],
			},
			...(input.installed.model === null
				? []
				: [
						{
							sql: `UPDATE ${tables.memories}
							SET embedding_model = $1, embedding_dimensions = $2::int
							WHERE embedding_model = $3 AND embedding_dimensions = $4::int`,
							params: [
								input.installed.model,
								input.installed.dimensions,
								input.target.model,
								input.target.dimensions,
							],
						},
					]),
			{
				sql: `DELETE FROM ${tables.meta} WHERE key = $1`,
				params: [REEMBED_META_KEY],
			},
		],
		queryOptions(input.signal),
	);
}
