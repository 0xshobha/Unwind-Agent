import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";


export default tseslint.config(
  {
    ignores: [
      "node_modules/", "dist/", "vercel-api/", "data/", ".vercel/",
      "apps/web/.next/", "apps/web/out/", "apps/web/next-env.d.ts", "apps/web/node_modules/",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" }],
    },
  },
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    files: ["app.cjs"],
    languageOptions: { sourceType: "commonjs" },
  },
);
