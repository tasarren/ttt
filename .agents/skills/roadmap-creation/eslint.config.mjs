// Same rule set as the TTT workspace, without its workspace-only import restrictions.
import js from "@eslint/js"
import stylistic from "@stylistic/eslint-plugin"
import { defineConfig } from "eslint/config"
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript"
import importX from "eslint-plugin-import-x"
import unusedImports from "eslint-plugin-unused-imports"
import globals from "globals"
import tseslint from "typescript-eslint"

const tsFiles = ["**/*.ts"]

const sharedRules = {
  "@stylistic/array-bracket-spacing": ["error", "never"],
  "@stylistic/comma-dangle": ["error", "always-multiline"],
  "@stylistic/eol-last": ["error", "always"],
  "@stylistic/indent": ["error", 2],
  "@stylistic/key-spacing": "error",
  "@stylistic/keyword-spacing": "error",
  "@stylistic/no-extra-semi": "error",
  "@stylistic/no-trailing-spaces": "error",
  "@stylistic/object-curly-spacing": ["error", "always"],
  "@stylistic/quotes": ["error", "double"],
  "@stylistic/semi": ["error", "never"],
  "@stylistic/space-before-blocks": "error",
  "@stylistic/space-before-function-paren": ["error", "never"],
  "@stylistic/space-infix-ops": "error",
  "import-x/first": "error",
  "import-x/newline-after-import": "error",
  "import-x/no-duplicates": "error",
  "import-x/no-self-import": "error",
  "import-x/no-useless-path-segments": "error",
  "no-console": "error",
  "no-unused-vars": "off",
  "unused-imports/no-unused-imports": "error",
}

const typeScriptRules = {
  "@typescript-eslint/no-non-null-assertion": "off",
  "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
  "@typescript-eslint/no-unused-vars": ["error", {
    argsIgnorePattern: "^_",
    caughtErrorsIgnorePattern: "^_",
    varsIgnorePattern: "^_",
  }],
}

const plugins = {
  "@stylistic": stylistic,
  "import-x": importX,
  "unused-imports": unusedImports,
}

export default defineConfig(
  { ignores: ["**/node_modules/**", "**/.site/**", "tests/fixtures/**"] },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked.map((config) => ({ ...config, files: tsFiles })),
  {
    files: tsFiles,
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    settings: {
      "import-x/resolver-next": [createTypeScriptImportResolver({ project: "./tsconfig.json" })],
    },
    plugins,
    rules: { ...sharedRules, ...typeScriptRules },
  },
  {
    files: ["**/*.mjs", "viewer/**/*.js"],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    plugins,
    rules: sharedRules,
  },
  {
    // node:test's test() returns a promise by design; awaiting it would serialize the suite.
    files: ["tests/**/*.ts"],
    rules: { "@typescript-eslint/no-floating-promises": "off" },
  },
)
