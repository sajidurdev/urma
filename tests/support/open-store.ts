import { SqliteStore } from "../../src/store/sqlite-store.js";

// Wait for a shared start time so several processes create the schema together
const [databasePath, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) { /* spin */ }
(await SqliteStore.open(databasePath as string)).close();
