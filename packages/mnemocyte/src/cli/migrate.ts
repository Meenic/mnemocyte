import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { MigrationSql } from "../db/migrations/runner.js";
import { isMnemocyteError, MnemocyteError } from "../errors.js";
import { assertMigrateDimensions } from "../memory/validation.js";
import { migrate } from "../migrate.js";
import type { MigrateResult } from "../types.js";
import type { CliArgs } from "./args.js";
import {
	assertSameInstallation,
	confirmSameInstallation,
	describeDirectConnection,
} from "./direct.js";
import { CliError, type CliIo, EXIT_USAGE } from "./io.js";
import { type MigratePlanJson, writeJson } from "./json.js";
import { type CliTarget, resolveTarget, targetConnection } from "./target.js";

const CREATE_EXTENSION_HELP = `have a database admin run:

  CREATE EXTENSION IF NOT EXISTS vector;

then run mnemocyte migrate again.
`;

interface RunOptions {
	readonly createExtension: boolean;
	readonly dryRun: boolean;
}

async function runMigrate(
	target: CliTarget,
	args: CliArgs,
	options: RunOptions,
): Promise<MigrateResult> {
	const shared = {
		...options,
		...(args.dimensions === undefined ? {} : { dimensions: args.dimensions }),
		...(args.textSearchConfig === undefined
			? {}
			: { textSearchConfig: args.textSearchConfig }),
	};
	switch (target.kind) {
		case "memory":
			return migrate({ memory: target.memory, ...shared });
		case "database-url":
			return migrate({ store: target.storeConfig, ...shared });
		case "direct":
			return migrate({
				store: target.storeConfig,
				...shared,
				dimensions: embedderDimensions(target, args),
			});
	}
}

/**
 * The memory file's embedder decides, as `migrate({ memory })` does; a
 * different `--dimensions` is `"CONFIG"`.
 */
function embedderDimensions(
	target: Exclude<CliTarget, { kind: "database-url" }>,
	args: CliArgs,
): number {
	const { dimensions } = target.embedder;
	if (args.dimensions !== undefined && args.dimensions !== dimensions) {
		throw new MnemocyteError({
			message: `--dimensions is ${args.dimensions}, but the embedder in ${target.label} has dimensions ${dimensions}. Drop --dimensions, or fix the embedder.`,
			code: "CONFIG",
			reason: "INVALID_OPTION",
		});
	}
	assertMigrateDimensions(dimensions, "embedder.dimensions");
	return dimensions;
}

function describe(
	result: MigrateResult,
	dryRun: boolean,
	schema: string | undefined,
): string {
	const lines: string[] = [];
	if (result.schemaCreated) {
		lines.push(
			`${dryRun ? "Would create" : "Created"} the schema ${schema ?? ""}.`,
		);
	}
	if (result.extensionCreated) {
		lines.push(
			dryRun
				? "Would enable pgvector (CREATE EXTENSION vector), after asking."
				: "Enabled pgvector.",
		);
	}
	if (result.adopted.length > 0) {
		lines.push(
			`${dryRun ? "Would record" : "Recorded"} as already applied: ${result.adopted.join(", ")}`,
		);
	}
	if (result.applied.length > 0) {
		lines.push(
			`${dryRun ? "Would apply" : "Applied"}: ${result.applied.join(", ")}`,
		);
	}
	if (lines.length === 0) {
		lines.push("The schema is up to date.");
	}
	return `${lines.join("\n")}\n`;
}

/**
 * What a real run would do: `migrate()` as a dry run with
 * `createExtension`, whose `extensionCreated` says whether pgvector is
 * missing.
 *
 * @throws {CliError} With exit code 2 when a fresh `DATABASE_URL` install
 * has no `--dimensions`.
 */
function planMigrate(target: CliTarget, args: CliArgs): Promise<MigrateResult> {
	return withDimensionsHint(target, args, () =>
		runMigrate(target, args, { createExtension: true, dryRun: true }),
	);
}

/**
 * `plan()`, with the runner's `"VALIDATION"` for a fresh `DATABASE_URL`
 * install without `--dimensions` turned into exit 2 naming the flag.
 */
async function withDimensionsHint<T>(
	target: CliTarget,
	args: CliArgs,
	plan: () => Promise<T>,
): Promise<T> {
	try {
		return await plan();
	} catch (error) {
		if (
			target.kind === "database-url" &&
			args.dimensions === undefined &&
			isMnemocyteError(error) &&
			error.code === "VALIDATION"
		) {
			throw new CliError(
				"This database has no Mnemocyte tables yet. Pass --dimensions <n>, your embedder's vector size, to create them.",
				EXIT_USAGE,
				error,
			);
		}
		throw error;
	}
}

/** Why a store cannot print migration SQL, or null when it can. */
function noMigrationSql(target: CliTarget): string | null {
	const { store } = target;
	if (store.custom !== undefined) {
		return `--sql prints Postgres SQL; ${target.label} uses the custom store "${store.custom.name}", which manages its own schema.`;
	}
	if (store.backend === "in-memory") {
		return `--sql prints Postgres SQL; ${target.label} uses the in-memory backend, which has no schema.`;
	}
	if (store.backend !== "postgres") {
		return `--sql prints Postgres SQL; ${target.label} uses ${store.backend}. Run mnemocyte migrate to create or upgrade its tables.`;
	}
	if (store.migrationSql === undefined) {
		return `The store in ${target.label} comes from an older copy of mnemocyte, which cannot print migration SQL. Update mnemocyte in the app.`;
	}
	return null;
}

/** The comment above the statements: where they start and what they do. */
function sqlHeader(plan: MigrationSql, schema: string | undefined): string {
	const last = plan.installed.at(-1);
	const where = schema === undefined ? "" : ` in the ${schema} schema`;
	const state =
		plan.from === "fresh" || last === undefined
			? `without Mnemocyte tables${where}`
			: plan.from === "tracked"
				? `with Mnemocyte migrations up to ${last} applied${where}`
				: `with Mnemocyte tables up to ${last}${where}, not yet recorded in mnemocyte_migrations`;
	const lines = [
		"-- From mnemocyte migrate --dry-run --sql.",
		`-- For a database ${state}.`,
	];
	if (plan.adopted.length > 0) {
		lines.push(`-- Records as already applied: ${plan.adopted.join(", ")}`);
	}
	if (plan.applied.length > 0) {
		lines.push(`-- Applies: ${plan.applied.join(", ")}`);
	}
	lines.push(
		plan.from === "fresh"
			? "-- Apply it in one transaction, to a database without Mnemocyte tables."
			: "-- Apply it in one transaction, to databases in that state only.",
	);
	return `${lines.join("\n")}\n`;
}

/**
 * `migrate --dry-run --sql`: the SQL a real run would send to this
 * database, for teams that apply migrations with their own tool. Standard
 * output holds only SQL, so the `Using …` line goes to standard error.
 */
async function printMigrationSql(
	target: CliTarget,
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	io.error(`Using ${target.label}\n`);
	const { store } = target;
	const reason = noMigrationSql(target);
	if (reason !== null || store.migrationSql === undefined) {
		throw new CliError(reason ?? "--sql is not available.", EXIT_USAGE);
	}
	const migrationSql = store.migrationSql.bind(store);
	if (target.kind === "direct") {
		io.error(describeDirectConnection(target));
		await assertSameInstallation(target);
	}
	const dimensions =
		target.kind === "database-url"
			? args.dimensions
			: embedderDimensions(target, args);
	const plan = await withDimensionsHint(target, args, () =>
		migrationSql({
			createExtension: true,
			...(dimensions === undefined ? {} : { dimensions }),
			...(args.textSearchConfig === undefined
				? {}
				: { textSearchConfig: args.textSearchConfig }),
		}),
	);
	if (plan.statements.length === 0) {
		if (args.out === undefined) {
			io.write("-- The schema is up to date: nothing to apply.\n");
		} else {
			io.error(`The schema is up to date; ${args.out} was not written.\n`);
		}
		return 0;
	}
	const sql = `${sqlHeader(plan, target.store.schemaName)}\n${plan.statements.join("\n\n")}\n`;
	if (args.out === undefined) {
		io.write(sql);
	} else {
		await writeFile(resolve(io.cwd, args.out), sql);
		io.error(`Wrote ${args.out}\n`);
	}
	return 0;
}

/** `migrate --dry-run --json`: the plan as one {@link MigratePlanJson} line. */
async function printPlanJson(
	target: CliTarget,
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	const plan: MigrateResult =
		target.store.backend === "in-memory"
			? {
					applied: [],
					adopted: [],
					extensionCreated: false,
					schemaCreated: false,
				}
			: await planMigrate(target, args);
	writeJson(io, {
		command: "migrate",
		ok: true,
		dryRun: true,
		target: target.label,
		backend: target.store.backend,
		connection: targetConnection(target),
		applied: plan.applied,
		adopted: plan.adopted,
		extensionCreated: plan.extensionCreated,
		schemaCreated: plan.schemaCreated,
		upToDate:
			plan.applied.length === 0 &&
			plan.adopted.length === 0 &&
			!plan.extensionCreated &&
			!plan.schemaCreated,
	} satisfies MigratePlanJson);
	return 0;
}

/**
 * `mnemocyte migrate` against a resolved target: apply what is missing.
 *
 * It first runs `migrate()` as a dry run with `createExtension`, whose
 * `extensionCreated` says whether pgvector is missing. Enabling it needs a
 * privileged role and changes the database beyond Mnemocyte's tables, so
 * the command asks first; `--yes` answers for CI. On "no", or without a
 * terminal to ask on, it prints the statement for an admin and exits 1.
 * `--json`, which comes with `--dry-run`, prints the plan as one
 * {@link MigratePlanJson} line instead of the text.
 *
 * @returns The exit code.
 */
export async function migrateTarget(
	target: CliTarget,
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	if (args.sql === true) {
		return printMigrationSql(target, args, io);
	}
	if (args.json) {
		if (target.kind === "direct") {
			await assertSameInstallation(target);
		}
		return printPlanJson(target, args, io);
	}
	io.write(`Using ${target.label}\n`);
	if (target.kind === "direct") {
		io.write(describeDirectConnection(target));
		await assertSameInstallation(target);
	}
	if (target.store.backend === "in-memory") {
		io.write(
			"This client uses the in-memory backend; there is no schema to migrate.\n",
		);
		return 0;
	}
	if (target.store.custom?.migrates === false) {
		io.write(
			`This client uses the custom store "${target.store.custom.name}", which manages its own schema; there is nothing to migrate.\n`,
		);
		return 0;
	}

	const plan = await planMigrate(target, args);
	if (args.dryRun) {
		io.write(describe(plan, true, target.store.schemaName));
		return 0;
	}

	if (plan.extensionCreated && !args.yes) {
		const answer = await io.confirm(
			"pgvector is not enabled in this database. Run CREATE EXTENSION vector now? [y/N] ",
		);
		if (answer !== true) {
			io.error(
				`${
					answer === undefined
						? "pgvector is not enabled in this database, and there is no terminal to ask on. Pass --yes to enable it, or"
						: "pgvector was not enabled. To enable it,"
				} ${CREATE_EXTENSION_HELP}`,
			);
			return 1;
		}
	}
	const result = await runMigrate(target, args, {
		createExtension: plan.extensionCreated,
		dryRun: false,
	});
	io.write(describe(result, false, target.store.schemaName));
	if (
		target.kind === "direct" &&
		!(await confirmSameInstallation(target, io, "Migrated"))
	) {
		return 1;
	}
	return 0;
}

/** `mnemocyte migrate`: resolve the target, run, close what was opened. */
export async function migrateCommand(
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	const target = await resolveTarget(args, io, { direct: true });
	try {
		return await migrateTarget(target, args, io);
	} finally {
		await target.close();
	}
}
