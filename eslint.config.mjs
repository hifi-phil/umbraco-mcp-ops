// ESLint for the TypeScript (graph/, worker/, e2e/): typescript-eslint's strict rules.
// Phase 3 of docs/agent-orchestration/20-review-pipeline.md. Errors fail CI; warnings are
// reported only.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/**", "**/dist/**", "**/.wrangler/**", "plugins/**", "scripts/**", "**/*.mjs", "**/*.js"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          // `_name` is deliberately unused (a dropped field, a mock's argument). LABELS is
          // imported for {@link LABELS.X} doc links, which this rule can't see (labels.ts).
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^(_|LABELS$)",
          caughtErrorsIgnorePattern: "^_",
          ignoreRestSiblings: true,
        },
      ],
      // 32 in source, each a judgement about production behaviour: reported, not blocking.
      "@typescript-eslint/no-non-null-assertion": "warn",
    },
  },
  {
    // In tests a non-null assertion is the usual way to say "this is there".
    files: ["**/test/**", "**/*.test.ts", "e2e/**"],
    rules: { "@typescript-eslint/no-non-null-assertion": "off" },
  },
);
