import { MnemocyteError } from "../errors.js";

/** Driver messages are one line; this only guards against a runaway one. */
const MAX_DRIVER_DETAIL_LENGTH = 200;

/**
 * The driver's own message, such as `relation "…" does not exist`, on one
 * line and cut at 200 characters.
 */
export function driverDetail(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("message" in error)) {
		return undefined;
	}
	const { message } = error;
	if (typeof message !== "string") {
		return undefined;
	}
	const detail = message.trim().replace(/\s+/g, " ");
	if (detail === "") {
		return undefined;
	}
	return detail.length > MAX_DRIVER_DETAIL_LENGTH
		? `${detail.slice(0, MAX_DRIVER_DETAIL_LENGTH)}…`
		: detail;
}

/** The survivor is missing, out of scope or superseded. */
export function survivorChangedError(): MnemocyteError {
	return new MnemocyteError({
		message: "Consolidation survivor changed before mutation.",
		code: "CONFLICT",
		reason: "CONSOLIDATION_CHANGED",
	});
}

/**
 * Throws `"CONSOLIDATION_CHANGED"` when the consolidation write found the
 * survivor gone or a superseded memory taken by another survivor.
 */
export function throwIfConsolidationChanged(result: {
	survivorActive: boolean;
	hasConflict: boolean;
}): void {
	if (!result.survivorActive) {
		throw survivorChangedError();
	}
	if (result.hasConflict) {
		throw new MnemocyteError({
			message: "Superseded memory already belongs to a different survivor.",
			code: "CONFLICT",
			reason: "CONSOLIDATION_CHANGED",
		});
	}
}
