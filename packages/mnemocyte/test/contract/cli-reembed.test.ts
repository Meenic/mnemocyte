import type { PGlite } from "@electric-sql/pglite";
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
import { openPGlite } from "./pglite.js";

function args(overrides: Partial<CliArgs> = {}): CliArgs {
	return {
		command: "reembed",
		yes: false,
		dryRun: false,
		json: false,
		...overrides,
	};
}

describe("mnemocyte reembed (PGlite): the drizzle-kit note", () => {
	let db: PGlite;

	beforeEach(async () => {
		db = await openPGlite({ pgvector: true });
		const old = createMemory({
			store: db,
			embedder: wordEmbedder("model-a", 8, 7),
		});
		await migrate({ memory: old });
		await old.add({
			scope: { namespace: "app", entityId: "u" },
			content: "amber birch",
		});
	});

	afterEach(async () => {
		await db.close();
	});

	function target(embedder: Embedder): MemoryTarget {
		const memory = createMemory({ store: db, embedder });
		return {
			kind: "memory",
			label: "memory.ts",
			memory,
			store: readMemoryClientInternals(memory).store,
			embedder,
			async close() {},
		};
	}

	const note = "If drizzle-kit manages these tables";

	test("after a switch to another size with unrecorded migrations", async () => {
		await db.exec("DROP TABLE mnemocyte_migrations;");
		const io = createTestIo(".");
		expect(
			await reembedTarget(
				target(wordEmbedder("model-b", 12, 11)),
				args({ yes: true }),
				io,
			),
		).toBe(0);
		expect(io.stdout()).toContain(
			"The migrations of this installation are not recorded. If drizzle-kit manages these tables, its schema file is still for 8 dimensions: run mnemocyte generate --adapter drizzle --yes, then drizzle-kit generate, and follow the steps generate prints before drizzle-kit migrate.\n",
		);
	});

	test("not for the same size, a recorded installation or a stop before the swap", async () => {
		const tracked = createTestIo(".");
		await reembedTarget(
			target(wordEmbedder("model-b", 12, 11)),
			args({ yes: true }),
			tracked,
		);
		expect(tracked.stdout()).toContain('Switched to "model-b"');
		expect(tracked.stdout()).not.toContain(note);

		await db.exec("DROP TABLE mnemocyte_migrations;");
		const sameSize = createTestIo(".");
		await reembedTarget(
			target(wordEmbedder("model-c", 12, 13)),
			args({ yes: true }),
			sameSize,
		);
		expect(sameSize.stdout()).toContain('Switched to "model-c"');
		expect(sameSize.stdout()).not.toContain(note);

		const stopped = createTestIo(".");
		await reembedTarget(
			target(wordEmbedder("model-d", 16, 17)),
			args({ yes: true, stopBeforeSwap: true }),
			stopped,
		);
		expect(stopped.stdout()).toContain("Search still uses the old model.");
		expect(stopped.stdout()).not.toContain(note);
	});
});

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
