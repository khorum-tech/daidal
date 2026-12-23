import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * The Worker's tests again, in Node on the SQLite driver (server/sqlite-d1.ts) instead of D1 in the Workers runtime:
 * the self-hosted image runs the same code on that driver, so it has to pass the same tests.
 */
export default defineConfig({
  resolve: { alias: { "cloudflare:test": fileURLToPath(String(new URL("./server/test/cloudflare-test.ts", import.meta.url))) } },
  test: {
    include: ["worker/test/**/*.test.ts", "server/test/**/*.test.ts"],
    setupFiles: ["./worker/test/apply-migrations.ts"],
    environment: "node",
  },
});
