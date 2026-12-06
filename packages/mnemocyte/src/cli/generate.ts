import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { vectorTypeFor } from "../db/migrations/runner.js";
import { EMBEDDING_INDEX } from "../db/queries/reembed.js";
import { DEFAULT_TEXT_SEARCH_CONFIG } from "../db/text-search.js";
import type { CliArgs } from "./args.js";
import {
	DRIZZLE_PGVECTOR_SQL,
	DRIZZLE_SCHEMA_HEADER,
	type DrizzleSchemaShape,
	drizzleContentTsvSource,
	readDrizzleSchemaShape,
	renderDrizzleSchema,
	renderDrizzleTextSearchIndexSql,
} from "./drizzle.js";
import { projectRunner } from "./init.js";
import { CliError, type CliIo, EXIT_USAGE } from "./io.js";
import { resolveSchemaShape } from "./sql.js";

/** Where `generate --adapter drizzle` writes without `--out`. */
export const DEFAULT_DRIZZLE_SCHEMA_FILE = "mnemocyte-schema.ts";

/** `sql` indented under a step of a printed list. */
function indent(sql: string): string {
	return sql
		.trimEnd()
		.split("\n")
		.map((line) => `       ${line}`)
		.join("\n");
}

/**
 * The steps after a first `generate`: the schema entry, the custom
 * migration for pgvector, which drizzle-kit cannot write, and the commands
 * in order. `run` is what runs a bin in the project, such as `pnpm exec`.
 */
export function drizzleNextSteps(input: {
	readonly file: string;
	readonly run: string;
}): string {
	const { run } = input;
	return `Next, with drizzle-kit:
  1. Add "${input.file}" to schema in drizzle.config.ts.
  2. Unless pgvector is enabled already, run
       ${run} drizzle-kit generate --custom --name=pgvector
     and put this in the new migration:
${indent(DRIZZLE_PGVECTOR_SQL)}
  3. ${run} drizzle-kit generate
  4. ${run} drizzle-kit migrate, then ${run} mnemocyte check
drizzle-kit manages these tables now. Do not run mnemocyte migrate on them,
and do not use drizzle-kit push, which rebuilds the key index on every run.
`;
}

/**
 * The steps after `generate` replaced its file. A new text search
 * configuration needs the `content_tsv` index added to drizzle-kit's
 * migration, because drizzle-kit drops the column with its index. After a
 * new size, the migration goes in after `mnemocyte reembed`, without the
 * HNSW index drop and build drizzle-kit adds when the vector type changes.
 */
export function drizzleUpdateSteps(input: {
	readonly textSearchChanged: boolean;
	readonly schema?: string | null;
	readonly run: string;
	/** The sizes before and after, when the file's size changed. */
	readonly resized?: { readonly from: number; readonly to: number };
}): string {
	const { run, resized } = input;
	let steps = `Next: ${run} drizzle-kit generate, read the new migration, then
${run} drizzle-kit migrate.
`;
	if (resized !== undefined) {
		const type = vectorTypeFor(resized.to);
		steps += `
The embedding size changed. Apply the new migration only after mnemocyte
reembed has switched the database to ${resized.to} dimensions: its ALTER of the
embedding column then changes nothing, and while memories are still on
${resized.from} dimensions it fails.
`;
		if (type !== vectorTypeFor(resized.from)) {
			steps += `The column becomes ${type}, so drizzle-kit also drops
${EMBEDDING_INDEX} and creates it again, which reembed
already did without blocking writes. Delete that DROP INDEX and CREATE INDEX
from the migration before you apply it; keep the ALTER TABLE.
`;
		}
	}
	if (!input.textSearchChanged) {
		return steps;
	}
	return `${steps}
The text search configuration changed. drizzle-kit drops content_tsv and
adds it back, which drops its index, so add this to the end of the new
migration before you apply it:
${indent(renderDrizzleTextSearchIndexSql(input))}
`;
}

/** `path` as drizzle.config.ts names it: relative, `./`, forward slashes. */
function configPath(cwd: string, path: string): string {
	const relativePath = relative(cwd, path).split(sep).join("/");
	return relativePath.startsWith("../") ? relativePath : `./${relativePath}`;
}

/**
 * Throw unless the file at `out` is one `generate` wrote for the same
 * schema: drizzle-kit would turn a new schema into moved or new tables. A
 * new size is the caller's to confirm.
 *
 * @returns What the file was made for, so the caller can keep its text
 * search configuration and compare its size.
 * @throws {CliError} With exit code 2 when the file was edited or the
 * schema differs.
 */
function assertSameSchema(
	out: string,
	existing: string,
	wanted: Pick<DrizzleSchemaShape, "schema">,
): DrizzleSchemaShape {
	const found = readDrizzleSchemaShape(existing);
	if (found === null) {
		throw new CliError(
			`${out} was changed by hand: its embedding column is not the one generate writes, so it was left as is. Restore it from version control, or pass --out <file> to write somewhere else.`,
			EXIT_USAGE,
		);
	}
	const where = (schema: string | null) =>
		schema === null ? "search_path" : `schema ${schema}`;
	if (found.schema !== wanted.schema) {
		throw new CliError(
			`${out} puts the tables in ${where(found.schema)}, not ${where(wanted.schema)}, so it was left as is. generate does not move an installation; see the Postgres guide on moving one.`,
			EXIT_USAGE,
		);
	}
	return found;
}

async function readExisting(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return null;
		}
		throw error;
	}
}

/**
 * `mnemocyte generate --adapter drizzle`: write the tables as a Drizzle
 * schema for drizzle-kit. It never queries a database; the size and schema
 * come from the flags or the memory file, as for `sql`.
 *
 * The file is replaced only when it starts with
 * {@link DRIZZLE_SCHEMA_HEADER}, since running the command again is how a
 * schema follows a new Mnemocyte release or text search configuration. Any
 * other file at the path is left alone (exit 2). A new file is created
 * with `wx` (`O_CREAT | O_EXCL`), so one that appears after the check is
 * kept too. A file of another schema is kept (exit 2); one of another size
 * is replaced after a question, which `--yes` answers, since the size
 * changes with `mnemocyte reembed`. Without a terminal or a yes it exits 1.
 *
 * The text search configuration is `--text-search-config`, else the one the
 * existing file has, else `english` for a new file. Without the flag the
 * command never changes it: drizzle-kit would drop and re-add `content_tsv`,
 * which rewrites the table. When the file's `content_tsv` line cannot be
 * read and there is no flag, the command exits 2; `--dry-run` falls back to
 * `english` and says so on standard error.
 *
 * @returns The exit code.
 */
export async function generateCommand(
	args: CliArgs,
	io: CliIo,
	version: string,
): Promise<number> {
	const { dimensions, schema } = await resolveSchemaShape(args, io);
	const out = args.out ?? DEFAULT_DRIZZLE_SCHEMA_FILE;
	const path = resolve(io.cwd, out);
	const run = await projectRunner(io.cwd);
	const firstSteps = drizzleNextSteps({
		file: configPath(io.cwd, path),
		run,
	});
	const render = (textSearchConfig: string) =>
		renderDrizzleSchema({
			dimensions,
			textSearchConfig,
			schema: schema ?? null,
			version,
		});

	if (args.dryRun) {
		// Nothing is written, so a file that cannot be read is no reason to fail.
		const existing = await readExisting(path).catch(() => null);
		const shape = existing?.startsWith(DRIZZLE_SCHEMA_HEADER)
			? readDrizzleSchemaShape(existing)
			: null;
		let kept: string | null = null;
		let unreadable = false;
		if (
			args.textSearchConfig === undefined &&
			existing?.startsWith(DRIZZLE_SCHEMA_HEADER)
		) {
			kept = shape?.textSearchConfig ?? null;
			unreadable = kept === null;
		}
		io.write(
			render(args.textSearchConfig ?? kept ?? DEFAULT_TEXT_SEARCH_CONFIG),
		);
		const resized =
			shape !== null && shape.dimensions !== dimensions
				? `\n${out} is for ${shape.dimensions} dimensions, not ${dimensions}. A run asks before it replaces it; replace it only after mnemocyte reembed has switched the database to ${dimensions} dimensions.\n`
				: "";
		io.error(
			`${unreadable ? `\nCould not read the text search configuration from ${out}, so this shows ${DEFAULT_TEXT_SEARCH_CONFIG}.\n` : ""}${resized}\n${firstSteps}`,
		);
		return 0;
	}

	const existing = await readExisting(path);
	if (existing !== null && !existing.startsWith(DRIZZLE_SCHEMA_HEADER)) {
		throw new CliError(
			`${out} exists and was not written by mnemocyte generate, so it was left as is. Pass --out <file> to write somewhere else.`,
			EXIT_USAGE,
		);
	}
	const found =
		existing === null
			? null
			: assertSameSchema(out, existing, { schema: schema ?? null });
	const textSearchConfig =
		args.textSearchConfig ??
		(existing === null
			? DEFAULT_TEXT_SEARCH_CONFIG
			: (found?.textSearchConfig ?? null));
	if (textSearchConfig === null) {
		throw new CliError(
			`${out} was changed by hand: its content_tsv column is not the one generate writes, so it was left as is. Restore it from version control, pass --text-search-config <name> to write the configuration you want, or pass --out <file> to write somewhere else.`,
			EXIT_USAGE,
		);
	}
	const source = render(textSearchConfig);
	const what = `${dimensions} dimensions, text search configuration ${textSearchConfig}${schema === undefined ? "" : `, schema ${schema}`}`;
	if (existing === source) {
		io.write(`${out} is up to date (${what}).\n`);
		return 0;
	}
	if (existing === null) {
		await mkdir(dirname(path), { recursive: true });
		try {
			await writeFile(path, source, { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				throw new CliError(
					`${out} appeared while generate ran, so it was left as is.`,
					EXIT_USAGE,
				);
			}
			throw error;
		}
		io.write(`Wrote ${out} (${what}).\n\n${firstSteps}`);
		return 0;
	}
	const from = found?.dimensions ?? dimensions;
	if (from !== dimensions && !args.yes) {
		const answer = await io.confirm(
			`${out} is for ${from} dimensions, not ${dimensions}. Replace it only after mnemocyte reembed has switched the database to ${dimensions} dimensions: drizzle-kit generate then writes a migration that alters the embedding column. Replace it? [y/N] `,
		);
		if (answer !== true) {
			io.error(
				answer === undefined
					? "Nothing changed: there is no terminal to ask on. Pass --yes to replace it.\n"
					: "Nothing changed.\n",
			);
			return 1;
		}
	}
	await writeFile(path, source);
	const textSearchChanged = !existing.includes(
		drizzleContentTsvSource(textSearchConfig),
	);
	io.write(
		`Updated ${out} (${what}).\n\n${drizzleUpdateSteps({
			textSearchChanged,
			schema: schema ?? null,
			run,
			...(from === dimensions ? {} : { resized: { from, to: dimensions } }),
		})}`,
	);
	return 0;
}
