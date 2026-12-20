#!/usr/bin/env node
/**
 * Closure 0.5.0 — 10-Locale CI Parity Guard (`scripts/check-i18n-parity.mjs`)
 *
 * Validates:
 * 1. Every existing UI locale directory under `apps/desktop/client/ui/src/shared/i18n/<locale>/`
 *    against the `zh-CN` baseline:
 *    - 100% `.yaml` file list parity (0 missing, 0 extra)
 *    - Valid single-document YAML syntax (0 duplicate keys within files)
 *    - Cross-file deep-merge collision check (0 colliding/overwritten keys)
 *    - 100% leaf key parity & leaf type parity (string vs array)
 *    - 100% `{var}` interpolation placeholder parity
 *    - 0 empty string leaves (when baseline is non-empty)
 * 2. Every existing `craft-kb` locale directory under
 *    `apps/desktop/client/shell/resources/craft-kb/locales/<locale>/`
 *    against the root `zh-CN` 34-guide baseline:
 *    - 100% relative `.md` file parity (0 missing, 0 extra)
 *    - Valid non-empty markdown with matching frontmatter `id`, `craft_type`, and `rating_scope`
 *
 * 3. UI source static anti-regression guard under `apps/desktop/client/ui/src/`:
 *    - Rejects binary locale branching (`isZh ?`, `isEnglish ?`, `locale === 'en-US'`,
 *      `locale.startsWith('zh')`, `isChineseLocale(...)` / `isEnglishLocale(...)`) outside `shared/i18n/`
 *    - `no-direct-zh-dto-in-jsx`: rejects direct `.rationaleZh` / `.messageZh` / `.summaryZh` /
 *      `.labelZh` rendering in `*.tsx` components so non-Chinese locales never leak Chinese DTOs
 *    - Legitimate formatting/punctuation/00000-demo-book/localized-fallback exceptions require an inline
 *      `// i18n-guard-allow: <reason>` comment on the same or preceding line.
 *
 * Options:
 *   --require-all-10   Fail if any of the 10 target locales is missing its UI or craft-kb directory.
 *   --locales a,b      Check only the specified comma-separated locale codes.
 *   --json             Emit machine-readable JSON report to stdout.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const UI_SRC_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'ui', 'src');
const UI_I18N_DIR = path.join(UI_SRC_DIR, 'shared', 'i18n');
const CRAFT_KB_DIR = path.join(
  REPO_ROOT,
  'apps',
  'desktop',
  'client',
  'shell',
  'resources',
  'craft-kb',
);
const CRAFT_KB_LOCALES_DIR = path.join(CRAFT_KB_DIR, 'locales');

const BASELINE_LOCALE = 'zh-CN';
const TARGET_10_LOCALES = [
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
const TARGET_9_CRAFT_KB_LOCALES = TARGET_10_LOCALES.filter((l) => l !== BASELINE_LOCALE);

const requireFromUi = createRequire(
  path.join(REPO_ROOT, 'apps', 'desktop', 'client', 'ui', 'package.json'),
);
const yaml = requireFromUi('yaml');

const UTF8_BOM = 0xfeff;
const PLACEHOLDER_RE = /\{(\w+)\}/g;

export const RAW_UI_EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u2713\u2714\u2715\u2716\u2717\u2718\u26A0\u2705\u274C\u2728\u2B50\u2605\u2606\u23F3\u23F0\u231A\u231B]/u;

/** Exact compact matrix-legend keys exempted from the UI locale raw-emoji guard. */
export const RAW_UI_EMOJI_ALLOWED_KEYS = new Set([
  'outlinePage.v3.infoGap.legend_protagonist_advantage',
  'outlinePage.v3.infoGap.legend_reveal_first',
  'outlinePage.v3.infoGap.legend_sustain_unknown',
  'outlinePage.v3.infoGap.legend_method_foreseen',
  'outlinePage.v3.infoGap.legend_omniscient_coincidence',
  'outlinePage.v3.infoGap.legend_subjective_mislead',
]);

export const FORBIDDEN_AUTHOR_JARGON_RULES = [
  { name: 'opus-0-anlas', regex: /\b(?:Opus\s*0-Anlas|0-Anlas|0\s+Anlas)\b/i },
  { name: 'zero-llm', regex: /\b0-LLM\b/i },
  { name: 'sqlite-fts5', regex: /\b(?:SQLite\s+)?FTS5\b/i },
  { name: 'final-context', regex: /\bFinalContext\b/i },
  { name: 'sanitized-fact-summary', regex: /\bsanitized_fact_summary\b/i },
  { name: 'llmlint', regex: /\bllmlint\b/i },
  { name: 'internal-scoring-jargon', regex: /全量五轴|15\s*项落盘目标|S\/A\s*分级/ },
  { name: 'internal-codename', regex: /\bWave\s*19\b|一脉四干/i },
  { name: 'four-verb-pov', regex: /4\s*动词\s*POV/i },
  { name: 'arc-ch05-seal', regex: /\barc-ch05-seal\b/i },
  { name: 'pure-css', regex: /纯\s*CSS|\bPure\s+CSS\b/i },
  { name: 'draw-mode', regex: /\bDraw\s+Mode\b/i },
  { name: 'poison-source', regex: /\bpoison_source\b/i },
  {
    name: 'prose-scale-enum',
    regex: /\b(?:popular_clarity|dramatic_immersion|literary_resonance)\b/i,
  },
  {
    name: 'internal-changelog-slogan',
    regex: /4\s*倍额度消耗|物理屏蔽宿主内置工具|零成人露骨正文入源码/,
  },
];

function iterateEntries(collection) {
  if (collection instanceof Map) return collection.entries();
  if (collection && typeof collection === 'object') return Object.entries(collection);
  return [];
}

function iterLeafStringValues(perFileLeaves) {
  const out = [];
  for (const [file, leaves] of iterateEntries(perFileLeaves)) {
    for (const [keyPath, val] of iterateEntries(leaves)) {
      if (typeof val === 'string') {
        out.push({ file, key: keyPath, baseKey: keyPath, text: val });
      } else if (Array.isArray(val)) {
        for (let idx = 0; idx < val.length; idx++) {
          if (typeof val[idx] === 'string') {
            out.push({ file, key: `${keyPath}[${idx}]`, baseKey: keyPath, text: val[idx] });
          }
        }
      }
    }
  }
  return out;
}

/**
 * Scan UI locale leaf string values for raw emoji / raw UI symbols.
 * Explicitly allows the Closure brand sparkle (`✦`, U+2726), standard typography
 * punctuation, and the 6 whitelisted `outlinePage.v3.infoGap.legend_*` matrix keys.
 */
export function scanRawUiEmojiInLocaleLeaves(locale, perFileLeaves) {
  const violations = [];
  for (const { file, key, baseKey, text } of iterLeafStringValues(perFileLeaves)) {
    if (RAW_UI_EMOJI_ALLOWED_KEYS.has(baseKey)) continue;
    const scrubbed = text.replace(/\u2726/g, '');
    const match = RAW_UI_EMOJI_RE.exec(scrubbed);
    if (match) {
      const trimmed = text.trim();
      violations.push({
        locale,
        file,
        key,
        match: match[0],
        snippet: trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed,
      });
    }
  }
  return violations;
}

/**
 * Scan UI locale leaf string values for forbidden internal engineering jargon.
 */
export function scanForbiddenAuthorJargonInLocaleLeaves(locale, perFileLeaves) {
  const violations = [];
  for (const { file, key, text } of iterLeafStringValues(perFileLeaves)) {
    for (const { name, regex } of FORBIDDEN_AUTHOR_JARGON_RULES) {
      const match = regex.exec(text);
      if (match) {
        const trimmed = text.trim();
        violations.push({
          locale,
          file,
          key,
          rule: name,
          match: match[0],
          snippet: trimmed.length > 120 ? `${trimmed.slice(0, 117)}...` : trimmed,
        });
      }
    }
  }
  return violations;
}

function parseArgs(argv) {
  const opts = {
    requireAll10: false,
    onlyLocales: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-all-10') {
      opts.requireAll10 = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--locales' && argv[i + 1]) {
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

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function stripBom(text) {
  return text.charCodeAt(0) === UTF8_BOM ? text.slice(1) : text;
}

function isEmptyOrCommentOnlyYaml(text) {
  return text.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
}

function parseSingleYaml(filePath) {
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  if (isEmptyOrCommentOnlyYaml(raw)) return {};
  const docs = yaml.parseAllDocuments(raw);
  if (docs.length > 1) {
    throw new Error('multiple YAML documents in single file');
  }
  const first = docs[0];
  if (!first) {
    // Directive-only or malformed header streams (e.g. `%INVALID foo\n`) yield 0 docs in
    // `parseAllDocuments`; delegate to strict `yaml.parse` so syntax errors never silently return `{}`.
    yaml.parse(raw);
    throw new Error('invalid or directive-only YAML stream');
  }
  if (first.errors.length > 0) throw first.errors[0];
  if (first.contents === null) return {};
  const doc = first.toJS();
  if (doc === undefined || doc === null) return {};
  if (!isPlainObject(doc)) {
    throw new Error('top-level YAML value must be a mapping object');
  }
  return doc;
}

function extractPlaceholders(str) {
  const counts = new Map();
  let match;
  PLACEHOLDER_RE.lastIndex = 0;
  while ((match = PLACEHOLDER_RE.exec(str)) !== null) {
    const name = match[1];
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, n]) => `${k}:${n}`)
    .join(',');
}

function collectLeaves(obj, prefix = '', out = new Map()) {
  for (const [key, val] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(val)) {
      collectLeaves(val, fullKey, out);
    } else {
      out.set(fullKey, val);
    }
  }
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

function loadUiLocale(localeDir) {
  const files = fs
    .readdirSync(localeDir)
    .filter((f) => f.endsWith('.yaml') && fs.statSync(path.join(localeDir, f)).isFile())
    .sort((a, b) => a.localeCompare(b));

  const perFileLeaves = new Map();
  const parseErrors = [];
  const merged = {};
  const keyOrigin = new Map();
  const collisions = [];

  for (const file of files) {
    const fullPath = path.join(localeDir, file);
    try {
      const doc = parseSingleYaml(fullPath);
      perFileLeaves.set(file, collectLeaves(doc));
      deepMergeWithCollisionCheck(merged, doc, file, keyOrigin, collisions);
    } catch (err) {
      parseErrors.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { files, perFileLeaves, parseErrors, collisions, mergedLeaves: collectLeaves(merged) };
}

function checkUiI18n(opts) {
  const baselineDir = path.join(UI_I18N_DIR, BASELINE_LOCALE);
  if (!fs.existsSync(baselineDir)) {
    return {
      ok: false,
      baselineFiles: 0,
      baselineLeafCount: 0,
      locales: {},
      errors: [`Baseline UI i18n directory missing: ${baselineDir}`],
    };
  }

  const baseline = loadUiLocale(baselineDir);
  const errors = [];
  for (const err of baseline.parseErrors) errors.push(`[${BASELINE_LOCALE}] parse error: ${err}`);
  for (const col of baseline.collisions) errors.push(`[${BASELINE_LOCALE}] collision: ${col}`);

  const discovered = fs
    .readdirSync(UI_I18N_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  if (opts.requireAll10) {
    for (const req of TARGET_10_LOCALES) {
      if (!discovered.includes(req)) {
        errors.push(`[UI] missing required locale directory: ${req}`);
      }
    }
  }

  const localeReports = {};
  for (const locale of discovered) {
    if (opts.onlyLocales && !opts.onlyLocales.has(locale)) continue;
    const loaded =
      locale === BASELINE_LOCALE ? baseline : loadUiLocale(path.join(UI_I18N_DIR, locale));
    const localeErrors = [];

    for (const err of loaded.parseErrors) localeErrors.push(`parse error: ${err}`);
    for (const col of loaded.collisions) localeErrors.push(`key collision: ${col}`);

    const baseFileSet = new Set(baseline.files);
    const targetFileSet = new Set(loaded.files);
    const missingFiles = baseline.files.filter((f) => !targetFileSet.has(f));
    const extraFiles = loaded.files.filter((f) => !baseFileSet.has(f));
    if (missingFiles.length > 0) {
      localeErrors.push(
        `missing ${missingFiles.length} file(s): ${missingFiles.slice(0, 10).join(', ')}`,
      );
    }
    if (extraFiles.length > 0) {
      localeErrors.push(
        `extra ${extraFiles.length} file(s): ${extraFiles.slice(0, 10).join(', ')}`,
      );
    }

    let missingKeys = 0;
    let extraKeys = 0;
    let typeMismatches = 0;
    let placeholderMismatches = 0;
    let emptyStrings = 0;
    const sampleIssues = [];

    for (const file of baseline.files) {
      const baseLeaves = baseline.perFileLeaves.get(file);
      const targetLeaves = loaded.perFileLeaves.get(file);
      if (!baseLeaves || !targetLeaves) continue;

      for (const [keyPath, baseVal] of baseLeaves.entries()) {
        if (!targetLeaves.has(keyPath)) {
          missingKeys++;
          if (sampleIssues.length < 15) sampleIssues.push(`missing key ${file}:${keyPath}`);
          continue;
        }
        const targetVal = targetLeaves.get(keyPath);
        const baseIsArr = Array.isArray(baseVal);
        const targetIsArr = Array.isArray(targetVal);
        if (baseIsArr !== targetIsArr || typeof baseVal !== typeof targetVal) {
          typeMismatches++;
          if (sampleIssues.length < 15) sampleIssues.push(`type mismatch ${file}:${keyPath}`);
          continue;
        }
        if (typeof baseVal === 'string' && typeof targetVal === 'string') {
          if (baseVal.trim().length > 0 && targetVal.trim().length === 0) {
            emptyStrings++;
            if (sampleIssues.length < 15) sampleIssues.push(`empty string ${file}:${keyPath}`);
          }
          const basePh = extractPlaceholders(baseVal);
          const targetPh = extractPlaceholders(targetVal);
          if (basePh !== targetPh) {
            placeholderMismatches++;
            if (sampleIssues.length < 15) {
              sampleIssues.push(
                `placeholder mismatch ${file}:${keyPath} (expected [${basePh}], got [${targetPh}])`,
              );
            }
          }
        }
      }

      for (const keyPath of targetLeaves.keys()) {
        if (!baseLeaves.has(keyPath)) {
          extraKeys++;
          if (sampleIssues.length < 15) sampleIssues.push(`extra key ${file}:${keyPath}`);
        }
      }
    }

    const rawEmojiHits = scanRawUiEmojiInLocaleLeaves(locale, loaded.perFileLeaves);
    const jargonHits = scanForbiddenAuthorJargonInLocaleLeaves(locale, loaded.perFileLeaves);

    if (missingKeys > 0) localeErrors.push(`${missingKeys} missing leaf key(s)`);
    if (extraKeys > 0) localeErrors.push(`${extraKeys} extra leaf key(s)`);
    if (typeMismatches > 0) localeErrors.push(`${typeMismatches} leaf type mismatch(es)`);
    if (placeholderMismatches > 0)
      localeErrors.push(`${placeholderMismatches} placeholder mismatch(es)`);
    if (emptyStrings > 0) localeErrors.push(`${emptyStrings} empty string value(s)`);
    if (rawEmojiHits.length > 0) {
      localeErrors.push(`${rawEmojiHits.length} raw UI emoji/symbol violation(s)`);
      for (const hit of rawEmojiHits.slice(0, 10)) {
        localeErrors.push(`  raw-emoji ${hit.file}:${hit.key} (${hit.match}): ${hit.snippet}`);
      }
    }
    if (jargonHits.length > 0) {
      localeErrors.push(`${jargonHits.length} forbidden author jargon violation(s)`);
      for (const hit of jargonHits.slice(0, 10)) {
        localeErrors.push(
          `  forbidden-jargon ${hit.file}:${hit.key} [${hit.rule}] (${hit.match}): ${hit.snippet}`,
        );
      }
    }
    for (const s of sampleIssues) localeErrors.push(`  sample: ${s}`);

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
      collisions: loaded.collisions.length,
      rawUiEmoji: rawEmojiHits.length,
      forbiddenJargon: jargonHits.length,
      errors: localeErrors,
    };

    for (const e of localeErrors) {
      errors.push(`[UI:${locale}] ${e}`);
    }
  }

  return {
    ok: errors.length === 0,
    baselineFiles: baseline.files.length,
    baselineLeafCount: baseline.mergedLeaves.size,
    locales: localeReports,
    errors,
  };
}

function listMarkdownRelPaths(rootDir, excludeTopLevelDirs = new Set()) {
  const out = [];
  function walk(currentDir, isTopLevel) {
    if (!fs.existsSync(currentDir)) return;
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (isTopLevel && excludeTopLevelDirs.has(entry.name)) continue;
        walk(full, false);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        out.push(path.relative(rootDir, full).split(path.sep).join('/'));
      }
    }
  }
  walk(rootDir, true);
  return out;
}

function parseFrontmatter(filePath) {
  const raw = stripBom(fs.readFileSync(filePath, 'utf8'));
  if (raw.trim().length === 0) {
    return { ok: false, error: 'empty markdown file', frontmatter: null };
  }
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) {
    return { ok: false, error: 'missing YAML frontmatter', frontmatter: null };
  }
  try {
    const fm = yaml.parse(match[1]);
    if (!isPlainObject(fm)) {
      return { ok: false, error: 'frontmatter is not a YAML mapping', frontmatter: null };
    }
    return { ok: true, error: null, frontmatter: fm };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      frontmatter: null,
    };
  }
}

function checkCraftKb(opts) {
  const baseRelPaths = listMarkdownRelPaths(CRAFT_KB_DIR, new Set(['locales']));
  const baseMeta = new Map();
  const errors = [];

  for (const rel of baseRelPaths) {
    const parsed = parseFrontmatter(path.join(CRAFT_KB_DIR, rel));
    if (!parsed.ok) {
      errors.push(`[craft-kb:zh-CN] ${rel}: ${parsed.error}`);
    } else {
      baseMeta.set(rel, parsed.frontmatter);
    }
  }

  const discovered = fs.existsSync(CRAFT_KB_LOCALES_DIR)
    ? fs
        .readdirSync(CRAFT_KB_LOCALES_DIR, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b))
    : [];

  if (opts.requireAll10) {
    for (const req of TARGET_9_CRAFT_KB_LOCALES) {
      if (!discovered.includes(req)) {
        errors.push(`[craft-kb] missing required locale directory: ${req}`);
      }
    }
  }

  const baseSet = new Set(baseRelPaths);
  const localeReports = {};

  for (const locale of discovered) {
    if (opts.onlyLocales && !opts.onlyLocales.has(locale)) continue;
    const localeDir = path.join(CRAFT_KB_LOCALES_DIR, locale);
    const relPaths = listMarkdownRelPaths(localeDir);
    const targetSet = new Set(relPaths);
    const localeErrors = [];

    const missingFiles = baseRelPaths.filter((p) => !targetSet.has(p));
    const extraFiles = relPaths.filter((p) => !baseSet.has(p));
    if (missingFiles.length > 0) {
      localeErrors.push(
        `missing ${missingFiles.length} guide(s): ${missingFiles.slice(0, 8).join(', ')}`,
      );
    }
    if (extraFiles.length > 0) {
      localeErrors.push(
        `extra ${extraFiles.length} guide(s): ${extraFiles.slice(0, 8).join(', ')}`,
      );
    }

    let frontmatterErrors = 0;
    for (const rel of relPaths) {
      if (!baseSet.has(rel)) continue;
      const parsed = parseFrontmatter(path.join(localeDir, rel));
      if (!parsed.ok) {
        frontmatterErrors++;
        if (frontmatterErrors <= 10) localeErrors.push(`${rel}: ${parsed.error}`);
        continue;
      }
      const baseFm = baseMeta.get(rel);
      if (baseFm) {
        for (const field of ['id', 'craft_type', 'rating_scope']) {
          if (baseFm[field] !== undefined && parsed.frontmatter[field] !== baseFm[field]) {
            frontmatterErrors++;
            if (frontmatterErrors <= 10) {
              localeErrors.push(
                `${rel}: frontmatter.${field} mismatch (expected ${JSON.stringify(baseFm[field])}, got ${JSON.stringify(parsed.frontmatter[field])})`,
              );
            }
          }
        }
      }
    }

    localeReports[locale] = {
      ok: localeErrors.length === 0,
      guides: relPaths.length,
      expectedGuides: baseRelPaths.length,
      missingFiles: missingFiles.length,
      extraFiles: extraFiles.length,
      frontmatterErrors,
      errors: localeErrors,
    };

    for (const e of localeErrors) {
      errors.push(`[craft-kb:${locale}] ${e}`);
    }
  }

  return {
    ok: errors.length === 0,
    baselineGuides: baseRelPaths.length,
    locales: localeReports,
    errors,
  };
}

const BINARY_LOCALE_GUARD_ALLOW_MARKER = 'i18n-guard-allow';
const BINARY_LOCALE_SKIP_DIRS = new Set(['node_modules', '__tests__', '__fixtures__', 'fixtures']);
const BINARY_LOCALE_PATTERNS = [
  {
    name: 'binary-locale-flag',
    regex: /\b(?:isZh|isZhLocale|isChinese|isEn|isEnLocale|isEnglish)\b/,
  },
  {
    name: 'direct-locale-branch',
    regex:
      /\b(?:locale|resolvedLocale|activeLocale|storeLocale|currentLocale|uiLocale|lang)\b(?:\s*\?\.)?\s*(?:[!=]==?\s*['"](?:zh|en)(?:-[A-Za-z]+)?['"]|(?:\.toLowerCase\(\))?\.startsWith\(\s*['"](?:zh|en)['"]\s*\))/,
  },
  {
    name: 'binary-locale-helper',
    regex: /\b(?:isChineseLocale|isEnglishLocale)\s*\(/,
  },
];

function listUiSourceFiles(rootDir) {
  const out = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (BINARY_LOCALE_SKIP_DIRS.has(entry.name)) continue;
        if (path.resolve(full) === path.resolve(UI_I18N_DIR)) continue;
        walk(full);
      } else if (
        entry.isFile() &&
        /\.(?:ts|tsx)$/.test(entry.name) &&
        !/\.(?:test|spec)\.(?:ts|tsx)$/.test(entry.name)
      ) {
        out.push(full);
      }
    }
  }
  walk(rootDir);
  return out;
}

function stripCommentsFromLines(lines) {
  const results = [];
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    let code = '';
    let comment = '';
    let inQuote = null;
    let j = 0;

    while (j < raw.length) {
      const ch = raw[j];
      const next = raw[j + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          comment += '*/';
          inBlockComment = false;
          j += 2;
        } else {
          comment += ch;
          j++;
        }
        continue;
      }

      if (inQuote) {
        code += ch;
        if (ch === '\\' && j + 1 < raw.length) {
          code += next;
          j += 2;
          continue;
        }
        if (ch === inQuote) {
          inQuote = null;
        }
        j++;
        continue;
      }

      if (ch === "'" || ch === '"' || ch === '`') {
        inQuote = ch;
        code += ch;
        j++;
        continue;
      }

      if (ch === '/' && next === '/') {
        comment += raw.slice(j);
        break;
      }

      if (ch === '/' && next === '*') {
        comment += '/*';
        inBlockComment = true;
        j += 2;
        continue;
      }

      code += ch;
      j++;
    }

    results.push({
      raw,
      code,
      comment,
      isCommentOnly: code.trim().length === 0 && comment.trim().length > 0,
    });
  }

  return results;
}

export function scanBinaryLocaleViolationsInSource(relPath, content) {
  const lines = stripBom(content).split(/\r?\n/);
  const parsed = stripCommentsFromLines(lines);
  const violations = [];

  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    const trimmedCode = cur.code.trim();
    if (!trimmedCode) continue;
    if (/^import\b/.test(trimmedCode)) continue;

    const prev = i > 0 ? parsed[i - 1] : null;
    const allowedOnSameLine = cur.comment.includes(BINARY_LOCALE_GUARD_ALLOW_MARKER);
    const allowedByPrevCommentLine =
      prev !== null &&
      prev.isCommentOnly &&
      prev.comment.includes(BINARY_LOCALE_GUARD_ALLOW_MARKER);
    if (allowedOnSameLine || allowedByPrevCommentLine) {
      continue;
    }

    for (const { name, regex } of BINARY_LOCALE_PATTERNS) {
      if (regex.test(cur.code)) {
        const trimmedRaw = cur.raw.trim();
        const snippet = trimmedRaw.length > 120 ? `${trimmedRaw.slice(0, 117)}...` : trimmedRaw;
        violations.push({ file: relPath, line: i + 1, rule: name, snippet });
        break;
      }
    }
  }

  return violations;
}

function checkBinaryLocaleHardcoding() {
  const files = listUiSourceFiles(UI_SRC_DIR);
  const violations = [];
  const errors = [];

  for (const fullPath of files) {
    const relPath = path.relative(REPO_ROOT, fullPath).split(path.sep).join('/');
    const fileViolations = scanBinaryLocaleViolationsInSource(
      relPath,
      fs.readFileSync(fullPath, 'utf8'),
    );
    for (const v of fileViolations) {
      violations.push(v);
      errors.push(`[binary-locale] ${v.file}:${v.line} (${v.rule}): ${v.snippet}`);
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles: files.length,
    violationCount: violations.length,
    violations,
    errors,
  };
}

const DIRECT_ZH_DTO_IN_JSX_RE =
  /(?:(?:\?\.|\.)(?:rationaleZh|messageZh|summaryZh|labelZh)\b|\[['"](?:rationaleZh|messageZh|summaryZh|labelZh)['"]\]|\{[^}]*\b(?:rationaleZh|messageZh|summaryZh|labelZh)\b[^}]*\}\s*=)/;

export function scanDirectZhDtoInJsxViolationsInSource(relPath, content) {
  const lines = stripBom(content).split(/\r?\n/);
  const parsed = stripCommentsFromLines(lines);
  const violations = [];

  for (let i = 0; i < parsed.length; i++) {
    const cur = parsed[i];
    const trimmedCode = cur.code.trim();
    if (!trimmedCode) continue;
    if (/^import\b/.test(trimmedCode)) continue;

    const prev = i > 0 ? parsed[i - 1] : null;
    const allowedOnSameLine = cur.comment.includes(BINARY_LOCALE_GUARD_ALLOW_MARKER);
    const allowedByPrevCommentLine =
      prev !== null &&
      prev.isCommentOnly &&
      prev.comment.includes(BINARY_LOCALE_GUARD_ALLOW_MARKER);
    if (allowedOnSameLine || allowedByPrevCommentLine) {
      continue;
    }

    if (DIRECT_ZH_DTO_IN_JSX_RE.test(cur.code)) {
      const trimmedRaw = cur.raw.trim();
      const snippet = trimmedRaw.length > 120 ? `${trimmedRaw.slice(0, 117)}...` : trimmedRaw;
      violations.push({ file: relPath, line: i + 1, rule: 'no-direct-zh-dto-in-jsx', snippet });
    }
  }

  return violations;
}

function checkDirectZhDtoInJsx() {
  const files = listUiSourceFiles(UI_SRC_DIR).filter((fullPath) => fullPath.endsWith('.tsx'));
  const violations = [];
  const errors = [];

  for (const fullPath of files) {
    const relPath = path.relative(REPO_ROOT, fullPath).split(path.sep).join('/');
    const fileViolations = scanDirectZhDtoInJsxViolationsInSource(
      relPath,
      fs.readFileSync(fullPath, 'utf8'),
    );
    for (const v of fileViolations) {
      violations.push(v);
      errors.push(`[no-direct-zh-dto-in-jsx] ${v.file}:${v.line}: ${v.snippet}`);
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles: files.length,
    violationCount: violations.length,
    violations,
    errors,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const ui = checkUiI18n(opts);
  const craftKb = checkCraftKb(opts);
  const binaryHardcode = checkBinaryLocaleHardcoding();
  const directZhDto = checkDirectZhDtoInJsx();
  const ok = ui.ok && craftKb.ok && binaryHardcode.ok && directZhDto.ok;

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ ok, ui, craftKb, binaryHardcode, directZhDto }, null, 2)}\n`,
    );
  } else {
    console.log(`=== Closure 10-Locale i18n Parity Guard ===`);
    console.log(
      `UI baseline (${BASELINE_LOCALE}): ${ui.baselineFiles} files, ${ui.baselineLeafCount} leaf keys`,
    );
    for (const [locale, report] of Object.entries(ui.locales)) {
      const status = report.ok ? 'PASS' : 'FAIL';
      console.log(
        `  [UI] ${locale.padEnd(6)} ${status} | files=${report.files}/${ui.baselineFiles} | keys=${report.leafKeys}/${ui.baselineLeafCount} | missing=${report.missingKeys} extra=${report.extraKeys} ph=${report.placeholderMismatches} empty=${report.emptyStrings} col=${report.collisions} emoji=${report.rawUiEmoji} jargon=${report.forbiddenJargon}`,
      );
    }

    console.log(`\ncraft-kb baseline (${BASELINE_LOCALE}): ${craftKb.baselineGuides} guides`);
    for (const [locale, report] of Object.entries(craftKb.locales)) {
      const status = report.ok ? 'PASS' : 'FAIL';
      console.log(
        `  [KB] ${locale.padEnd(6)} ${status} | guides=${report.guides}/${craftKb.baselineGuides} | missing=${report.missingFiles} extra=${report.extraFiles} fmErr=${report.frontmatterErrors}`,
      );
    }

    console.log(
      `\nUI binary-locale hardcode guard: ${binaryHardcode.ok ? 'PASS' : 'FAIL'} | scanned=${binaryHardcode.scannedFiles} files | violations=${binaryHardcode.violationCount}`,
    );
    console.log(
      `UI no-direct-zh-dto-in-jsx guard: ${directZhDto.ok ? 'PASS' : 'FAIL'} | scanned=${directZhDto.scannedFiles} tsx files | violations=${directZhDto.violationCount}`,
    );

    if (!ok) {
      const allErrors = [
        ...ui.errors,
        ...craftKb.errors,
        ...binaryHardcode.errors,
        ...directZhDto.errors,
      ];
      console.error(`\nParity check FAILED with ${allErrors.length} issue(s):`);
      for (const e of allErrors.slice(0, 60)) {
        console.error(`  - ${e}`);
      }
    } else {
      console.log(`\nALL checked locales & static guards PASSED 100% parity!`);
    }
  }

  process.exit(ok ? 0 : 1);
}

const isCliEntry =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isCliEntry) {
  main();
}
