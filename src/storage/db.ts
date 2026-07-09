import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import type { RunResult } from "better-sqlite3";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";

/**
 * SQLite connection + Drizzle wrapper (docs/design/data-model.md §5–§6).
 *
 * A single database file lives under the data directory. Foreign keys are
 * enforced and WAL journal mode lets API request handlers read while the
 * worker writes without blocking.
 */

export const DB_FILENAME = "agent-runner.db";

/**
 * Drizzle database handle. Typed as the base class (not the concrete
 * `BetterSQLite3Database`, which additionally requires `$client`) so a
 * transaction object — passed to repositories inside `db.transaction(...)` —
 * is assignable to the same `Db` type as the top-level instance.
 */
export type Db = BaseSQLiteDatabase<"sync", RunResult, typeof schema>;

export interface Handle {
  readonly db: Db;
  /** Underlying better-sqlite3 handle, for migrations and shutdown. */
  readonly sqlite: Database.Database;
  close(): void;
}

/** Resolve the SQLite file path for a given data directory. */
export function databasePath(dataDir: string): string {
  return join(dataDir, DB_FILENAME);
}

/**
 * Open the database at `<dataDir>/agent-runner.db`, creating the directory if
 * needed, and apply the required PRAGMAs. Pass `:memory:` as `dataDir` for an
 * ephemeral in-memory database (tests).
 */
export function createDatabase(dataDir: string): Handle {
  const inMemory = dataDir === ":memory:";
  const file = inMemory ? ":memory:" : databasePath(dataDir);

  if (!inMemory) {
    mkdirSync(dirname(file), { recursive: true });
  }

  const sqlite = new Database(file);
  // Order matters: enable FK enforcement, then switch journal mode.
  sqlite.pragma("foreign_keys = ON");
  if (!inMemory) {
    sqlite.pragma("journal_mode = WAL");
  }

  const db = drizzle(sqlite, { schema });

  return {
    db,
    sqlite,
    close() {
      sqlite.close();
    },
  };
}
