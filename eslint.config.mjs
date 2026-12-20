// ESLint flat config — enforces module-boundary and security rules from
// docs/architecture/core/module-boundaries.md as CI-checkable gates.
//
// Tooling split: Biome handles formatting (formatter-only); ESLint +
// dependency-cruiser enforce code standards, module security boundaries,
// and i18n rules.
//
// Strategy: security red-lines are `error` (zero current hits, pure
// regression guard). Structural-boundary rules start as `warn` so the
// existing backlog does not block CI today; they get promoted to `error`
// per-area as cleanup lands.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import i18next from 'eslint-plugin-i18next';
import reactHooks from 'eslint-plugin-react-hooks';

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));

/** Load non-comment, non-negated entries from `.git/info/exclude` (standard & worktree). */
export function readGitInfoExcludeIgnores(repoRoot = REPO_ROOT) {
  const dotGit = resolve(repoRoot, '.git');
  if (!existsSync(dotGit)) return [];
  let gitDir = dotGit;
  if (statSync(dotGit).isFile()) {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!m) return [];
    const target = m[1].trim();
    gitDir = isAbsolute(target) ? target : resolve(repoRoot, target);
  }
  const commonDirFile = resolve(gitDir, 'commondir');
  const baseDir = existsSync(commonDirFile)
    ? resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim())
    : gitDir;
  const excludeFile = resolve(baseDir, 'info', 'exclude');
  if (!existsSync(excludeFile)) return [];
  return readFileSync(excludeFile, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('!'))
    .flatMap((line) => {
      const clean = line.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      return clean ? [clean, `${clean}/**`] : [];
    });
}

const NO_BRIDGE_IN_FEATURES = {
  selector: "MemberExpression[object.name='window'][property.name='closureDesktop']",
  message:
    '禁止在 features/store 直接访问 window.closureDesktop，请通过 shared/api/*.ts 收口（boundary rule）。',
};

const NO_RAW_HTTP = {
  selector:
    "CallExpression[callee.name='fetch'] > Literal.arguments:first-child[value=/^https?:\\/\\//]",
  message: '禁止 renderer 直连 HTTP，请走 preload IPC + shared/api（boundary rule）。',
};

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/out/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/*.d.ts',
      '**/.turbo/**',
      '**/.wrangler/**',
      // 非产品码目录：构建缓存 / 打包产物 / 本地临时数据 / 运维脚本
      ...readGitInfoExcludeIgnores(),
      'release/**',
      'tmp-profiles/**',
      '**/.backup-*/**',
      'scripts/**',
      // vendored upstream 源码副本（patch ledger 管理，不逐行整改）：
      // llmlint（agent lint 规则上游）/ search-boost（SearchBoost 0.2.4 pin）。
      'apps/desktop/agent/src/lint/vendor/**',
      'apps/desktop/client/shell/main/research/vendor/**',
      '**/*.config.{js,mjs,cjs,ts}',
      '**/vite.config.*',
      '**/electron.vite.config.*',
      '**/vitest.config.*',
    ],
  },

  // Base JS/TS rules (NOT type-checked — keeps the first rollout fast and
  // avoids flooding the backlog with type-aware findings).
  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Baseline rollout: this pass enforces module-BOUNDARY + security rules
      // as errors. General code-quality rules from the recommended presets are
      // demoted to `warn` so the existing backlog does not block CI. Tighten
      // these to `error` in a later code-quality pass.
      '@typescript-eslint/no-unused-expressions': 'warn',
      '@typescript-eslint/no-require-imports': 'warn',
      '@typescript-eslint/no-empty-object-type': 'warn',
      '@typescript-eslint/no-unsafe-function-type': 'warn',
      'no-control-regex': 'warn',
      'no-useless-escape': 'warn',
      'no-empty': 'warn',
      // 2026-10-20 依赖现代化（eslint 10 + typescript-eslint 8.72）：本轮 preset 升级把
      // no-useless-assignment / no-unassigned-vars（ESLint 10 recommended 新晋）与
      // preserve-caught-error（typescript-eslint 8.3x recommended 新晋）带进 error 位，
      // 在既有存量代码上新增 ~90 处红。按本文件既有策略（general code-quality rules
      // demote to warn、后续 code-quality pass 再收紧）降为 warn——安全/边界红线不动。
      // 存量站点见 lint 输出；后续收紧批次须逐点修（cause 链/dead store），不静默。
      'no-useless-assignment': 'warn',
      'no-unassigned-vars': 'warn',
      'preserve-caught-error': 'warn',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },

  // ── Security red-line: agent library must never call providers directly ──
  {
    files: ['apps/desktop/agent/src/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'openai', message: 'agent 不得直连 provider（DI only）。' },
            { name: 'axios', message: 'agent 不得直连 provider（DI only）。' },
            { name: 'node-fetch', message: 'agent 不得直连 provider（DI only）。' },
          ],
          patterns: [{ group: ['@ai-sdk/*'], message: 'agent 不得直连 provider（DI only）。' }],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'fetch', message: 'agent 不得直连第三方模型，LLM 能力只能经 DI。' },
      ],
    },
  },

  // ── Structural boundary: renderer features/store must go through shared/api ──
  {
    files: [
      'apps/desktop/client/ui/src/features/**/*.{ts,tsx}',
      'apps/desktop/client/ui/src/shared/store/**/*.{ts,tsx}',
    ],
    rules: {
      'no-restricted-syntax': ['warn', NO_BRIDGE_IN_FEATURES, NO_RAW_HTTP],
    },
  },

  // ── i18n: flag hardcoded display strings in renderer JSX (warn-only) ──
  {
    files: [
      'apps/desktop/client/ui/src/features/**/*.tsx',
      'apps/desktop/client/ui/src/pages/**/*.tsx',
    ],
    plugins: { i18next },
    rules: {
      'i18next/no-literal-string': [
        'warn',
        {
          mode: 'jsx-text-only',
          'should-validate-template': false,
          words: {
            exclude: [
              // Material Symbols icon names used across the app
              'account_tree',
              'add',
              'add_circle',
              'add_photo_alternate',
              'arrow_back',
              'arrow_forward',
              'assistant',
              'attach_file',
              'auto_awesome',
              'auto_fix_high',
              'backspace',
              'broken_image',
              'cancel',
              'check',
              'check_circle',
              'chevron_left',
              'chevron_right',
              'close',
              'cloud_done',
              'code',
              'commit',
              'content_copy',
              'content_paste',
              'dark_mode',
              'delete',
              'delete_sweep',
              'description',
              'done',
              'download',
              'drag_indicator',
              'edit',
              'edit_document',
              'edit_note',
              'error',
              'expand_less',
              'expand_more',
              'extension',
              'folder',
              'folder_open',
              'fork_right',
              'format_quote',
              'help',
              'history',
              'home',
              'hourglass_top',
              'hub',
              'image',
              'info',
              'ink_pen',
              'insert_drive_file',
              'keyboard_arrow_down',
              'keyboard_arrow_up',
              'light_mode',
              'link',
              'list',
              'location_on',
              'map',
              'markdown',
              'menu',
              'mic',
              'more_horiz',
              'more_vert',
              'movie',
              'movie_edit',
              'navigate_before',
              'navigate_next',
              'open_in_new',
              'palette',
              'perm_media',
              'photo_camera',
              'photo_library',
              'play_arrow',
              'play_circle',
              'progress_activity',
              'psychology',
              'push_pin',
              'refresh',
              'restart_alt',
              'save',
              'schedule',
              'search',
              'send',
              'settings',
              'skip_next',
              'skip_previous',
              'smart_toy',
              'sort_by_alpha',
              'spin',
              'stop',
              'sync',
              'text_fields',
              'tune',
              'undo',
              'upload',
              'videocam',
              'view_sidebar',
              'visibility',
              'visibility_off',
              'warning',
            ],
          },
        },
      ],
    },
  },

  // Test files: relax noise.
  {
    files: ['**/*.{test,spec}.{ts,tsx}', '**/test/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': 'off',
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
);
