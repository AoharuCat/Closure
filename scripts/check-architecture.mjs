#!/usr/bin/env node
/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge's TypeScript Compiler AST architecture guard & self-test paradigm
 * for Closure 0.5.0+ architectural boundary enforcement and exact-fingerprint debt ratcheting.
 *
 * Enforced Closure architectural boundary rules (production TS/TSX source):
 *   1. `no-bare-sqlite-database`            — Bare `new Database(...)` outside `openManagedSqliteDatabase` single source
 *   2. `no-bare-ipc-handle`                 — Bare `ipcMain.{handle,on,once}(...)` outside `registerGuardedIpc`/`registerGuardedIpcOn` single source
 *   3. `no-bare-renderer-localstorage`      — Bare `localStorage` in renderer outside `storage.ts` single source
 *   4. `no-cross-package-relative-escape`   — Relative imports (`../...`) crossing `packages/*` or `apps/*` boundaries
 *   5. `no-renderer-forbidden-import`       — Renderer importing `electron`, `node:*`, `better-sqlite3`, `@earendil-works/pi-*`
 *   6. `no-god-file-over-800-lines`         — Production source files exceeding 800 lines (with per-file maxLines ratchet)
 *   7. `no-db-layer-inversion`              — `shell/main/db/**` importing `shell/main/ipc/**` or `shell/main/runtime/**`
 *   8. `no-main-process-import-cycle`       — Static value import cycles (Tarjan SCC > 1) inside `shell/main/**`
 *   9. `no-renderer-server-contract-import` — Renderer importing `@closure/shared-contracts/{agent-tools,server}` or server-only contract subpaths
 *  10. `no-new-file-over-500-lines`         — Production source files 501..800 lines (0 new files > 500L; existing ratcheted with 0 line growth)
 *  11. `no-fluent-namespace-import`         — 0-debt hard error banning `import * as X` from `@fluentui/*`, `lucide-react`, `@heroicons/*`
 *  12. `no-direct-desktop-bridge`           — Direct `window.closureDesktop` access in `ui/src/**` outside `callDesktop.ts`
 *  13. `no-bare-set-interval`               — Bare `setInterval(...)` polling loops unless annotated with `// interval-guard-allow: <reason>`
 *  14. `no-unwrapped-project-parse`         — Direct `projectDocumentSchema.parse(...)` hard-abort parses (use `parseProjectDocumentLenient` / `safeParse`)
 *  15. `no-raw-guarded-ipc-in-new-domain`   — Raw `registerGuardedIpc(...)` in new `shell/main/ipc/**` files or files using `createDomainActionRegistrar`/`defineDomainAction`
 *  16. `no-bare-app-get-version`            — Bare `app.getVersion()` / `electronApp.getVersion()` / `electron.app.getVersion()` in `shell/main/**` outside `appVersion.ts`
 *  17. `no-new-sync-fs-in-main`             — Ratcheted `fs.*Sync(...)` calls in `shell/main/**` (allow `// sync-fs-allow: <reason>` for boot/init)
 *  18. `no-new-non-core-appstore-slice`     — Freezes `ui/src/shared/store/appStore.ts` to the current 43-slice allowlist (only shrinking allowed)
 *  19. `no-new-eager-import-in-main-index`  — Ratchets static top-level runtime imports in `shell/main/index.ts` (forces lazy domain registration)
 *  20. `no-unwired-orphan-module`           — Static import-graph check flagging `shell/main/**` non-entry/non-index/non-test `.ts` modules with 0 production business importers (barrel `index.ts` `export *` and `dispose*`-only hooks excluded)
 *  21. `no-raw-os-shell-command`            — 0-debt hard error banning direct OS shell/CLI invocations outside `platform/adapter/**`, `shared-contracts/src/platform/posixProcess.ts`, and `scripts/**`
 *  22. `no-electron-in-headless-packages`   — 0-debt hard error banning `electron` imports and `BrowserWindow` references across L1–L5 headless packages (`packages/{shell-core,storage-engine,pi-runtime-host,media-research,creative-domains}/src/**`)
 *
 * Usage:
 *   node scripts/check-architecture.mjs                    # Verify against baseline (exit 1 on any regression)
 *   node scripts/check-architecture.mjs --strict-ratchet   # Also exit 1 if resolved debt isn't pruned from baseline
 *   node scripts/check-architecture.mjs --update-baseline  # Shrink baseline by pruning resolved debt / lowering maxLines
 *   node scripts/check-architecture.mjs --capture-baseline # Capture fresh baseline (reviewed initial/reset snapshot)
 *   node scripts/check-architecture.mjs --self-test        # Run built-in AST + ratchet self-tests
 *   node scripts/check-architecture.mjs --json             # Emit machine-readable JSON summary
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
export const DEFAULT_BASELINE_REL = 'scripts/quality/architecture-baseline.json';
export const BASELINE_SCHEMA = 'closure.architecture-baseline.v1';
export const GOD_FILE_MAX_LINES = 800;
export const NEW_FILE_MAX_LINES = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 5_000;

const SCAN_ROOTS = ['packages', 'apps'];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'release',
  'portable',
  'coverage',
  '.git',
  '.turbo',
  '.vite',
  '.wrangler',
  '.trellis',
  'tmp-profiles',
  'NovelAIPromptStudio',
  'vendor',
  'fixtures',
  '__fixtures__',
  'e2e',
]);

const WORKSPACE_PACKAGE_ROOTS = [
  'packages/shared-contracts',
  'packages/native-core',
  'packages/model-protocols',
  'packages/story-sync',
  'packages/novelai-core',
  'packages/shell-core',
  'packages/storage-engine',
  'packages/pi-runtime-host',
  'packages/media-research',
  'packages/creative-domains',
  'apps/desktop/client/shell',
  'apps/desktop/client/ui',
  'apps/desktop/agent',
  'apps/desktop/e2e',
  'apps/diagnostics-worker',
];

const HEADLESS_PACKAGE_LAYERS = new Map([
  ['packages/shell-core', 1],
  ['packages/storage-engine', 2],
  ['packages/pi-runtime-host', 3],
  ['packages/media-research', 4],
  ['packages/creative-domains', 5],
]);

const WORKSPACE_LAYER_BY_PKG_NAME = new Map([
  ['@closure/shell-core', 1],
  ['@closure/storage-engine', 2],
  ['@closure/pi-runtime-host', 3],
  ['@closure/media-research', 4],
  ['@closure/creative-domains', 5],
  ['@closure/desktop-shell', 6],
]);

function headlessLayerOf(normFile) {
  for (const [prefix, layer] of HEADLESS_PACKAGE_LAYERS.entries()) {
    if (normFile.startsWith(`${prefix}/src/`)) return layer;
  }
  return 0;
}

function targetLayerOfSpecifier(specText) {
  if (!specText.startsWith('@closure/')) return 0;
  const parts = specText.split('/');
  const pkgName = `${parts[0]}/${parts[1]}`;
  return WORKSPACE_LAYER_BY_PKG_NAME.get(pkgName) ?? 0;
}

const RENDERER_PREFIXES = ['apps/desktop/client/ui/src/', 'apps/desktop/client/shell/renderer/'];

const EXEMPT_SQLITE_FILES = new Set(['packages/storage-engine/src/db/index.ts']);

const EXEMPT_IPC_HANDLE_FILES = new Set(['apps/desktop/client/shell/main/security/guardedIpc.ts']);

const EXEMPT_LOCALSTORAGE_FILES = new Set([
  'apps/desktop/client/ui/src/shared/store/storage.ts',
  'apps/desktop/client/ui/src/shared/utils/storage.ts',
]);

const EXEMPT_RENDERER_BUILD_CLI_FILES = new Set([
  // Build-time CLI script executed by Node/tsx during theme compilation (mirrors .dependency-cruiser.cjs)
  'apps/desktop/client/ui/src/shared/themes/buildThemes.ts',
]);

const EXEMPT_VITE_BUILD_CONFIG_FILES = new Set([
  // Electron-Vite bundler config imports renderer build-time Vite plugins (production code stays 0 escape)
  'apps/desktop/client/shell/electron.vite.config.ts',
]);

const UI_SRC_PREFIX = 'apps/desktop/client/ui/src/';

const EXEMPT_DESKTOP_BRIDGE_FILES = new Set([
  'apps/desktop/client/ui/src/shared/api/callDesktop.ts',
]);

const EXEMPT_APP_VERSION_FILES = new Set(['apps/desktop/client/shell/main/appVersion.ts']);

const FORBIDDEN_ICON_NAMESPACE_PATTERNS = [
  /^@fluentui\//,
  /^lucide-react(?:\/|$)/,
  /^@heroicons\//,
];

const INTERVAL_GUARD_ALLOW_RE = /\/\/\s*interval-guard-allow:\s*\S+/;
const INTERVAL_GUARD_ALLOW_STANDALONE_RE = /^\s*\/\/\s*interval-guard-allow:\s*\S+/;

const SYNC_FS_ALLOW_RE = /\/\/\s*sync-fs-allow:\s*\S+/;
const SYNC_FS_ALLOW_STANDALONE_RE = /^\s*\/\/\s*sync-fs-allow:\s*\S+/;

const EXEMPT_RAW_OS_SHELL_PREFIXES = [
  'apps/desktop/client/shell/main/platform/adapter/',
  'packages/shell-core/src/platform/adapter/',
  'scripts/',
];
const EXEMPT_RAW_OS_SHELL_FILES = new Set([
  'packages/shared-contracts/src/platform/posixProcess.ts',
]);
const RAW_OS_SHELL_CALL_NAMES = new Set([
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'execFileAsync',
  'runExec',
  'join',
]);
const RAW_OS_SHELL_BIN_RE =
  /^(?:cmd\.exe|powershell(?:\.exe)?|pwsh(?:\.exe)?|taskkill(?:\.exe)?|wmic(?:\.exe)?|reg\.exe|rundll32\.exe|osascript|scutil|xattr|xdg-open|gsettings)$/i;
const RAW_OS_SHELL_ABS_BIN_RE =
  /^\/usr\/(?:bin\/(?:security|osascript|xattr|xdg-open|gsettings)|sbin\/scutil|libexec\/path_helper)$/i;
const RAW_OS_SHELL_PREFILTER_RE =
  /cmd\.exe|powershell|pwsh|taskkill|wmic|reg\.exe|rundll32|osascript|scutil|xattr|\/usr\/bin\/security|\/usr\/libexec\/path_helper|xdg-open|gsettings/i;

function isExemptFromRawOsShellRule(normFile) {
  return (
    EXEMPT_RAW_OS_SHELL_FILES.has(normFile) ||
    EXEMPT_RAW_OS_SHELL_PREFIXES.some((prefix) => normFile.startsWith(prefix))
  );
}

function matchForbiddenOsShellExecutable(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return null;
  if (RAW_OS_SHELL_ABS_BIN_RE.test(trimmed)) return trimmed;
  const norm = trimmed.replace(/\\/g, '/');
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (RAW_OS_SHELL_BIN_RE.test(base)) return base;
  return null;
}

const APPSTORE_PATH = 'apps/desktop/client/ui/src/shared/store/appStore.ts';
const MAIN_INDEX_PATH = 'apps/desktop/client/shell/main/index.ts';

export const ALLOWED_APPSTORE_SLICES = new Set([
  'createObservabilitySlice',
  'createProjectSlice',
  'createSettingsSlice',
  'createPanelsSlice',
  'createCreativeFieldsSlice',
  'createFileTabsSlice',
  'createNovelChapterSlice',
  'createOutputSlice',
  'createRecentProjectsSlice',
  'createBackgroundTasksSlice',
  'createUpdateSlice',
  'createCommandPaletteSlice',
  'createAgentSessionSlice',
  'createAgentSkillSlice',
  'createAgentDiffSlice',
  'createAgentSettingsSlice',
  'createAutoSaveSlice',
  'createEditorCommandSlice',
  'createNotificationSlice',
  'createInsightInteractionSlice',
  'createSettingMdPatchSlice',
  'createAuthorProfilePatchSlice',
  'createStyleInputSlice',
  'createHomeNavSlice',
  'createWritingPageSlice',
  'createChapterDerivationSlice',
]);

const SYNC_FS_CALL_RE = /\b[A-Za-z0-9_]+Sync\s*\(/;
const NODE_FS_LITERAL_RE = /['"`](?:node:)?fs['"`]/;
const DISPOSE_ONLY_EXPORT_RE = /^(?:dispose|hasActive)/i;
const DISPOSE_METHOD_NAME_RE = /^dispose/i;

// Real Vite build entrypoints & alias targets declared in apps/desktop/client/shell/electron.vite.config.ts
const MAIN_EXCLUDED_ENTRY_FILES = new Set([
  'apps/desktop/client/shell/main/index.ts',
  'apps/desktop/client/shell/main/bootstrapEntry.ts',
  'packages/pi-runtime-host/src/model/localEmbedding/owner/embeddingUtilityEntry.ts',
  'packages/pi-runtime-host/src/model/localEmbedding/owner/ortNodeEntry.ts',
  'packages/shell-core/src/stubs/nodeSqlite.ts',
]);

// Roots for reachability BFS.
const MAIN_REACHABILITY_ROOTS = [
  'apps/desktop/client/shell/main/bootstrapEntry.ts',
  'apps/desktop/client/shell/main/index.ts',
  'packages/pi-runtime-host/src/model/localEmbedding/owner/embeddingUtilityEntry.ts',
];

const GLOBAL_HOST_NAMES = new Set(['window', 'globalThis', 'self']);

const RELATIVE_SPEC_RE = /['"`](\.\.\/[^'"`\r\n]+)['"`]/g;
const QUOTED_NODE_SPEC_RE = /['"`]node:/;
const QUOTED_ELECTRON_SPEC_RE = /['"`]electron(?:\/|['"`])/;
const QUOTED_BETTER_SQLITE_RE = /['"`]better-sqlite3(?:\/|['"`])/;
const QUOTED_SHARED_CONTRACT_RE = /['"`](@closure\/shared-contracts\/[^'"`\r\n]+)['"`]/g;
const ANY_RELATIVE_SPEC_RE = /['"`]\.\.?(?:\/[^'"`\r\n]*)?['"`]/g;

const FORBIDDEN_RENDERER_PATTERNS = [
  /^electron(?:\/|$)/,
  /^node:/,
  /^better-sqlite3(?:\/|$)/,
  /^@earendil-works\/pi-/,
  /^@closure\/(?:native-core|shell-core|storage-engine|pi-runtime-host|media-research|creative-domains)(?:\/|$)/,
];

const FORBIDDEN_RENDERER_SERVER_CONTRACT_PATTERNS = [
  /^@closure\/shared-contracts\/(?:agent-tools|server)(?:\/|$)/,
  /^@closure\/shared-contracts\/ipc\/channelRegistry(?:\/|$)/,
  /^@closure\/shared-contracts\/contracts\/(?:safe-delete|durableRuntime|toolGateway|piDurablePorts|closure-retrieval|chapter-splitting|chapter-chunking|retrieval-eval|unified-retrieval|pre-write-valve|world-sim-precheck|sdk-nwm-runtime|sdk-nwm-settings|agent-resumability|toolArgumentCoercion|readingDag|deepInquiryBranch|canon-evidence|compile-report|storytime-drift|as-of-invariants|feedback-ledger|ripple-impact|revision-guard|revision-guard-l1|passage-splice|revision-intent|stylometry|world-state|arc-registry|cognition|chapter-chain-artifacts|chapter-ordering|closure-craft-retrieval|closure-craft-card|closure-craft-distill|closure-index|closure-mention|workflow-sync|memory-tags|story-memory|novel-orchestration|agent-contract)(?:\/|$)/,
];

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function sha16(text) {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function isRendererFile(relPath) {
  const norm = toPosix(relPath);
  return RENDERER_PREFIXES.some((prefix) => norm.startsWith(prefix));
}

export function isTestFile(relPath) {
  const norm = toPosix(relPath);
  return (
    /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures|__fixtures__)\//.test(norm) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm)
  );
}

export function workspacePackageOf(relPath) {
  const norm = toPosix(relPath);
  for (const pkg of WORKSPACE_PACKAGE_ROOTS) {
    if (norm === pkg || norm.startsWith(`${pkg}/`)) return pkg;
  }
  return null;
}

function isForbiddenRendererSpecifier(spec) {
  return FORBIDDEN_RENDERER_PATTERNS.some((re) => re.test(spec));
}

function isForbiddenRendererServerContractSpecifier(spec) {
  return FORBIDDEN_RENDERER_SERVER_CONTRACT_PATTERNS.some((re) => re.test(spec));
}

function isForbiddenIconNamespaceSpecifier(spec) {
  return FORBIDDEN_ICON_NAMESPACE_PATTERNS.some((re) => re.test(spec));
}

function countLinesFast(text) {
  if (text.length === 0) return 0;
  let count = 1;
  let idx = -1;
  while ((idx = text.indexOf('\n', idx + 1)) !== -1) {
    count += 1;
  }
  return count;
}

/**
 * Walk production TS/TSX files using `readdirSync({ withFileTypes: true })` (no per-file realpath/stat storm).
 */
export function collectProductionFiles(
  rootDir,
  { timeoutMs = DEFAULT_TIMEOUT_MS, startedAt = Date.now() } = {},
) {
  const files = [];
  let lastHeartbeat = Date.now();

  function walkDir(absDir, relPrefix) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(
        `[check-architecture] Timeout (${timeoutMs}ms) exceeded while scanning directory: ${relPrefix || '.'}`,
      );
    }
    if (Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
      process.stderr.write(
        `[check-architecture] scanning ${relPrefix || '.'} (${files.length} files discovered)...\n`,
      );
      lastHeartbeat = Date.now();
    }
    if (!fs.existsSync(absDir)) return;
    const entries = fs.readdirSync(absDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walkDir(path.join(absDir, ent.name), rel);
      } else if (ent.isFile()) {
        if (!/\.(?:ts|tsx|mts|cts)$/.test(ent.name) || ent.name.endsWith('.d.ts')) continue;
        if (isTestFile(rel)) continue;
        files.push(rel);
      }
    }
  }

  for (const scanRoot of SCAN_ROOTS) {
    walkDir(path.join(rootDir, scanRoot), scanRoot);
  }
  files.sort();
  return files;
}

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  return ts.ScriptKind.TS;
}

function getLineNumber(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function getLineText(text, lineNumber) {
  const lines = text.split(/\r?\n/);
  return (lines[lineNumber - 1] ?? '').trim();
}

function getEnclosingSymbol(node) {
  let cur = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text;
    if (
      ts.isMethodDeclaration(cur) &&
      cur.name &&
      (ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name))
    ) {
      return cur.name.text;
    }
    if (ts.isClassDeclaration(cur) && cur.name) return `class:${cur.name.text}`;
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) {
      if (
        cur.initializer &&
        (ts.isArrowFunction(cur.initializer) || ts.isFunctionExpression(cur.initializer))
      ) {
        return cur.name.text;
      }
    }
    cur = cur.parent;
  }
  return '<top-level>';
}

function getStaticPropertyKey(nameNode) {
  if (!nameNode) return null;
  if (
    ts.isIdentifier(nameNode) ||
    ts.isStringLiteral(nameNode) ||
    ts.isNoSubstitutionTemplateLiteral(nameNode)
  ) {
    return nameNode.text;
  }
  return null;
}

function unwrapExpr(expr) {
  let cur = expr;
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) cur = cur.expression;
    else if (
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.expression;
    } else break;
  }
  return cur;
}

function isInsideTypeNode(node) {
  let cur = node;
  while (cur) {
    if (ts.isTypeNode(cur) || ts.isInterfaceDeclaration(cur) || ts.isTypeAliasDeclaration(cur)) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isDeclarationName(ident) {
  const p = ident.parent;
  if (!p) return false;
  if (
    (ts.isVariableDeclaration(p) ||
      ts.isParameter(p) ||
      ts.isFunctionDeclaration(p) ||
      ts.isClassDeclaration(p) ||
      ts.isMethodDeclaration(p) ||
      ts.isPropertyDeclaration(p) ||
      ts.isPropertySignature(p) ||
      ts.isPropertyAssignment(p) ||
      ts.isBindingElement(p) ||
      ts.isImportSpecifier(p) ||
      ts.isImportClause(p) ||
      ts.isNamespaceImport(p) ||
      ts.isEnumDeclaration(p) ||
      ts.isEnumMember(p)) &&
    p.name === ident
  ) {
    return true;
  }
  if (ts.isPropertyAssignment(p) && p.name === ident) return true;
  if (ts.isLabeledStatement(p) && p.label === ident) return true;
  return false;
}

function collectBoundNamesFromPattern(nameNode, targetSet) {
  if (ts.isIdentifier(nameNode)) {
    targetSet.add(nameNode.text);
  } else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const el of nameNode.elements) {
      if (ts.isBindingElement(el)) collectBoundNamesFromPattern(el.name, targetSet);
    }
  }
}

const SHELL_MAIN_PREFIX = 'apps/desktop/client/shell/main/';
const SHELL_MAIN_DB_PREFIX = 'apps/desktop/client/shell/main/db/';
const SHELL_MAIN_IPC_PREFIX = 'apps/desktop/client/shell/main/ipc/';
const SHELL_MAIN_RUNTIME_PREFIX = 'apps/desktop/client/shell/main/runtime/';

function isRepoRootRawLegalAsset(resolved) {
  return /^(?:LICENSE|NOTICE|LICENSES\/[^?]+\.txt)\?raw$/.test(resolved);
}

function isTypeOnlyImportOrExport(node) {
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    if (
      !clause.name &&
      clause.namedBindings &&
      ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.length > 0 &&
      clause.namedBindings.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
    return false;
  }
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true;
    if (
      node.exportClause &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length > 0 &&
      node.exportClause.elements.every((el) => el.isTypeOnly)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Sound fast pre-check for Rules 4 & 7: verifies whether any quoted `../...` literal
 * in the file actually resolves outside `srcPkg` or from `shell/main/db/` into `ipc/`/`runtime/`.
 */
function hasPotentialRelativeEscapeOrDbInversion(relPath, text, srcPkg) {
  if (!text.includes('../')) return false;
  const checkDb = relPath.startsWith(SHELL_MAIN_DB_PREFIX);
  if (!srcPkg && !checkDb) return false;
  const dir = path.posix.dirname(relPath);
  RELATIVE_SPEC_RE.lastIndex = 0;
  let m;
  while ((m = RELATIVE_SPEC_RE.exec(text)) !== null) {
    const resolved = path.posix.normalize(path.posix.join(dir, m[1]));
    if (srcPkg) {
      const dstPkg = workspacePackageOf(resolved);
      if (dstPkg !== srcPkg && !(dstPkg === null && isRepoRootRawLegalAsset(resolved))) {
        return true;
      }
    }
    if (checkDb) {
      const cleanResolved = resolved.split('?')[0];
      if (
        cleanResolved.startsWith(SHELL_MAIN_IPC_PREFIX) ||
        cleanResolved.startsWith(SHELL_MAIN_RUNTIME_PREFIX)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasForbiddenRendererServerContractLiteral(text) {
  if (!text.includes('@closure/shared-contracts/')) return false;
  QUOTED_SHARED_CONTRACT_RE.lastIndex = 0;
  let m;
  while ((m = QUOTED_SHARED_CONTRACT_RE.exec(text)) !== null) {
    if (isForbiddenRendererServerContractSpecifier(m[1])) return true;
  }
  return false;
}

/**
 * Sound pre-filter: returns true only if the file could possibly trigger AST rules 1-5, 7, 9, 11-16.
 * Never skips a file that might have a violation (100% sound superset).
 */
function needsAstScan(relPath, text) {
  const srcPkg = workspacePackageOf(relPath);
  if (hasPotentialRelativeEscapeOrDbInversion(relPath, text, srcPkg)) return true;

  if (
    !EXEMPT_SQLITE_FILES.has(relPath) &&
    text.includes('new ') &&
    (text.includes('Database') || text.includes('better-sqlite3') || text.includes('node:sqlite'))
  ) {
    return true;
  }
  if (
    !EXEMPT_IPC_HANDLE_FILES.has(relPath) &&
    (text.includes('ipcMain') || QUOTED_ELECTRON_SPEC_RE.test(text))
  ) {
    return true;
  }
  if (isRendererFile(relPath)) {
    if (!EXEMPT_LOCALSTORAGE_FILES.has(relPath) && text.includes('localStorage')) {
      return true;
    }
    if (
      !EXEMPT_RENDERER_BUILD_CLI_FILES.has(relPath) &&
      (QUOTED_ELECTRON_SPEC_RE.test(text) ||
        QUOTED_NODE_SPEC_RE.test(text) ||
        QUOTED_BETTER_SQLITE_RE.test(text) ||
        text.includes('@earendil-works/pi-') ||
        hasForbiddenRendererServerContractLiteral(text))
    ) {
      return true;
    }
  }
  // Rule 11: namespace icon/UI imports
  if (
    text.includes('*') &&
    (text.includes('@fluentui/') || text.includes('lucide-react') || text.includes('@heroicons/'))
  ) {
    return true;
  }
  // Rule 12: direct window.closureDesktop in ui/src/**
  if (
    relPath.startsWith(UI_SRC_PREFIX) &&
    !EXEMPT_DESKTOP_BRIDGE_FILES.has(relPath) &&
    text.includes('closureDesktop')
  ) {
    return true;
  }
  // Rule 13: bare setInterval
  if (text.includes('setInterval')) return true;
  // Rule 14: direct projectDocumentSchema.parse
  if (text.includes('projectDocumentSchema')) return true;
  // Rule 15: raw registerGuardedIpc in shell/main/ipc/**
  if (relPath.startsWith(SHELL_MAIN_IPC_PREFIX) && text.includes('registerGuardedIpc')) return true;
  // Rule 16: bare app.getVersion() in shell/main/** outside appVersion.ts
  if (
    relPath.startsWith(SHELL_MAIN_PREFIX) &&
    !EXEMPT_APP_VERSION_FILES.has(relPath) &&
    !isTestFile(relPath) &&
    text.includes('getVersion')
  ) {
    return true;
  }
  // Rule 17: fs.*Sync calls (including aliased/destructured/bracket calls) in shell/main/**
  if (
    relPath.startsWith(SHELL_MAIN_PREFIX) &&
    !isTestFile(relPath) &&
    (SYNC_FS_CALL_RE.test(text) || NODE_FS_LITERAL_RE.test(text))
  ) {
    return true;
  }
  // Rule 18: appStore.ts slice allowlist
  if (relPath === APPSTORE_PATH) return true;
  // Rule 19: shell/main/index.ts eager top-level imports
  if (relPath === MAIN_INDEX_PATH) return true;
  // Rule 21: raw OS shell commands outside platform/adapter/**
  if (!isExemptFromRawOsShellRule(relPath) && RAW_OS_SHELL_PREFILTER_RE.test(text)) return true;
  // Rule 22: headless package electron / BrowserWindow / upward layer import checks
  const hl = headlessLayerOf(relPath);
  if (
    hl > 0 &&
    !isTestFile(relPath) &&
    (QUOTED_ELECTRON_SPEC_RE.test(text) ||
      text.includes('@closure/') ||
      (hl >= 1 && text.includes('BrowserWindow')))
  ) {
    return true;
  }

  return false;
}

/**
 * Analyze a single TypeScript/TSX source string for all per-file Closure architectural rules (1-7, 9-16).
 * Pure & testable directly on synthetic strings (`--self-test`).
 */
export function analyzeSourceText(relPath, text) {
  const normFile = toPosix(relPath);
  const findings = [];
  const lineCount = countLinesFast(text);

  // Rule 6: God file (> 800 lines) & Rule 10: New file over 500 lines (501..800, no double-counting)
  if (lineCount > GOD_FILE_MAX_LINES) {
    findings.push({
      rule: 'no-god-file-over-800-lines',
      file: normFile,
      symbol: '<file-lines>',
      anchor: `max-lines:${GOD_FILE_MAX_LINES}`,
      sample: `${lineCount} lines (limit ${GOD_FILE_MAX_LINES})`,
      line: lineCount,
      lines: lineCount,
    });
  } else if (lineCount > NEW_FILE_MAX_LINES) {
    findings.push({
      rule: 'no-new-file-over-500-lines',
      file: normFile,
      symbol: '<file-lines>',
      anchor: `max-lines:${NEW_FILE_MAX_LINES}`,
      sample: `${lineCount} lines (limit ${NEW_FILE_MAX_LINES})`,
      line: lineCount,
      lines: lineCount,
    });
  }

  if (!needsAstScan(normFile, text)) {
    return findings;
  }

  const sf = ts.createSourceFile(
    normFile,
    text,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(normFile),
  );
  const renderer = isRendererFile(normFile);
  const srcPkg = workspacePackageOf(normFile);
  const checkDesktopBridge =
    normFile.startsWith(UI_SRC_PREFIX) && !EXEMPT_DESKTOP_BRIDGE_FILES.has(normFile);
  const EXEMPT_RAW_GUARDED_IPC_FILES = new Set([
    'apps/desktop/client/shell/main/security/domainAction.ts',
    'apps/desktop/client/shell/main/security/guardedIpc.ts',
  ]);
  const checkRawGuardedIpc =
    normFile.startsWith(SHELL_MAIN_PREFIX) &&
    !EXEMPT_RAW_GUARDED_IPC_FILES.has(normFile) &&
    !isTestFile(normFile);
  const checkBareAppVersion =
    normFile.startsWith(SHELL_MAIN_PREFIX) &&
    !EXEMPT_APP_VERSION_FILES.has(normFile) &&
    !isTestFile(normFile);
  const checkSyncFs = normFile.startsWith(SHELL_MAIN_PREFIX) && !isTestFile(normFile);
  const checkAppStoreSlices = normFile === APPSTORE_PATH;
  const checkMainEagerImports = normFile === MAIN_INDEX_PATH;
  const checkRawOsShell = !isExemptFromRawOsShellRule(normFile) && !isTestFile(normFile);
  const srcHeadlessLayer = isTestFile(normFile) ? 0 : headlessLayerOf(normFile);

  let cachedLines = null;
  function getLineTextCached(lineNumber) {
    if (cachedLines === null) cachedLines = text.split(/\r?\n/);
    return (cachedLines[lineNumber - 1] ?? '').trim();
  }

  // Track import bindings for accurate alias/namespace detection
  const sqliteCtors = new Set(['Database']);
  const sqliteNamespaces = new Set();
  const ipcMainIdents = new Set(['ipcMain']);
  const electronAppIdents = new Set(['app', 'electronApp']);
  const electronNamespaces = new Set();
  const ipcMethodAliases = new Map();
  const projectSchemaIdents = new Set(['projectDocumentSchema']);
  const guardedIpcIdents = new Set(['registerGuardedIpc']);
  let usesDomainActionRegistrar = false;
  const fsNamespaces = new Set(['fs']);
  const fsSyncIdents = new Map();
  let eagerImportCount = 0;

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const mod = stmt.moduleSpecifier.text;
      // Count bare side-effect imports (`import './foo'`) too — only skip type-only imports.
      if (checkMainEagerImports && !isTypeOnlyImportOrExport(stmt)) {
        eagerImportCount += 1;
      }

      const clause = stmt.importClause;
      if (!clause || clause.isTypeOnly) continue;

      if (checkSyncFs && (mod === 'node:fs' || mod === 'fs')) {
        if (clause.name) fsNamespaces.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            fsNamespaces.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              if (spec.isTypeOnly) continue;
              const imported = (spec.propertyName ?? spec.name).text;
              if (imported.endsWith('Sync')) {
                fsSyncIdents.set(spec.name.text, imported);
              }
            }
          }
        }
      }

      // Rule 11: 0-debt ban on namespace imports from Fluent / Lucide / Heroicons
      if (
        !isTypeOnlyImportOrExport(stmt) &&
        clause.namedBindings &&
        ts.isNamespaceImport(clause.namedBindings) &&
        isForbiddenIconNamespaceSpecifier(mod)
      ) {
        const line = getLineNumber(sf, stmt.getStart(sf));
        const lineText = getLineTextCached(line);
        findings.push({
          rule: 'no-fluent-namespace-import',
          file: normFile,
          symbol: `namespace-import:${mod}`,
          anchor: sha16(lineText),
          sample: `Forbidden namespace import from ${mod}`,
          line,
        });
      }

      if (mod === 'better-sqlite3' || mod === 'node:sqlite') {
        if (clause.name) sqliteCtors.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            sqliteNamespaces.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              if (spec.isTypeOnly) continue;
              const imported = (spec.propertyName ?? spec.name).text;
              if (
                mod === 'better-sqlite3' ||
                imported === 'DatabaseSync' ||
                imported === 'Database'
              ) {
                sqliteCtors.add(spec.name.text);
              }
            }
          }
        }
      }

      if (mod === 'electron') {
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            electronNamespaces.add(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const spec of clause.namedBindings.elements) {
              if (spec.isTypeOnly) continue;
              const imported = (spec.propertyName ?? spec.name).text;
              if (imported === 'ipcMain') ipcMainIdents.add(spec.name.text);
              if (imported === 'app') electronAppIdents.add(spec.name.text);
            }
          }
        }
      }

      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const spec of clause.namedBindings.elements) {
          if (spec.isTypeOnly) continue;
          const imported = (spec.propertyName ?? spec.name).text;
          if (imported === 'projectDocumentSchema') {
            projectSchemaIdents.add(spec.name.text);
          }
          if (checkRawGuardedIpc) {
            if (imported === 'registerGuardedIpc') {
              guardedIpcIdents.add(spec.name.text);
            }
            if (imported === 'createDomainActionRegistrar' || imported === 'defineDomainAction') {
              usesDomainActionRegistrar = true;
            }
          }
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      !isTypeOnlyImportOrExport(stmt) &&
      stmt.exportClause &&
      ts.isNamespaceExport(stmt.exportClause) &&
      isForbiddenIconNamespaceSpecifier(stmt.moduleSpecifier.text)
    ) {
      const mod = stmt.moduleSpecifier.text;
      const line = getLineNumber(sf, stmt.getStart(sf));
      const lineText = getLineTextCached(line);
      findings.push({
        rule: 'no-fluent-namespace-import',
        file: normFile,
        symbol: `namespace-export:${mod}`,
        anchor: sha16(lineText),
        sample: `Forbidden namespace re-export from ${mod}`,
        line,
      });
    }
  }

  function recordFinding(rule, node, symbol, detail) {
    const line = getLineNumber(sf, node.getStart(sf));
    const lineText = getLineTextCached(line);
    findings.push({
      rule,
      file: normFile,
      symbol,
      anchor: sha16(lineText),
      sample: (detail || lineText).slice(0, 140),
      line,
    });
  }

  if (checkMainEagerImports && eagerImportCount > 0) {
    findings.push({
      rule: 'no-new-eager-import-in-main-index',
      file: normFile,
      symbol: '<eager-imports>',
      anchor: 'max-eager-imports',
      sample: `${eagerImportCount} static top-level runtime imports`,
      line: 1,
      weight: eagerImportCount,
    });
  }

  function checkModuleSpecifier(specNode, specText, { isTypeOnly = false } = {}) {
    // Rule 4: Cross-package relative path escape (repo-root ?raw legal notices & Vite build configs exempted)
    if (srcPkg && !EXEMPT_VITE_BUILD_CONFIG_FILES.has(normFile) && specText.startsWith('../')) {
      const resolved = path.posix.normalize(
        path.posix.join(path.posix.dirname(normFile), specText),
      );
      const dstPkg = workspacePackageOf(resolved);
      if (dstPkg !== srcPkg && !(dstPkg === null && isRepoRootRawLegalAsset(resolved))) {
        recordFinding(
          'no-cross-package-relative-escape',
          specNode,
          `escape:${srcPkg}->${dstPkg ?? '<outside>'}`,
          `${specText} (resolves to ${resolved})`,
        );
      }

      // Rule 7: shell/main/db/** must not import shell/main/ipc/** or shell/main/runtime/** at runtime
      if (!isTypeOnly && normFile.startsWith(SHELL_MAIN_DB_PREFIX)) {
        const cleanResolved = resolved.split('?')[0];
        if (cleanResolved.startsWith(SHELL_MAIN_IPC_PREFIX)) {
          recordFinding(
            'no-db-layer-inversion',
            specNode,
            'db->ipc',
            `${specText} (resolves to ${cleanResolved})`,
          );
        } else if (cleanResolved.startsWith(SHELL_MAIN_RUNTIME_PREFIX)) {
          recordFinding(
            'no-db-layer-inversion',
            specNode,
            'db->runtime',
            `${specText} (resolves to ${cleanResolved})`,
          );
        }
      }
    }

    // Rule 5: Renderer forbidden imports
    if (
      renderer &&
      !EXEMPT_RENDERER_BUILD_CLI_FILES.has(normFile) &&
      isForbiddenRendererSpecifier(specText)
    ) {
      recordFinding(
        'no-renderer-forbidden-import',
        specNode,
        `import:${specText}`,
        `Forbidden renderer import: ${specText}`,
      );
    }

    // Rule 22: Headless packages (L1-L5) must not import electron or depend upward on higher layers
    if (srcHeadlessLayer > 0) {
      if (specText === 'electron' || specText.startsWith('electron/')) {
        recordFinding(
          'no-electron-in-headless-packages',
          specNode,
          `L${srcHeadlessLayer}->electron`,
          `Forbidden electron import in L${srcHeadlessLayer} package: ${specText}`,
        );
      }
      const dstLayer = targetLayerOfSpecifier(specText);
      if (dstLayer > srcHeadlessLayer) {
        recordFinding(
          'no-db-layer-inversion',
          specNode,
          `layer-inversion:L${srcHeadlessLayer}->L${dstLayer}`,
          `Upward layer import forbidden: ${specText}`,
        );
      }
    }

    // Rule 9: Renderer forbidden server/agent-only shared-contracts subpaths
    if (
      renderer &&
      !EXEMPT_RENDERER_BUILD_CLI_FILES.has(normFile) &&
      isForbiddenRendererServerContractSpecifier(specText)
    ) {
      recordFinding(
        'no-renderer-server-contract-import',
        specNode,
        `server-contract:${specText}`,
        `Forbidden renderer server/agent contract import: ${specText}`,
      );
    }
  }

  function isIpcMainExpr(expr) {
    const u = unwrapExpr(expr);
    if (!u) return false;
    if (ts.isIdentifier(u) && ipcMainIdents.has(u.text)) return true;
    if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression)) {
      if (electronNamespaces.has(u.expression.text) && u.name.text === 'ipcMain') return true;
    }
    if (ts.isElementAccessExpression(u) && ts.isIdentifier(u.expression)) {
      const key = getStaticPropertyKey(u.argumentExpression);
      if (electronNamespaces.has(u.expression.text) && key === 'ipcMain') return true;
    }
    return false;
  }

  function matchElectronAppExpr(expr) {
    const u = unwrapExpr(expr);
    if (!u) return null;
    if (ts.isIdentifier(u) && electronAppIdents.has(u.text)) return u.text;
    if (ts.isPropertyAccessExpression(u) && u.name.text === 'app') {
      const base = unwrapExpr(u.expression);
      if (
        ts.isIdentifier(base) &&
        (electronNamespaces.has(base.text) || base.text === 'electron')
      ) {
        return `${base.text}.app`;
      }
    }
    if (ts.isElementAccessExpression(u) && getStaticPropertyKey(u.argumentExpression) === 'app') {
      const base = unwrapExpr(u.expression);
      if (
        ts.isIdentifier(base) &&
        (electronNamespaces.has(base.text) || base.text === 'electron')
      ) {
        return `${base.text}.app`;
      }
    }
    return null;
  }

  // Lexical scope stack for tracking shadowed `localStorage` bindings
  const scopeStack = [new Set()];
  function isShadowed(name) {
    for (let i = scopeStack.length - 1; i >= 0; i--) {
      if (scopeStack[i].has(name)) return true;
    }
    return false;
  }

  function visit(node) {
    let pushedScope = false;
    if (
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isCatchClause(node) ||
      ts.isForStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isForInStatement(node)
    ) {
      const nextScope = new Set();
      if (ts.isFunctionLike(node) && node.parameters) {
        for (const p of node.parameters) collectBoundNamesFromPattern(p.name, nextScope);
      }
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        collectBoundNamesFromPattern(node.variableDeclaration.name, nextScope);
      }
      scopeStack.push(nextScope);
      pushedScope = true;
    }

    if (ts.isVariableDeclaration(node)) {
      collectBoundNamesFromPattern(node.name, scopeStack[scopeStack.length - 1]);
      // Rule 17: track `const { readFileSync, existsSync: hasFile } = fs`
      if (checkSyncFs && node.initializer && ts.isObjectBindingPattern(node.name)) {
        const init = unwrapExpr(node.initializer);
        if (ts.isIdentifier(init) && fsNamespaces.has(init.text)) {
          for (const el of node.name.elements) {
            const prop = el.propertyName
              ? getStaticPropertyKey(el.propertyName)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (prop && prop.endsWith('Sync') && ts.isIdentifier(el.name)) {
              fsSyncIdents.set(el.name.text, `${init.text}.${prop}`);
            }
          }
        }
      }
      // Rule 18: inspect `useAppStore = create<AppState>()((...a) => ({ ... }))` object literal directly
      if (
        checkAppStoreSlices &&
        ts.isIdentifier(node.name) &&
        node.name.text === 'useAppStore' &&
        node.initializer
      ) {
        const init = unwrapExpr(node.initializer);
        const factoryFn = ts.isCallExpression(init) ? unwrapExpr(init.arguments[0]) : null;
        const rawBody =
          factoryFn && (ts.isArrowFunction(factoryFn) || ts.isFunctionExpression(factoryFn))
            ? unwrapExpr(factoryFn.body)
            : null;
        let objLit = rawBody && ts.isObjectLiteralExpression(rawBody) ? rawBody : null;
        if (!objLit && rawBody && ts.isBlock(rawBody)) {
          for (const s of rawBody.statements) {
            if (ts.isReturnStatement(s) && s.expression) {
              const ret = unwrapExpr(s.expression);
              if (ts.isObjectLiteralExpression(ret)) {
                objLit = ret;
                break;
              }
            }
          }
        }
        if (objLit) {
          for (const prop of objLit.properties) {
            if (ts.isSpreadAssignment(prop)) {
              const expr = unwrapExpr(prop.expression);
              const calleeExpr = ts.isCallExpression(expr) ? unwrapExpr(expr.expression) : null;
              const sliceName = calleeExpr && ts.isIdentifier(calleeExpr) ? calleeExpr.text : null;
              if (!sliceName || !ALLOWED_APPSTORE_SLICES.has(sliceName)) {
                const label = sliceName ?? prop.expression.getText(sf).slice(0, 60);
                recordFinding(
                  'no-new-non-core-appstore-slice',
                  prop,
                  `slice:${label}`,
                  `Disallowed new appStore spread: ${label}`,
                );
              }
            } else {
              const propKey = getStaticPropertyKey(prop.name) ?? prop.getText(sf).slice(0, 40);
              recordFinding(
                'no-new-non-core-appstore-slice',
                prop,
                `inline:${propKey}`,
                `Disallowed inline property in useAppStore: ${propKey}`,
              );
            }
          }
        }
      }
      // Track `const { handle, on, once } = ipcMain`
      if (node.initializer && isIpcMainExpr(node.initializer)) {
        if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const prop = el.propertyName
              ? getStaticPropertyKey(el.propertyName)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (
              (prop === 'handle' || prop === 'on' || prop === 'once') &&
              ts.isIdentifier(el.name)
            ) {
              ipcMethodAliases.set(el.name.text, prop);
            }
          }
        }
      }
      // Rule 12: destructuring `const { closureDesktop } = window`
      if (
        checkDesktopBridge &&
        !isInsideTypeNode(node) &&
        node.initializer &&
        ts.isObjectBindingPattern(node.name)
      ) {
        const init = unwrapExpr(node.initializer);
        if (ts.isIdentifier(init) && GLOBAL_HOST_NAMES.has(init.text)) {
          for (const el of node.name.elements) {
            const prop = el.propertyName
              ? getStaticPropertyKey(el.propertyName)
              : ts.isIdentifier(el.name)
                ? el.name.text
                : null;
            if (prop === 'closureDesktop') {
              recordFinding(
                'no-direct-desktop-bridge',
                el,
                `${getEnclosingSymbol(node)}->${init.text}.closureDesktop`,
                getLineTextCached(getLineNumber(sf, el.getStart(sf))),
              );
            }
          }
        }
      }
    }

    // Static import / re-export declarations
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      checkModuleSpecifier(node.moduleSpecifier, node.moduleSpecifier.text, {
        isTypeOnly: isTypeOnlyImportOrExport(node),
      });
    }

    // Dynamic `import('...')` and `require('...')`
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
          checkModuleSpecifier(arg0, arg0.text);
        }
      } else if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length >= 1
      ) {
        const arg0 = node.arguments[0];
        if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
          checkModuleSpecifier(arg0, arg0.text);
        }
      }

      const callee = unwrapExpr(node.expression);

      // Rule 2: Bare `ipcMain.handle(...)` / `ipcMain.on(...)` / `ipcMain.once(...)`
      if (!EXEMPT_IPC_HANDLE_FILES.has(normFile)) {
        let bareIpcMethod = null;
        if (
          ts.isPropertyAccessExpression(callee) &&
          (callee.name.text === 'handle' ||
            callee.name.text === 'on' ||
            callee.name.text === 'once') &&
          isIpcMainExpr(callee.expression)
        ) {
          bareIpcMethod = callee.name.text;
        } else if (ts.isElementAccessExpression(callee) && isIpcMainExpr(callee.expression)) {
          const propKey = getStaticPropertyKey(callee.argumentExpression);
          if (propKey === 'handle' || propKey === 'on' || propKey === 'once') {
            bareIpcMethod = propKey;
          }
        } else if (ts.isIdentifier(callee) && ipcMethodAliases.has(callee.text)) {
          bareIpcMethod = ipcMethodAliases.get(callee.text);
        }
        if (bareIpcMethod) {
          const chArg = node.arguments[0];
          const channel =
            chArg && (ts.isStringLiteral(chArg) || ts.isNoSubstitutionTemplateLiteral(chArg))
              ? chArg.text
              : '<dynamic>';
          recordFinding(
            'no-bare-ipc-handle',
            node,
            `${getEnclosingSymbol(node)}->ipcMain.${bareIpcMethod}(${channel})`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      }

      // Rule 13: Bare `setInterval(...)` unless explicitly annotated with `// interval-guard-allow: <reason>`
      let intervalTarget = null;
      if (ts.isIdentifier(callee) && callee.text === 'setInterval' && !isShadowed('setInterval')) {
        intervalTarget = 'setInterval';
      } else if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'setInterval') {
        const host = unwrapExpr(callee.expression);
        if (ts.isIdentifier(host) && GLOBAL_HOST_NAMES.has(host.text)) {
          intervalTarget = `${host.text}.setInterval`;
        }
      } else if (
        ts.isElementAccessExpression(callee) &&
        getStaticPropertyKey(callee.argumentExpression) === 'setInterval'
      ) {
        const host = unwrapExpr(callee.expression);
        if (ts.isIdentifier(host) && GLOBAL_HOST_NAMES.has(host.text)) {
          intervalTarget = `${host.text}.setInterval`;
        }
      }
      if (intervalTarget) {
        const line = getLineNumber(sf, node.getStart(sf));
        const curLineText = getLineTextCached(line);
        const prevLineText = line > 1 ? getLineTextCached(line - 1) : '';
        if (
          !INTERVAL_GUARD_ALLOW_RE.test(curLineText) &&
          !INTERVAL_GUARD_ALLOW_STANDALONE_RE.test(prevLineText)
        ) {
          recordFinding(
            'no-bare-set-interval',
            node,
            `${getEnclosingSymbol(node)}->${intervalTarget}`,
            curLineText,
          );
        }
      }

      // Rule 14: Direct `projectDocumentSchema.parse(...)` hard-abort parses
      let isProjectSchemaParse = false;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'parse') {
        const target = unwrapExpr(callee.expression);
        if (
          (ts.isIdentifier(target) && projectSchemaIdents.has(target.text)) ||
          (ts.isPropertyAccessExpression(target) && target.name.text === 'projectDocumentSchema')
        ) {
          isProjectSchemaParse = true;
        }
      } else if (
        ts.isElementAccessExpression(callee) &&
        getStaticPropertyKey(callee.argumentExpression) === 'parse'
      ) {
        const target = unwrapExpr(callee.expression);
        if (
          (ts.isIdentifier(target) && projectSchemaIdents.has(target.text)) ||
          (ts.isPropertyAccessExpression(target) && target.name.text === 'projectDocumentSchema')
        ) {
          isProjectSchemaParse = true;
        }
      }
      if (isProjectSchemaParse) {
        recordFinding(
          'no-unwrapped-project-parse',
          node,
          `${getEnclosingSymbol(node)}->projectDocumentSchema.parse`,
          getLineTextCached(getLineNumber(sf, node.getStart(sf))),
        );
      }

      // Rule 15: Raw `registerGuardedIpc(...)` in `shell/main/ipc/**`
      if (checkRawGuardedIpc) {
        const isRawGuardedCall =
          (ts.isIdentifier(callee) &&
            guardedIpcIdents.has(callee.text) &&
            !isShadowed(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === 'registerGuardedIpc');
        if (isRawGuardedCall) {
          const chArg = node.arguments[0];
          const channel =
            chArg && (ts.isStringLiteral(chArg) || ts.isNoSubstitutionTemplateLiteral(chArg))
              ? chArg.text
              : '<dynamic>';
          const modeTag = usesDomainActionRegistrar
            ? 'mixed-domain-action:registerGuardedIpc'
            : 'registerGuardedIpc';
          recordFinding(
            'no-raw-guarded-ipc-in-new-domain',
            node,
            `${getEnclosingSymbol(node)}->${modeTag}(${channel})`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      }

      // Rule 16: Bare `app.getVersion()` / `electronApp.getVersion()` / `electron.app.getVersion()` in `shell/main/**`
      if (checkBareAppVersion && !isInsideTypeNode(node)) {
        let appReceiver = null;
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'getVersion') {
          appReceiver = matchElectronAppExpr(callee.expression);
        } else if (
          ts.isElementAccessExpression(callee) &&
          getStaticPropertyKey(callee.argumentExpression) === 'getVersion'
        ) {
          appReceiver = matchElectronAppExpr(callee.expression);
        }
        if (appReceiver) {
          recordFinding(
            'no-bare-app-get-version',
            node,
            `${getEnclosingSymbol(node)}->${appReceiver}.getVersion`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      }

      // Rule 21: Raw OS shell/CLI binary invocation outside platform/adapter/**
      if (checkRawOsShell && !isInsideTypeNode(node)) {
        const callName = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : null;
        if (callName && RAW_OS_SHELL_CALL_NAMES.has(callName)) {
          const checkArgs = callName === 'join' ? node.arguments : node.arguments.slice(0, 1);
          for (const arg of checkArgs) {
            const unwrappedArg = unwrapExpr(arg);
            if (
              unwrappedArg &&
              (ts.isStringLiteral(unwrappedArg) || ts.isNoSubstitutionTemplateLiteral(unwrappedArg))
            ) {
              const matchedBin = matchForbiddenOsShellExecutable(unwrappedArg.text);
              if (matchedBin) {
                recordFinding(
                  'no-raw-os-shell-command',
                  node,
                  `${getEnclosingSymbol(node)}->${callName}(${matchedBin})`,
                  getLineTextCached(getLineNumber(sf, node.getStart(sf))),
                );
                break;
              }
            }
          }
        }
      }

      // Rule 17: Sync fs calls in `shell/main/**` unless explicitly allowed via `// sync-fs-allow: <reason>`
      if (checkSyncFs && !isInsideTypeNode(node)) {
        let syncFsTarget = null;
        if (ts.isIdentifier(callee) && fsSyncIdents.has(callee.text)) {
          syncFsTarget = fsSyncIdents.get(callee.text);
        } else if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text.endsWith('Sync') &&
          ts.isIdentifier(unwrapExpr(callee.expression)) &&
          fsNamespaces.has(unwrapExpr(callee.expression).text)
        ) {
          syncFsTarget = `${unwrapExpr(callee.expression).text}.${callee.name.text}`;
        } else if (
          ts.isElementAccessExpression(callee) &&
          ts.isIdentifier(unwrapExpr(callee.expression)) &&
          fsNamespaces.has(unwrapExpr(callee.expression).text)
        ) {
          const propKey = getStaticPropertyKey(callee.argumentExpression);
          if (propKey && propKey.endsWith('Sync')) {
            syncFsTarget = `${unwrapExpr(callee.expression).text}.${propKey}`;
          }
        }
        if (syncFsTarget) {
          const line = getLineNumber(sf, node.getStart(sf));
          const curLineText = getLineTextCached(line);
          const prevLineText = line > 1 ? getLineTextCached(line - 1) : '';
          if (
            !SYNC_FS_ALLOW_RE.test(curLineText) &&
            !SYNC_FS_ALLOW_STANDALONE_RE.test(prevLineText)
          ) {
            recordFinding(
              'no-new-sync-fs-in-main',
              node,
              `${getEnclosingSymbol(node)}->${syncFsTarget}`,
              curLineText,
            );
          }
        }
      }
    }

    // Rule 1: Bare `new Database(...)`
    if (ts.isNewExpression(node) && !EXEMPT_SQLITE_FILES.has(normFile)) {
      const expr = unwrapExpr(node.expression);
      let matchedCtor = null;
      if (ts.isIdentifier(expr) && sqliteCtors.has(expr.text)) {
        matchedCtor = expr.text;
      } else if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'Database') {
        matchedCtor = `${expr.expression.getText(sf)}.Database`;
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        sqliteNamespaces.has(expr.expression.text) &&
        (expr.name.text === 'default' ||
          expr.name.text === 'Database' ||
          expr.name.text === 'DatabaseSync')
      ) {
        matchedCtor = `${expr.expression.text}.${expr.name.text}`;
      }
      if (matchedCtor) {
        recordFinding(
          'no-bare-sqlite-database',
          node,
          `${getEnclosingSymbol(node)}->new ${matchedCtor}`,
          getLineTextCached(getLineNumber(sf, node.getStart(sf))),
        );
      }
    }

    // Rule 3: Renderer bare `localStorage`
    if (renderer && !EXEMPT_LOCALSTORAGE_FILES.has(normFile) && !isInsideTypeNode(node)) {
      if (
        ts.isPropertyAccessExpression(node) &&
        node.name.text === 'localStorage' &&
        ts.isIdentifier(node.expression) &&
        GLOBAL_HOST_NAMES.has(node.expression.text)
      ) {
        recordFinding(
          'no-bare-renderer-localstorage',
          node,
          `${getEnclosingSymbol(node)}->${node.expression.text}.localStorage`,
          getLineTextCached(getLineNumber(sf, node.getStart(sf))),
        );
      } else if (ts.isIdentifier(node) && node.text === 'localStorage') {
        const parent = node.parent;
        const isPropNameOfAccess = ts.isPropertyAccessExpression(parent) && parent.name === node;
        if (!isPropNameOfAccess && !isDeclarationName(node) && !isShadowed('localStorage')) {
          recordFinding(
            'no-bare-renderer-localstorage',
            node,
            `${getEnclosingSymbol(node)}->localStorage`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      }
    }

    // Rule 22: L1-L5 headless packages must not reference BrowserWindow (except comments/strings/property keys)
    if (
      srcHeadlessLayer >= 1 &&
      ts.isIdentifier(node) &&
      node.text === 'BrowserWindow' &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
    ) {
      recordFinding(
        'no-electron-in-headless-packages',
        node,
        `L${srcHeadlessLayer}->BrowserWindow`,
        getLineTextCached(getLineNumber(sf, node.getStart(sf))),
      );
    }

    // Rule 12: Direct `window.closureDesktop` in `ui/src/**` outside `callDesktop.ts`
    if (checkDesktopBridge && !isInsideTypeNode(node)) {
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'closureDesktop') {
        const host = unwrapExpr(node.expression);
        if (ts.isIdentifier(host) && GLOBAL_HOST_NAMES.has(host.text)) {
          recordFinding(
            'no-direct-desktop-bridge',
            node,
            `${getEnclosingSymbol(node)}->${host.text}.closureDesktop`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      } else if (
        ts.isElementAccessExpression(node) &&
        getStaticPropertyKey(node.argumentExpression) === 'closureDesktop'
      ) {
        const host = unwrapExpr(node.expression);
        if (ts.isIdentifier(host) && GLOBAL_HOST_NAMES.has(host.text)) {
          recordFinding(
            'no-direct-desktop-bridge',
            node,
            `${getEnclosingSymbol(node)}->${host.text}.closureDesktop`,
            getLineTextCached(getLineNumber(sf, node.getStart(sf))),
          );
        }
      }
    }

    ts.forEachChild(node, visit);
    if (pushedScope) scopeStack.pop();
  }

  visit(sf);
  return findings;
}

export function fingerprintOf(finding) {
  return `${finding.rule}|${finding.file}|${finding.symbol}|${finding.anchor}`;
}

export function groupFindingsToEntries(findings) {
  const map = new Map();
  for (const f of findings) {
    const fp = fingerprintOf(f);
    const weight = typeof f.weight === 'number' ? f.weight : 1;
    const existing = map.get(fp);
    if (existing) {
      existing.count += weight;
      if (typeof f.lines === 'number') {
        existing.maxLines = Math.max(existing.maxLines ?? 0, f.lines);
      }
    } else {
      const entry = {
        fingerprint: fp,
        rule: f.rule,
        file: f.file,
        symbol: f.symbol,
        anchor: f.anchor,
        sample: f.sample,
        line: f.line,
        count: weight,
      };
      if (typeof f.lines === 'number') {
        entry.maxLines = f.lines;
      }
      map.set(fp, entry);
    }
  }
  return [...map.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
}

export function summarizeByRule(entries) {
  const counts = {
    'no-bare-sqlite-database': 0,
    'no-bare-ipc-handle': 0,
    'no-bare-renderer-localstorage': 0,
    'no-cross-package-relative-escape': 0,
    'no-renderer-forbidden-import': 0,
    'no-god-file-over-800-lines': 0,
    'no-db-layer-inversion': 0,
    'no-main-process-import-cycle': 0,
    'no-renderer-server-contract-import': 0,
    'no-new-file-over-500-lines': 0,
    'no-fluent-namespace-import': 0,
    'no-direct-desktop-bridge': 0,
    'no-bare-set-interval': 0,
    'no-unwrapped-project-parse': 0,
    'no-raw-guarded-ipc-in-new-domain': 0,
    'no-bare-app-get-version': 0,
    'no-new-sync-fs-in-main': 0,
    'no-new-non-core-appstore-slice': 0,
    'no-new-eager-import-in-main-index': 0,
    'no-unwired-orphan-module': 0,
    'no-raw-os-shell-command': 0,
    'no-electron-in-headless-packages': 0,
  };
  for (const e of entries) {
    counts[e.rule] = (counts[e.rule] ?? 0) + e.count;
  }
  return counts;
}

/**
 * Rule 20: Reachability-based orphan module check across `shell/main/**`.
 * - Starts from real main/utility process entrypoints (`MAIN_REACHABILITY_ROOTS`) and performs BFS.
 * - Propagates barrel (`index.ts`) re-exports at the **symbol level** (only the submodule actually
 *   exporting a consumed symbol becomes reachable; `export *` with 0 consumed symbols stays orphaned).
 * - Ignores `dispose*` / `hasActive*`-only static imports AND dynamic `import()` inside `dispose*`
 *   methods/properties or assigned variables whose accesses are all `dispose*` / `hasActive*`.
 * - Excludes real Vite entrypoints/aliases (`MAIN_EXCLUDED_ENTRY_FILES`) and pure type-only modules.
 */
export function analyzeMainOrphanModules(mainFileTexts) {
  const mainFiles = [...mainFileTexts.keys()].sort();
  const fileSet = new Set(mainFiles);

  function resolveMainRel(src, spec) {
    if (!spec.startsWith('.')) return null;
    const clean = spec.split('?')[0];
    const cand = path.posix.normalize(path.posix.join(path.posix.dirname(src), clean));
    if (cand.endsWith('.js') || cand.endsWith('.mjs') || cand.endsWith('.cjs')) {
      const tsCand = `${cand.slice(0, cand.lastIndexOf('.'))}.ts`;
      if (fileSet.has(tsCand)) return tsCand;
    }
    for (const ext of ['', '.ts', '/index.ts']) {
      if (fileSet.has(`${cand}${ext}`)) return `${cand}${ext}`;
    }
    return null;
  }

  function hasExportModifier(stmt) {
    return Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  }

  function isDeclareStatement(stmt) {
    return Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword));
  }

  function isTypeOnlyModule(sf) {
    if (sf.statements.length === 0) return true;
    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
      if (ts.isImportDeclaration(stmt) && isTypeOnlyImportOrExport(stmt)) continue;
      if (ts.isExportDeclaration(stmt) && isTypeOnlyImportOrExport(stmt)) continue;
      if (isDeclareStatement(stmt)) continue;
      return false;
    }
    return true;
  }

  function collectBoundExportNames(nameNode, out) {
    if (ts.isIdentifier(nameNode)) out.add(nameNode.text);
    else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
      for (const el of nameNode.elements) {
        if (ts.isBindingElement(el)) collectBoundExportNames(el.name, out);
      }
    }
  }

  function isEnclosingDisposeFn(node) {
    let cur = node.parent;
    while (cur) {
      if (
        (ts.isPropertyAssignment(cur) ||
          ts.isMethodDeclaration(cur) ||
          ts.isFunctionDeclaration(cur) ||
          ts.isVariableDeclaration(cur)) &&
        cur.name &&
        (ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name)) &&
        DISPOSE_METHOD_NAME_RE.test(cur.name.text)
      ) {
        return true;
      }
      cur = cur.parent;
    }
    return false;
  }

  function isDisposeOnlyAccessOfVar(sf, varName) {
    let totalRefs = 0;
    let disposeRefs = 0;
    function scan(n) {
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === varName
      ) {
        totalRefs += 1;
        if (DISPOSE_ONLY_EXPORT_RE.test(n.name.text)) disposeRefs += 1;
      } else if (ts.isIdentifier(n) && n.text === varName) {
        const p = n.parent;
        const isDecl = ts.isVariableDeclaration(p) && p.name === n;
        const isPropObj = ts.isPropertyAccessExpression(p) && p.expression === n;
        if (!isDecl && !isPropObj) totalRefs += 1;
      }
      ts.forEachChild(n, scan);
    }
    scan(sf);
    return totalRefs > 0 && disposeRefs === totalRefs;
  }

  function collectNamespaceAccessedSymbols(sf, nsName) {
    const accessed = new Set();
    let escaped = false;
    function scan(n) {
      if (escaped) return;
      if (
        ts.isPropertyAccessExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === nsName
      ) {
        accessed.add(n.name.text);
        return;
      }
      if (ts.isIdentifier(n) && n.text === nsName) {
        const p = n.parent;
        const isDecl = (ts.isNamespaceImport(p) || ts.isVariableDeclaration(p)) && p.name === n;
        const isTypeRef = isInsideTypeNode(n);
        if (!isDecl && !isTypeRef) {
          escaped = true;
        }
      }
      ts.forEachChild(n, scan);
    }
    scan(sf);
    return escaped || accessed.size === 0 ? '*' : accessed;
  }

  // Per-file metadata: local value exports, named re-exports, star re-exports, runtime imports
  const fileInfo = new Map();
  for (const rel of mainFiles) {
    const text = mainFileTexts.get(rel);
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKindFor(rel));
    const localExports = new Set();
    const namedReexports = new Map(); // exportName -> { target, origName }
    const starReexports = new Set(); // target
    const imports = []; // { target, names: Set<string> | '*' }
    const typeOnly = isTypeOnlyModule(sf);

    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier)
      ) {
        if (isTypeOnlyImportOrExport(stmt)) continue;
        const target = resolveMainRel(rel, stmt.moduleSpecifier.text);
        if (!target || target === rel) continue;
        const clause = stmt.importClause;
        if (!clause) {
          // Side-effect import
          imports.push({ target, names: '*' });
        } else if (clause.name) {
          imports.push({ target, names: '*' });
        } else if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          const nsNames = collectNamespaceAccessedSymbols(sf, clause.namedBindings.name.text);
          if (nsNames === '*') {
            imports.push({ target, names: '*' });
          } else {
            const nonDispose = [...nsNames].filter((n) => !DISPOSE_ONLY_EXPORT_RE.test(n));
            if (nonDispose.length > 0) imports.push({ target, names: new Set(nonDispose) });
          }
        } else if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          const valEls = clause.namedBindings.elements.filter((el) => !el.isTypeOnly);
          const origNames = valEls.map((el) => (el.propertyName ?? el.name).text);
          if (origNames.length > 0 && origNames.every((n) => DISPOSE_ONLY_EXPORT_RE.test(n))) {
            continue;
          }
          imports.push({
            target,
            names: new Set(origNames.filter((n) => !DISPOSE_ONLY_EXPORT_RE.test(n))),
          });
        }
      } else if (ts.isExportDeclaration(stmt)) {
        if (isTypeOnlyImportOrExport(stmt)) continue;
        if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const target = resolveMainRel(rel, stmt.moduleSpecifier.text);
          if (!target || target === rel) continue;
          if (!stmt.exportClause) {
            starReexports.add(target);
          } else if (ts.isNamespaceExport(stmt.exportClause)) {
            namedReexports.set(stmt.exportClause.name.text, { target, origName: '*' });
          } else if (ts.isNamedExports(stmt.exportClause)) {
            for (const el of stmt.exportClause.elements) {
              if (el.isTypeOnly) continue;
              const exported = el.name.text;
              const origName = (el.propertyName ?? el.name).text;
              namedReexports.set(exported, { target, origName });
            }
          }
        } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (!el.isTypeOnly) localExports.add(el.name.text);
          }
        }
      } else if (ts.isExportAssignment(stmt)) {
        localExports.add('default');
      } else if (hasExportModifier(stmt)) {
        if (
          (ts.isFunctionDeclaration(stmt) ||
            ts.isClassDeclaration(stmt) ||
            ts.isEnumDeclaration(stmt)) &&
          stmt.name
        ) {
          localExports.add(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            collectBoundExportNames(decl.name, localExports);
          }
        }
      }
    }

    function walkDynamic(node) {
      if (ts.isCallExpression(node) && node.arguments.length >= 1) {
        const arg0 = node.arguments[0];
        const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        if (
          (isDynImport || isRequire) &&
          (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0))
        ) {
          const target = resolveMainRel(rel, arg0.text);
          if (target && target !== rel) {
            let skipAsDispose = isEnclosingDisposeFn(node);
            if (!skipAsDispose) {
              // Check `const mod = await import('./x')` where `mod` only accesses dispose*/hasActive*
              const p = node.parent;
              const awaitParent = ts.isAwaitExpression(p) ? p.parent : p;
              if (
                awaitParent &&
                ts.isVariableDeclaration(awaitParent) &&
                ts.isIdentifier(awaitParent.name) &&
                isDisposeOnlyAccessOfVar(sf, awaitParent.name.text)
              ) {
                skipAsDispose = true;
              }
            }
            if (!skipAsDispose) {
              const p = node.parent;
              const exprRoot = ts.isAwaitExpression(p) ? p : node;
              const up = exprRoot.parent;
              let dynNames = '*';
              if (
                up &&
                ts.isParenthesizedExpression(up) &&
                up.parent &&
                ts.isPropertyAccessExpression(up.parent) &&
                up.parent.expression === up
              ) {
                const propName = up.parent.name.text;
                dynNames = DISPOSE_ONLY_EXPORT_RE.test(propName) ? new Set() : new Set([propName]);
              } else if (up && ts.isPropertyAccessExpression(up) && up.expression === exprRoot) {
                const propName = up.name.text;
                dynNames = DISPOSE_ONLY_EXPORT_RE.test(propName) ? new Set() : new Set([propName]);
              } else if (up && ts.isVariableDeclaration(up) && up.initializer === exprRoot) {
                if (ts.isObjectBindingPattern(up.name)) {
                  const extracted = new Set();
                  let hasRest = false;
                  for (const el of up.name.elements) {
                    if (el.dotDotDotToken) {
                      hasRest = true;
                      break;
                    }
                    const orig = el.propertyName
                      ? getStaticPropertyKey(el.propertyName)
                      : ts.isIdentifier(el.name)
                        ? el.name.text
                        : null;
                    if (orig && !DISPOSE_ONLY_EXPORT_RE.test(orig)) extracted.add(orig);
                  }
                  if (!hasRest) dynNames = extracted;
                } else if (ts.isIdentifier(up.name)) {
                  const nsNames = collectNamespaceAccessedSymbols(sf, up.name.text);
                  dynNames =
                    nsNames === '*'
                      ? '*'
                      : new Set([...nsNames].filter((n) => !DISPOSE_ONLY_EXPORT_RE.test(n)));
                }
              } else if (up && ts.isArrayLiteralExpression(up)) {
                // Handle `const [..., { sym }] = await Promise.all([..., import('./barrel')])`
                const elemIdx = up.elements.indexOf(exprRoot);
                const paCall = up.parent;
                const paAwait =
                  paCall && ts.isCallExpression(paCall) && ts.isAwaitExpression(paCall.parent)
                    ? paCall.parent
                    : paCall;
                const varDecl = paAwait?.parent;
                if (
                  elemIdx >= 0 &&
                  paCall &&
                  ts.isCallExpression(paCall) &&
                  ts.isPropertyAccessExpression(paCall.expression) &&
                  paCall.expression.name.text === 'all' &&
                  varDecl &&
                  ts.isVariableDeclaration(varDecl) &&
                  varDecl.initializer === paAwait &&
                  ts.isArrayBindingPattern(varDecl.name)
                ) {
                  const boundEl = varDecl.name.elements[elemIdx];
                  if (boundEl && ts.isBindingElement(boundEl)) {
                    if (ts.isObjectBindingPattern(boundEl.name)) {
                      const extracted = new Set();
                      let hasRest = false;
                      for (const el of boundEl.name.elements) {
                        if (el.dotDotDotToken) {
                          hasRest = true;
                          break;
                        }
                        const orig = el.propertyName
                          ? getStaticPropertyKey(el.propertyName)
                          : ts.isIdentifier(el.name)
                            ? el.name.text
                            : null;
                        if (orig && !DISPOSE_ONLY_EXPORT_RE.test(orig)) extracted.add(orig);
                      }
                      if (!hasRest) dynNames = extracted;
                    } else if (ts.isIdentifier(boundEl.name)) {
                      const nsNames = collectNamespaceAccessedSymbols(sf, boundEl.name.text);
                      dynNames =
                        nsNames === '*'
                          ? '*'
                          : new Set([...nsNames].filter((n) => !DISPOSE_ONLY_EXPORT_RE.test(n)));
                    }
                  }
                }
              }
              if (dynNames === '*' || dynNames.size > 0) {
                imports.push({ target, names: dynNames });
              }
            }
          }
        }
      }
      ts.forEachChild(node, walkDynamic);
    }
    walkDynamic(sf);

    fileInfo.set(rel, {
      isBarrel: path.posix.basename(rel) === 'index.ts',
      typeOnly,
      localExports,
      namedReexports,
      starReexports,
      imports,
    });
  }

  // Does `file` (directly or via re-exports) export `symbol`?
  function fileProvidesSymbol(file, sym, seen = new Set()) {
    if (seen.has(file)) return false;
    seen.add(file);
    const info = fileInfo.get(file);
    if (!info) return false;
    if (info.localExports.has(sym) || info.namedReexports.has(sym)) return true;
    for (const st of info.starReexports) {
      if (fileProvidesSymbol(st, sym, seen)) return true;
    }
    return false;
  }

  // Given a consumer importing `sym` (or `'*'`) from `target`, return all backing implementation files
  // reached through barrel re-exports (`index.ts`).
  function resolveSymbolTargets(target, sym, visited = new Set(), out = new Set()) {
    const visitKey = `${target}::${sym}`;
    if (visited.has(visitKey)) return out;
    visited.add(visitKey);
    const info = fileInfo.get(target);
    if (!info) return out;
    if (sym === '*') {
      out.add(target);
      for (const re of info.namedReexports.values()) {
        if (!DISPOSE_ONLY_EXPORT_RE.test(re.origName)) {
          resolveSymbolTargets(re.target, re.origName, visited, out);
        }
      }
      for (const st of info.starReexports) {
        resolveSymbolTargets(st, '*', visited, out);
      }
      return out;
    }
    if (info.localExports.has(sym)) {
      out.add(target);
      return out;
    }
    const named = info.namedReexports.get(sym);
    if (named) {
      resolveSymbolTargets(named.target, named.origName, visited, out);
      return out;
    }
    let matchedStar = false;
    for (const st of info.starReexports) {
      if (fileProvidesSymbol(st, sym)) {
        matchedStar = true;
        resolveSymbolTargets(st, sym, visited, out);
      }
    }
    // Fall back to marking target itself if symbol couldn't be statically attributed (e.g. CJS/default)
    if (!matchedStar) out.add(target);
    return out;
  }

  // BFS reachability from real entrypoints
  const reachable = new Set();
  const queue = [];
  for (const root of MAIN_REACHABILITY_ROOTS) {
    if (fileSet.has(root) && !reachable.has(root)) {
      reachable.add(root);
      queue.push(root);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const info = fileInfo.get(cur);
    if (!info) continue;
    for (const imp of info.imports) {
      const targetInfo = fileInfo.get(imp.target);
      if (!targetInfo) continue;
      if (imp.names === '*') {
        // Namespace/default/side-effect import reaches target; if target is a barrel, follow its re-exports.
        const targets = targetInfo.isBarrel
          ? resolveSymbolTargets(imp.target, '*')
          : new Set([imp.target]);
        for (const t of targets) {
          if (!reachable.has(t)) {
            reachable.add(t);
            queue.push(t);
          }
        }
      } else {
        // Named import: resolve exact symbol owners through barrels
        for (const sym of imp.names) {
          for (const t of resolveSymbolTargets(imp.target, sym)) {
            if (!reachable.has(t)) {
              reachable.add(t);
              queue.push(t);
            }
          }
        }
        // Also mark the target barrel itself visited so non-barrel helpers are tracked accurately
        if (targetInfo.isBarrel && !reachable.has(imp.target)) {
          reachable.add(imp.target);
        }
      }
    }
  }

  const findings = [];
  for (const rel of mainFiles) {
    if (MAIN_EXCLUDED_ENTRY_FILES.has(rel)) continue;
    if (path.posix.basename(rel) === 'index.ts') continue;
    if (isTestFile(rel)) continue;
    if (fileInfo.get(rel)?.typeOnly) continue;
    if (!reachable.has(rel)) {
      findings.push({
        rule: 'no-unwired-orphan-module',
        file: rel,
        symbol: 'orphan-module',
        anchor: 'unreachable-from-main-entries',
        sample: 'unreachable from shell/main production entries (0 active business consumers)',
        line: 1,
      });
    }
  }
  return {
    findings,
    orphanCount: findings.length,
    orphans: findings.map((f) => f.file),
  };
}

/**
 * Rule 8: Detect static value import cycles (Tarjan SCCs of size > 1) within `shell/main/**`.
 * Pure & testable directly on synthetic maps (`--self-test`).
 */
export function analyzeMainProcessImportCycles(mainFileTexts) {
  const mainFiles = [...mainFileTexts.keys()].sort();
  const fileSet = new Set(mainFiles);
  const adj = new Map(mainFiles.map((f) => [f, new Set()]));

  function resolveMainRel(src, spec) {
    if (!spec.startsWith('.')) return null;
    const clean = spec.split('?')[0];
    const cand = path.posix.normalize(path.posix.join(path.posix.dirname(src), clean));
    if (cand.endsWith('.js')) {
      const tsCand = `${cand.slice(0, -3)}.ts`;
      if (fileSet.has(tsCand)) return tsCand;
    }
    for (const ext of ['', '.ts', '/index.ts']) {
      if (fileSet.has(`${cand}${ext}`)) return `${cand}${ext}`;
    }
    return null;
  }

  for (const rel of mainFiles) {
    const text = mainFileTexts.get(rel);
    if (!text.includes('./') && !text.includes('../')) continue;
    // Slice right after the line of the last relative string literal so TS only parses up through the last possible static import/export.
    ANY_RELATIVE_SPEC_RE.lastIndex = 0;
    let lastEnd = -1;
    let m;
    while ((m = ANY_RELATIVE_SPEC_RE.exec(text)) !== null) {
      lastEnd = m.index + m[0].length;
    }
    if (lastEnd === -1) continue;
    const nextNl = text.indexOf('\n', lastEnd);
    const parseSlice = nextNl === -1 ? text : text.slice(0, nextNl + 1);
    const sf = ts.createSourceFile(
      rel,
      parseSlice,
      ts.ScriptTarget.Latest,
      false,
      scriptKindFor(rel),
    );
    for (const stmt of sf.statements) {
      if (
        (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) &&
        stmt.moduleSpecifier &&
        ts.isStringLiteral(stmt.moduleSpecifier) &&
        !isTypeOnlyImportOrExport(stmt)
      ) {
        const target = resolveMainRel(rel, stmt.moduleSpecifier.text);
        if (target && target !== rel) {
          adj.get(rel).add(target);
        }
      }
    }
  }

  // Iterative-safe Tarjan SCC
  let nextIdx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const sccs = [];

  function strongconnect(v) {
    indices.set(v, nextIdx);
    lowlink.set(v, nextIdx);
    nextIdx += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      for (;;) {
        const w = stack.pop();
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      if (comp.length > 1) sccs.push(comp.sort());
    }
  }

  for (const f of mainFiles) {
    if (!indices.has(f)) strongconnect(f);
  }
  sccs.sort((a, b) => b.length - a.length);

  const findings = [];
  for (const comp of sccs) {
    for (const file of comp) {
      findings.push({
        rule: 'no-main-process-import-cycle',
        file,
        symbol: 'scc-member',
        anchor: 'main-value-scc',
        sample: `participates in main-process value import cycle (SCC size ${comp.length})`,
        line: 1,
      });
    }
  }
  return {
    findings,
    sccCount: sccs.length,
    maxSccSize: sccs[0]?.length ?? 0,
    sccSizes: sccs.map((c) => c.length),
  };
}

const LINE_BUDGET_RULES = new Set(['no-god-file-over-800-lines', 'no-new-file-over-500-lines']);

/**
 * Exact-fingerprint ratchet comparison:
 * - Any new fingerprint, count increase, or line-budget `maxLines` increase => regression (FAIL)
 * - Any eliminated fingerprint, count drop, or line-budget `maxLines` decrease => resolved debt (eligible to shrink)
 * - Shrinking a baselined >800L god file into the 501..800L band is treated as resolved debt, not a regression.
 */
export function compareAgainstBaseline(actualEntries, baselineEntries) {
  const baseMap = new Map();
  for (const entry of baselineEntries) {
    if (
      !entry.fingerprint ||
      typeof entry.count !== 'number' ||
      entry.count < 1 ||
      baseMap.has(entry.fingerprint)
    ) {
      throw new Error(`Invalid or duplicate baseline entry: ${entry?.fingerprint}`);
    }
    baseMap.set(entry.fingerprint, entry);
  }
  const actualMap = new Map(actualEntries.map((e) => [e.fingerprint, e]));

  const regressions = [];
  const resolved = [];

  for (const actual of actualEntries) {
    const base = baseMap.get(actual.fingerprint);
    if (!base) {
      if (actual.rule === 'no-new-file-over-500-lines') {
        const prevGodFp = `no-god-file-over-800-lines|${actual.file}|<file-lines>|max-lines:${GOD_FILE_MAX_LINES}`;
        if (baseMap.has(prevGodFp)) {
          // File shrank from >800L into 501..800L; the eliminated >800L entry records the win below.
          continue;
        }
      }
      regressions.push({ kind: 'new-violation', actual, baseline: null });
    } else if (actual.count > base.count) {
      regressions.push({ kind: 'count-increased', actual, baseline: base });
    } else if (
      LINE_BUDGET_RULES.has(actual.rule) &&
      typeof actual.maxLines === 'number' &&
      typeof base.maxLines === 'number' &&
      actual.maxLines > base.maxLines
    ) {
      const kind =
        actual.rule === 'no-god-file-over-800-lines' ? 'god-file-grew' : 'file-lines-grew';
      regressions.push({ kind, actual, baseline: base });
    }
  }

  for (const base of baselineEntries) {
    const actual = actualMap.get(base.fingerprint);
    if (!actual) {
      resolved.push({ kind: 'eliminated', baseline: base, actual: null });
    } else if (actual.count < base.count) {
      resolved.push({ kind: 'count-reduced', baseline: base, actual });
    } else if (
      LINE_BUDGET_RULES.has(base.rule) &&
      typeof actual.maxLines === 'number' &&
      typeof base.maxLines === 'number' &&
      actual.maxLines < base.maxLines
    ) {
      const kind =
        base.rule === 'no-god-file-over-800-lines' ? 'god-file-shrunk' : 'file-lines-shrunk';
      resolved.push({ kind, baseline: base, actual });
    }
  }

  return {
    passed: regressions.length === 0,
    strictPassed: regressions.length === 0 && resolved.length === 0,
    regressions,
    resolved,
  };
}

export function scanRepository(rootDir = ROOT, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const startedAt = Date.now();
  const files = collectProductionFiles(rootDir, { timeoutMs, startedAt });
  const findings = [];
  let lastHeartbeat = Date.now();

  const mainFileTexts = new Map();
  for (let i = 0; i < files.length; i++) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(
        `[check-architecture] Timeout (${timeoutMs}ms) exceeded at file ${i}/${files.length}: ${files[i]}`,
      );
    }
    if (Date.now() - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
      process.stderr.write(`[check-architecture] analyzed ${i}/${files.length} files...\n`);
      lastHeartbeat = Date.now();
    }
    const rel = files[i];
    const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    const fileFindings = analyzeSourceText(rel, text);
    if (fileFindings.length > 0) findings.push(...fileFindings);
    if (rel.startsWith(SHELL_MAIN_PREFIX) && rel.endsWith('.ts')) {
      mainFileTexts.set(rel, text);
    }
  }

  const cycleReport = analyzeMainProcessImportCycles(mainFileTexts);
  if (cycleReport.findings.length > 0) findings.push(...cycleReport.findings);

  const orphanReport = analyzeMainOrphanModules(mainFileTexts);
  if (orphanReport.findings.length > 0) findings.push(...orphanReport.findings);

  const entries = groupFindingsToEntries(findings);
  return {
    scannedFiles: files.length,
    elapsedMs: Date.now() - startedAt,
    entries,
    byRule: summarizeByRule(entries),
    totalViolations: entries.reduce((sum, e) => sum + e.count, 0),
    mainCycles: {
      sccCount: cycleReport.sccCount,
      maxSccSize: cycleReport.maxSccSize,
      sccSizes: cycleReport.sccSizes,
    },
    mainOrphans: {
      orphanCount: orphanReport.orphanCount,
    },
  };
}

/**
 * Built-in self-test verifying all 6 AST rules (positive + negative + aliases + scoping)
 * and exact-fingerprint ratchet behavior.
 */
export function runSelfTest() {
  const errors = [];
  const assert = (cond, msg) => {
    if (!cond) errors.push(msg);
  };

  // 1. Bare new Database (positive + alias + exemption + comment/string negative)
  const dbBad = analyzeSourceText(
    'apps/desktop/client/shell/main/foo/bar.ts',
    `
      import BetterDb from 'better-sqlite3';
      import * as sqlite from 'better-sqlite3';
      // new Database('comment-should-ignore')
      const msg = "new Database('string-should-ignore')";
      export function openOne() { return new BetterDb(':memory:'); }
      export function openTwo() { return new sqlite.default(':memory:'); }
      export function openThree() { return new Database(':memory:'); }
    `,
  ).filter((f) => f.rule === 'no-bare-sqlite-database');
  assert(dbBad.length === 3, `Rule 1 expected 3 bare sqlite hits, got ${dbBad.length}`);

  const dbExempt = analyzeSourceText(
    'packages/storage-engine/src/db/index.ts',
    `import Database from 'better-sqlite3'; export function openManagedSqliteDatabase(p: string) { return new Database(p); }`,
  ).filter((f) => f.rule === 'no-bare-sqlite-database');
  assert(dbExempt.length === 0, `Rule 1 single-source exemption failed: got ${dbExempt.length}`);

  // 2. Bare ipcMain.handle / ipcMain.on / ipcMain.once (positive + alias + destructuring + exemption)
  const ipcBad = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demoIpc.ts',
    `
      import { ipcMain as ipc } from 'electron';
      import * as elec from 'electron';
      const { handle, on } = ipc;
      // ipcMain.handle('comment-ignored', () => {})
      ipc.handle('ch:a', () => 1);
      elec.ipcMain['handle']('ch:b', () => 2);
      handle('ch:c', () => 3);
      ipc.on('ch:d', () => {});
      elec.ipcMain['once']('ch:e', () => {});
      on('ch:f', () => {});
    `,
  ).filter((f) => f.rule === 'no-bare-ipc-handle');
  assert(
    ipcBad.length === 6,
    `Rule 2 expected 6 bare ipcMain.{handle,on,once} hits, got ${ipcBad.length}`,
  );

  const ipcExempt = analyzeSourceText(
    'apps/desktop/client/shell/main/security/guardedIpc.ts',
    `import { ipcMain } from 'electron'; export function registerGuardedIpc() { ipcMain.handle('x', () => 1); ipcMain.on('y', () => {}); }`,
  ).filter((f) => f.rule === 'no-bare-ipc-handle');
  assert(ipcExempt.length === 0, `Rule 2 single-source exemption failed: got ${ipcExempt.length}`);

  // 3. Renderer bare localStorage (positive + window/globalThis + shadowed/type/comment/exemption negative)
  const lsBad = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Demo.tsx',
    `
      type MyStorage = typeof localStorage;
      const obj = { localStorage: 'prop-name-ok' };
      const other = obj.localStorage;
      // localStorage.getItem('comment-ignored')
      function shadowed(localStorage: Storage) { return localStorage.getItem('k'); }
      export function badA() { return localStorage.getItem('a'); }
      export function badB() { return window.localStorage.setItem('b', '1'); }
      export function badC() { return globalThis.localStorage.removeItem('c'); }
    `,
  ).filter((f) => f.rule === 'no-bare-renderer-localstorage');
  assert(lsBad.length === 3, `Rule 3 expected 3 bare localStorage hits, got ${lsBad.length}`);

  const lsExempt = analyzeSourceText(
    'apps/desktop/client/ui/src/shared/store/storage.ts',
    `export const s = () => localStorage.getItem('x');`,
  ).filter((f) => f.rule === 'no-bare-renderer-localstorage');
  assert(lsExempt.length === 0, `Rule 3 single-source exemption failed: got ${lsExempt.length}`);

  // 4. Cross-package relative escape (escape caught, intra-package deep ../../../ allowed)
  const relFindings = analyzeSourceText(
    'apps/desktop/client/ui/src/features/a/b/c.ts',
    `
      import { okHelper } from '../../../shared/utils/paths';
      import { badEscape } from '../../../../../../packages/shared-contracts/src/index';
      export { badReexport } from '../../../../../agent/src/index';
    `,
  ).filter((f) => f.rule === 'no-cross-package-relative-escape');
  assert(
    relFindings.length === 2,
    `Rule 4 expected 2 cross-package escapes (and 0 intra-package), got ${relFindings.length}`,
  );

  // 5. Renderer forbidden imports
  const rendForbidden = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Bad.ts',
    `
      import { ipcRenderer } from 'electron';
      import fs from 'node:fs';
      import Database from 'better-sqlite3';
      import { foo } from '@earendil-works/pi-ai';
      import { native } from '@closure/native-core';
      import { ok } from '@closure/shared-contracts/renderer';
    `,
  ).filter((f) => f.rule === 'no-renderer-forbidden-import');
  assert(
    rendForbidden.length === 5,
    `Rule 5 expected 5 forbidden renderer imports, got ${rendForbidden.length}`,
  );

  const rendBuildCli = analyzeSourceText(
    'apps/desktop/client/ui/src/shared/themes/buildThemes.ts',
    `import fs from 'node:fs';`,
  ).filter((f) => f.rule === 'no-renderer-forbidden-import');
  assert(
    rendBuildCli.length === 0,
    `Rule 5 buildThemes CLI exemption failed: got ${rendBuildCli.length}`,
  );

  // 6. God file > 800 lines
  const lines800 = Array.from({ length: 800 }, (_, i) => `export const v${i} = ${i};`).join('\n');
  const lines801 = `${lines800}\nexport const v800 = 800;`;
  const god800 = analyzeSourceText('packages/shared-contracts/src/ok800.ts', lines800).filter(
    (f) => f.rule === 'no-god-file-over-800-lines',
  );
  const god801 = analyzeSourceText('packages/shared-contracts/src/bad801.ts', lines801).filter(
    (f) => f.rule === 'no-god-file-over-800-lines',
  );
  assert(god800.length === 0, `Rule 6 expected 800 lines to pass, got ${god800.length}`);
  assert(god801.length === 1 && god801[0].lines === 801, `Rule 6 expected 801 lines to fail`);

  // 7. Ratchet logic: line-number shift OK, new violation blocked, god-file growth blocked, resolved debt detected
  const shiftedCode =
    `\n\n// Added unrelated comment\n` +
    `import BetterDb from 'better-sqlite3';\nexport function openOne() { return new BetterDb(':memory:'); }`;
  const baseEntry = groupFindingsToEntries(
    analyzeSourceText(
      'apps/desktop/client/shell/main/x.ts',
      `import BetterDb from 'better-sqlite3';\nexport function openOne() { return new BetterDb(':memory:'); }`,
    ),
  );
  const shiftedEntry = groupFindingsToEntries(
    analyzeSourceText('apps/desktop/client/shell/main/x.ts', shiftedCode),
  );
  const shiftCmp = compareAgainstBaseline(shiftedEntry, baseEntry);
  assert(shiftCmp.strictPassed, 'Ratchet should tolerate unrelated line-number shifts');

  const addedEntry = groupFindingsToEntries(
    analyzeSourceText(
      'apps/desktop/client/shell/main/x.ts',
      `import BetterDb from 'better-sqlite3';\nexport function openOne() { return new BetterDb(':memory:'); }\nexport function openTwo() { return new BetterDb(':memory:'); }`,
    ),
  );
  const addCmp = compareAgainstBaseline(addedEntry, baseEntry);
  assert(
    !addCmp.passed && addCmp.regressions.length === 1,
    'Ratchet must block newly added violation',
  );

  const godBase = groupFindingsToEntries(god801);
  const godGrew = groupFindingsToEntries(
    analyzeSourceText(
      'packages/shared-contracts/src/bad801.ts',
      `${lines801}\nexport const v801 = 801;`,
    ),
  );
  const growCmp = compareAgainstBaseline(godGrew, godBase);
  assert(
    !growCmp.passed && growCmp.regressions[0]?.kind === 'god-file-grew',
    'Ratchet must block existing god-file line growth',
  );

  const resolvedCmp = compareAgainstBaseline([], baseEntry);
  assert(
    resolvedCmp.passed && !resolvedCmp.strictPassed && resolvedCmp.resolved.length === 1,
    'Ratchet must detect resolved debt for pruning',
  );

  // 8. Rule 7 (no-db-layer-inversion): blocks value/dynamic db -> {ipc, runtime}, allows type-only & db -> db
  const dbInv = analyzeSourceText(
    'apps/desktop/client/shell/main/db/sampleRepo.ts',
    `
      import type { Foo } from '../ipc/fooIpc';
      import type { Bar } from '../runtime/barRuntime';
      import { ok } from './otherRepo';
      import { badIpc } from '../ipc/fooIpc';
      export async function badRt() { return import('../runtime/barRuntime'); }
    `,
  ).filter((f) => f.rule === 'no-db-layer-inversion');
  assert(
    dbInv.length === 2,
    `Rule 7 expected 2 db layer inversion hits (type-only allowed), got ${dbInv.length}`,
  );

  // 9. Rule 8 (no-main-process-import-cycle): Tarjan SCC catches value cycle and ignores type-only cycle
  const cycRes = analyzeMainProcessImportCycles(
    new Map([
      ['apps/desktop/client/shell/main/a.ts', `import { b } from './b'; export const a = b;`],
      ['apps/desktop/client/shell/main/b.ts', `import { a } from './a'; export const b = a;`],
      ['apps/desktop/client/shell/main/c.ts', `import type { d } from './d'; export const c = 1;`],
      ['apps/desktop/client/shell/main/d.ts', `import { c } from './c'; export type d = typeof c;`],
    ]),
  );
  assert(
    cycRes.maxSccSize === 2 && cycRes.findings.length === 2,
    `Rule 8 expected 1 SCC of size 2, got ${cycRes.maxSccSize}`,
  );

  // 10. Rule 9 (no-renderer-server-contract-import): blocks server/agent-only contract subpaths in renderer, allows agent/main & renderer-safe barrels
  const rendServerContracts = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/ServerLeak.ts',
    `
      import { x } from '@closure/shared-contracts/agent-tools';
      export { y } from '@closure/shared-contracts/server';
      import { z } from '@closure/shared-contracts/ipc/channelRegistry';
      export async function loadBad() { return import('@closure/shared-contracts/agent-tools'); }
      import { ok } from '@closure/shared-contracts';
      import { ok2 } from '@closure/shared-contracts/renderer';
    `,
  ).filter((f) => f.rule === 'no-renderer-server-contract-import');
  const mainServerContracts = analyzeSourceText(
    'apps/desktop/agent/src/runtime/okAgent.ts',
    `import { x } from '@closure/shared-contracts/agent-tools'; import { y } from '@closure/shared-contracts/server';`,
  ).filter((f) => f.rule === 'no-renderer-server-contract-import');
  assert(
    rendServerContracts.length === 4 && mainServerContracts.length === 0,
    `Rule 9 expected 4 renderer server-contract hits and 0 agent hits, got ${rendServerContracts.length}/${mainServerContracts.length}`,
  );

  // 11. Rule 10 (no-new-file-over-500-lines): flags 501..800L without double-counting >800L, ratchets line growth
  const lines500 = Array.from({ length: 500 }, (_, i) => `export const a${i} = ${i};`).join('\n');
  const lines501 = `${lines500}\nexport const a500 = 500;`;
  const r10Ok = analyzeSourceText('packages/shared-contracts/src/ok500.ts', lines500).filter(
    (f) => f.rule === 'no-new-file-over-500-lines',
  );
  const r10Bad = analyzeSourceText('packages/shared-contracts/src/bad501.ts', lines501).filter(
    (f) => f.rule === 'no-new-file-over-500-lines',
  );
  const r10NoDouble = analyzeSourceText('packages/shared-contracts/src/bad801.ts', lines801).filter(
    (f) => f.rule === 'no-new-file-over-500-lines',
  );
  assert(
    r10Ok.length === 0 &&
      r10Bad.length === 1 &&
      r10Bad[0].lines === 501 &&
      r10NoDouble.length === 0,
    `Rule 10 expected 500->0, 501->1, 801->0, got ${r10Ok.length}/${r10Bad.length}/${r10NoDouble.length}`,
  );
  const r10GrowCmp = compareAgainstBaseline(
    groupFindingsToEntries(
      analyzeSourceText(
        'packages/shared-contracts/src/bad501.ts',
        `${lines501}\nexport const a501 = 501;`,
      ),
    ),
    groupFindingsToEntries(r10Bad),
  );
  assert(
    !r10GrowCmp.passed && r10GrowCmp.regressions[0]?.kind === 'file-lines-grew',
    'Rule 10 ratchet must block existing 501..800L file growth',
  );

  // 12. Rule 11 (no-fluent-namespace-import): blocks namespace imports from @fluentui/*, lucide-react, @heroicons/*
  const nsBad = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Icons.tsx',
    `
      import * as Icons from '@fluentui/react-icons';
      import * as Lucide from 'lucide-react';
      import * as Hero from '@heroicons/react/24/outline';
      import type * as FluentTypes from '@fluentui/react-components';
      import { AddRegular } from '@fluentui/react-icons';
      export const x = [Icons, Lucide, Hero, AddRegular];
      export type T = typeof FluentTypes;
    `,
  ).filter((f) => f.rule === 'no-fluent-namespace-import');
  assert(nsBad.length === 3, `Rule 11 expected 3 namespace import hits, got ${nsBad.length}`);

  // 13. Rule 12 (no-direct-desktop-bridge): blocks window.closureDesktop in ui/src/** outside callDesktop.ts
  const bridgeBad = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Bridge.tsx',
    `
      type B = typeof window.closureDesktop;
      // window.closureDesktop.ping()
      export function a() { return window.closureDesktop?.ping(); }
      export function b() { return (globalThis as any).closureDesktop.pong(); }
      export function c() { const { closureDesktop } = window; return closureDesktop; }
    `,
  ).filter((f) => f.rule === 'no-direct-desktop-bridge');
  const bridgeExempt = analyzeSourceText(
    'apps/desktop/client/ui/src/shared/api/callDesktop.ts',
    `export function call() { return window.closureDesktop?.ping(); }`,
  ).filter((f) => f.rule === 'no-direct-desktop-bridge');
  assert(
    bridgeBad.length === 3 && bridgeExempt.length === 0,
    `Rule 12 expected 3 bridge hits & 0 in callDesktop.ts, got ${bridgeBad.length}/${bridgeExempt.length}`,
  );

  // 14. Rule 13 (no-bare-set-interval): blocks bare setInterval unless annotated with interval-guard-allow
  const intervalHits = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Poller.tsx',
    `
      // setInterval(() => {}, 1000)
      function localShadow(setInterval: (fn: () => void, ms: number) => void) { setInterval(() => {}, 100); }
      // interval-guard-allow: visual ticker synced with clock
      const okPrev = setInterval(() => {}, 1000);
      const okSame = window.setInterval(() => {}, 1000); // interval-guard-allow: heartbeat
      const bad1 = setInterval(() => {}, 500);
      const bad2 = globalThis.setInterval(() => {}, 500);
      export { okPrev, okSame, bad1, bad2, localShadow };
    `,
  ).filter((f) => f.rule === 'no-bare-set-interval');
  assert(
    intervalHits.length === 2,
    `Rule 13 expected 2 bare setInterval hits, got ${intervalHits.length}`,
  );

  // 15. Rule 14 (no-unwrapped-project-parse): blocks projectDocumentSchema.parse, allows safeParse & parseProjectDocumentLenient
  const parseHits = analyzeSourceText(
    'apps/desktop/client/shell/main/sync/sampleParse.ts',
    `
      import { projectDocumentSchema, projectDocumentSchema as docSchema } from '@closure/shared-contracts';
      export const ok1 = projectDocumentSchema.safeParse({});
      export const ok2 = parseProjectDocumentLenient({});
      export const bad1 = projectDocumentSchema.parse({});
      export const bad2 = docSchema['parse']({});
    `,
  ).filter((f) => f.rule === 'no-unwrapped-project-parse');
  assert(
    parseHits.length === 2,
    `Rule 14 expected 2 unwrapped project parse hits, got ${parseHits.length}`,
  );

  // 16. Rule 15 (no-raw-guarded-ipc-in-new-domain): catches raw registerGuardedIpc and flags mixed domainAction usage
  const rawIpcHits = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/newDomainIpc.ts',
    `
      import { registerGuardedIpc } from '../security/guardedIpc';
      import { createDomainActionRegistrar } from './domainActionRegistrar';
      export function register() {
        registerGuardedIpc('foo:bar', async () => 1);
        return createDomainActionRegistrar;
      }
    `,
  ).filter((f) => f.rule === 'no-raw-guarded-ipc-in-new-domain');
  assert(
    rawIpcHits.length === 1 &&
      rawIpcHits[0].symbol.includes('mixed-domain-action:registerGuardedIpc(foo:bar)'),
    `Rule 15 expected 1 mixed-domain-action raw IPC hit, got ${rawIpcHits.length} (${rawIpcHits[0]?.symbol})`,
  );

  // 17. Rule 16 (no-bare-app-get-version): blocks app/electronApp/electron.app.getVersion in shell/main/** outside appVersion.ts
  const appVerHits = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demoVersion.ts',
    `
      import { app, app as aliasedApp } from 'electron';
      import * as elec from 'electron';
      // app.getVersion()
      const doc = "electronApp.getVersion()";
      const pkg = { getVersion: () => '1.0.0' };
      export function readAll(electronApp: { getVersion?: () => string }, electron: { app?: { getVersion?: () => string } }) {
        return [
          pkg.getVersion(),
          app.getVersion(),
          aliasedApp?.getVersion?.(),
          electronApp?.getVersion?.(),
          electron.app?.getVersion(),
          elec.app.getVersion(),
        ];
      }
    `,
  ).filter((f) => f.rule === 'no-bare-app-get-version');
  assert(
    appVerHits.length === 5,
    `Rule 16 expected 5 bare app.getVersion hits, got ${appVerHits.length}`,
  );

  const appVerExempt = [
    ...analyzeSourceText(
      'apps/desktop/client/shell/main/appVersion.ts',
      `import { app } from 'electron'; export const v = () => app.getVersion();`,
    ),
    ...analyzeSourceText(
      'apps/desktop/client/shell/main/appVersion.test.ts',
      `import { app } from 'electron'; export const v = () => app.getVersion();`,
    ),
    ...analyzeSourceText(
      'apps/desktop/client/ui/src/features/demo/Version.ts',
      `export const v = (app: { getVersion: () => string }) => app.getVersion();`,
    ),
  ].filter((f) => f.rule === 'no-bare-app-get-version');
  assert(
    appVerExempt.length === 0,
    `Rule 16 exemption/scope check failed: got ${appVerExempt.length}`,
  );

  // 18. Rule 17 (no-new-sync-fs-in-main) — including alias without *Sync( literal, bracket access, destructuring
  const syncFsHits = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demoSync.ts',
    `
      import fs, { readFileSync, existsSync as hasFile } from 'node:fs';
      const { appendFileSync: appSync } = fs;
      // sync-fs-allow: boot path init
      export const ok1 = fs.readFileSync('/boot', 'utf8');
      export const ok2 = existsSync('/boot'); // sync-fs-allow: boot guard
      export const bad1 = readFileSync('/a', 'utf8');
      export const bad2 = fs.writeFileSync('/b', 'x');
      export const bad3 = hasFile('/c');
      export const bad4 = fs['statSync']('/d');
      export const bad5 = appSync('/e', 'y');
    `,
  ).filter((f) => f.rule === 'no-new-sync-fs-in-main');
  assert(syncFsHits.length === 5, `Rule 17 expected 5 sync fs hits, got ${syncFsHits.length}`);
  const syncFsAliasOnly = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/aliasOnly.ts',
    `import { readFileSync as rfs } from 'node:fs'; export const x = rfs('/a', 'utf8');`,
  ).filter((f) => f.rule === 'no-new-sync-fs-in-main');
  assert(
    syncFsAliasOnly.length === 1,
    `Rule 17 alias-only bypass check failed: got ${syncFsAliasOnly.length}`,
  );

  // 19. Rule 18 (no-new-non-core-appstore-slice) — blocks renamed slices, member calls, inline props
  const storeHits = analyzeSourceText(
    APPSTORE_PATH,
    `
      export const useAppStore = create()((...a) => ({
        ...createProjectSlice(...a),
        ...makeSneakySlice(...a),
        ...slices.buildExtra(...a),
        inlineFlag: true,
      }));
    `,
  ).filter((f) => f.rule === 'no-new-non-core-appstore-slice');
  assert(
    storeHits.length === 3,
    `Rule 18 expected 3 disallowed store entries, got ${storeHits.length}`,
  );

  // 20. Rule 19 (no-new-eager-import-in-main-index) — includes bare side-effect imports
  const eagerEntries = groupFindingsToEntries(
    analyzeSourceText(
      MAIN_INDEX_PATH,
      `
        import './sideEffectInit';
        import type { Foo } from './types';
        import { a } from './a';
        import { b } from './b';
        export const x = [a, b];
      `,
    ),
  ).filter((e) => e.rule === 'no-new-eager-import-in-main-index');
  assert(
    eagerEntries.length === 1 && eagerEntries[0].count === 3,
    `Rule 19 expected eager count 3 (incl side-effect), got ${eagerEntries[0]?.count}`,
  );

  // 21. Rule 20 (no-unwired-orphan-module) — symbol-level barrel propagation, dispose-only dynamic import, dead subgraph, pure type exclusion
  const orphanRes = analyzeMainOrphanModules(
    new Map([
      [
        MAIN_INDEX_PATH,
        `
          import { run } from './wired';
          import { liveFn } from './barrel';
          import { disposeAll } from './disposeOnly';
          const cfg = {
            disposeWorker: async () => {
              const mod = await import('./workerClient');
              if (mod.hasActiveWorker()) await mod.disposeWorker();
            },
          };
          run();
          liveFn();
          disposeAll();
          export { cfg };
        `,
      ],
      [
        'apps/desktop/client/shell/main/barrel/index.ts',
        `export * from './liveSub'; export * from './deadSub';`,
      ],
      ['apps/desktop/client/shell/main/barrel/liveSub.ts', `export function liveFn() {}`],
      ['apps/desktop/client/shell/main/barrel/deadSub.ts', `export function unusedSub() {}`],
      ['apps/desktop/client/shell/main/disposeOnly.ts', `export function disposeAll() {}`],
      [
        'apps/desktop/client/shell/main/workerClient.ts',
        `import { k } from './workerKernel'; export const hasActiveWorker = () => k(); export const disposeWorker = async () => {};`,
      ],
      ['apps/desktop/client/shell/main/workerKernel.ts', `export const k = () => false;`],
      ['apps/desktop/client/shell/main/wired.ts', `export function run() {}`],
      [
        'apps/desktop/client/shell/main/deadA.ts',
        `import { b } from './deadB'; export const a = () => b();`,
      ],
      ['apps/desktop/client/shell/main/deadB.ts', `export const b = () => 1;`],
      [
        'apps/desktop/client/shell/main/pureTypes.ts',
        `export interface Foo { id: string; }\nexport type Bar = Foo;`,
      ],
    ]),
  );
  assert(
    orphanRes.orphans.includes('apps/desktop/client/shell/main/barrel/deadSub.ts') &&
      !orphanRes.orphans.includes('apps/desktop/client/shell/main/barrel/liveSub.ts') &&
      orphanRes.orphans.includes('apps/desktop/client/shell/main/disposeOnly.ts') &&
      orphanRes.orphans.includes('apps/desktop/client/shell/main/workerClient.ts') &&
      orphanRes.orphans.includes('apps/desktop/client/shell/main/workerKernel.ts') &&
      orphanRes.orphans.includes('apps/desktop/client/shell/main/deadA.ts') &&
      orphanRes.orphans.includes('apps/desktop/client/shell/main/deadB.ts') &&
      !orphanRes.orphans.includes('apps/desktop/client/shell/main/wired.ts') &&
      !orphanRes.orphans.includes('apps/desktop/client/shell/main/pureTypes.ts'),
    `Rule 20 unexpected orphans: ${orphanRes.orphans.join(', ')}`,
  );

  // 22. Rule 21 (no-raw-os-shell-command): bans raw OS shell commands outside platform/adapter & posixProcess.ts
  const r21Bad = analyzeSourceText(
    'apps/desktop/client/shell/main/runtime/demo.ts',
    `
      import { execFile, spawn } from 'node:child_process';
      import path from 'node:path';
      // execFile('taskkill', ['/PID', '1'])
      const msg = 'Install xdg-open to open links.';
      export function bad() {
        execFile('taskkill', ['/PID', '1']);
        spawn('powershell.exe', ['-NoProfile']);
        execFile('/usr/bin/osascript', ['-e', '1']);
        return path.join('C:/Windows', 'System32', 'reg.exe');
      }
    `,
  ).filter((f) => f.rule === 'no-raw-os-shell-command');
  const r21Exempt = [
    ...analyzeSourceText(
      'apps/desktop/client/shell/main/platform/adapter/win32/demo.ts',
      `execFile('powershell.exe', []);`,
    ),
    ...analyzeSourceText(
      'packages/shared-contracts/src/platform/posixProcess.ts',
      `execFile('taskkill', []);`,
    ),
  ].filter((f) => f.rule === 'no-raw-os-shell-command');
  assert(
    r21Bad.length === 4 && r21Exempt.length === 0,
    `Rule 21 expected 4 raw OS shell hits & 0 exempt hits, got ${r21Bad.length}/${r21Exempt.length}`,
  );

  // 23. Rule 22 (no-electron-in-headless-packages) + upward layer inversion across L1-L5
  const r22L1 = analyzeSourceText(
    'packages/shell-core/src/bad.ts',
    `import { app } from 'electron'; import { x } from '@closure/pi-runtime-host/index'; export { app, x };`,
  );
  const r22L1Bw = analyzeSourceText(
    'packages/shell-core/src/badBw.ts',
    `export function mk(w: BrowserWindow) { return w; }`,
  ).filter((f) => f.rule === 'no-electron-in-headless-packages');
  const r22L4 = analyzeSourceText(
    'packages/media-research/src/bad.ts',
    `export function mk(w: BrowserWindow) { return w; }`,
  ).filter((f) => f.rule === 'no-electron-in-headless-packages');
  assert(
    r22L1.some((f) => f.rule === 'no-electron-in-headless-packages') &&
      r22L1.some(
        (f) => f.rule === 'no-db-layer-inversion' && f.symbol === 'layer-inversion:L1->L3',
      ) &&
      r22L1Bw.length === 1 &&
      r22L4.length === 1,
    `Rule 22 failed: L1=${r22L1.map((f) => f.rule).join(',')}, L1Bw=${r22L1Bw.length}, L4=${r22L4.length}`,
  );

  if (errors.length > 0) {
    throw new Error(`[check-architecture --self-test] FAILED:\n  - ${errors.join('\n  - ')}`);
  }
  return { passed: true, checks: 32 };
}

function buildBaselinePayload(scan) {
  return {
    schema: BASELINE_SCHEMA,
    godFileMaxLines: GOD_FILE_MAX_LINES,
    newFileMaxLines: NEW_FILE_MAX_LINES,
    totalViolations: scan.totalViolations,
    byRule: scan.byRule,
    entries: scan.entries,
  };
}

function runCli(argv) {
  const args = new Set(argv);
  const isJson = args.has('--json');
  const selfTest = args.has('--self-test');
  const captureBaseline = args.has('--capture-baseline');
  const updateBaseline = args.has('--update-baseline');
  const strictRatchet = args.has('--strict-ratchet');

  let baselineRel = DEFAULT_BASELINE_REL;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--baseline' && argv[i + 1]) baselineRel = argv[i + 1];
    if (argv[i] === '--timeout-ms' && argv[i + 1])
      timeoutMs = Number(argv[i + 1]) || DEFAULT_TIMEOUT_MS;
  }

  if (selfTest) {
    const res = runSelfTest();
    if (isJson) console.log(JSON.stringify({ mode: 'self-test', ...res }));
    else
      console.log(
        `[check-architecture] self-test PASS (${res.checks} AST & ratchet assertions verified)`,
      );
    return 0;
  }

  // Always run lightweight AST self-test first so broken scanner logic can never produce a false green
  runSelfTest();

  const scan = scanRepository(ROOT, { timeoutMs });
  const baselineAbs = path.resolve(ROOT, baselineRel);

  if (captureBaseline) {
    fs.mkdirSync(path.dirname(baselineAbs), { recursive: true });
    const payload = buildBaselinePayload(scan);
    fs.writeFileSync(baselineAbs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    if (isJson) {
      console.log(JSON.stringify({ mode: 'capture-baseline', baseline: baselineRel, ...scan }));
    } else {
      console.log(
        `[check-architecture] captured baseline (${scan.scannedFiles} files in ${scan.elapsedMs}ms): ` +
          `${scan.totalViolations} existing fingerprints -> ${baselineRel}`,
      );
      console.log(`[check-architecture] byRule:`, JSON.stringify(scan.byRule));
    }
    return 0;
  }

  if (!fs.existsSync(baselineAbs)) {
    throw new Error(
      `[check-architecture] Missing baseline file: ${baselineRel}. Run \`node scripts/check-architecture.mjs --capture-baseline\` once to initialize.`,
    );
  }

  const baseline = JSON.parse(fs.readFileSync(baselineAbs, 'utf8'));
  if (baseline?.schema !== BASELINE_SCHEMA || !Array.isArray(baseline.entries)) {
    throw new Error(`[check-architecture] Invalid baseline schema in ${baselineRel}`);
  }

  const cmp = compareAgainstBaseline(scan.entries, baseline.entries);

  if (updateBaseline) {
    if (!cmp.passed) {
      console.error(
        `[check-architecture] REFUSED --update-baseline: found ${cmp.regressions.length} new regression(s). ` +
          `Fix regressions instead of raising the ratchet (use --capture-baseline only after explicit architecture review).`,
      );
      for (const r of cmp.regressions.slice(0, 20)) {
        const a = r.actual;
        console.error(
          `  - [${r.kind}] [${a.rule}] ${a.file}:${a.line} (${a.symbol}) :: ${a.sample}`,
        );
      }
      return 1;
    }
    const payload = buildBaselinePayload(scan);
    fs.writeFileSync(baselineAbs, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    if (isJson) {
      console.log(
        JSON.stringify({ mode: 'update-baseline', pruned: cmp.resolved.length, ...scan }),
      );
    } else {
      console.log(
        `[check-architecture] ratchet tightened (${cmp.resolved.length} resolved debt item(s) pruned) -> ${baselineRel} ` +
          `(${scan.totalViolations} remaining, ${scan.elapsedMs}ms)`,
      );
    }
    return 0;
  }

  const passed = strictRatchet ? cmp.strictPassed : cmp.passed;
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          mode: strictRatchet ? 'strict-ratchet' : 'check',
          passed,
          scannedFiles: scan.scannedFiles,
          elapsedMs: scan.elapsedMs,
          totalViolations: scan.totalViolations,
          byRule: scan.byRule,
          regressions: cmp.regressions,
          resolved: cmp.resolved,
        },
        null,
        2,
      ),
    );
  } else {
    if (cmp.regressions.length > 0) {
      console.error(
        `[check-architecture] FAIL (${scan.scannedFiles} files in ${scan.elapsedMs}ms): ` +
          `${cmp.regressions.length} new architectural regression(s) detected!`,
      );
      for (const r of cmp.regressions.slice(0, 40)) {
        const a = r.actual;
        const extra =
          r.kind === 'god-file-grew' || r.kind === 'file-lines-grew'
            ? ` (${r.baseline.maxLines} -> ${a.maxLines} lines)`
            : r.kind === 'count-increased'
              ? ` (count ${r.baseline.count} -> ${a.count})`
              : '';
        console.error(
          `  - [${r.kind}] [${a.rule}] ${a.file}:${a.line} (${a.symbol})${extra} :: ${a.sample}`,
        );
      }
      if (cmp.regressions.length > 40) {
        console.error(`  ... and ${cmp.regressions.length - 40} more`);
      }
    } else {
      const ruleCount = Object.keys(scan.byRule).length;
      console.log(
        `[check-architecture] PASS (${scan.scannedFiles} files in ${scan.elapsedMs}ms | ` +
          `baseline debt: ${scan.totalViolations} across ${ruleCount} rules, max main SCC: ${scan.mainCycles?.maxSccSize ?? 0}, 0 regressions)`,
      );
    }

    if (cmp.resolved.length > 0) {
      const level = strictRatchet ? 'FAIL (strict-ratchet)' : 'INFO (ratchet-shrinkable)';
      console.warn(
        `[check-architecture] ${level}: ${cmp.resolved.length} baseline debt item(s) eliminated/shrunk! ` +
          `Run \`node scripts/check-architecture.mjs --update-baseline\` to lock in the improvement.`,
      );
      for (const r of cmp.resolved.slice(0, 10)) {
        const b = r.baseline;
        console.warn(`  - [${r.kind}] [${b.rule}] ${b.file} (${b.symbol})`);
      }
    }
  }

  return passed ? 0 : 1;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
