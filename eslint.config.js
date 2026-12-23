// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expoConfig,
  {
    // supabase/ is Deno code (Edge Functions and their tests, checked with `deno check` / `deno test`);
    // tsconfig.json excludes it for the same reason.
    ignores: ["dist/*", "supabase/**"],
  }
]);
