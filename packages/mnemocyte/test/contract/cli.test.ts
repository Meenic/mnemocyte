import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { createMemory, type Embedder } from "mnemocyte";
import { postgresStore } from "mnemocyte/postgres";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { CliArgs } from "../../src/cli/args.js";
import { checkTarget } from "../../src/cli/check.js";
import { migrateTarget } from "../../src/cli/migrate.js";
import { assertSchemaFlag, type MemoryTarget } from "../../src/cli/target.js";
import { textSearchTarget } from "../../src/cli/text-search.js";
import { readMemoryClientInternals } from "../../src/memory/client-internals.js";
import { createTestIo } from "../cli/io.js";
import { openPGlite } from "./pglite.js";

const ALL_MIGRATIONS =
	"0000_initial, 0001_add_mnemocyte_meta, 0002_add_embedding_model, 0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index";

function embedder(dimensions: number, model = "cli-contract"): Embedder {
	return {
		model,
		dimensions,
		async embed(texts) {
			return texts.map(() =>
				Array.from({ length: dimensions }, (_, index) => (index === 0 ? 1 : 0)),
			);
		},
	};
}

function args(overrides: Partial<CliArgs> = {}): CliArgs {
	return {
		command: "migrate",
		yes: false,
		dryRun: false,
		json: false,
		...overrides,
	};
}

/**
 * `mnemocyte migrate` and `check` against a resolved target, on a PGlite
 * that starts without pgvector enabled: the answers a terminal can give to
 * the extension question, and `check` on the states a database can be in.
 * Loading the memory file and the bin itself are covered by
 * test/package/cli.test.ts.
 */
describe("CLI commands (PGlite)", () => {
	let db: PGlite;

	beforeEach(async () => {
		db = await openPGlite({ pgvector: false });
	});

	afterEach(async () => {
		await db.close();
	});

	function target(
		dimensions = 8,
		model?: string,
		schemaName?: string,
	): MemoryTarget {
		const configured = embedder(dimensions, model);
		const memory = createMemory({
			namespace: "cli",
			store:
				schemaName === undefined
					? db
					: postgresStore({ client: db, schemaName }),
			embedder: configured,
		});
		return {
			kind: "memory",
			label: "memory.ts",
			memory,
			store: readMemoryClientInternals(memory).store,
			embedder: configured,
			async close() {},
		};
	}

	async function hasPgvector(): Promise<boolean> {
		const result = await db.query(
			"SELECT 1 FROM pg_extension WHERE extname = 'vector'",
		);
		return result.rows.length > 0;
	}

	async function check(
		checked: MemoryTarget,
		overrides: Partial<CliArgs> = {},
	): Promise<{ code: number; stdout: string }> {
		const io = createTestIo(".");
		const code = await checkTarget(
			checked,
			args({ command: "check", ...overrides }),
			io,
		);
		expect(io.stderr()).toBe("");
		return { code, stdout: io.stdout() };
	}

	/** Standard output as `--json` must print it: exactly one JSON line. */
	function jsonLine(stdout: string): unknown {
		expect(stdout.endsWith("\n")).toBe(true);
		expect(stdout.slice(0, -1)).not.toContain("\n");
		return JSON.parse(stdout);
	}

	test("migrate --dry-run --json prints the plan as one JSON line", async () => {
		const io = createTestIo(".", true);
		expect(
			await migrateTarget(target(), args({ dryRun: true, json: true }), io),
		).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stderr()).toBe("");
		expect(jsonLine(io.stdout())).toEqual({
			command: "migrate",
			ok: true,
			dryRun: true,
			target: "memory.ts",
			backend: "postgres",
			connection: null,
			applied: ALL_MIGRATIONS.split(", "),
			adopted: [],
			extensionCreated: true,
			schemaCreated: false,
			upToDate: false,
		});
		expect(await hasPgvector()).toBe(false);

		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		const current = createTestIo(".");
		await migrateTarget(target(), args({ dryRun: true, json: true }), current);
		expect(jsonLine(current.stdout())).toMatchObject({
			applied: [],
			adopted: [],
			extensionCreated: false,
			schemaCreated: false,
			upToDate: true,
		});
	});

	test("check --json reports the installation and coded problems", async () => {
		const empty = await check(target(), { json: true });
		expect(empty.code).toBe(1);
		expect(jsonLine(empty.stdout)).toEqual({
			command: "check",
			ok: false,
			target: "memory.ts",
			backend: "postgres",
			installation: {
				schema: null,
				pgvectorVersion: null,
				migrations: { state: "none", applied: [], pending: [] },
				dimensions: null,
				vectorType: null,
				model: null,
				textSearchConfig: null,
			},
			problems: [
				{
					code: "PGVECTOR_MISSING",
					message: expect.stringContaining("pgvector is not enabled"),
				},
				{
					code: "NOT_INSTALLED",
					message: expect.stringContaining("tables are not installed"),
				},
			],
			notes: [],
		});

		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		const fresh = await check(target(), { json: true });
		expect(fresh.code).toBe(0);
		expect(jsonLine(fresh.stdout)).toEqual({
			command: "check",
			ok: true,
			target: "memory.ts",
			backend: "postgres",
			installation: {
				schema: null,
				pgvectorVersion: "0.8.7",
				migrations: {
					state: "tracked",
					applied: ALL_MIGRATIONS.split(", "),
					pending: [],
				},
				dimensions: 8,
				vectorType: "vector",
				model: null,
				textSearchConfig: "english",
			},
			problems: [],
			notes: [
				{
					code: "MODEL_NOT_RECORDED",
					message: expect.stringContaining("No embedding model"),
				},
			],
		});

		const flag = await check(target(), { json: true, dimensions: 16 });
		expect(flag.code).toBe(1);
		expect(jsonLine(flag.stdout)).toMatchObject({
			ok: false,
			problems: [
				{ code: "DIMENSIONS_MISMATCH" },
				{ code: "DIMENSIONS_FLAG_MISMATCH" },
			],
		});
	});

	test("migrate --text-search-config sets a fresh install; check compares it", async () => {
		await migrateTarget(
			target(),
			args({ yes: true, textSearchConfig: "simple" }),
			createTestIo("."),
		);
		const ok = await check(target(), { textSearchConfig: "Simple" });
		expect(ok.code).toBe(0);
		expect(ok.stdout).toContain("text search simple\n");
		const differs = await check(target(), {
			textSearchConfig: "english",
			json: true,
		});
		expect(differs.code).toBe(1);
		expect(jsonLine(differs.stdout)).toMatchObject({
			installation: { textSearchConfig: "simple" },
			problems: [
				{
					code: "TEXT_SEARCH_CONFIG_MISMATCH",
					message: expect.stringContaining("mnemocyte text-search english"),
				},
			],
		});
	});

	test("text-search asks before the rewrite, and --yes, --dry-run and --json skip the question", async () => {
		const olderClients =
			'Every app process must run Mnemocyte 1.2 or later: 1.1 searches with "english" whatever the installation uses, so its keyword matches are lost.';
		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		const textSearch = (overrides: Partial<CliArgs> = {}) =>
			args({
				command: "text-search",
				textSearchConfig: "simple",
				...overrides,
			});

		const plan = createTestIo(".", true);
		expect(
			await textSearchTarget(
				target(),
				textSearch({ dryRun: true, json: true }),
				plan,
			),
		).toBe(0);
		expect(plan.questions).toEqual([]);
		expect(jsonLine(plan.stdout())).toEqual({
			command: "text-search",
			ok: true,
			dryRun: true,
			target: "memory.ts",
			backend: "postgres",
			connection: null,
			previous: "english",
			current: "simple",
			changed: true,
		});

		const dry = createTestIo(".", true);
		expect(
			await textSearchTarget(target(), textSearch({ dryRun: true }), dry),
		).toBe(0);
		expect(dry.stdout()).toContain(
			'Would change keyword search from "english" to "simple".',
		);
		expect(dry.stdout()).toContain(olderClients);

		const no = createTestIo(".", false);
		expect(await textSearchTarget(target(), textSearch(), no)).toBe(1);
		expect(no.questions).toHaveLength(1);
		expect(no.questions[0]).toContain("rebuilds every index");
		expect(no.questions[0]).toContain(olderClients);
		expect(no.stderr()).toBe("Nothing changed.\n");

		const noTerminal = createTestIo(".", undefined);
		expect(await textSearchTarget(target(), textSearch(), noTerminal)).toBe(1);
		expect(noTerminal.stderr()).toContain("Pass --yes");
		expect((await check(target())).stdout).toContain("text search english\n");

		const yes = createTestIo(".", true);
		expect(await textSearchTarget(target(), textSearch(), yes)).toBe(0);
		expect(yes.stdout()).toBe(
			`Using memory.ts\nChanged keyword search from "english" to "simple". Restart other app processes so their keyword search uses it. ${olderClients}\n`,
		);
		expect((await check(target())).stdout).toContain("text search simple\n");

		const again = createTestIo(".", false);
		expect(
			await textSearchTarget(target(), textSearch({ yes: true }), again),
		).toBe(0);
		expect(again.questions).toEqual([]);
		expect(again.stdout()).toBe(
			'Using memory.ts\nKeyword search already uses the "simple" text search configuration.\n',
		);

		// 1.1 searches with english, so going back to it needs no warning.
		const back = createTestIo(".", false);
		expect(
			await textSearchTarget(
				target(),
				textSearch({ textSearchConfig: "english", yes: true }),
				back,
			),
		).toBe(0);
		expect(back.stdout()).toBe(
			'Using memory.ts\nChanged keyword search from "simple" to "english". Restart other app processes so their keyword search uses it.\n',
		);
	});

	test("text-search points an untracked installation at generate, and a tracked one gets no note", async () => {
		const note = "The migrations of this installation are not recorded.";
		const generate =
			"mnemocyte generate --adapter drizzle --text-search-config simple";
		const textSearch = (overrides: Partial<CliArgs> = {}) =>
			args({
				command: "text-search",
				textSearchConfig: "simple",
				...overrides,
			});

		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		const tracked = createTestIo(".", true);
		await textSearchTarget(target(), textSearch({ dryRun: true }), tracked);
		expect(tracked.stdout()).not.toContain(note);

		await db.exec("DROP TABLE mnemocyte_migrations;");
		const dry = createTestIo(".", true);
		expect(
			await textSearchTarget(target(), textSearch({ dryRun: true }), dry),
		).toBe(0);
		expect(dry.stdout()).toContain(note);
		expect(dry.stdout()).toContain(
			`run ${generate}, then drizzle-kit generate`,
		);

		const no = createTestIo(".", false);
		expect(await textSearchTarget(target(), textSearch(), no)).toBe(1);
		expect(no.questions[0]).toContain(note);
		expect(no.stderr()).toBe("Nothing changed.\n");

		const json = createTestIo(".", true);
		await textSearchTarget(
			target(),
			textSearch({ dryRun: true, json: true }),
			json,
		);
		expect(json.stdout()).not.toContain(note);

		const yes = createTestIo(".", true);
		expect(await textSearchTarget(target(), textSearch(), yes)).toBe(0);
		expect(yes.stdout()).toContain(`Changed keyword search from "english"`);
		expect(yes.stdout()).toContain(`run ${generate} to update it`);

		const same = createTestIo(".", true);
		await textSearchTarget(target(), textSearch({ yes: true }), same);
		expect(same.stdout()).not.toContain(note);
	});

	test("asks before enabling pgvector, and a yes installs the schema", async () => {
		const io = createTestIo(".", true);
		expect(await migrateTarget(target(), args(), io)).toBe(0);
		expect(io.questions).toEqual([
			"pgvector is not enabled in this database. Run CREATE EXTENSION vector now? [y/N] ",
		]);
		expect(io.stdout()).toBe(
			`Using memory.ts\nEnabled pgvector.\nApplied: ${ALL_MIGRATIONS}\n`,
		);
		expect(io.stderr()).toBe("");
		expect(await hasPgvector()).toBe(true);

		// Nothing is missing now, so nothing is asked.
		const again = createTestIo(".", false);
		expect(await migrateTarget(target(), args(), again)).toBe(0);
		expect(again.questions).toEqual([]);
		expect(again.stdout()).toBe("Using memory.ts\nThe schema is up to date.\n");
	});

	test("a no changes nothing and prints the statement for an admin", async () => {
		const io = createTestIo(".", false);
		expect(await migrateTarget(target(), args(), io)).toBe(1);
		expect(io.questions).toHaveLength(1);
		expect(io.stderr()).toBe(
			"pgvector was not enabled. To enable it, have a database admin run:\n\n  CREATE EXTENSION IF NOT EXISTS vector;\n\nthen run mnemocyte migrate again.\n",
		);
		expect(await hasPgvector()).toBe(false);
		expect((await check(target())).stdout).toContain(
			"migrations  not installed",
		);
	});

	test("without a terminal it does not wait, and names --yes", async () => {
		const io = createTestIo(".", undefined);
		expect(await migrateTarget(target(), args(), io)).toBe(1);
		expect(io.stderr()).toContain(
			"there is no terminal to ask on. Pass --yes to enable it, or have a database admin run:",
		);
		expect(await hasPgvector()).toBe(false);
	});

	test("--yes enables pgvector without asking", async () => {
		const io = createTestIo(".", false);
		expect(await migrateTarget(target(), args({ yes: true }), io)).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stdout()).toContain("Enabled pgvector.");
		expect(await hasPgvector()).toBe(true);
	});

	test("--dry-run reports the plan, asks nothing and changes nothing", async () => {
		const io = createTestIo(".", true);
		expect(await migrateTarget(target(), args({ dryRun: true }), io)).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stdout()).toBe(
			`Using memory.ts\nWould enable pgvector (CREATE EXTENSION vector), after asking.\nWould apply: ${ALL_MIGRATIONS}\n`,
		);
		expect(await hasPgvector()).toBe(false);
	});

	test("--dry-run --sql prints only SQL on stdout, which installs the schema", async () => {
		const io = createTestIo(".", true);
		expect(
			await migrateTarget(target(), args({ dryRun: true, sql: true }), io),
		).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stderr()).toBe("Using memory.ts\n");
		expect(io.stdout()).toMatch(
			/^-- From mnemocyte migrate --dry-run --sql\.\n-- For a database without Mnemocyte tables\.\n-- Applies: 0000_initial, .*\n-- Apply it in one transaction, to a database without Mnemocyte tables\.\n\nSELECT pg_advisory_xact_lock\(7885351518266947956\);\n\nCREATE EXTENSION IF NOT EXISTS vector;\n\nCREATE TABLE IF NOT EXISTS mnemocyte_migrations \(/,
		);
		expect(await hasPgvector()).toBe(false);

		await db.transaction(async (tx) => {
			await tx.exec(io.stdout());
		});
		const current = createTestIo(".");
		await migrateTarget(target(), args({ dryRun: true }), current);
		expect(current.stdout()).toBe(
			"Using memory.ts\nThe schema is up to date.\n",
		);
		const again = createTestIo(".");
		await migrateTarget(target(), args({ dryRun: true, sql: true }), again);
		expect(again.stdout()).toBe(
			"-- The schema is up to date: nothing to apply.\n",
		);
	});

	test("--dry-run --sql --out writes the file, and nothing when up to date", async () => {
		const folder = await mkdtemp(join(tmpdir(), "mnemocyte-sql-"));
		try {
			const io = createTestIo(folder);
			expect(
				await migrateTarget(
					target(),
					args({ dryRun: true, sql: true, out: "mnemocyte.sql" }),
					io,
				),
			).toBe(0);
			expect(io.stdout()).toBe("");
			expect(io.stderr()).toBe("Using memory.ts\nWrote mnemocyte.sql\n");
			const sql = await readFile(join(folder, "mnemocyte.sql"), "utf8");
			expect(sql).toMatch(/^-- From mnemocyte migrate --dry-run --sql\./);

			await migrateTarget(target(), args({ yes: true }), createTestIo("."));
			await rm(join(folder, "mnemocyte.sql"));
			const current = createTestIo(folder);
			await migrateTarget(
				target(),
				args({ dryRun: true, sql: true, out: "mnemocyte.sql" }),
				current,
			);
			expect(current.stderr()).toBe(
				"Using memory.ts\nThe schema is up to date; mnemocyte.sql was not written.\n",
			);
			await expect(readFile(join(folder, "mnemocyte.sql"))).rejects.toThrow();
		} finally {
			await rm(folder, { recursive: true, force: true });
		}
	});

	test("--dry-run --sql names the starting state and the schema", async () => {
		await db.exec("CREATE EXTENSION vector;");
		await migrateTarget(
			target(8, undefined, "memory"),
			args({ yes: true }),
			createTestIo("."),
		);
		await db.exec(
			"DELETE FROM memory.mnemocyte_migrations WHERE version >= 5; DROP INDEX memory.mnemocyte_memories_scope_key_expr_idx;",
		);
		const io = createTestIo(".");
		await migrateTarget(
			target(8, undefined, "memory"),
			args({ dryRun: true, sql: true }),
			io,
		);
		expect(io.stdout()).toContain(
			"-- For a database with Mnemocyte migrations up to 0004_audit_memory_id applied in the memory schema.\n-- Applies: 0005_scope_key_expression_index, 0006_drop_old_scope_key_index\n-- Apply it in one transaction, to databases in that state only.\n",
		);
		expect(io.stdout()).toContain(
			"INSERT INTO \"memory\".mnemocyte_migrations (version, name) VALUES\n\t(5, '0005_scope_key_expression_index');\n",
		);
		expect(io.stdout()).toContain(
			"INSERT INTO \"memory\".mnemocyte_migrations (version, name) VALUES\n\t(6, '0006_drop_old_scope_key_index');\n",
		);
		expect(io.stdout()).toContain(
			`CREATE UNIQUE INDEX "mnemocyte_memories_scope_key_expr_idx" ON "mnemocyte_memories" USING btree ("namespace","entity_id",coalesce("agent_id", ''),coalesce("session_id", ''),"key") WHERE "key" IS NOT NULL;`,
		);
	});

	test("with pgvector already enabled, migrate asks nothing", async () => {
		await db.exec("CREATE EXTENSION vector;");
		const io = createTestIo(".", false);
		expect(await migrateTarget(target(), args(), io)).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stdout()).toBe(`Using memory.ts\nApplied: ${ALL_MIGRATIONS}\n`);
	});

	test("--dimensions that differs from the embedder's fails before any change", async () => {
		const io = createTestIo(".", true);
		await expect(
			migrateTarget(target(), args({ dimensions: 16 }), io),
		).rejects.toMatchObject({ code: "CONFIG" });
		expect(io.questions).toEqual([]);
		expect(await hasPgvector()).toBe(false);
	});

	test("check passes on a fresh install and reports what it found", async () => {
		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		const fresh = await check(target());
		expect(fresh.code).toBe(0);
		expect(fresh.stdout).toBe(
			[
				"Using memory.ts",
				"pgvector    0.8.7",
				"migrations  7 of 7 applied",
				"dimensions  8 (vector)",
				"model       not recorded yet",
				"text search english",
				"",
				"note: No embedding model is recorded yet; the first add or search records the embedder's.",
				"ok",
				"",
			].join("\n"),
		);

		// The first add records the model; another embedder then fails.
		const client = createMemory({
			namespace: "cli",
			store: db,
			embedder: embedder(8),
		});
		await client.add({
			scope: { entityId: "user" },
			content: "Prefers short answers.",
		});
		const recorded = await check(target());
		expect(recorded.code).toBe(0);
		expect(recorded.stdout).toContain("model       cli-contract");
		expect(recorded.stdout).not.toContain("note:");

		const otherModel = await check(target(8, "another-model"));
		expect(otherModel.code).toBe(1);
		expect(otherModel.stdout).toContain(
			'problem: The installation\'s embedding model is "cli-contract", but the embedder\'s is "another-model".',
		);

		const otherSize = await check(target(16));
		expect(otherSize.code).toBe(1);
		expect(otherSize.stdout).toContain(
			"problem: The installation stores 8-dimension embeddings, but the embedder has 16 dimensions.",
		);

		const flag = await check(target(), { dimensions: 16 });
		expect(flag.code).toBe(1);
		expect(flag.stdout).toContain("2 problems found");
		expect(flag.stdout).toContain(
			"problem: The installation stores 8-dimension embeddings, but --dimensions is 16.",
		);
		expect(flag.stdout).toContain(
			"problem: --dimensions is 16, but the embedder in memory.ts has 8 dimensions.",
		);
	});

	test("check fails on a schema that is behind, and passes once it is adopted", async () => {
		await db.exec("CREATE EXTENSION vector;");
		for (const file of [
			"0000_initial.sql",
			"0001_add_mnemocyte_meta.sql",
			"0002_add_embedding_model.sql",
		]) {
			await db.exec(await readFile(resolve("migrations", file), "utf8"));
		}
		const behind = await check(target(1536));
		expect(behind.code).toBe(1);
		expect(behind.stdout).toContain(
			"migrations  3 of 7 applied, pending: 0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index (not recorded)",
		);
		expect(behind.stdout).toContain(
			"problem: 4 migrations are pending (0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index). Run mnemocyte migrate.",
		);

		const io = createTestIo(".");
		expect(await migrateTarget(target(1536), args(), io)).toBe(0);
		expect(io.stdout()).toBe(
			"Using memory.ts\nRecorded as already applied: 0000_initial, 0001_add_mnemocyte_meta, 0002_add_embedding_model\nApplied: 0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index\n",
		);
		expect((await check(target(1536))).code).toBe(0);
	});

	test("check passes with a note on a current schema installed without migrate", async () => {
		await db.exec("CREATE EXTENSION vector;");
		await db.exec(
			await readFile(resolve("migrations", "fresh-install.sql"), "utf8"),
		);
		const untracked = await check(target(1536));
		expect(untracked.code).toBe(0);
		expect(untracked.stdout).toContain(
			"migrations  7 of 7 applied (not recorded)",
		);
		expect(untracked.stdout).toContain(
			"note: The schema was installed without migrate",
		);
	});

	test("check notes a missing installation row and fails on a schema migrate refuses", async () => {
		await migrateTarget(target(), args({ yes: true }), createTestIo("."));
		await db.exec("DELETE FROM mnemocyte_meta;");
		// The client writes the row from the column on its first add or search.
		const noRow = await check(target());
		expect(noRow.code).toBe(0);
		expect(noRow.stdout).toContain(
			'note: mnemocyte_meta has no "installation" row yet; the first add or search writes it from the embedding column (vector(8)).',
		);
		expect(noRow.stdout).toContain("model       not recorded yet");
		const noRowJson = await check(target(), { json: true });
		expect(jsonLine(noRowJson.stdout)).toMatchObject({
			ok: true,
			problems: [],
			notes: [expect.objectContaining({ code: "INSTALLATION_ROW_MISSING" })],
		});

		await db.exec("DROP TABLE mnemocyte_meta;");
		const dropped = await check(target());
		expect(dropped.code).toBe(1);
		expect(dropped.stdout).toContain("migrations  invalid");
		expect(dropped.stdout).toContain(
			"problem: mnemocyte_migrations records every migration, but a Mnemocyte table or column is missing.",
		);

		await db.exec("DROP TABLE mnemocyte_migrations;");
		const partial = await check(target());
		expect(partial.code).toBe(1);
		expect(partial.stdout).toContain(
			"problem: The Mnemocyte tables match no migration",
		);
	});

	test("a memory file's schemaName: migrate creates the schema, check names it", async () => {
		await db.exec("CREATE EXTENSION vector;");
		const named = target(8, undefined, "memory");

		const planned = createTestIo(".");
		expect(await migrateTarget(named, args({ dryRun: true }), planned)).toBe(0);
		expect(planned.stdout()).toContain("Would create the schema memory.");

		const json = createTestIo(".");
		await migrateTarget(named, args({ dryRun: true, json: true }), json);
		expect(jsonLine(json.stdout())).toMatchObject({
			schemaCreated: true,
			upToDate: false,
		});

		const io = createTestIo(".");
		expect(await migrateTarget(named, args(), io)).toBe(0);
		expect(io.stdout()).toBe(
			`Using memory.ts\nCreated the schema memory.\nApplied: ${ALL_MIGRATIONS}\n`,
		);

		const checked = await check(named);
		expect(checked.code).toBe(0);
		expect(checked.stdout).toContain("schema      memory\n");
		const checkedJson = await check(named, { json: true });
		expect(jsonLine(checkedJson.stdout)).toMatchObject({
			ok: true,
			installation: { schema: "memory" },
		});
		// Without schemaName, the same database has nothing in public.
		expect((await check(target())).stdout).toContain(
			"migrations  not installed",
		);
	});

	test("--schema may only repeat the memory file's schemaName", () => {
		const named = target(8, undefined, "memory").store;
		const plain = target().store;
		expect(() => assertSchemaFlag(undefined, named, "memory.ts")).not.toThrow();
		expect(() => assertSchemaFlag("memory", named, "memory.ts")).not.toThrow();
		expect(() => assertSchemaFlag("other", named, "memory.ts")).toThrow(
			expect.objectContaining({
				exitCode: 2,
				message: expect.stringContaining('uses the "memory" schema'),
			}),
		);
		expect(() => assertSchemaFlag("memory", plain, "memory.ts")).toThrow(
			expect.objectContaining({
				exitCode: 2,
				message: expect.stringContaining('Set schemaName: "memory"'),
			}),
		);
	});
});
