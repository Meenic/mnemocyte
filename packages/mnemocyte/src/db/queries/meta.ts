import type { SqlExecutor, SqlQueryOptions } from "../../sql/executor.js";
import { META_COLUMNS, type MetaRow, type VectorType } from "../rows.js";
import { type PostgresTables, regclass } from "../tables.js";

export const INSTALLATION_META_KEY = "installation";

/** The embedding column as the catalog declares it. */
export interface EmbeddingColumn {
	/** The declared size, or -1 when the column has none. */
	readonly dimensions: number;
	/** The type's name, such as `vector` or `halfvec`. */
	readonly vectorType: string;
}

/**
 * The embedding column's size and type, or null without a memories table.
 * pgvector stores the declared size of `vector(n)` and `halfvec(n)` as the
 * column's type modifier; a column declared without one has -1.
 */
export async function getEmbeddingColumn(
	db: SqlExecutor,
	tables: PostgresTables,
	options: SqlQueryOptions = {},
): Promise<EmbeddingColumn | null> {
	const rows = await db.query<{ dimensions: number; vectorType: string }>(
		`SELECT a.atttypmod AS "dimensions", t.typname AS "vectorType"
		FROM pg_catalog.pg_attribute a
		JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
		WHERE a.attrelid = ${regclass(tables.memories)}
			AND a.attname = 'embedding'
			AND NOT a.attisdropped`,
		[],
		options,
	);
	const row = rows[0];
	return row
		? { dimensions: Number(row.dimensions), vectorType: row.vectorType }
		: null;
}

/**
 * Write the `installation` row, unless one exists. Null when another writer
 * was first.
 */
export async function insertInstallationMeta(
	db: SqlExecutor,
	tables: PostgresTables,
	row: {
		readonly dimensions: number;
		readonly vectorType: VectorType;
		readonly model: string;
	},
): Promise<MetaRow | null> {
	const rows = await db.query<MetaRow>(
		`INSERT INTO ${tables.meta} (key, embedding_dimensions, embedding_model, vector_type)
		VALUES ($1, $2::integer, $3, $4)
		ON CONFLICT (key) DO NOTHING
		RETURNING ${META_COLUMNS}`,
		[INSTALLATION_META_KEY, row.dimensions, row.model, row.vectorType],
	);
	return rows[0] ?? null;
}

export async function getInstallationMeta(
	db: SqlExecutor,
	tables: PostgresTables,
): Promise<MetaRow | null> {
	const rows = await db.query<MetaRow>(
		`SELECT ${META_COLUMNS}
		FROM ${tables.meta}
		WHERE key = $1
		LIMIT 1`,
		[INSTALLATION_META_KEY],
	);
	return rows[0] ?? null;
}

export async function getStoredEmbeddingModels(
	db: SqlExecutor,
	tables: PostgresTables,
): Promise<string[]> {
	const rows = await db.query<{ embeddingModel: string }>(
		`SELECT DISTINCT embedding_model AS "embeddingModel"
		FROM ${tables.memories}
		LIMIT 2`,
		[],
	);
	return rows.map((row) => row.embeddingModel);
}

export async function recordInstallationEmbeddingModel(
	db: SqlExecutor,
	tables: PostgresTables,
	embeddingModel: string,
): Promise<MetaRow | null> {
	const rows = await db.query<MetaRow>(
		`UPDATE ${tables.meta}
		SET embedding_model = $1
		WHERE key = $2 AND embedding_model IS NULL
		RETURNING ${META_COLUMNS}`,
		[embeddingModel, INSTALLATION_META_KEY],
	);
	return rows[0] ?? null;
}

/** The installed pgvector version (`pg_extension.extversion`), or null. */
export async function getPgvectorVersion(
	db: SqlExecutor,
): Promise<string | null> {
	const rows = await db.query<{ version: string }>(
		`SELECT extversion AS "version"
		FROM pg_extension
		WHERE extname = 'vector'`,
		[],
	);
	return rows[0]?.version ?? null;
}

export async function getInstallationVectorType(
	db: SqlExecutor,
	tables: PostgresTables,
): Promise<VectorType | null> {
	const rows = await db.query<{ vectorType: VectorType }>(
		`SELECT vector_type AS "vectorType"
		FROM ${tables.meta}
		WHERE key = $1
		LIMIT 1`,
		[INSTALLATION_META_KEY],
	);
	return rows[0]?.vectorType ?? null;
}
