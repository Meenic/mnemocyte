import { describe, expect, test } from "vitest";
import {
	describeInstallation,
	evaluateInstallation,
	installationJson,
} from "../../src/cli/check.js";
import { summarizeInstallation } from "../../src/cli/direct.js";
import type { InstallationReport } from "../../src/db/migrations/inspect.js";

const ALL = [
	"0000_initial",
	"0001_add_mnemocyte_meta",
	"0002_add_embedding_model",
	"0003_schema_v2",
];

const HEALTHY: InstallationReport = {
	schema: null,
	pgvectorVersion: "0.8.7",
	migrations: { state: "tracked", applied: ALL, pending: [] },
	column: { dimensions: 1536, vectorType: "vector" },
	meta: {
		dimensions: 1536,
		model: "text-embedding-3-small",
		vectorType: "vector",
	},
	textSearchConfig: "english",
};

const APP = { dimensions: 1536, model: "text-embedding-3-small" };

/** A finding with this code whose message contains `text`. */
function finding(code: string, text: string) {
	return { code, message: expect.stringContaining(text) };
}

describe("evaluateInstallation", () => {
	test("a current installation that matches the app passes", () => {
		expect(evaluateInstallation(HEALTHY, APP)).toEqual({
			problems: [],
			notes: [],
		});
		// Without a memory file there is nothing to compare with.
		expect(evaluateInstallation(HEALTHY, {})).toEqual({
			problems: [],
			notes: [],
		});
	});

	test("a missing or old pgvector is a problem", () => {
		const missing = evaluateInstallation(
			{ ...HEALTHY, pgvectorVersion: null },
			APP,
		);
		expect(missing.problems).toEqual([
			finding("PGVECTOR_MISSING", "pgvector is not enabled"),
		]);
		const old = evaluateInstallation(
			{ ...HEALTHY, pgvectorVersion: "0.7.4" },
			APP,
		);
		expect(old.problems).toEqual([
			finding("PGVECTOR_OUTDATED", "needs pgvector 0.8.0 or later"),
		]);
	});

	test("missing tables, pending migrations and refused schemas are problems", () => {
		const none = evaluateInstallation(
			{
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: { state: "none" },
				column: null,
			},
			APP,
		);
		expect(none.problems).toEqual([
			{
				code: "NOT_INSTALLED",
				message: "Mnemocyte's tables are not installed. Run mnemocyte migrate.",
			},
		]);

		const pending = evaluateInstallation(
			{
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: {
					state: "tracked",
					applied: ALL.slice(0, 3),
					pending: ALL.slice(3),
				},
				column: { dimensions: 1536, vectorType: "vector" },
			},
			APP,
		);
		expect(pending.problems).toEqual([
			{
				code: "MIGRATIONS_PENDING",
				message:
					"1 migration is pending (0003_schema_v2). Run mnemocyte migrate.",
			},
		]);

		const two = evaluateInstallation(
			{
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: {
					state: "untracked",
					applied: ALL.slice(0, 2),
					pending: ALL.slice(2),
				},
				column: { dimensions: 1536, vectorType: "vector" },
			},
			APP,
		);
		expect(two.problems).toEqual([
			{
				code: "MIGRATIONS_PENDING",
				message:
					"2 migrations are pending (0002_add_embedding_model, 0003_schema_v2). Run mnemocyte migrate.",
			},
		]);
		expect(two.notes).toEqual([
			finding("SCHEMA_UNTRACKED", "installed without migrate"),
		]);

		const invalid = evaluateInstallation(
			{
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: { state: "invalid", reason: "matches no migration" },
				column: null,
			},
			APP,
		);
		expect(invalid.problems).toEqual([
			{ code: "SCHEMA_INVALID", message: "matches no migration" },
		]);
	});

	test("a current schema installed without migrate passes with a note", () => {
		const verdict = evaluateInstallation(
			{
				...HEALTHY,
				migrations: { state: "untracked", applied: ALL, pending: [] },
			},
			APP,
		);
		expect(verdict.problems).toEqual([]);
		expect(verdict.notes).toEqual([
			finding("SCHEMA_UNTRACKED", "installed without migrate"),
		]);
	});

	test("dimensions that differ from the embedder's are a problem, also before an upgrade", () => {
		expect(
			evaluateInstallation(HEALTHY, { ...APP, dimensions: 768 }).problems,
		).toEqual([
			{
				code: "DIMENSIONS_MISMATCH",
				message:
					"The installation stores 1536-dimension embeddings, but the embedder has 768 dimensions. An installation keeps one embedding size.",
			},
		]);
		// From --dimensions, without a memory file: no embedder to name.
		expect(
			evaluateInstallation(HEALTHY, { dimensions: 768, dimensionsFrom: "flag" })
				.problems,
		).toEqual([
			{
				code: "DIMENSIONS_MISMATCH",
				message:
					"The installation stores 1536-dimension embeddings, but --dimensions is 768. An installation keeps one embedding size.",
			},
		]);
		const behind = evaluateInstallation(
			{
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: {
					state: "tracked",
					applied: ALL.slice(0, 3),
					pending: ALL.slice(3),
				},
				column: { dimensions: 1536, vectorType: "vector" },
			},
			{ dimensions: 768 },
		);
		expect(behind.problems.map((problem) => problem.code)).toEqual([
			"MIGRATIONS_PENDING",
			"DIMENSIONS_MISMATCH",
		]);
	});

	test("a missing installation row passes with a note when the column has a size", () => {
		const missing = { ...HEALTHY, meta: null, storedModels: [] };
		expect(evaluateInstallation(missing, APP)).toEqual({
			problems: [],
			notes: [
				{
					code: "INSTALLATION_ROW_MISSING",
					message:
						'mnemocyte_meta has no "installation" row yet; the first add or search writes it from the embedding column (vector(1536)).',
				},
			],
		});
		// The row is written with the stored memories' model, so it is compared.
		expect(
			evaluateInstallation({ ...missing, storedModels: ["voyage-4"] }, APP)
				.problems,
		).toEqual([finding("MODEL_MISMATCH", 'embedding model is "voyage-4"')]);
		expect(
			evaluateInstallation(
				{ ...missing, storedModels: ["voyage-4", "other"] },
				APP,
			).problems,
		).toEqual([finding("MODEL_AMBIGUOUS", "the stored memories use several")]);
		expect(
			evaluateInstallation(
				{ ...missing, storedModels: ["text-embedding-3-small"] },
				APP,
			).problems,
		).toEqual([]);
	});

	test("a missing row over a column without a usable size is a problem", () => {
		const noSize = evaluateInstallation(
			{
				...HEALTHY,
				column: { dimensions: -1, vectorType: "vector" },
				meta: null,
				storedModels: [],
			},
			APP,
		);
		// No DIMENSIONS_MISMATCH against -1.
		expect(noSize).toEqual({
			problems: [
				finding(
					"EMBEDDING_COLUMN_INVALID",
					"the embedding column is vector, not vector(n) or halfvec(n)",
				),
			],
			notes: [],
		});
		expect(
			evaluateInstallation(
				{
					...HEALTHY,
					column: { dimensions: -1, vectorType: "bytea" },
					meta: null,
					storedModels: [],
				},
				APP,
			).problems.map((problem) => problem.code),
		).toEqual(["EMBEDDING_COLUMN_INVALID"]);
		// With the row there, the client does not read the column's size.
		expect(
			evaluateInstallation(
				{ ...HEALTHY, column: { dimensions: 1536, vectorType: "vector" } },
				APP,
			).problems,
		).toEqual([]);
	});

	test("libSQL takes the size from F32_BLOB(n)", () => {
		const libsql: InstallationReport = {
			schema: null,
			pgvectorVersion: null,
			sqliteVersion: "3.45.1",
			migrations: { state: "tracked", applied: ["0000_initial"], pending: [] },
			column: { dimensions: 1536, vectorType: "F32_BLOB" },
			meta: null,
			storedModels: [],
			textSearchConfig: "porter",
		};
		expect(evaluateInstallation(libsql, APP).notes).toEqual([
			finding("INSTALLATION_ROW_MISSING", "(F32_BLOB(1536))"),
		]);
		expect(
			evaluateInstallation(
				{ ...libsql, column: { dimensions: -1, vectorType: "BLOB" } },
				APP,
			).problems,
		).toEqual([finding("EMBEDDING_COLUMN_INVALID", "not F32_BLOB(n)")]);
	});

	test("an inconsistent installation row is a problem", () => {
		expect(
			evaluateInstallation(
				{
					...HEALTHY,
					meta: { dimensions: 768, model: null, vectorType: "halfvec" },
					storedModels: [],
				},
				APP,
			).problems,
		).toEqual([
			{
				code: "INSTALLATION_ROW_MISMATCH",
				message:
					"mnemocyte_meta records halfvec(768), but the embedding column is vector(1536). Correct the installation row to match the column.",
			},
		]);
	});

	test("the embedding model is compared the way the client does", () => {
		expect(
			evaluateInstallation(HEALTHY, { ...APP, model: "voyage-4" }).problems,
		).toEqual([
			{
				code: "MODEL_MISMATCH",
				message:
					'The installation\'s embedding model is "text-embedding-3-small", but the embedder\'s is "voyage-4". An installation keeps one embedding model.',
			},
		]);

		const unrecorded = {
			...HEALTHY,
			meta: { dimensions: 1536, model: null, vectorType: "vector" },
		};
		// Empty installation: the first add records the embedder's model.
		expect(
			evaluateInstallation({ ...unrecorded, storedModels: [] }, APP),
		).toEqual({
			problems: [],
			notes: [
				finding("MODEL_NOT_RECORDED", "No embedding model is recorded yet"),
			],
		});
		// One stored model: that is what the client records, then compares.
		expect(
			evaluateInstallation(
				{ ...unrecorded, storedModels: ["text-embedding-3-small"] },
				APP,
			),
		).toEqual({ problems: [], notes: [] });
		expect(
			evaluateInstallation({ ...unrecorded, storedModels: ["voyage-4"] }, APP)
				.problems,
		).toEqual([finding("MODEL_MISMATCH", 'embedding model is "voyage-4"')]);
		expect(
			evaluateInstallation(
				{ ...unrecorded, storedModels: ["voyage-4", "other"] },
				APP,
			).problems,
		).toEqual([finding("MODEL_AMBIGUOUS", "the stored memories use several")]);
	});
});

describe("describeInstallation", () => {
	test("prints the five facts", () => {
		expect(describeInstallation(HEALTHY)).toEqual([
			"pgvector    0.8.7",
			"migrations  4 of 4 applied",
			"dimensions  1536 (vector)",
			"model       text-embedding-3-small",
			"text search english",
		]);
		expect(
			describeInstallation({
				schema: null,
				pgvectorVersion: null,
				migrations: { state: "none" },
				column: null,
			}),
		).toEqual([
			"pgvector    not enabled",
			"migrations  not installed",
			"dimensions  -",
			"model       -",
			"text search -",
		]);
		expect(
			describeInstallation({
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: {
					state: "untracked",
					applied: ALL.slice(0, 3),
					pending: ALL.slice(3),
				},
				column: { dimensions: 3072, vectorType: "halfvec" },
			}),
		).toEqual([
			"pgvector    0.8.7",
			"migrations  3 of 4 applied, pending: 0003_schema_v2 (not recorded)",
			"dimensions  3072 (halfvec)",
			"model       -",
			"text search -",
		]);
	});
});

describe("installationJson", () => {
	test("gives the same facts with null for what is missing", () => {
		expect(installationJson(HEALTHY)).toEqual({
			schema: null,
			pgvectorVersion: "0.8.7",
			migrations: { state: "tracked", applied: ALL, pending: [] },
			dimensions: 1536,
			vectorType: "vector",
			model: "text-embedding-3-small",
			textSearchConfig: "english",
		});
		expect(
			installationJson({
				schema: null,
				pgvectorVersion: null,
				migrations: { state: "none" },
				column: null,
			}),
		).toEqual({
			schema: null,
			pgvectorVersion: null,
			migrations: { state: "none", applied: [], pending: [] },
			dimensions: null,
			vectorType: null,
			model: null,
			textSearchConfig: null,
		});
	});

	test("always lists applied and pending, and reads the model like the client", () => {
		expect(
			installationJson({
				...HEALTHY,
				migrations: { state: "invalid", reason: "matches no migration" },
			}).migrations,
		).toEqual({ state: "invalid", applied: [], pending: [] });
		expect(
			installationJson({
				...HEALTHY,
				meta: { dimensions: 1536, model: null, vectorType: "vector" },
				storedModels: ["voyage-4"],
			}).model,
		).toBe("voyage-4");
		expect(
			installationJson({
				...HEALTHY,
				meta: { dimensions: 1536, model: null, vectorType: "vector" },
				storedModels: [],
			}).model,
		).toBeNull();
		// A missing row is written with the stored memories' model.
		expect(
			installationJson({ ...HEALTHY, meta: null, storedModels: ["voyage-4"] })
				.model,
		).toBe("voyage-4");
		expect(
			describeInstallation({ ...HEALTHY, meta: null, storedModels: [] }),
		).toContain("model       not recorded yet");
	});
});

describe("summarizeInstallation", () => {
	test("reads a missing row like an unrecorded model", () => {
		const unrecorded = summarizeInstallation({
			...HEALTHY,
			meta: { dimensions: 1536, model: null, vectorType: "vector" },
		});
		expect(unrecorded).toContain("model not recorded");
		expect(summarizeInstallation({ ...HEALTHY, meta: null })).toBe(unrecorded);
	});
});
