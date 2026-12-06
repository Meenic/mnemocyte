import type { Client } from "@libsql/client";
import { createMemory, type Embedder, migrate } from "mnemocyte";
import { libsqlStore } from "mnemocyte/libsql";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { CliArgs } from "../../src/cli/args.js";
import { checkTarget } from "../../src/cli/check.js";
import { reembedTarget } from "../../src/cli/reembed.js";
import type { MemoryTarget } from "../../src/cli/target.js";
import { readMemoryClientInternals } from "../../src/memory/client-internals.js";
import { createTestIo } from "../cli/io.js";
import { wordEmbedder } from "../fixtures/reembed.js";
import { type LibsqlDatabase, openLibsql } from "./libsql.js";

function args(overrides: Partial<CliArgs> = {}): CliArgs {
	return {
		command: "reembed",
		yes: false,
		dryRun: false,
		json: false,
		...overrides,
	};
}

describe("mnemocyte reembed (libSQL)", () => {
	let database: LibsqlDatabase;
	let client: Client;

	beforeEach(async () => {
		database = await openLibsql();
		client = database.client;
		const old = createMemory({
			store: libsqlStore({ client }),
			embedder: wordEmbedder("model-a", 8, 7),
		});
		await migrate({ memory: old });
		for (const content of ["amber birch", "cobalt dune", "ember fjord"]) {
			await old.add({ scope: { namespace: "app", entityId: "u" }, content });
		}
	});

	afterEach(async () => {
		await database.close();
	});

	function target(embedder: Embedder): MemoryTarget {
		const memory = createMemory({
			store: libsqlStore({ client }),
			embedder,
		});
		return {
			kind: "memory",
			label: "memory.ts",
			memory,
			store: readMemoryClientInternals(memory).store,
			embedder,
			async close() {},
		};
	}

	test("shows the plan, asks, and changes nothing on no", async () => {
		const next = target(wordEmbedder("model-b", 12, 11));
		const dry = createTestIo(".");
		expect(await reembedTarget(next, args({ dryRun: true }), dry)).toBe(0);
		expect(dry.stdout()).toContain(
			'Dry run, nothing changed. Switch from "model-a" (8 dimensions) to "model-b" (12 dimensions): 3 memories (33 characters) to re-embed.',
		);

		const declined = createTestIo(".", false);
		expect(await reembedTarget(next, args(), declined)).toBe(1);
		expect(declined.questions).toHaveLength(1);
		expect(declined.stderr()).toBe("Nothing changed.\n");

		const noTerminal = createTestIo(".");
		expect(await reembedTarget(next, args(), noTerminal)).toBe(1);
		expect(noTerminal.stderr()).toContain("Pass --yes");
	});

	test("--stop-before-swap, check during the switch, then the swap", async () => {
		const next = target(wordEmbedder("model-b", 12, 11));
		const io = createTestIo(".");
		expect(
			await reembedTarget(next, args({ yes: true, stopBeforeSwap: true }), io),
		).toBe(0);
		expect(io.questions).toEqual([]);
		expect(io.stdout()).toContain(
			'Re-embedded 3 memories; every memory is on "model-b". Search still uses the old model.',
		);

		const checked = createTestIo(".");
		await checkTarget(
			target(wordEmbedder("model-a", 8, 7)),
			args({ command: "check" }),
			checked,
		);
		expect(checked.stdout()).toContain(
			'note: A switch to "model-b" (12 dimensions) is in progress',
		);

		const swap = createTestIo(".");
		expect(await reembedTarget(next, args({ yes: true }), swap)).toBe(0);
		expect(swap.stdout()).toContain(
			'Switched to "model-b" (12 dimensions); re-embedded 0 memories.',
		);
		const again = createTestIo(".");
		expect(await reembedTarget(next, args({ yes: true }), again)).toBe(0);
		expect(again.stdout()).toContain(
			'Every memory is on "model-b" (12 dimensions).',
		);
	});

	test("--cancel drops the switch", async () => {
		const next = target(wordEmbedder("model-b", 12, 11));
		await createMemory({
			store: libsqlStore({ client }),
			embedder: next.embedder,
		}).experimental.reembed({ allNamespaces: true, swap: false });
		const io = createTestIo(".", true);
		expect(await reembedTarget(next, args({ cancel: true }), io)).toBe(0);
		expect(io.questions[0]).toContain('Cancel the switch to "model-b"');
		expect(io.stdout()).toContain('Cancelled the switch to "model-b".');
		const none = createTestIo(".");
		expect(await reembedTarget(next, args({ cancel: true }), none)).toBe(0);
		expect(none.stdout()).toContain("No switch of embedding model");
	});
});
