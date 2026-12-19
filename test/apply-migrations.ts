// Test setup, run before each test file: creates the Worker's database tables from d1/migrations in the test database.
// Migrations already applied are skipped, so running it again is harmless.
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
