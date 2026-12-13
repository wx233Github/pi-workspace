// @ts-check
/**
 * 仓库级 ESLint flat config。
 *
 * 只做静态规则检查：类型正确性由各包 `tsc -p tsconfig.json`（typecheck 脚本）负责，
 * 这里不开启需要类型信息的规则，避免两套 checker 重复工作。
 */
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/** 有意匹配控制字符（\x00-\x1f）做输入净化的文件。 */
const CONTROL_CHAR_SANITIZERS = [
  'apps/server/src/project-http.ts',
  'apps/server/src/text-execution-coordinator.ts',
  'apps/web/src/replay-cursor.ts',
  'apps/web/src/session-connection.ts',
  'packages/shared/src/index.ts',
];

export default defineConfig(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      'coverage/**',
      'test-results/**',
      'playwright-report/**',
      'data/**',
    ],
  },
  {
    // 仓库内 JS 文件（测试、e2e、配置文件）全部跑在 Node 上。
    files: ['**/*.{js,mjs,cjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      // 只放行明确的占位写法：`_` 变量与 `_` 前缀参数（如 mock fetch 的未用参数）。
      'no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_$', ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_$', ignoreRestSiblings: true },
      ],
    },
  },
  {
    // e2e 的 page.evaluate 回调在浏览器上下文里执行，需要浏览器全局。
    files: ['e2e/**/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    // 只开经典 hooks 规则；插件 v7 的 recommended 含 React Compiler 规则，属于额外风格约束。
    files: ['apps/web/src/**/*.tsx'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: CONTROL_CHAR_SANITIZERS,
    rules: { 'no-control-regex': 'off' },
  },
);
