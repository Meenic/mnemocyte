import {
	DEFAULT_REEMBED_BATCH_SIZE,
	runCancelReembed,
	runReembed,
} from "../memory/reembed.js";
import type { ReembedProgress, ReembedResult } from "../types.js";
import type { CliArgs } from "./args.js";
import {
	assertSameInstallation,
	confirmSameInstallation,
	describeDirectConnection,
} from "./direct.js";
import { CliError, type CliIo, EXIT_USAGE } from "./io.js";
import { type CliTarget, resolveTarget } from "./target.js";

/** Progress lines: one every this many batches, and one per phase. */
const PROGRESS_EVERY = 10;

const SWITCH_WARNING =
	"Mnemocyte adds a column for the new model and fills it in batches while the app keeps running on the old one; search stays on the old model until the swap. On Postgres the new vector index is built with CREATE INDEX CONCURRENTLY, and the swap holds an ACCESS EXCLUSIVE lock on the memories table for a moment.";

function size(model: string | null, dimensions: number): string {
	return `${model === null ? "an unrecorded model" : `"${model}"`} (${dimensions} dimensions)`;
}

function count(memories: number): string {
	return `${memories} ${memories === 1 ? "memory" : "memories"}`;
}

/** Whether the run only re-embeds memories of the installation's own model. */
function isRepair(plan: ReembedResult): boolean {
	return (
		plan.from.dimensions === plan.to.dimensions &&
		(plan.from.model === plan.to.model || plan.from.model === null)
	);
}

function describePlan(plan: ReembedResult): string {
	const characters =
		plan.characters === undefined
			? ""
			: ` (${plan.characters.toLocaleString("en-US")} characters)`;
	return isRepair(plan)
		? `Re-embed ${count(plan.remaining)}${characters} that are not on ${size(plan.to.model, plan.to.dimensions)}.`
		: `Switch from ${size(plan.from.model, plan.from.dimensions)} to ${size(plan.to.model, plan.to.dimensions)}: ${count(plan.remaining)}${characters} to re-embed.`;
}

function progressWriter(
	io: CliIo,
	backend: string,
): (progress: ReembedProgress) => void {
	let batches = 0;
	return (progress) => {
		if (progress.phase === "embedding") {
			batches += 1;
			if (batches % PROGRESS_EVERY !== 0) {
				return;
			}
			io.write(`Re-embedded ${count(progress.reembedded)}.\n`);
			return;
		}
		io.write(
			progress.phase === "indexing"
				? `Re-embedded ${count(progress.reembedded)}.${backend === "postgres" ? " Building the vector index for the new model." : ""}\n`
				: "Swapping the new embeddings in.\n",
		);
	};
}

function describeResult(result: ReembedResult): string {
	switch (result.status) {
		case "done":
			return isRepair(result)
				? `Re-embedded ${count(result.reembedded)}. Every memory is on "${result.to.model}".\n`
				: `Switched to "${result.to.model}" (${result.to.dimensions} dimensions); re-embedded ${count(result.reembedded)}. Deploy the app with the new embedder now: until they restart, processes on the old model can write memories that the next mnemocyte reembed re-embeds.\n`;
		case "ready":
			return `Re-embedded ${count(result.reembedded)}; every memory is on "${result.to.model}". Search still uses the old model. Run mnemocyte reembed again to swap the new embeddings in, then deploy the app with the new embedder.\n`;
		case "partial":
			return `Re-embedded ${count(result.reembedded)}; ${count(result.remaining)} still on another model, because writes kept arriving. Run mnemocyte reembed again to continue.\n`;
		case "planned":
			return `${describePlan(result)}\n`;
	}
}

/**
 * After a switch to another size on an installation whose migrations are
 * not recorded (`psql` or drizzle-kit): drizzle-kit's schema file still has
 * the old size, and `generate` asks before it replaces it.
 */
function untrackedNote(from: number): string {
	return `The migrations of this installation are not recorded. If drizzle-kit manages these tables, its schema file is still for ${from} dimensions: run mnemocyte generate --adapter drizzle --yes, then drizzle-kit generate, and follow the steps generate prints before drizzle-kit migrate.\n`;
}

async function cancel(
	target: CliTarget & { readonly kind: "memory" | "direct" },
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	const state = await target.store.reembedding?.state({});
	if (state === undefined || state.target === null) {
		io.write("No switch of embedding model is in progress.\n");
		return 0;
	}
	const question = `Cancel the switch to ${size(state.target.model, state.target.dimensions)}? The new embeddings are dropped; the installation stays on ${size(state.installed.model, state.installed.dimensions)}.`;
	if (args.dryRun) {
		io.write(
			`Would cancel the switch to ${size(state.target.model, state.target.dimensions)}.\n`,
		);
		return 0;
	}
	if (!args.yes) {
		const answer = await io.confirm(`${question} [y/N] `);
		if (answer !== true) {
			io.error(
				answer === undefined
					? "Nothing changed: there is no terminal to ask on. Pass --yes to cancel.\n"
					: "Nothing changed.\n",
			);
			return 1;
		}
	}
	const result = await runCancelReembed(target.store, undefined);
	io.write(
		result.cancelled && result.target !== null
			? `Cancelled the switch to "${result.target.model}".\n`
			: "No switch of embedding model is in progress.\n",
	);
	return 0;
}

/**
 * `mnemocyte reembed` against a resolved target: switch the installation to
 * the memory file's embedder, or re-embed the memories still on another
 * model. It shows the plan first and asks; `--yes` answers for CI, and
 * without a terminal to ask on it exits 1 with nothing changed.
 *
 * @returns The exit code: 1 when memories remain on another model.
 */
export async function reembedTarget(
	target: CliTarget,
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	if (target.kind === "database-url") {
		throw new CliError(
			"mnemocyte reembed needs a memory file: it embeds with the memory file's embedder. Point the memory file at the new embedding model and pass --config <path> if it is not found.",
			EXIT_USAGE,
		);
	}
	io.write(`Using ${target.label}\n`);
	if (target.kind === "direct") {
		io.write(describeDirectConnection(target));
		await assertSameInstallation(target);
	}
	if (target.store.reembedding === undefined) {
		io.write(
			target.store.custom === undefined
				? `This client uses the ${target.store.backend} backend, which keeps no installation to switch; only Postgres and libSQL can.\n`
				: `This client uses the custom store "${target.store.custom.name}", which Mnemocyte cannot switch to another embedding model.\n`,
		);
		return 0;
	}
	if (args.cancel === true) {
		return cancel(target, args, io);
	}
	const options = {
		batchSize: DEFAULT_REEMBED_BATCH_SIZE,
		swap: args.stopBeforeSwap !== true,
	};
	const plan = await runReembed(target.store, target.embedder, {
		...options,
		dryRun: true,
	});
	const repair = isRepair(plan);
	if (repair && plan.remaining === 0) {
		io.write(
			`Every memory is on ${size(plan.to.model, plan.to.dimensions)}.\n`,
		);
		return 0;
	}
	const warning = repair ? "" : ` ${SWITCH_WARNING}`;
	if (args.dryRun) {
		io.write(`Dry run, nothing changed. ${describePlan(plan)}${warning}\n`);
		return 0;
	}
	if (!args.yes) {
		const answer = await io.confirm(
			`${describePlan(plan)}${warning} Continue? [y/N] `,
		);
		if (answer !== true) {
			io.error(
				answer === undefined
					? "Nothing changed: there is no terminal to ask on. Pass --yes to re-embed.\n"
					: "Nothing changed.\n",
			);
			return 1;
		}
	}
	const result = await runReembed(target.store, target.embedder, {
		...options,
		dryRun: false,
		onProgress: progressWriter(io, target.store.backend),
	});
	io.write(describeResult(result));
	if (
		result.status === "done" &&
		result.from.dimensions !== result.to.dimensions &&
		target.store.backend === "postgres" &&
		(await target.store.inspectInstallation())?.migrations.state === "untracked"
	) {
		io.write(untrackedNote(result.from.dimensions));
	}
	if (
		target.kind === "direct" &&
		!(await confirmSameInstallation(target, io, "Re-embedded"))
	) {
		return 1;
	}
	return result.status === "partial" ? 1 : 0;
}

/** `mnemocyte reembed`: resolve the target, run, close what was opened. */
export async function reembedCommand(
	args: CliArgs,
	io: CliIo,
): Promise<number> {
	const target = await resolveTarget(args, io, { direct: true });
	try {
		return await reembedTarget(target, args, io);
	} finally {
		await target.close();
	}
}
