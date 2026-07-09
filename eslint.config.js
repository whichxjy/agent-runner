import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "data/**", "src/agent-stub/**"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        project: "./tsconfig.eslint.json",
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Safety-relevant: an unawaited promise in the execution pipeline would
      // desync the state machine. Treat floating promises as errors.
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      // Adapter/service boundaries must have explicit types.
      "@typescript-eslint/no-explicit-any": "error",
      // Allow intentionally-unused args prefixed with underscore.
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  // Tests: relax a few rules that are noisy and low-value in test code.
  {
    files: ["test/**/*.ts", "**/*.test.ts"],
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
  // Config files run under Node with loose typing needs.
  {
    files: ["*.config.{js,ts}"],
    languageOptions: {
      parserOptions: { projectService: false },
    },
    extends: [tseslint.configs.disableTypeChecked],
  },
  // Keep Prettier last so it disables any conflicting stylistic rules.
  prettier,
);
