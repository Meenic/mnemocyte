import { describeExtractionSupersede } from "../fixtures/extraction-supersede.js";
import { openLibsql } from "./libsql.js";
import { openPGlite } from "./pglite.js";

describeExtractionSupersede("PGlite", async () => {
	const db = await openPGlite({ pgvector: true });
	return { store: db, close: () => db.close() };
});

describeExtractionSupersede("libSQL", async () => {
	const db = await openLibsql();
	return { store: db.client, close: () => db.close() };
});
