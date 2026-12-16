import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["node_modules", "dist", "evals/reports"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      "no-control-regex": "off", // the sanitizers strip control characters on purpose
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  // Test doubles cast loosely on purpose.
  { files: ["test/**"], rules: { "@typescript-eslint/no-explicit-any": "off" } },
);
