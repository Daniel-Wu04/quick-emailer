// Tells the test code which module is the Worker, so `exports.default` is typed, and that the test environment also
// carries the database migrations (set in vitest.config.ts, applied by test/apply-migrations.ts).
declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("../src/worker/index");
  }
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}
