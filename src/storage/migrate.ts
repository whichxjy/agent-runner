import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { migrate as drizzleMigrate } from "drizzle-orm/better-sqlite3/migrator";
import { createDatabase } from "./db.js";
import type { Db } from "./db.js";

/**
 * Migration runner (docs/design/data-model.md §5). Migrations are generated
 * into `drizzle/` by `pnpm db:generate` and applied here — both on startup
 * (before the server listens) and via `pnpm db:migrate`.
 */

/** Absolute path to the checked-in migrations folder. */
export function migrationsFolder(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/storage/ -> repo root -> drizzle/
  return resolve(here, "../../drizzle");
}

/** Apply all pending migrations to an already-open database. */
export function applyMigrations(db: Db): void {
  drizzleMigrate(db, { migrationsFolder: migrationsFolder() });
}

/** CLI entrypoint: open the database at DATA_DIR and apply migrations. */
function main(): void {
  const dataDir = process.env.DATA_DIR ?? "./data";
  const handle = createDatabase(dataDir);
  try {
    applyMigrations(handle.db);
    console.log(`Migrations applied to ${dataDir}`);
  } finally {
    handle.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
