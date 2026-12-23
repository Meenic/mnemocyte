import { existsSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { describe } from "vitest";
import { describeExtractionSupersede } from "../fixtures/extraction-supersede.js";

const envPath = resolve(".env");
if (!process.env.DATABASE_URL && existsSync(envPath)) {
	process.loadEnvFile(envPath);
}

const databaseUrl = process.env.DATABASE_URL;

describe.skipIf(!databaseUrl)("extraction on Postgres", () => {
	describeExtractionSupersede("postgres.js", async () => {
		const sql = postgres(databaseUrl ?? "", { max: 2, onnotice() {} });
		const clear = async () => {
			await sql`DELETE FROM mnemocyte_memories WHERE namespace = 'extraction-supersede'`;
			await sql`DELETE FROM mnemocyte_events WHERE namespace = 'extraction-supersede'`;
		};
		return {
			store: sql,
			async close() {
				await clear();
				await sql.end({ timeout: 5 });
			},
		};
	});
});
