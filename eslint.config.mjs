import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "@electron-toolkit/eslint-config-ts";
import eslintConfigPrettier from "eslint-config-prettier";
import eslintPluginVue from "eslint-plugin-vue";
import vueParser from "vue-eslint-parser";
import autoImports from "./auto-eslint.mjs";

export default defineConfig(
  globalIgnores([
    "**/node_modules/",
    "**/dist/",
    "dist-mobile/",
    "src-tauri/vendor/",
    "**/out/",
    "**/target/",
    "**/build/",
    "**/resources/",
    "**/public/",
    "**/.git/",
    "**/.vitepress/",
    "native/*/index.d.ts",
    "src-tauri/plugins/native-audio/ios/Sources/Resources/siri-background.js",
    "src-tauri/ios-recognition/afp-runtime.js",
    ".github/scripts/",
  ]),
  tseslint.configs.recommended,
  { languageOptions: { globals: autoImports.globals } },
  eslintPluginVue.configs["flat/recommended"],
  {
    files: [
      "scripts/ios-siri-tests/*.mjs",
      "src-tauri/plugins/native-audio/ios/Sources/Resources/siri-bootstrap.js",
    ],
    rules: { "@typescript-eslint/explicit-function-return-type": "off" },
  },
  {
    files: ["src-tauri/plugins/native-audio/ios/Sources/Resources/siri-bootstrap.js"],
    languageOptions: {
      globals: {
        __siriStorage: "readonly",
        __siriRandom: "readonly",
        __siriTimer: "readonly",
        __siriClearTimer: "readonly",
        __siriURL: "readonly",
        __siriHttp: "readonly",
        __siriUTF8: "readonly",
        __siriBytes: "readonly",
      },
    },
  },
  {
    files: ["**/*.vue"],
    languageOptions: {
      parser: vueParser,
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
        extraFileExtensions: [".vue"],
        parser: tseslint.parser,
      },
    },
  },
  {
    files: ["**/*.{ts,mts,tsx,vue}"],
    rules: {
      "vue/require-default-prop": "off",
      "vue/multi-word-component-names": "off",
      "@typescript-eslint/explicit-function-return-type": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "off",
      "no-empty": ["error", { allowEmptyCatch: true }],
      "no-undef": "off",
      "vue/block-lang": [
        "error",
        {
          script: {
            lang: "ts",
          },
        },
      ],
    },
  },
  {
    // 测试文件内联多个桩组件
    files: ["**/*.spec.ts"],
    rules: {
      "vue/one-component-per-file": "off",
    },
  },
  {
    files: ["**/*.cjs"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
      // CommonJS 脚本无法标注返回类型，由 JSDoc 说明
      "@typescript-eslint/explicit-function-return-type": "off",
    },
  },
  eslintConfigPrettier,
);
