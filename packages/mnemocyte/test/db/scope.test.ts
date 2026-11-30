import { describe, expect, test } from "vitest";
import { createLibsqlParams } from "../../src/db/libsql/sql.js";
import { libsqlScope, postgresScope } from "../../src/db/scope.js";
import { createSqlParams } from "../../src/db/sql.js";

const scope = {
	namespace: "app",
	entityId: "user-1",
	agentId: "agent-1",
	sessionId: null,
};

describe("scope predicates", () => {
	test("Postgres visibility: shared agent, null session, unquoted columns", () => {
		const params = createSqlParams();
		const sql = postgresScope.visibilityConditions(
			params,
			{ scope, exactAgent: false, exactSession: false },
			"member",
		);
		expect(sql).toBe(
			"member.namespace = $1 AND member.entity_id = $2 AND (member.agent_id = $3 OR member.agent_id IS NULL) AND member.session_id IS NULL",
		);
		expect(params.values).toEqual(["app", "user-1", "agent-1"]);
	});

	test("libSQL visibility: exact agent and session, quoted columns", () => {
		const params = createLibsqlParams();
		const sql = libsqlScope.visibilityConditions(params, {
			scope: { ...scope, sessionId: "s-1" },
			exactAgent: true,
			exactSession: true,
		});
		expect(sql).toBe(
			'"namespace" = ?1 AND "entity_id" = ?2 AND "agent_id" = ?3 AND "session_id" = ?4',
		);
		expect(params.values).toEqual(["app", "user-1", "agent-1", "s-1"]);
	});

	test("exact scope matches null fields as IS NULL", () => {
		const params = createSqlParams();
		expect(
			postgresScope.exactScopeConditions(params, { ...scope, agentId: null }),
		).toBe(
			"namespace = $1 AND entity_id = $2 AND agent_id IS NULL AND session_id IS NULL",
		);
	});

	test("selection matches set fields and skips missing ones", () => {
		const selector = { namespace: "app", entityId: "user-1" };
		expect(
			postgresScope.selectorConditions(createSqlParams(), selector, "e"),
		).toBe("e.namespace = $1 AND e.entity_id = $2");
		expect(libsqlScope.selectorConditions(createLibsqlParams(), selector)).toBe(
			'"namespace" = ?1 AND "entity_id" = ?2',
		);
	});

	test("an empty selection is the dialect's always-true literal", () => {
		const selector = { namespace: null };
		expect(postgresScope.selectorConditions(createSqlParams(), selector)).toBe(
			"TRUE",
		);
		expect(libsqlScope.selectorConditions(createLibsqlParams(), selector)).toBe(
			"1",
		);
	});
});
