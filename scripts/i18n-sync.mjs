#!/usr/bin/env node
/**
 * Closure 0.5.0 — Comment-Preserving 10-Locale YAML AST Sync & Dead-Key Tool (`scripts/i18n-sync.mjs`)
 *
 * Powered by `yaml@^2.9.1` (`parseDocument` AST) to preserve `#` developer comments,
 * formatting, and baseline key ordering across all 10 LTR locales.
 *
 * Modes:
 *   --check            Validate all locales against `zh-CN` baseline:
 *                      file parity, YAML syntax, zero collisions, leaf key & type parity,
 *                      `{var}` placeholder parity, non-empty values, and key order alignment.
 *   --sync             Align target locales' YAML structure & key order with `zh-CN` baseline
 *                      using `parseDocument` AST (preserves `#` comments and existing translations).
 *                      Optional: `--prune-extra` removes keys absent from `zh-CN` baseline;
 *                      `--overlay <json>` supplies translations for missing keys.
 *   --report-dead      Scan UI/shell/agent sources for referenced i18n keys and report unreferenced
 *                      dead leaf keys (read-only; respects dynamic template prefixes & protected roots).
 *                      Optional: `--fail-on-dead` exits with code 1 when dead key count > 0.
 *   --prune-unused     Remove confirmed dead leaf keys from all locales via AST (`--dry-run` supported).
 *
 * Common options:
 *   --locales a,b      Restrict target locales (comma-separated).
 *   --timeout-ms N     Hard timeout fuse in ms (default: 120000 = 120s).
 *   --dry-run          Preview changes without writing files (for `--sync` / `--prune-unused`).
 *   --json             Emit machine-readable JSON summary to stdout.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const UI_I18N_DIR = path.join(
  REPO_ROOT,
  'apps',
  'desktop',
  'client',
  'ui',
  'src',
  'shared',
  'i18n',
);

export const BASELINE_LOCALE = 'zh-CN';
export const TARGET_10_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
];

const requireFromUi = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'ui', 'package.json'),
);
const yaml = requireFromUi('yaml');
const { isMap, isSeq, isScalar, Pair } = yaml;

const UTF8_BOM = 0xfeff;
const PLACEHOLDER_RE = /\{(\w+)\}/g;
const DEFAULT_TIMEOUT_MS = 120_000;
const HEARTBEAT_INTERVAL_MS = 5_000;

/** Top-level & sub-tree namespaces consumed dynamically via raw YAML / helper maps / contract test lists (never pruned as dead). */
const PROTECTED_DYNAMIC_PREFIXES = [
  'guide.',
  'panel.',
  'fluent.',
  'shortcuts.',
  'atlas.',
  'characterGraph.',
  'agyTextAgent.',
  'decon.',
  'materials.chapter.',
  'materials.provenance.',
  'usageBilling.',
  'writing.review.pauseKind.',
  'writing.review.final.',
  'writing.outcome.',
  'chain.',
  'agent.reviewFinalAccepted',
  'agent.reviewWordCount',
];

/** Single-segment dynamic roots (e.g. `settings.${labelKey}` protects `settings.foo`, not unrelated deep subtrees). */
const SINGLE_SEGMENT_DYNAMIC_ROOTS = new Set([
  'settings.',
  'workbench.',
  'embeddingSettings.',
  'authorCalendar.',
  'nav.',
  'workspaceSearch.',
  'errorBoundary.',
  'searchBoostResearch.',
  'searchBoostXSettings.',
]);

/** Source files containing non-i18n domain path templates like `materials.${id}` or `assets.${group}.${id}`. */
const NON_I18N_TEMPLATE_FILES = new Set([
  'packages/shared-contracts/src/contracts/safe-delete.ts',
  'apps/desktop/client/shell/main/runtime/deepInquiry/branchStructuredMerge.ts',
  'apps/desktop/client/ui/src/features/safe-delete/SafeDeleteModal.tsx',
]);

const SOURCE_SCAN_DIRS = [
  'apps/desktop/client/ui/src',
  'apps/desktop/client/shell/main',
  'apps/desktop/client/shell/preload',
  'apps/desktop/agent/src',
  'packages/shared-contracts/src',
];

const TEST_LITERAL_SCAN_DIRS = ['apps/desktop/client/ui/test', 'apps/desktop/client/shell/test'];

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'out',
  'release',
  '.git',
  '__fixtures__',
  'fixtures',
]);

function createGuard(timeoutMs, label) {
  const startedAt = Date.now();
  let lastHeartbeat = startedAt;
  return {
    check(contextInfo) {
      const now = Date.now();
      if (now - startedAt > timeoutMs) {
        const msg = `[i18n-sync] TIMEOUT after ${timeoutMs}ms during ${label} (${contextInfo})`;
        process.stderr.write(`${msg}\n`);
        throw new Error(msg);
      }
      if (now - lastHeartbeat >= HEARTBEAT_INTERVAL_MS) {
        lastHeartbeat = now;
        const sec = ((now - startedAt) / 1000).toFixed(1);
        process.stderr.write(`[i18n-sync] heartbeat ${sec}s | ${label}: ${contextInfo}\n`);
      }
    },
    elapsedMs() {
      return Date.now() - startedAt;
    },
  };
}

function stripBom(text) {
  return text.charCodeAt(0) === UTF8_BOM ? text.slice(1) : text;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function isEmptyOrCommentOnlyYaml(text) {
  return text.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
}

function extractPlaceholders(str) {
  const counts = new Map();
  PLACEHOLDER_RE.lastIndex = 0;
  let match;
  while ((match = PLACEHOLDER_RE.exec(str)) !== null) {
    const name = match[1];
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k}:${n}`)
    .join(',');
}

function parseYamlAst(filePath) {
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  if (isEmptyOrCommentOnlyYaml(raw)) {
    const emptyDoc = yaml.parseDocument('{}\n');
    return { doc: emptyDoc, js: {}, raw, eol };
  }
  const docs = yaml.parseAllDocuments(raw, { keepSourceTokens: false });
  if (docs.length > 1) {
    throw new Error('multiple YAML documents in single file');
  }
  const doc = docs[0];
  if (!doc) {
    yaml.parse(raw);
    throw new Error('invalid or directive-only YAML stream');
  }
  if (doc.errors.length > 0) {
    throw doc.errors[0];
  }
  const js = doc.contents === null ? {} : doc.toJS();
  if (js !== undefined && js !== null && !isPlainObject(js)) {
    throw new Error('top-level YAML value must be a mapping object');
  }
  return { doc, js: js ?? {}, raw, eol };
}

function collectLeavesOrdered(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    if (isPlainObject(v)) {
      collectLeavesOrdered(v, fullKey, out);
    } else {
      out.set(fullKey, v);
    }
  }
  return out;
}

function collectMapKeyOrder(node, prefix = '', out = new Map()) {
  if (!isMap(node)) return out;
  const keys = [];
  for (const item of node.items) {
    const keyStr = String(isScalar(item.key) ? item.key.value : item.key);
    keys.push(keyStr);
    const fullKey = prefix ? `${prefix}.${keyStr}` : keyStr;
    if (isMap(item.value)) {
      collectMapKeyOrder(item.value, fullKey, out);
    }
  }
  out.set(prefix || '<root>', keys);
  return out;
}

function deepMergeWithCollisionCheck(target, source, fileName, keyOrigin, collisions, prefix = '') {
  for (const [key, val] of Object.entries(source)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (Object.prototype.hasOwnProperty.call(target, key)) {
      if (isPlainObject(target[key]) && isPlainObject(val)) {
        deepMergeWithCollisionCheck(target[key], val, fileName, keyOrigin, collisions, fullKey);
      } else {
        collisions.push(
          `${fullKey} (in "${keyOrigin.get(fullKey) ?? '<unknown>'}" and "${fileName}")`,
        );
      }
    } else if (isPlainObject(val)) {
      target[key] = {};
      keyOrigin.set(fullKey, fileName);
      deepMergeWithCollisionCheck(target[key], val, fileName, keyOrigin, collisions, fullKey);
    } else {
      target[key] = val;
      keyOrigin.set(fullKey, fileName);
    }
  }
}

function listYamlFiles(localeDir) {
  return fs
    .readdirSync(localeDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.yaml'))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
}

function discoverLocales() {
  return fs
    .readdirSync(UI_I18N_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && TARGET_10_LOCALES.includes(d.name))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
}

function loadLocaleData(locale, guard) {
  const localeDir = path.join(UI_I18N_DIR, locale);
  const files = listYamlFiles(localeDir);
  const perFile = new Map();
  const parseErrors = [];
  const collisions = [];
  const merged = {};
  const keyOrigin = new Map();

  for (const file of files) {
    guard.check(`load ${locale}/${file}`);
    const fullPath = path.join(localeDir, file);
    try {
      const parsed = parseYamlAst(fullPath);
      const leaves = collectLeavesOrdered(parsed.js);
      const keyOrder = collectMapKeyOrder(parsed.doc.contents);
      perFile.set(file, { ...parsed, fullPath, leaves, keyOrder });
      deepMergeWithCollisionCheck(merged, parsed.js, file, keyOrigin, collisions);
    } catch (err) {
      parseErrors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    locale,
    localeDir,
    files,
    perFile,
    parseErrors,
    collisions,
    mergedLeaves: collectLeavesOrdered(merged),
  };
}

/**
 * Recursively align `targetMap` AST node to match `baseMap` structure & key order,
 * preserving existing target scalar/seq values and all YAML `#` comments.
 */
function alignMapAst(baseMap, targetDoc, targetMap, ctx) {
  const { prefix, overlay, pruneExtra, stats } = ctx;
  const existingByKey = new Map();
  for (const pair of targetMap.items) {
    const k = String(isScalar(pair.key) ? pair.key.value : pair.key);
    existingByKey.set(k, pair);
  }

  const nextItems = [];
  const baseKeys = new Set();

  for (const basePair of baseMap.items) {
    const k = String(isScalar(basePair.key) ? basePair.key.value : basePair.key);
    baseKeys.add(k);
    const fullKey = prefix ? `${prefix}.${k}` : k;
    const existingPair = existingByKey.get(k);

    if (isMap(basePair.value)) {
      if (existingPair && isMap(existingPair.value)) {
        alignMapAst(basePair.value, targetDoc, existingPair.value, {
          ...ctx,
          prefix: fullKey,
        });
        nextItems.push(existingPair);
      } else {
        const newSubMap = targetDoc.createNode({});
        if (basePair.value.flow) newSubMap.flow = false;
        alignMapAst(basePair.value, targetDoc, newSubMap, {
          ...ctx,
          prefix: fullKey,
        });
        const newKeyNode = targetDoc.createNode(k);
        if (basePair.key?.commentBefore) newKeyNode.commentBefore = basePair.key.commentBefore;
        const newPair = new Pair(newKeyNode, newSubMap);
        if (existingPair) {
          stats.typeReplaced++;
        } else {
          stats.addedBranches++;
        }
        nextItems.push(newPair);
      }
    } else if (existingPair && !isMap(existingPair.value)) {
      // Preserve existing translated value & comments verbatim
      if (overlay && Object.prototype.hasOwnProperty.call(overlay, fullKey)) {
        const desired = overlay[fullKey];
        const currentJs = existingPair.value?.toJS
          ? existingPair.value.toJS()
          : existingPair.value?.value;
        if (JSON.stringify(currentJs) !== JSON.stringify(desired)) {
          const valNode = targetDoc.createNode(desired);
          if (existingPair.value?.comment) valNode.comment = existingPair.value.comment;
          existingPair.value = valNode;
          stats.updatedValues++;
        }
      }
      nextItems.push(existingPair);
    } else {
      const fallbackVal =
        overlay && Object.prototype.hasOwnProperty.call(overlay, fullKey)
          ? overlay[fullKey]
          : basePair.value?.toJS
            ? basePair.value.toJS()
            : basePair.value?.value;
      const newKeyNode = targetDoc.createNode(k);
      if (basePair.key?.commentBefore) newKeyNode.commentBefore = basePair.key.commentBefore;
      const newValNode = targetDoc.createNode(fallbackVal);
      if (basePair.value?.comment) newValNode.comment = basePair.value.comment;
      nextItems.push(new Pair(newKeyNode, newValNode));
      stats.addedLeaves++;
    }
  }

  for (const pair of targetMap.items) {
    const k = String(isScalar(pair.key) ? pair.key.value : pair.key);
    if (!baseKeys.has(k)) {
      if (pruneExtra) {
        stats.prunedExtra++;
      } else {
        nextItems.push(pair);
      }
    }
  }

  // Detect key reordering
  const beforeOrder = targetMap.items.map((p) => String(isScalar(p.key) ? p.key.value : p.key));
  const afterOrder = nextItems.map((p) => String(isScalar(p.key) ? p.key.value : p.key));
  if (
    beforeOrder.length === afterOrder.length &&
    beforeOrder.some((k, idx) => k !== afterOrder[idx])
  ) {
    stats.reorderedMaps++;
  }

  targetMap.items = nextItems;
}

function runCheck(opts, guard) {
  const baseline = loadLocaleData(BASELINE_LOCALE, guard);
  const discovered = discoverLocales();
  const errors = [];

  for (const req of TARGET_10_LOCALES) {
    if (!discovered.includes(req)) {
      errors.push(`missing required locale directory: ${req}`);
    }
  }
  for (const err of baseline.parseErrors) errors.push(`[${BASELINE_LOCALE}] parse error: ${err}`);
  for (const col of baseline.collisions) errors.push(`[${BASELINE_LOCALE}] collision: ${col}`);

  const localeReports = {};
  for (const locale of discovered) {
    if (opts.onlyLocales && !opts.onlyLocales.has(locale)) continue;
    const loaded = locale === BASELINE_LOCALE ? baseline : loadLocaleData(locale, guard);
    const localeErrors = [];

    for (const err of loaded.parseErrors) localeErrors.push(`parse error: ${err}`);
    for (const col of loaded.collisions) localeErrors.push(`collision: ${col}`);

    const baseFileSet = new Set(baseline.files);
    const targetFileSet = new Set(loaded.files);
    const missingFiles = baseline.files.filter((f) => !targetFileSet.has(f));
    const extraFiles = loaded.files.filter((f) => !baseFileSet.has(f));
    if (missingFiles.length > 0) localeErrors.push(`missing files: ${missingFiles.join(', ')}`);
    if (extraFiles.length > 0) localeErrors.push(`extra files: ${extraFiles.join(', ')}`);

    let missingKeys = 0;
    let extraKeys = 0;
    let typeMismatches = 0;
    let placeholderMismatches = 0;
    let emptyStrings = 0;
    let orderMismatches = 0;
    const samples = [];

    for (const file of baseline.files) {
      const baseFile = baseline.perFile.get(file);
      const targetFile = loaded.perFile.get(file);
      if (!baseFile || !targetFile) continue;

      for (const [keyPath, baseVal] of baseFile.leaves.entries()) {
        if (!targetFile.leaves.has(keyPath)) {
          missingKeys++;
          if (samples.length < 15) samples.push(`missing ${file}:${keyPath}`);
          continue;
        }
        const targetVal = targetFile.leaves.get(keyPath);
        if (
          Array.isArray(baseVal) !== Array.isArray(targetVal) ||
          typeof baseVal !== typeof targetVal
        ) {
          typeMismatches++;
          if (samples.length < 15) samples.push(`type mismatch ${file}:${keyPath}`);
          continue;
        }
        if (typeof baseVal === 'string' && typeof targetVal === 'string') {
          if (baseVal.trim().length > 0 && targetVal.trim().length === 0) {
            emptyStrings++;
            if (samples.length < 15) samples.push(`empty ${file}:${keyPath}`);
          }
          const bPh = extractPlaceholders(baseVal);
          const tPh = extractPlaceholders(targetVal);
          if (bPh !== tPh) {
            placeholderMismatches++;
            if (samples.length < 15) {
              samples.push(`placeholder ${file}:${keyPath} (expected [${bPh}], got [${tPh}])`);
            }
          }
        }
      }

      for (const keyPath of targetFile.leaves.keys()) {
        if (!baseFile.leaves.has(keyPath)) {
          extraKeys++;
          if (samples.length < 15) samples.push(`extra ${file}:${keyPath}`);
        }
      }

      if (opts.checkOrder) {
        for (const [mapPath, baseKeys] of baseFile.keyOrder.entries()) {
          const targetKeys = targetFile.keyOrder.get(mapPath);
          if (!targetKeys) continue;
          if (
            baseKeys.length === targetKeys.length &&
            baseKeys.some((k, idx) => k !== targetKeys[idx])
          ) {
            orderMismatches++;
            if (samples.length < 15) samples.push(`key order ${file}:${mapPath}`);
          }
        }
      }
    }

    if (missingKeys > 0) localeErrors.push(`${missingKeys} missing key(s)`);
    if (extraKeys > 0) localeErrors.push(`${extraKeys} extra key(s)`);
    if (typeMismatches > 0) localeErrors.push(`${typeMismatches} type mismatch(es)`);
    if (placeholderMismatches > 0)
      localeErrors.push(`${placeholderMismatches} placeholder mismatch(es)`);
    if (emptyStrings > 0) localeErrors.push(`${emptyStrings} empty string(s)`);
    if (orderMismatches > 0) localeErrors.push(`${orderMismatches} key-order drift(s)`);
    for (const s of samples) localeErrors.push(`  sample: ${s}`);

    localeReports[locale] = {
      ok: localeErrors.length === 0,
      files: loaded.files.length,
      leafKeys: loaded.mergedLeaves.size,
      missingFiles: missingFiles.length,
      extraFiles: extraFiles.length,
      missingKeys,
      extraKeys,
      typeMismatches,
      placeholderMismatches,
      emptyStrings,
      orderMismatches,
      collisions: loaded.collisions.length,
      errors: localeErrors,
    };
    for (const e of localeErrors) errors.push(`[${locale}] ${e}`);
  }

  return {
    mode: 'check',
    ok: errors.length === 0,
    elapsedMs: guard.elapsedMs(),
    baselineFiles: baseline.files.length,
    baselineLeafCount: baseline.mergedLeaves.size,
    locales: localeReports,
    errors,
  };
}

function runSync(opts, guard) {
  const baseline = loadLocaleData(BASELINE_LOCALE, guard);
  if (baseline.parseErrors.length > 0 || baseline.collisions.length > 0) {
    throw new Error(
      `Baseline ${BASELINE_LOCALE} has errors: ${[...baseline.parseErrors, ...baseline.collisions].join('; ')}`,
    );
  }

  let overlayAll = {};
  if (opts.overlayPath) {
    overlayAll = JSON.parse(fs.readFileSync(path.resolve(opts.overlayPath), 'utf8'));
  }

  const targetLocales = TARGET_10_LOCALES.filter((l) => {
    if (l === BASELINE_LOCALE && !opts.includeBaseline) return false;
    if (opts.onlyLocales && !opts.onlyLocales.has(l)) return false;
    return true;
  });

  const summary = {};
  for (const locale of targetLocales) {
    const localeDir = path.join(UI_I18N_DIR, locale);
    fs.mkdirSync(localeDir, { recursive: true });
    const localeOverlay = overlayAll[locale] ?? null;
    const stats = {
      filesUpdated: 0,
      filesCreated: 0,
      addedLeaves: 0,
      addedBranches: 0,
      updatedValues: 0,
      reorderedMaps: 0,
      prunedExtra: 0,
      typeReplaced: 0,
    };

    for (const file of baseline.files) {
      guard.check(`sync ${locale}/${file}`);
      const baseEntry = baseline.perFile.get(file);
      const targetPath = path.join(localeDir, file);
      const existed = fs.existsSync(targetPath);

      let targetDoc;
      let originalRaw = '';
      if (existed) {
        const parsed = parseYamlAst(targetPath);
        targetDoc = parsed.doc;
        originalRaw = parsed.raw;
        if (!isMap(targetDoc.contents)) {
          targetDoc.contents = targetDoc.createNode({});
        }
      } else {
        targetDoc = yaml.parseDocument('{}\n');
        targetDoc.contents.flow = false;
        if (baseEntry.doc.commentBefore) {
          targetDoc.commentBefore = baseEntry.doc.commentBefore;
        }
      }

      if (isMap(baseEntry.doc.contents) && isMap(targetDoc.contents)) {
        // Ensure block style when adding keys to an empty/flow map
        if (!existed) targetDoc.contents.flow = false;
        alignMapAst(baseEntry.doc.contents, targetDoc, targetDoc.contents, {
          prefix: '',
          overlay: localeOverlay,
          pruneExtra: opts.pruneExtra,
          stats,
        });
      }

      const nextRaw = targetDoc.toString({ lineWidth: 0 });
      if (!existed || nextRaw !== originalRaw) {
        if (!opts.dryRun) {
          fs.writeFileSync(targetPath, nextRaw, 'utf8');
        }
        if (existed) stats.filesUpdated++;
        else stats.filesCreated++;
      }
    }

    summary[locale] = stats;
  }

  return {
    mode: 'sync',
    ok: true,
    dryRun: opts.dryRun,
    elapsedMs: guard.elapsedMs(),
    locales: summary,
  };
}

function collectSourceFilesIn(dirs, guard) {
  const files = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    guard.check(`scan dir ${path.relative(REPO_ROOT, dir)}`);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) {
        files.push(full);
      }
    }
  }
  for (const rel of dirs) {
    walk(path.join(REPO_ROOT, rel));
  }
  return files;
}

function scanReferencedKeys(guard) {
  const sourceFiles = collectSourceFilesIn(SOURCE_SCAN_DIRS, guard);
  const testFiles = collectSourceFilesIn(TEST_LITERAL_SCAN_DIRS, guard);
  const literalKeys = new Set();
  const dynamicPrefixes = new Set(PROTECTED_DYNAMIC_PREFIXES);
  const standaloneStrings = new Set();

  const literalRe = /['"`]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+)['"`]/g;
  // Match dot-ending, underscore/hyphen-ending, and camelCase template prefixes: e.g. `foo.bar_${x}`, `foo.mode${x}`
  const templatePrefixRe = /`([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]*)+)\$\{/g;
  const templateTopPrefixRe = /`([a-zA-Z][a-zA-Z0-9_-]*[._-])\$\{/g;
  const concatPrefixRe = /['"]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]*)+)['"]\s*\+/g;
  const prefixPropRe =
    /\b(?:prefix|keyPrefix|i18nPrefix|keyBase|i18nBase|nsPrefix)\s*[:=]\s*['"]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)['"]/g;
  const jsxPrefixAttrRe =
    /\b(?:i18nPrefix|keyPrefix|prefix|keyBase)=['"]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)['"]/g;
  const joinDotRe =
    /\[\s*['"]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)['"]\s*,[^\]]*\]\.join\(\s*['"]\.['"]\s*\)/g;
  const getRawRe =
    /\b(?:getRaw|tArray|tList|tObject|hasKey|exists)\s*\(\s*['"]([a-zA-Z][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*)['"]/g;

  for (let i = 0; i < sourceFiles.length; i++) {
    const file = sourceFiles[i];
    if (i % 100 === 0) {
      guard.check(`scan source ${i}/${sourceFiles.length}`);
    }
    const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    let m;
    literalRe.lastIndex = 0;
    while ((m = literalRe.exec(text)) !== null) {
      literalKeys.add(m[1]);
      standaloneStrings.add(m[1]);
    }
    if (!NON_I18N_TEMPLATE_FILES.has(rel)) {
      templatePrefixRe.lastIndex = 0;
      while ((m = templatePrefixRe.exec(text)) !== null) {
        if (!SINGLE_SEGMENT_DYNAMIC_ROOTS.has(m[1])) dynamicPrefixes.add(m[1]);
      }
      templateTopPrefixRe.lastIndex = 0;
      while ((m = templateTopPrefixRe.exec(text)) !== null) {
        if (!SINGLE_SEGMENT_DYNAMIC_ROOTS.has(m[1])) dynamicPrefixes.add(m[1]);
      }
      concatPrefixRe.lastIndex = 0;
      while ((m = concatPrefixRe.exec(text)) !== null) {
        if (!SINGLE_SEGMENT_DYNAMIC_ROOTS.has(m[1])) dynamicPrefixes.add(m[1]);
      }
    }
    prefixPropRe.lastIndex = 0;
    while ((m = prefixPropRe.exec(text)) !== null) {
      dynamicPrefixes.add(m[1].endsWith('.') ? m[1] : `${m[1]}.`);
    }
    jsxPrefixAttrRe.lastIndex = 0;
    while ((m = jsxPrefixAttrRe.exec(text)) !== null) {
      dynamicPrefixes.add(m[1].endsWith('.') ? m[1] : `${m[1]}.`);
    }
    joinDotRe.lastIndex = 0;
    while ((m = joinDotRe.exec(text)) !== null) {
      dynamicPrefixes.add(`${m[1]}.`);
    }
    getRawRe.lastIndex = 0;
    while ((m = getRawRe.exec(text)) !== null) {
      dynamicPrefixes.add(`${m[1]}.`);
      literalKeys.add(m[1]);
    }
  }

  // Protect exact literal keys referenced in tests without letting test mocks inject wildcard prefixes.
  for (let i = 0; i < testFiles.length; i++) {
    if (i % 100 === 0) {
      guard.check(`scan tests ${i}/${testFiles.length}`);
    }
    const text = fs.readFileSync(testFiles[i], 'utf8');
    let m;
    literalRe.lastIndex = 0;
    while ((m = literalRe.exec(text)) !== null) {
      literalKeys.add(m[1]);
    }
  }

  return {
    scannedFiles: sourceFiles.length + testFiles.length,
    literalKeys,
    dynamicPrefixes,
    standaloneStrings,
  };
}

function matchesSingleSegmentDynamicRoot(keyPath) {
  for (const root of SINGLE_SEGMENT_DYNAMIC_ROOTS) {
    if (keyPath.startsWith(root) && !keyPath.slice(root.length).includes('.')) return true;
  }
  return false;
}

function findDeadKeys(guard) {
  const baseline = loadLocaleData(BASELINE_LOCALE, guard);
  const refs = scanReferencedKeys(guard);
  const prefixList = [...refs.dynamicPrefixes];

  const deadByFile = {};
  let totalDead = 0;

  for (const [file, entry] of baseline.perFile.entries()) {
    const fileDead = [];
    for (const keyPath of entry.leaves.keys()) {
      if (refs.literalKeys.has(keyPath)) continue;
      if (matchesSingleSegmentDynamicRoot(keyPath)) continue;
      if (prefixList.some((p) => keyPath.startsWith(p))) continue;
      const parts = keyPath.split('.');
      let ancestorReferenced = false;
      for (let i = 2; i < parts.length; i++) {
        if (refs.standaloneStrings.has(parts.slice(0, i).join('.'))) {
          ancestorReferenced = true;
          break;
        }
      }
      if (ancestorReferenced) continue;
      fileDead.push(keyPath);
    }
    if (fileDead.length > 0) {
      deadByFile[file] = fileDead;
      totalDead += fileDead.length;
    }
  }

  return {
    scannedFiles: refs.scannedFiles,
    baselineLeafCount: baseline.mergedLeaves.size,
    literalMatchPool: refs.literalKeys.size,
    dynamicPrefixCount: prefixList.length,
    totalDead,
    deadByFile,
  };
}

function deleteKeyPathFromDoc(doc, keyPath) {
  const segments = keyPath.split('.');
  const stack = [];
  let cursor = doc.contents;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!isMap(cursor)) return false;
    const seg = segments[i];
    const pair = cursor.items.find((p) => String(isScalar(p.key) ? p.key.value : p.key) === seg);
    if (!pair || !isMap(pair.value)) return false;
    stack.push({ map: cursor, key: seg });
    cursor = pair.value;
  }
  if (!isMap(cursor)) return false;
  const leafKey = segments[segments.length - 1];
  const idx = cursor.items.findIndex(
    (p) => String(isScalar(p.key) ? p.key.value : p.key) === leafKey,
  );
  if (idx === -1) return false;
  cursor.items.splice(idx, 1);

  // Prune now-empty ancestor maps bottom-up
  for (let i = stack.length - 1; i >= 0; i--) {
    const { map, key } = stack[i];
    const pairIdx = map.items.findIndex(
      (p) => String(isScalar(p.key) ? p.key.value : p.key) === key,
    );
    if (
      pairIdx !== -1 &&
      isMap(map.items[pairIdx].value) &&
      map.items[pairIdx].value.items.length === 0
    ) {
      map.items.splice(pairIdx, 1);
    }
  }
  return true;
}

function runPruneUnused(opts, guard) {
  const report = findDeadKeys(guard);
  const locales = TARGET_10_LOCALES.filter((l) => !opts.onlyLocales || opts.onlyLocales.has(l));
  const prunedPerLocale = {};

  for (const locale of locales) {
    let removedCount = 0;
    for (const [file, keys] of Object.entries(report.deadByFile)) {
      guard.check(`prune ${locale}/${file}`);
      const fullPath = path.join(UI_I18N_DIR, locale, file);
      if (!fs.existsSync(fullPath)) continue;
      const parsed = parseYamlAst(fullPath);
      let fileChanged = false;
      for (const k of keys) {
        if (deleteKeyPathFromDoc(parsed.doc, k)) {
          removedCount++;
          fileChanged = true;
        }
      }
      if (fileChanged && !opts.dryRun) {
        fs.writeFileSync(fullPath, parsed.doc.toString({ lineWidth: 0 }), 'utf8');
      }
    }
    prunedPerLocale[locale] = removedCount;
  }

  return {
    mode: 'prune-unused',
    ok: true,
    dryRun: opts.dryRun,
    elapsedMs: guard.elapsedMs(),
    ...report,
    prunedPerLocale,
  };
}

function parseArgs(argv) {
  const opts = {
    mode: 'check',
    onlyLocales: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    dryRun: false,
    pruneExtra: false,
    checkOrder: false,
    includeBaseline: false,
    failOnDead: false,
    overlayPath: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.mode = 'check';
    else if (arg === '--sync') opts.mode = 'sync';
    else if (arg === '--report-dead') opts.mode = 'report-dead';
    else if (arg === '--prune-unused') opts.mode = 'prune-unused';
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--prune-extra') opts.pruneExtra = true;
    else if (arg === '--check-order') opts.checkOrder = true;
    else if (arg === '--include-baseline') opts.includeBaseline = true;
    else if (arg === '--fail-on-dead') opts.failOnDead = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--overlay' && argv[i + 1]) opts.overlayPath = argv[++i];
    else if (arg === '--timeout-ms' && argv[i + 1])
      opts.timeoutMs = Math.max(1000, Number(argv[++i]) || DEFAULT_TIMEOUT_MS);
    else if (arg === '--locales' && argv[i + 1]) {
      opts.onlyLocales = new Set(
        argv[++i]
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      );
    }
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const guard = createGuard(opts.timeoutMs, opts.mode);

  let result;
  if (opts.mode === 'check') {
    result = runCheck(opts, guard);
  } else if (opts.mode === 'sync') {
    result = runSync(opts, guard);
  } else if (opts.mode === 'report-dead') {
    const report = findDeadKeys(guard);
    const ok = opts.failOnDead ? report.totalDead === 0 : true;
    result = {
      mode: 'report-dead',
      ok,
      failOnDead: opts.failOnDead,
      elapsedMs: guard.elapsedMs(),
      ...report,
    };
  } else if (opts.mode === 'prune-unused') {
    result = runPruneUnused(opts, guard);
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.mode === 'check') {
    console.log(`=== Closure i18n-sync (--check) [${result.elapsedMs}ms] ===`);
    console.log(
      `Baseline (${BASELINE_LOCALE}): ${result.baselineFiles} domain files, ${result.baselineLeafCount} leaf keys`,
    );
    for (const [locale, r] of Object.entries(result.locales)) {
      console.log(
        `  [${locale.padEnd(5)}] ${r.ok ? 'PASS' : 'FAIL'} | files=${r.files}/${result.baselineFiles} | keys=${r.leafKeys}/${result.baselineLeafCount} | missing=${r.missingKeys} extra=${r.extraKeys} ph=${r.placeholderMismatches} empty=${r.emptyStrings} col=${r.collisions}`,
      );
    }
    if (!result.ok) {
      console.error(`\n[i18n-sync] FAIL (${result.errors.length} issue(s)):`);
      for (const e of result.errors.slice(0, 50)) console.error(`  - ${e}`);
    } else {
      console.log(`\n[i18n-sync] PASS: 10/10 locales 100% aligned.`);
    }
  } else if (result.mode === 'sync') {
    console.log(
      `=== Closure i18n-sync (--sync${result.dryRun ? ' --dry-run' : ''}) [${result.elapsedMs}ms] ===`,
    );
    for (const [locale, s] of Object.entries(result.locales)) {
      console.log(
        `  [${locale.padEnd(5)}] updated=${s.filesUpdated} created=${s.filesCreated} +leaves=${s.addedLeaves} ~vals=${s.updatedValues} reordered=${s.reorderedMaps} pruned=${s.prunedExtra}`,
      );
    }
  } else if (result.mode === 'report-dead') {
    console.log(
      `=== Closure i18n-sync (--report-dead${result.failOnDead ? ' --fail-on-dead' : ''}) [${result.elapsedMs}ms] ===\n` +
        `Scanned ${result.scannedFiles} source files | baseline=${result.baselineLeafCount} keys | unreferenced candidates=${result.totalDead}`,
    );
    for (const [file, keys] of Object.entries(result.deadByFile)) {
      console.log(
        `  ${file}: ${keys.length} candidate(s) (sample: ${keys.slice(0, 5).join(', ')})`,
      );
    }
    if (!result.ok) {
      console.error(
        `\n[i18n-sync] FAIL (--fail-on-dead): ${result.totalDead} dead i18n key(s) detected. Prune via \`node scripts/i18n-sync.mjs --prune-unused\`.`,
      );
    }
  } else if (result.mode === 'prune-unused') {
    console.log(
      `=== Closure i18n-sync (--prune-unused${result.dryRun ? ' --dry-run' : ''}) [${result.elapsedMs}ms] ===\n` +
        `Candidate dead keys: ${result.totalDead} | per-locale removed: ${JSON.stringify(result.prunedPerLocale)}`,
    );
  }

  process.exit(result.ok ? 0 : 1);
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    main();
  } catch (err) {
    console.error(`[i18n-sync] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
