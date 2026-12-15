import js from "@eslint/js";
import globals from "globals";

const sharedRules = {
  curly: "error",
  eqeqeq: ["error", "always"],
  "no-var": "error",
  "prefer-const": "error",
  "no-unused-vars": ["error", { argsIgnorePattern: "^_", caughtErrors: "none" }],
  "no-implicit-coercion": "error",
  "object-shorthand": "error"
};

export default [
  { ignores: ["**/node_modules/**"] },
  js.configs.recommended,
  {
    files: ["backend/**/*.js", "scripts/**/*.mjs", "test/**/*.mjs", "eslint.config.js"],
    languageOptions: { ecmaVersion: 2025, sourceType: "module", globals: { ...globals.node } },
    rules: sharedRules
  },
  {
    // Extension pages and the service worker run in the browser, never in Node.
    files: ["extension/**/*.js"],
    languageOptions: {
      ecmaVersion: 2025,
      sourceType: "module",
      globals: { ...globals.browser, ...globals.webextensions }
    },
    rules: sharedRules
  },
  {
    // Callbacks passed to page.evaluate() execute inside extension pages.
    files: ["test/browser/**/*.mjs"],
    languageOptions: { globals: { ...globals.webextensions } }
  }
];
