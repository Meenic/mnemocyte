import { describe, expect, test } from "vitest";
import { parseCliArgs } from "../../src/cli/args.js";
import { CliError } from "../../src/cli/io.js";

describe("parseCliArgs: reembed", () => {
	test("takes --yes, --dry-run, --stop-before-swap and --cancel", () => {
		expect(parseCliArgs(["reembed", "--stop-before-swap", "-y"])).toEqual({
			command: "reembed",
			yes: true,
			dryRun: false,
			json: false,
			stopBeforeSwap: true,
		});
		expect(parseCliArgs(["reembed", "--cancel", "--dry-run"])).toEqual({
			command: "reembed",
			yes: false,
			dryRun: true,
			json: false,
			cancel: true,
		});
	});

	test.each([
		[["reembed", "--cancel", "--stop-before-swap"], "cannot be used together"],
		[
			["reembed", "--dimensions", "8"],
			"--dimensions does not apply to reembed",
		],
		[["reembed", "--json"], "--json applies to"],
		[["migrate", "--cancel"], "--cancel applies to reembed, not to migrate"],
		[["reembed", "extra"], 'Unexpected argument "extra"'],
	])("rejects %j", (argv, message) => {
		let thrown: unknown;
		try {
			parseCliArgs(argv);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(CliError);
		expect((thrown as CliError).exitCode).toBe(2);
		expect((thrown as CliError).message).toContain(message);
	});
});
