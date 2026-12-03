import { execFile } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const CLI = resolve("dist/cli.mjs");
const ALL_MIGRATIONS =
	"0000_initial, 0001_add_mnemocyte_meta, 0002_add_embedding_model, 0003_schema_v2, 0004_audit_memory_id, 0005_scope_key_expression_index, 0006_drop_old_scope_key_index";

interface CliRun {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Run the built bin the way `npx mnemocyte` does: a Node process of its own
 * in the project folder, with stdin that is not a terminal. `DATABASE_URL`
 * is removed so a developer's shell cannot reach a database from here.
 */
function runCli(
	cwd: string,
	args: readonly string[],
	env: Record<string, string> = {},
): Promise<CliRun> {
	return runNode(cwd, [CLI, ...args], env);
}

/** Run Node in `cwd`, without `DATABASE_URL`. */
function runNode(
	cwd: string,
	args: readonly string[],
	env: Record<string, string> = {},
): Promise<CliRun> {
	const { DATABASE_URL: _removed, ...inherited } = process.env;
	return new Promise((done) => {
		execFile(
			process.execPath,
			args,
			{ cwd, env: { ...inherited, ...env }, windowsHide: true },
			(error, stdout, stderr) => {
				const code =
					error === null ? 0 : typeof error.code === "number" ? error.code : -1;
				done({ code, stdout, stderr });
			},
		);
	});
}

async function writeFiles(
	root: string,
	files: Record<string, string>,
): Promise<void> {
	for (const [name, content] of Object.entries(files)) {
		const path = join(root, name);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content, "utf8");
	}
}

/**
 * Link a package into the project's node_modules. A junction needs no
 * symlink rights on Windows, and Node resolves the package's own
 * dependencies from its real path.
 */
async function linkPackage(
	project: string,
	name: string,
	target: string,
): Promise<void> {
	const link = join(project, "node_modules", name);
	await mkdir(dirname(link), { recursive: true });
	await symlink(await realpath(target), link, "junction");
}

/**
 * React's `server-only` 0.0.1, the only version published: under any
 * condition but `react-server`, its entry throws.
 */
const SERVER_ONLY_PACKAGE: Record<string, string> = {
	"node_modules/server-only/package.json": JSON.stringify({
		name: "server-only",
		version: "0.0.1",
		main: "index.js",
		exports: {
			".": { "react-server": "./empty.js", default: "./index.js" },
		},
	}),
	"node_modules/server-only/index.js":
		'throw new Error("This module cannot be imported from a Client Component module. It should only be used from a Server Component.");\n',
	"node_modules/server-only/empty.js": "",
};

// Each test starts several Node processes, which is slow when the other
// package tests pack the tarball at the same time.
describe("mnemocyte bin", { timeout: 60_000 }, () => {
	let root: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "mnemocyte-cli-"));
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
	});

	async function project(
		name: string,
		files: Record<string, string>,
	): Promise<string> {
		const directory = join(root, name);
		await writeFiles(directory, {
			"package.json": JSON.stringify({ name, type: "module", private: true }),
			...files,
		});
		await linkPackage(directory, "mnemocyte", resolve("."));
		return directory;
	}

	test("is declared as the package's bin and starts with a shebang", async () => {
		const manifest = JSON.parse(
			await readFile(resolve("package.json"), "utf8"),
		);
		expect(manifest.bin).toEqual({ mnemocyte: "./dist/cli.mjs" });
		expect(manifest.exports["./cli"]).toBeUndefined();
		expect(await readFile(CLI, "utf8")).toMatch(/^#!\/usr\/bin\/env node\n/);
	});

	test("has no static import of a database driver and no top-level await", async () => {
		const source = await readFile(CLI, "utf8");
		expect(source).not.toMatch(
			/^import\s+(?:[^"']+\s+from\s+)?["'](?:drizzle-orm(?:\/[^"']*)?|postgres|pg|@electric-sql\/pglite(?:\/[^"']*)?|@neondatabase\/[^"']*)["'];?\s*$/m,
		);
		expect(source).not.toMatch(/\bimport\(["']postgres["']\)/);
		expect(source).not.toMatch(/^await\s/m);
	});

	test("prints help and the version", async () => {
		const empty = await project("help", {});
		const help = await runCli(empty, ["--help"]);
		expect(help.code).toBe(0);
		expect(help.stdout).toContain("Usage: mnemocyte <command> [options]");
		expect(help.stderr).toBe("");

		const manifest = JSON.parse(
			await readFile(resolve("package.json"), "utf8"),
		);
		const version = await runCli(empty, ["--version"]);
		expect(version).toEqual({
			code: 0,
			stdout: `${manifest.version}\n`,
			stderr: "",
		});
	});

	test("exits 2 with the usage for a bad command line", async () => {
		const empty = await project("usage", {});
		for (const args of [
			[],
			["frobnicate"],
			["migrate", "--bogus"],
			["migrate", "--out", "x.sql"],
			["sql", "--dimensions", "4001"],
		]) {
			const run = await runCli(empty, args);
			expect(run.code, args.join(" ")).toBe(2);
			expect(run.stdout).toBe("");
			expect(run.stderr).toMatch(/^mnemocyte: /);
			expect(run.stderr).toContain("Usage: mnemocyte");
		}
	});

	test("sql prints the fresh-install schema without a database or a memory file", async () => {
		const empty = await project("sql", {});
		const run = await runCli(empty, ["sql", "--dimensions", "1536"]);
		expect(run.stderr).toBe("");
		expect(run.code).toBe(0);
		expect(run.stdout).toBe(
			(
				await readFile(resolve("migrations/fresh-install.sql"), "utf8")
			).replaceAll("\r\n", "\n"),
		);

		const halfvec = await runCli(empty, ["sql", "--dimensions", "3072"]);
		expect(halfvec.stdout).toContain('"embedding" halfvec(3072)');

		const written = await runCli(empty, [
			"sql",
			"--dimensions",
			"768",
			"--out",
			"schema.768.sql",
		]);
		expect(written.code).toBe(0);
		expect(written.stdout).toBe("");
		expect(await readFile(join(empty, "schema.768.sql"), "utf8")).toContain(
			'"embedding" vector(768)',
		);

		const noSize = await runCli(empty, ["sql"]);
		expect(noSize.code).toBe(2);
		expect(noSize.stderr).toContain("--dimensions <n>");
	});

	test("generate --adapter drizzle writes a schema that type-checks against drizzle-orm", async () => {
		const app = await project("drizzle-schema", {
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					module: "nodenext",
					moduleResolution: "nodenext",
					target: "es2022",
					skipLibCheck: true,
					exactOptionalPropertyTypes: true,
					noUncheckedIndexedAccess: true,
				},
				include: ["*.ts", "src/**/*.ts"],
			}),
		});
		await linkPackage(app, "drizzle-orm", resolve("node_modules/drizzle-orm"));

		const run = await runCli(app, [
			"generate",
			"--adapter",
			"drizzle",
			"--dimensions",
			"1536",
		]);
		expect(run.stderr).toBe("");
		expect(run.code).toBe(0);
		expect(run.stdout).toMatch(/^Wrote mnemocyte-schema\.ts \(1536 dimensions/);
		expect(run.stdout).toContain("npx drizzle-kit generate --custom");

		const named = await runCli(app, [
			"generate",
			"--adapter",
			"drizzle",
			"--dimensions",
			"3072",
			"--schema",
			"memory",
			"--text-search-config",
			"simple",
			"--out",
			"src/db/mnemocyte.ts",
		]);
		expect(named.code).toBe(0);
		expect(await readFile(join(app, "src/db/mnemocyte.ts"), "utf8")).toContain(
			'halfvec("embedding", { dimensions: 3072 })',
		);

		const tsc = await new Promise<CliRun>((done) => {
			execFile(
				process.execPath,
				[resolve("node_modules/typescript/bin/tsc"), "-p", app],
				{ cwd: app, windowsHide: true },
				(error, stdout, stderr) => {
					done({ code: error === null ? 0 : 1, stdout, stderr });
				},
			);
		});
		expect(tsc.stdout).toBe("");
		expect(tsc.code).toBe(0);
	});

	test("without a memory file or DATABASE_URL, migrate and check exit 2", async () => {
		const empty = await project("no-target", {});
		for (const command of ["migrate", "check"]) {
			const run = await runCli(empty, [command]);
			expect(run.code).toBe(2);
			expect(run.stderr).toContain("No memory file found");
			expect(run.stderr).toContain("DATABASE_URL is not set");
		}
		const missing = await runCli(empty, ["check", "--config", "nope.ts"]);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("nope.ts is not a file");
	});

	test("a missing --env-file fails before anything runs", async () => {
		const empty = await project("env-file", {});
		const run = await runCli(empty, ["check", "--env-file", "nope.env"]);
		// Node reads --env-file from a script's own arguments too and stops
		// with its own message (exit 9); where it does not, the CLI exits 2.
		expect(run.code).not.toBe(0);
		expect(run.stdout).toBe("");
		expect(run.stderr).toContain("nope.env");
	});

	test("reads .env.local before .env, but not when NODE_ENV is test", async () => {
		// The memory file throws with the values it sees, so the command
		// stops at loading and needs no database.
		const directory = await project("env-files", {
			".env.local": "CLI_ENV_A=local\n",
			".env": "CLI_ENV_A=base\nCLI_ENV_B=base\n",
			"memory.mjs": `throw new Error(\`A=\${process.env.CLI_ENV_A} B=\${process.env.CLI_ENV_B} C=\${process.env.CLI_ENV_C}\`);\n`,
		});
		const run = await runCli(directory, ["check"], {
			NODE_ENV: "development",
			CLI_ENV_C: "shell",
		});
		expect(run.code).toBe(2);
		expect(run.stderr).toContain("A=local B=base C=shell");

		const testRun = await runCli(directory, ["check"], { NODE_ENV: "test" });
		expect(testRun.stderr).toContain("A=base B=base");

		const flag = await runCli(directory, ["check", "--env-file", ".env"], {
			NODE_ENV: "development",
		});
		expect(flag.stderr).toContain("A=base B=base");
	});

	test("a memory file on the in-memory backend has nothing to migrate or check", async () => {
		const directory = await project("in-memory", {
			"lib/memory.ts": `
				import { createMemory, type Embedder } from "mnemocyte";

				const embedder: Embedder = {
					model: "in-memory",
					dimensions: 2,
					async embed(texts) {
						return texts.map(() => [1, 0]);
					},
				};
				export const memory = createMemory({ embedder });
			`,
		});
		const migrated = await runCli(directory, ["migrate"]);
		expect(migrated.stderr).toBe("");
		expect(migrated.code).toBe(0);
		expect(migrated.stdout).toContain("Using lib/memory.ts");
		expect(migrated.stdout).toContain("in-memory backend");
		const checked = await runCli(directory, ["check"]);
		expect(checked.code).toBe(0);
		expect(checked.stdout).toContain("nothing to check");
		// The embedder's size is enough for sql.
		const sql = await runCli(directory, ["sql"]);
		expect(sql.code).toBe(0);
		expect(sql.stdout).toContain('"embedding" vector(2)');
	});

	test("a memory file that imports server-only loads, whether or not it is installed", async () => {
		const files = {
			"src/lib/memory.ts": `
				import "server-only";
				import { createMemory, type Embedder } from "mnemocyte";
				import legacy from "./legacy.cjs";

				const embedder: Embedder = {
					model: legacy.model,
					dimensions: 2,
					async embed(texts) {
						return texts.map(() => [1, 0]);
					},
				};
				export const memory = createMemory({ embedder });
			`,
			// require() goes through the same hooks.
			"src/lib/legacy.cjs": `
				require("server-only");
				module.exports = { model: "in-memory" };
			`,
		};
		const missing = await project("server-only-missing", files);
		const installed = await project("server-only-installed", {
			...files,
			...SERVER_ONLY_PACKAGE,
		});
		for (const directory of [missing, installed]) {
			const checked = await runCli(directory, ["check"]);
			expect(checked.stderr).toBe("");
			expect(checked.code).toBe(0);
			expect(checked.stdout).toContain("Using src/lib/memory.ts");
			expect(checked.stdout).toContain("nothing to check");
		}
		// The stand-in throws when Node loads it, so the mapping is what helps.
		const direct = await runNode(installed, [
			"--input-type=module",
			"--eval",
			'import "server-only";',
		]);
		expect(direct.code).not.toBe(0);
		expect(direct.stderr).toContain(
			"cannot be imported from a Client Component",
		);
	});

	test("--json prints one JSON line last, after what the memory file prints", async () => {
		const directory = await project("json", {
			"memory.ts": `
				import { createMemory, type Embedder } from "mnemocyte";

				const embedder: Embedder = {
					model: "in-memory",
					dimensions: 2,
					async embed(texts) {
						return texts.map(() => [1, 0]);
					},
				};
				console.log("memory loaded");
				export const memory = createMemory({ embedder });
			`,
		});
		const lastLine = (stdout: string): unknown => {
			const lines = stdout.trimEnd().split("\n");
			expect(lines[0]).toBe("memory loaded");
			return JSON.parse(lines.at(-1) ?? "");
		};
		const checked = await runCli(directory, ["check", "--json"]);
		expect(checked.code).toBe(0);
		expect(lastLine(checked.stdout)).toEqual({
			command: "check",
			ok: true,
			target: "memory.ts",
			backend: "in-memory",
			installation: null,
			problems: [],
			notes: [],
		});
		const planned = await runCli(directory, ["migrate", "--dry-run", "--json"]);
		expect(planned.code).toBe(0);
		expect(lastLine(planned.stdout)).toEqual({
			command: "migrate",
			ok: true,
			dryRun: true,
			target: "memory.ts",
			backend: "in-memory",
			connection: null,
			applied: [],
			adopted: [],
			extensionCreated: false,
			schemaCreated: false,
			upToDate: true,
		});
	});

	test("explains a memory file that does not load", async () => {
		const directory = await project("broken", {
			"memory.ts": `
				enum Kind { Fact }
				export const memory = Kind.Fact;
			`,
			"no-export.ts": "export const client: number = 1;\n",
			"missing-import.ts": `
				import { nothing } from "./not-there";
				export const memory = nothing;
			`,
			"throws.mjs": 'throw new Error("DATABASE_URL is required");\n',
		});
		const unsupported = await runCli(directory, ["migrate"]);
		expect(unsupported.code).toBe(2);
		expect(unsupported.stderr).toContain(
			"memory.ts uses TypeScript syntax Node cannot run",
		);
		expect(unsupported.stderr).toContain("--config <built .js>");

		const noExport = await runCli(directory, ["check", "-c", "no-export.ts"]);
		expect(noExport.code).toBe(2);
		expect(noExport.stderr).toContain(
			"no-export.ts does not export a memory client",
		);

		const missing = await runCli(directory, [
			"check",
			"--config",
			"missing-import.ts",
		]);
		expect(missing.code).toBe(2);
		expect(missing.stderr).toContain("imports a module that was not found");

		const throws = await runCli(directory, ["check", "--config", "throws.mjs"]);
		expect(throws.code).toBe(2);
		expect(throws.stderr).toContain(
			"Loading throws.mjs failed: DATABASE_URL is required",
		);
	});

	test("migrates and checks a PGlite database through a TypeScript memory file", async () => {
		// The imports a TypeScript app writes and type stripping alone does
		// not resolve: ".js" for a ".ts" file, no extension, a folder's index,
		// and a tsconfig "paths" alias (in a tsconfig with comments, a
		// trailing comma and an "extends").
		const directory = await project("pglite", {
			".env": "CLI_TEST_DIMENSIONS=8\nCLI_TEST_MODEL=from-env-file\n",
			"tsconfig.base.json": `{
				// Shared options.
				"compilerOptions": { "paths": { "@/*": ["./src/*"], }, },
			}`,
			"tsconfig.json": '{ "extends": "./tsconfig.base", /* nothing else */ }',
			"src/embedder.ts": `
				import type { Embedder } from "mnemocyte";

				const dimensions: number = Number(process.env.CLI_TEST_DIMENSIONS ?? 16);

				export const embedder: Embedder = {
					model: process.env.CLI_TEST_MODEL ?? "no-env",
					dimensions,
					async embed(texts) {
						return texts.map(() => Array.from({ length: dimensions }, () => 0.5));
					},
				};
			`,
			"src/settings/index.ts": 'export const namespace: string = "cli-test";\n',
			"src/lib/db.ts": `
				import { PGlite } from "@electric-sql/pglite";
				import { vector } from "@electric-sql/pglite-pgvector";

				export const db: PGlite = await PGlite.create({
					dataDir: "./memory-data",
					extensions: { vector },
				});
			`,
			"src/lib/memory.ts": `
				import { createMemory } from "mnemocyte";
				import { embedder } from "@/embedder";
				import { namespace } from "../settings";
				import { db } from "./db.js";

				export const memory = createMemory({ namespace, store: db, embedder });
			`,
		});
		await linkPackage(
			directory,
			"@electric-sql/pglite",
			resolve("node_modules/@electric-sql/pglite"),
		);
		await linkPackage(
			directory,
			"@electric-sql/pglite-pgvector",
			resolve("node_modules/@electric-sql/pglite-pgvector"),
		);

		const before = await runCli(directory, ["check"]);
		expect(before.stderr).toBe("");
		expect(before.code).toBe(1);
		expect(before.stdout).toContain("Using src/lib/memory.ts");
		expect(before.stdout).toContain("pgvector    not enabled");
		expect(before.stdout).toContain("migrations  not installed");
		expect(before.stdout).toContain("2 problems found");

		const plan = await runCli(directory, ["migrate", "--dry-run"]);
		expect(plan.code).toBe(0);
		expect(plan.stdout).toContain("Would enable pgvector");
		expect(plan.stdout).toContain(`Would apply: ${ALL_MIGRATIONS}`);

		// stdin is a pipe here, so there is no one to ask.
		const unanswered = await runCli(directory, ["migrate"]);
		expect(unanswered.code).toBe(1);
		expect(unanswered.stderr).toContain("Pass --yes to enable it");
		expect(unanswered.stderr).toContain(
			"CREATE EXTENSION IF NOT EXISTS vector;",
		);
		expect((await runCli(directory, ["check"])).stdout).toContain(
			"migrations  not installed",
		);

		const migrated = await runCli(directory, ["migrate", "--yes"]);
		expect(migrated.stderr).toBe("");
		expect(migrated.code).toBe(0);
		expect(migrated.stdout).toContain("Enabled pgvector.");
		expect(migrated.stdout).toContain(`Applied: ${ALL_MIGRATIONS}`);

		const again = await runCli(directory, ["migrate"]);
		expect(again.code).toBe(0);
		expect(again.stdout).toContain("The schema is up to date.");

		// .env set the embedder's size to 8; no warning reaches stderr.
		const checked = await runCli(directory, ["check"]);
		expect(checked.stderr).toBe("");
		expect(checked.code).toBe(0);
		expect(checked.stdout).toMatch(/pgvector {4}0\.\d+\.\d+/);
		expect(checked.stdout).toContain("migrations  7 of 7 applied");
		expect(checked.stdout).toContain("dimensions  8 (vector)");
		expect(checked.stdout).toContain("model       not recorded yet");
		expect(checked.stdout.trimEnd().endsWith("ok")).toBe(true);

		// A variable that is already set wins over the file.
		const mismatch = await runCli(
			directory,
			["check", "-c", "src/lib/memory.ts"],
			{
				CLI_TEST_DIMENSIONS: "12",
			},
		);
		expect(mismatch.code).toBe(1);
		expect(mismatch.stdout).toContain(
			"problem: The installation stores 8-dimension embeddings, but the embedder has 12 dimensions.",
		);
		expect(mismatch.stdout).toContain("1 problem found");

		const sql = await runCli(directory, ["sql"]);
		expect(sql.code).toBe(0);
		expect(sql.stdout).toBe(
			(await runCli(directory, ["sql", "--dimensions", "8"])).stdout,
		);
	}, 180_000);

	test("init writes a memory.ts that migrate and check then load", async () => {
		const pglite = {
			"@electric-sql/pglite": "*",
			"@electric-sql/pglite-pgvector": "*",
		};
		// The embedder is never called; openaiEmbedder only needs a key to
		// be created. A variable that is set wins over the empty one in .env.
		const env = { OPENAI_API_KEY: "sk-test" };
		for (const [name, dependencies, label] of [
			["init-pglite", pglite, "PGlite"],
			["init-drizzle", { ...pglite, "drizzle-orm": "*" }, "Drizzle on PGlite"],
		] as const) {
			const directory = await project(name, {
				"package.json": JSON.stringify({ name, type: "module", dependencies }),
			});
			for (const dependency of Object.keys(dependencies)) {
				await linkPackage(
					directory,
					dependency,
					resolve("node_modules", dependency),
				);
			}

			const dry = await runCli(directory, ["init", "--dry-run"]);
			expect(dry.code).toBe(0);
			expect(dry.stdout).toContain(`using ${label}.`);
			expect(dry.stdout).toContain("Would write memory.ts:");

			const init = await runCli(directory, ["init"]);
			expect(init.stderr).toBe("");
			expect(init.code).toBe(0);
			expect(init.stdout).toContain("Wrote memory.ts\n");
			expect(init.stdout).toContain("Created .env with OPENAI_API_KEY=\n");
			expect(await readFile(join(directory, ".env"), "utf8")).toBe(
				"OPENAI_API_KEY=\n",
			);

			const sql = await runCli(directory, ["sql"], env);
			expect(sql.stderr).toBe("");
			expect(sql.stdout).toContain('"embedding" vector(1536)');

			const migrated = await runCli(directory, ["migrate", "--yes"], env);
			expect(migrated.stderr).toBe("");
			expect(migrated.code).toBe(0);
			expect(migrated.stdout).toContain("Using memory.ts");
			expect(migrated.stdout).toContain(`Applied: ${ALL_MIGRATIONS}`);

			const checked = await runCli(directory, ["check"], env);
			expect(checked.code).toBe(0);
			expect(checked.stdout).toContain("dimensions  1536 (vector)");

			const again = await runCli(directory, ["init"]);
			expect(again.code).toBe(0);
			expect(again.stdout).toContain("memory.ts exists, left as is.\n");
		}
	}, 180_000);

	test("init in a Next.js app imports its Drizzle client from src/lib/memory.ts", async () => {
		// Shaped like create-next-app with --src-dir: no "type" field, `next`
		// listed but not installed, an @/* alias, and the app's own db in
		// src/db that imports server-only and its schema through the alias.
		const dependencies = {
			next: "16.0.0",
			"drizzle-orm": "*",
			"@electric-sql/pglite": "*",
			"@electric-sql/pglite-pgvector": "*",
		};
		const directory = await project("init-next", {
			"package.json": JSON.stringify({
				name: "next-app",
				private: true,
				dependencies,
			}),
			"tsconfig.json": JSON.stringify({
				compilerOptions: {
					module: "esnext",
					moduleResolution: "bundler",
					paths: { "@/*": ["./src/*"] },
				},
			}),
			"next.config.ts": "export default {};\n",
			"src/app/page.tsx":
				"export default function Page() {\n  return <main />;\n}\n",
			"src/db/schema.ts":
				'import { pgTable, text } from "drizzle-orm/pg-core";\n\nexport const notes = pgTable("notes", { id: text().primaryKey() });\n',
			"src/db/index.ts": [
				'import "server-only";',
				'import { PGlite } from "@electric-sql/pglite";',
				'import { vector } from "@electric-sql/pglite-pgvector";',
				'import { drizzle } from "drizzle-orm/pglite";',
				'import * as schema from "@/db/schema";',
				"",
				'const client = new PGlite("./memory-data", { extensions: { vector } });',
				"export const db = drizzle({ client, schema });",
				"",
			].join("\n"),
		});
		for (const dependency of Object.keys(dependencies)) {
			if (dependency !== "next") {
				await linkPackage(
					directory,
					dependency,
					resolve("node_modules", dependency),
				);
			}
		}

		const init = await runCli(directory, ["init"]);
		expect(init.stderr).toBe("");
		expect(init.code).toBe(0);
		expect(init.stdout).toContain(
			'Found next in package.json: a Next.js app, so the file goes in src/lib/ with import "server-only".\n',
		);
		expect(init.stdout).toContain(
			"Found the app's Drizzle client: db in src/db/index.ts (Drizzle on PGlite).\n",
		);
		expect(init.stdout).toContain(
			"Wrote src/lib/memory.ts, which imports it.\n",
		);
		const written = await readFile(
			join(directory, "src/lib/memory.ts"),
			"utf8",
		);
		expect(written).toMatch(/^import "server-only";\n/);
		expect(written).toContain('import { db } from "../db";\n');
		expect(written).toContain("  store: db,\n");
		// The app's client is the only one: the file creates none.
		expect(written).not.toContain("PGlite");
		expect(written).not.toContain("drizzle(");

		// The embedder is never called; it only needs a key to be created.
		const env = { OPENAI_API_KEY: "sk-test" };
		const plan = await runCli(directory, ["migrate", "--dry-run"], env);
		expect(plan.code).toBe(0);
		expect(plan.stdout).toContain("Using src/lib/memory.ts");
		expect(plan.stdout).toContain(`Would apply: ${ALL_MIGRATIONS}`);

		const before = await runCli(directory, ["check"], env);
		expect(before.code).toBe(1);
		expect(before.stdout).toContain("migrations  not installed");

		const migrated = await runCli(directory, ["migrate", "--yes"], env);
		expect(migrated.code).toBe(0);
		expect(migrated.stdout).toContain(`Applied: ${ALL_MIGRATIONS}`);

		const checked = await runCli(directory, ["check"], env);
		expect(checked.code).toBe(0);
		expect(checked.stdout).toContain("dimensions  1536 (vector)");
		expect(checked.stdout.trimEnd().endsWith("ok")).toBe(true);
		// Without "type": "module", Node warns but loads both files.
		expect(checked.stderr).not.toMatch(/Error/);
	}, 180_000);
});
