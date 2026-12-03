import type {
	StoreScope,
	StoreSelector,
	StoreVisibility,
} from "../memory/store.js";
import { libsqlColumn } from "./libsql/sql.js";

/** The part of a parameter collector the scope predicates use. */
export interface ScopeParams {
	/** Add one value and return its placeholder. */
	add(value: string): string;
}

/** What differs between the SQL backends' scope predicates. */
interface ScopeDialect {
	/** The always-true literal: `TRUE` on Postgres, `1` on SQLite. */
	trueLiteral: string;
	/** A column, qualified by `table` when given, quoted as the dialect writes it. */
	column(table: string | undefined, name: string): string;
	/**
	 * The function the scope + key index wraps `agent_id` and `session_id`
	 * in: `coalesce` on Postgres, `ifnull` on SQLite, which matches an
	 * index expression only when it is written the same way.
	 */
	nullAsEmpty: string;
}

/**
 * The scope predicates every memory and audit query uses, written once for
 * both SQL backends.
 */
export interface ScopeConditions {
	/**
	 * Rows visible at a scope: the namespace and entity match, and each
	 * optional field either matches or, unless the read is exact for that
	 * field, is null (shared). A null field in the scope matches only null
	 * rows.
	 */
	visibilityConditions(
		params: ScopeParams,
		visibility: StoreVisibility,
		table?: string,
	): string;
	/**
	 * Rows a bulk operation selects: each field that is set matches exactly, a
	 * missing field matches anything, and a null namespace matches every
	 * namespace. Shared by memories and audit events, which have the same
	 * scope columns. The always-true literal when nothing restricts.
	 */
	selectorConditions(
		params: ScopeParams,
		selector: StoreSelector,
		table?: string,
	): string;
	/**
	 * The exact scope, where keys are unique: null fields match null rows.
	 * Written as the scope + key index stores the scope, a null field as
	 * `''` (scope fields are never empty), so a key lookup uses that index
	 * with or without an agent or session.
	 */
	exactScopeConditions(params: ScopeParams, scope: StoreScope): string;
}

function createScopeConditions(dialect: ScopeDialect): ScopeConditions {
	const { column, trueLiteral, nullAsEmpty } = dialect;

	function visibilityConditions(
		params: ScopeParams,
		visibility: StoreVisibility,
		table?: string,
	): string {
		const { scope } = visibility;
		const clauses = [
			`${column(table, "namespace")} = ${params.add(scope.namespace)}`,
			`${column(table, "entity_id")} = ${params.add(scope.entityId)}`,
		];
		for (const [name, value, exact] of [
			["agent_id", scope.agentId, visibility.exactAgent],
			["session_id", scope.sessionId, visibility.exactSession],
		] as const) {
			const qualified = column(table, name);
			if (value === null) {
				clauses.push(`${qualified} IS NULL`);
			} else if (exact) {
				clauses.push(`${qualified} = ${params.add(value)}`);
			} else {
				clauses.push(
					`(${qualified} = ${params.add(value)} OR ${qualified} IS NULL)`,
				);
			}
		}
		return clauses.join(" AND ");
	}

	function selectorConditions(
		params: ScopeParams,
		selector: StoreSelector,
		table?: string,
	): string {
		const clauses: string[] = [];
		for (const [name, value] of [
			["namespace", selector.namespace],
			["entity_id", selector.entityId],
			["agent_id", selector.agentId],
			["session_id", selector.sessionId],
		] as const) {
			if (value !== undefined && value !== null) {
				clauses.push(`${column(table, name)} = ${params.add(value)}`);
			}
		}
		return clauses.length === 0 ? trueLiteral : clauses.join(" AND ");
	}

	function exactScopeConditions(
		params: ScopeParams,
		scope: StoreScope,
	): string {
		const clauses = [
			`${column(undefined, "namespace")} = ${params.add(scope.namespace)}`,
			`${column(undefined, "entity_id")} = ${params.add(scope.entityId)}`,
		];
		for (const [name, value] of [
			["agent_id", scope.agentId],
			["session_id", scope.sessionId],
		] as const) {
			clauses.push(
				`${nullAsEmpty}(${column(undefined, name)}, '') = ${params.add(value ?? "")}`,
			);
		}
		return clauses.join(" AND ");
	}

	return { visibilityConditions, selectorConditions, exactScopeConditions };
}

/** Postgres: unquoted columns, `TRUE`, `coalesce`. */
export const postgresScope: ScopeConditions = createScopeConditions({
	trueLiteral: "TRUE",
	column: (table, name) => (table ? `${table}.${name}` : name),
	nullAsEmpty: "coalesce",
});

/** libSQL: quoted columns, `1`, `ifnull`. */
export const libsqlScope: ScopeConditions = createScopeConditions({
	trueLiteral: "1",
	column: libsqlColumn,
	nullAsEmpty: "ifnull",
});
