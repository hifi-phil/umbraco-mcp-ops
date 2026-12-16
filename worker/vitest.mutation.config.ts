// The unit and db projects as one config, for mutation testing (stryker.config.mjs): Stryker's
// vitest runner takes one config, and the workspace's evals project makes paid API calls.
import { defineConfig } from "vitest/config";

export default defineConfig({
  esbuild: { jsx: "automatic", jsxImportSource: "hono/jsx" },
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/evals/**"],
  },
});
