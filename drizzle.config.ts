import { defineConfig } from "drizzle-kit";

/**
 * drizzle-kit configuration (docs/design/data-model.md §5).
 *
 * `pnpm db:generate` reads the schema and emits SQL migrations into `drizzle/`,
 * which are checked into the repository and applied on startup by
 * `src/storage/migrate.ts`.
 */
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/storage/schema.ts",
  out: "./drizzle",
});
