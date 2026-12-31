#!/usr/bin/env node
/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge `scripts/check-bundle-size.mjs` for Closure 0.5.0+
 * renderer bundle & CSS budget enforcement.
 *
 * Scans `apps/desktop/client/shell/dist/renderer/` and checks:
 *   - Entry JS script (`index.html` module entry) raw & gzip budgets
 *   - Largest async/vendor JS chunk raw & gzip budgets
 *   - Single CSS file & total CSS raw & gzip budgets (W4 will tighten to <350 KiB)
 *   - Hard regression guard forbidding 3+ MB `openSourceCredits.json` / Chromium
 *     license payloads from ever being statically bundled back into renderer JS
 *
 * Usage:
 *   node scripts/check-bundle-size.mjs [distRendererDir] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const DEFAULT_DIST_DIR = path.join(ROOT, 'apps', 'desktop', 'client', 'shell', 'dist', 'renderer');

const KIB = 1024;
const MIB = 1024 * KIB;

/**
 * Closure 0.5.0+ post-Wave-24 tightened renderer bundle budgets (~10-15% headroom):
 *   - entryScript (entryJs):  <=   280 KiB raw /  85 KiB gzip  (measured ~239 KiB / ~71 KiB)
 *   - vendorFluent:           <=   850 KiB raw / 230 KiB gzip  (measured ~766 KiB / ~199 KiB)
 *   - vendorReact:            <=   250 KiB raw /  80 KiB gzip  (measured ~215 KiB / ~66 KiB)
 *   - initialJsTotal:         <= 3,072 KiB raw / 960 KiB gzip  (all preloaded JS in index.html; ~2,718 KiB / ~802 KiB)
 *   - maxNonLocaleChunk:      <=   900 KiB raw / 270 KiB gzip  (measured appStore ~779 KiB / ~238 KiB)
 *   - maxLocaleChunk:         <= 1,400 KiB raw / 400 KiB gzip  (measured ru-RU ~1,276 KiB / ~349 KiB)
 *   - entryStylesheet:        <=   230 KiB raw /  45 KiB gzip  (measured ~179 KiB / ~28 KiB)
 *   - initialCss:             <=   240 KiB raw /  48 KiB gzip  (all initial CSS in index.html; ~195 KiB / ~31 KiB)
 *   - stylesheet (any chunk): <=   230 KiB raw /  45 KiB gzip  (prevents monolithic CSS regression)
 *   - totalStylesheets (all): <= 1,350 KiB raw / 230 KiB gzip  (measured ~1,184 KiB / ~190 KiB)
 *   - openSourceCreditsChunk: <=   175 KiB raw /  52 KiB gzip  (forbids static 3 MB credits JSON inline)
 */
export const BUNDLE_BUDGETS = {
  entryScript: { raw: 280 * KIB, gzip: 85 * KIB },
  vendorFluent: { raw: 850 * KIB, gzip: 230 * KIB },
  vendorReact: { raw: 250 * KIB, gzip: 80 * KIB },
  initialJsTotal: { raw: 3072 * KIB, gzip: 960 * KIB },
  maxNonLocaleChunk: { raw: 900 * KIB, gzip: 270 * KIB },
  maxLocaleCoreChunk: { raw: 480 * KIB, gzip: 140 * KIB },
  maxLocaleFeatureChunk: { raw: 220 * KIB, gzip: 65 * KIB },
  maxLocaleChunk: { raw: 480 * KIB, gzip: 140 * KIB },
  maxLocaleTotal: { raw: 1650 * KIB, gzip: 450 * KIB },
  entryStylesheet: { raw: 230 * KIB, gzip: 45 * KIB },
  initialCss: { raw: 240 * KIB, gzip: 48 * KIB },
  stylesheet: { raw: 230 * KIB, gzip: 45 * KIB },
  totalStylesheets: { raw: 1350 * KIB, gzip: 230 * KIB },
  openSourceCreditsChunk: { raw: 175 * KIB, gzip: 52 * KIB },
};

/** Main process (`dist/main`) budgets (~10% headroom over 21.2 MiB total / 6.68 MiB max chunk). */
export const MAIN_BUNDLE_BUDGETS = {
  totalMainJs: Math.round(23.5 * MIB),
  maxMainChunk: Math.round(7.4 * MIB),
};

export const WARN_THRESHOLD_RATIO = 0.85;

const LOCALE_PREFIX = '(zh-CN|zh-TW|en-US|ja-JP|ko-KR|es-ES|fr-FR|de-DE|pt-BR|ru-RU)';
const LOCALE_CORE_CHUNK_RE = new RegExp(`^${LOCALE_PREFIX}-core-.*\\.(?:js|mjs)$`);
const LOCALE_FEATURE_CHUNK_RE = new RegExp(`^${LOCALE_PREFIX}-(?!core-)[a-zA-Z]+-.*\\.(?:js|mjs)$`);
const LOCALE_CHUNK_RE = new RegExp(`^${LOCALE_PREFIX}-.*\\.(?:js|mjs)$`);
const VENDOR_FLUENT_RE = /^vendor-fluent-.*\.(?:js|mjs)$/;
const VENDOR_REACT_RE = /^vendor-react-.*\.(?:js|mjs)$/;

const FORBIDDEN_CREDITS_INLINE_THRESHOLD_BYTES = 512 * KIB;

function formatKiB(bytes) {
  return `${(bytes / KIB).toFixed(1)} KiB`;
}

function formatMiB(bytes) {
  return `${(bytes / MIB).toFixed(2)} MiB`;
}

function collectWarn(warnings, kind, label, measured, limit, formatter = formatKiB) {
  if (!limit || limit <= 0) return;
  const pct = measured / limit;
  if (pct >= WARN_THRESHOLD_RATIO && measured <= limit) {
    warnings.push({
      kind,
      label,
      measured,
      limit,
      pct: Number((pct * 100).toFixed(1)),
      message: `${label} ${formatter(measured)} / ${formatter(limit)} (${(pct * 100).toFixed(1)}%)`,
    });
  }
}

export function checkMainBundleBudget(distMainDir, budgets = MAIN_BUNDLE_BUDGETS) {
  if (!fs.existsSync(distMainDir)) return null;
  let totalBytes = 0;
  let maxBytes = 0;
  let maxFile = '';
  let fileCount = 0;

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && /\.(?:js|mjs|cjs)$/.test(ent.name)) {
        const size = fs.statSync(full).size;
        totalBytes += size;
        fileCount += 1;
        if (size > maxBytes) {
          maxBytes = size;
          maxFile = path.relative(distMainDir, full).replace(/\\/g, '/');
        }
      }
    }
  }
  walk(distMainDir);

  const violations = [];
  const warnings = [];
  if (totalBytes > budgets.totalMainJs) {
    violations.push({
      kind: 'totalMainJs',
      filename: `<dist/main: ${fileCount} files>`,
      raw: totalBytes,
      gzip: 0,
      budget: { raw: budgets.totalMainJs, gzip: 0 },
    });
  } else {
    collectWarn(
      warnings,
      'totalMainJs',
      'dist/main total JS',
      totalBytes,
      budgets.totalMainJs,
      formatMiB,
    );
  }
  if (maxBytes > budgets.maxMainChunk) {
    violations.push({
      kind: 'maxMainChunk',
      filename: maxFile,
      raw: maxBytes,
      gzip: 0,
      budget: { raw: budgets.maxMainChunk, gzip: 0 },
    });
  } else {
    collectWarn(
      warnings,
      'maxMainChunk',
      `dist/main max chunk (${maxFile})`,
      maxBytes,
      budgets.maxMainChunk,
      formatMiB,
    );
  }

  return {
    distMainDir,
    fileCount,
    totalBytes,
    maxBytes,
    maxFile,
    budgets,
    violations,
    warnings,
    passed: violations.length === 0,
  };
}

function readAsset(assetPath) {
  const content = fs.readFileSync(assetPath);
  return {
    content,
    raw: content.byteLength,
    gzip: gzipSync(content).byteLength,
  };
}

function findEntryAssets(distDir) {
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`index.html 不存在: ${indexHtmlPath}，请先运行 pnpm build:desktop`);
  }
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const source = html.match(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["']/i)?.[1];
  if (!source) {
    throw new Error(`${indexHtmlPath} 中未找到 module 入口脚本`);
  }
  const preloadMatches = [
    ...html.matchAll(
      /<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+\.(?:js|mjs))["']/gi,
    ),
  ];
  const initialScripts = [
    ...new Set([path.basename(source), ...preloadMatches.map((m) => path.basename(m[1]))]),
  ];
  const cssMatches = [
    ...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+\.css)["']/gi),
  ];
  const entryStylesheets = cssMatches.map((m) => path.basename(m[1]));
  const entryIndexCss = entryStylesheets.find((name) => /^index-.*\.css$/.test(name)) ?? null;
  return {
    entryScript: path.basename(source),
    initialScripts,
    entryIndexCss,
    entryStylesheets,
  };
}

function detectForbiddenCreditsInline(filename, content) {
  if (content.byteLength < FORBIDDEN_CREDITS_INLINE_THRESHOLD_BYTES) return null;
  const text = content.toString('utf8');
  const hasLicenseDump =
    text.includes('additionalProjectSources') ||
    text.includes('alsoDevelopmentPackageIds') ||
    (text.includes('LICENSES.chromium.html') && text.includes('licenseText')) ||
    (text.includes('openSourceCredits') && (text.match(/"licenseText"\s*:/g)?.length ?? 0) >= 20) ||
    (text.match(/licenseText\s*:/g)?.length ?? 0) >= 50;
  if (hasLicenseDump) {
    return `${filename} (${formatKiB(content.byteLength)}) 疑似内联了巨型开源致谢 JSON/Chromium 许可文本，严禁回流进渲染器 JS`;
  }
  return null;
}

export function checkBundleBudget(distDir = DEFAULT_DIST_DIR, budgets = BUNDLE_BUDGETS) {
  const assetsDir = path.join(distDir, 'assets');
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`构建产物不存在: ${assetsDir}，请先运行 pnpm build:desktop`);
  }

  const { entryScript, initialScripts, entryIndexCss, entryStylesheets } = findEntryAssets(distDir);
  const initialJsSet = new Set(initialScripts);
  const entryCssSet = new Set(entryStylesheets);
  const scripts = [];
  const stylesheets = [];
  const violations = [];
  const warnings = [];
  const forbiddenInlineFindings = [];
  const localeTotals = new Map();

  const entries = fs.readdirSync(assetsDir, { withFileTypes: true });
  const filenames = entries
    .filter((ent) => ent.isFile() && !ent.isSymbolicLink())
    .map((ent) => ent.name)
    .sort();

  for (const filename of filenames) {
    const fullPath = path.join(assetsDir, filename);
    if (/\.(?:js|mjs)$/.test(filename)) {
      const { content, raw, gzip } = readAsset(fullPath);
      const isEntry = filename === entryScript;
      const isInitialJs = initialJsSet.has(filename);
      const isCreditsPage = /^OpenSourceCreditsPage-.*\.(?:js|mjs)$/.test(filename);
      const localeCoreMatch = LOCALE_CORE_CHUNK_RE.exec(filename);
      const localeFeatureMatch = !localeCoreMatch ? LOCALE_FEATURE_CHUNK_RE.exec(filename) : null;
      const localeMatch = localeCoreMatch ?? localeFeatureMatch ?? LOCALE_CHUNK_RE.exec(filename);
      const isLocaleCoreChunk = Boolean(localeCoreMatch);
      const isLocaleFeatureChunk = Boolean(localeFeatureMatch);
      const isLocaleChunk = Boolean(localeMatch);
      const localeCode = localeMatch ? localeMatch[1] : null;
      const isVendorFluent = VENDOR_FLUENT_RE.test(filename);
      const isVendorReact = VENDOR_REACT_RE.test(filename);
      const record = {
        filename,
        raw,
        gzip,
        isEntry,
        isInitialJs,
        isCreditsPage,
        isLocaleChunk,
        isLocaleCoreChunk,
        isLocaleFeatureChunk,
        localeCode,
        isVendorFluent,
        isVendorReact,
      };
      scripts.push(record);
      if (localeCode) {
        const cur = localeTotals.get(localeCode) ?? {
          locale: localeCode,
          raw: 0,
          gzip: 0,
          shards: [],
        };
        cur.raw += raw;
        cur.gzip += gzip;
        cur.shards.push(filename);
        localeTotals.set(localeCode, cur);
      }

      const forbiddenMsg = detectForbiddenCreditsInline(filename, content);
      if (forbiddenMsg) {
        forbiddenInlineFindings.push(forbiddenMsg);
      }

      if (isEntry) {
        const b = budgets.entryScript;
        if (raw > b.raw || gzip > b.gzip) {
          violations.push({ kind: 'entryScript', filename, raw, gzip, budget: b });
        }
      } else if (isLocaleCoreChunk) {
        const b = budgets.maxLocaleCoreChunk ?? budgets.maxLocaleChunk ?? budgets.maxScriptChunk;
        if (b && (raw > b.raw || gzip > b.gzip)) {
          violations.push({ kind: 'maxLocaleCoreChunk', filename, raw, gzip, budget: b });
        }
      } else if (isLocaleFeatureChunk) {
        const b = budgets.maxLocaleFeatureChunk ?? budgets.maxLocaleChunk ?? budgets.maxScriptChunk;
        if (b && (raw > b.raw || gzip > b.gzip)) {
          violations.push({ kind: 'maxLocaleFeatureChunk', filename, raw, gzip, budget: b });
        }
      } else if (isLocaleChunk) {
        const b = budgets.maxLocaleChunk ?? budgets.maxScriptChunk;
        if (b && (raw > b.raw || gzip > b.gzip)) {
          violations.push({ kind: 'maxLocaleChunk', filename, raw, gzip, budget: b });
        }
      } else {
        const b = budgets.maxNonLocaleChunk ?? budgets.maxScriptChunk;
        if (b && (raw > b.raw || gzip > b.gzip)) {
          violations.push({ kind: 'maxNonLocaleChunk', filename, raw, gzip, budget: b });
        }
      }

      if (isVendorFluent && budgets.vendorFluent) {
        const b = budgets.vendorFluent;
        if (raw > b.raw || gzip > b.gzip) {
          violations.push({ kind: 'vendorFluent', filename, raw, gzip, budget: b });
        }
      }

      if (isVendorReact && budgets.vendorReact) {
        const b = budgets.vendorReact;
        if (raw > b.raw || gzip > b.gzip) {
          violations.push({ kind: 'vendorReact', filename, raw, gzip, budget: b });
        }
      }

      if (isCreditsPage) {
        const b = budgets.openSourceCreditsChunk;
        if (raw > b.raw || gzip > b.gzip) {
          violations.push({ kind: 'openSourceCreditsChunk', filename, raw, gzip, budget: b });
        }
      }
    } else if (filename.endsWith('.css')) {
      const { raw, gzip } = readAsset(fullPath);
      const isEntryIndexCss = entryIndexCss
        ? filename === entryIndexCss
        : /^index-.*\.css$/.test(filename);
      const isInitialCss = isEntryIndexCss || entryCssSet.has(filename);
      const record = { filename, raw, gzip, isEntry: isEntryIndexCss, isInitialCss };
      stylesheets.push(record);
      if (isEntryIndexCss) {
        const eb = budgets.entryStylesheet ?? budgets.stylesheet;
        if (raw > eb.raw || gzip > eb.gzip) {
          violations.push({ kind: 'entryStylesheet', filename, raw, gzip, budget: eb });
        }
      }
      const b = budgets.stylesheet;
      if (raw > b.raw || gzip > b.gzip) {
        violations.push({ kind: 'stylesheet', filename, raw, gzip, budget: b });
      }
    }
  }

  const entry = scripts.find((s) => s.isEntry);
  if (!entry) {
    throw new Error(`入口脚本未出现在 ${assetsDir}: ${entryScript}`);
  }

  const initialJsFiles = scripts.filter((s) => s.isInitialJs);
  const initialJsTotal = {
    raw: initialJsFiles.reduce((sum, s) => sum + s.raw, 0),
    gzip: initialJsFiles.reduce((sum, s) => sum + s.gzip, 0),
    count: initialJsFiles.length,
    files: initialJsFiles.map((s) => s.filename),
  };
  if (budgets.initialJsTotal) {
    const b = budgets.initialJsTotal;
    if (initialJsTotal.raw > b.raw || initialJsTotal.gzip > b.gzip) {
      violations.push({
        kind: 'initialJsTotal',
        filename: `<initial ${initialJsTotal.count} preloaded js>`,
        raw: initialJsTotal.raw,
        gzip: initialJsTotal.gzip,
        budget: b,
      });
    }
  }

  const entryCss = stylesheets.find((s) => s.isEntry) ?? null;
  if (!entryCss) {
    throw new Error(`首屏入口 CSS (index-*.css) 未出现在 ${assetsDir}`);
  }
  const initialCssFiles = stylesheets.filter((s) => s.isInitialCss);
  const initialCssTotal = {
    raw: initialCssFiles.reduce((sum, s) => sum + s.raw, 0),
    gzip: initialCssFiles.reduce((sum, s) => sum + s.gzip, 0),
    count: initialCssFiles.length,
    files: initialCssFiles.map((s) => s.filename),
  };
  const initialCssBudget = budgets.initialCss ?? budgets.entryStylesheet ?? budgets.stylesheet;
  if (initialCssTotal.raw > initialCssBudget.raw || initialCssTotal.gzip > initialCssBudget.gzip) {
    violations.push({
      kind: 'initialCss',
      filename: `<initial ${initialCssTotal.count} css: ${initialCssTotal.files.join(' + ')}>`,
      raw: initialCssTotal.raw,
      gzip: initialCssTotal.gzip,
      budget: initialCssBudget,
    });
  }
  const largestChunk = scripts.filter((s) => !s.isEntry).sort((a, b) => b.raw - a.raw)[0] ?? null;
  const largestNonLocaleChunk =
    scripts.filter((s) => !s.isEntry && !s.isLocaleChunk).sort((a, b) => b.raw - a.raw)[0] ?? null;
  const largestLocaleCoreChunk =
    scripts.filter((s) => s.isLocaleCoreChunk).sort((a, b) => b.raw - a.raw)[0] ?? null;
  const largestLocaleFeatureChunk =
    scripts.filter((s) => s.isLocaleFeatureChunk).sort((a, b) => b.raw - a.raw)[0] ?? null;
  const largestLocaleChunk =
    scripts.filter((s) => s.isLocaleChunk).sort((a, b) => b.raw - a.raw)[0] ?? null;
  const localeTotalsList = [...localeTotals.values()].sort((a, b) => b.raw - a.raw);
  const largestLocaleTotal = localeTotalsList[0] ?? null;
  if (budgets.maxLocaleTotal) {
    const b = budgets.maxLocaleTotal;
    for (const loc of localeTotalsList) {
      if (loc.raw > b.raw || loc.gzip > b.gzip) {
        violations.push({
          kind: 'maxLocaleTotal',
          filename: `${loc.locale} (${loc.shards.length} shards: ${loc.shards.join(' + ')})`,
          raw: loc.raw,
          gzip: loc.gzip,
          budget: b,
        });
      }
      collectWarn(
        warnings,
        'maxLocaleTotal.raw',
        `locale ${loc.locale} total raw (${loc.shards.length} shards)`,
        loc.raw,
        b.raw,
      );
      collectWarn(
        warnings,
        'maxLocaleTotal.gzip',
        `locale ${loc.locale} total gzip (${loc.shards.length} shards)`,
        loc.gzip,
        b.gzip,
      );
    }
  }
  const vendorFluent = scripts.find((s) => s.isVendorFluent) ?? null;
  const vendorReact = scripts.find((s) => s.isVendorReact) ?? null;
  const largestStylesheet = [...stylesheets].sort((a, b) => b.raw - a.raw)[0] ?? null;
  const creditsChunk = scripts.find((s) => s.isCreditsPage) ?? null;

  const totalCss = {
    raw: stylesheets.reduce((sum, s) => sum + s.raw, 0),
    gzip: stylesheets.reduce((sum, s) => sum + s.gzip, 0),
    count: stylesheets.length,
  };
  if (
    totalCss.raw > budgets.totalStylesheets.raw ||
    totalCss.gzip > budgets.totalStylesheets.gzip
  ) {
    violations.push({
      kind: 'totalStylesheets',
      filename: `<all ${stylesheets.length} css files>`,
      raw: totalCss.raw,
      gzip: totalCss.gzip,
      budget: budgets.totalStylesheets,
    });
  }

  // Emit >= 85% warnings for core renderer metrics
  collectWarn(
    warnings,
    'entryScript.raw',
    `entry ${entry.filename} raw`,
    entry.raw,
    budgets.entryScript.raw,
  );
  collectWarn(
    warnings,
    'entryScript.gzip',
    `entry ${entry.filename} gzip`,
    entry.gzip,
    budgets.entryScript.gzip,
  );
  if (budgets.initialJsTotal) {
    collectWarn(
      warnings,
      'initialJsTotal.raw',
      'initial JS total raw',
      initialJsTotal.raw,
      budgets.initialJsTotal.raw,
    );
    collectWarn(
      warnings,
      'initialJsTotal.gzip',
      'initial JS total gzip',
      initialJsTotal.gzip,
      budgets.initialJsTotal.gzip,
    );
  }
  if (vendorFluent && budgets.vendorFluent) {
    collectWarn(
      warnings,
      'vendorFluent.raw',
      'vendor-fluent raw',
      vendorFluent.raw,
      budgets.vendorFluent.raw,
    );
    collectWarn(
      warnings,
      'vendorFluent.gzip',
      'vendor-fluent gzip',
      vendorFluent.gzip,
      budgets.vendorFluent.gzip,
    );
  }
  if (vendorReact && budgets.vendorReact) {
    collectWarn(
      warnings,
      'vendorReact.raw',
      'vendor-react raw',
      vendorReact.raw,
      budgets.vendorReact.raw,
    );
    collectWarn(
      warnings,
      'vendorReact.gzip',
      'vendor-react gzip',
      vendorReact.gzip,
      budgets.vendorReact.gzip,
    );
  }
  if (largestNonLocaleChunk && budgets.maxNonLocaleChunk) {
    collectWarn(
      warnings,
      'maxNonLocaleChunk.raw',
      `max non-locale chunk (${largestNonLocaleChunk.filename}) raw`,
      largestNonLocaleChunk.raw,
      budgets.maxNonLocaleChunk.raw,
    );
    collectWarn(
      warnings,
      'maxNonLocaleChunk.gzip',
      `max non-locale chunk (${largestNonLocaleChunk.filename}) gzip`,
      largestNonLocaleChunk.gzip,
      budgets.maxNonLocaleChunk.gzip,
    );
  }
  if (largestLocaleCoreChunk && budgets.maxLocaleCoreChunk) {
    collectWarn(
      warnings,
      'maxLocaleCoreChunk.raw',
      `max locale core chunk (${largestLocaleCoreChunk.filename}) raw`,
      largestLocaleCoreChunk.raw,
      budgets.maxLocaleCoreChunk.raw,
    );
    collectWarn(
      warnings,
      'maxLocaleCoreChunk.gzip',
      `max locale core chunk (${largestLocaleCoreChunk.filename}) gzip`,
      largestLocaleCoreChunk.gzip,
      budgets.maxLocaleCoreChunk.gzip,
    );
  }
  if (largestLocaleFeatureChunk && budgets.maxLocaleFeatureChunk) {
    collectWarn(
      warnings,
      'maxLocaleFeatureChunk.raw',
      `max locale feature chunk (${largestLocaleFeatureChunk.filename}) raw`,
      largestLocaleFeatureChunk.raw,
      budgets.maxLocaleFeatureChunk.raw,
    );
    collectWarn(
      warnings,
      'maxLocaleFeatureChunk.gzip',
      `max locale feature chunk (${largestLocaleFeatureChunk.filename}) gzip`,
      largestLocaleFeatureChunk.gzip,
      budgets.maxLocaleFeatureChunk.gzip,
    );
  }
  if (
    largestLocaleChunk &&
    budgets.maxLocaleChunk &&
    !largestLocaleCoreChunk &&
    !largestLocaleFeatureChunk
  ) {
    collectWarn(
      warnings,
      'maxLocaleChunk.raw',
      `max locale chunk (${largestLocaleChunk.filename}) raw`,
      largestLocaleChunk.raw,
      budgets.maxLocaleChunk.raw,
    );
    collectWarn(
      warnings,
      'maxLocaleChunk.gzip',
      `max locale chunk (${largestLocaleChunk.filename}) gzip`,
      largestLocaleChunk.gzip,
      budgets.maxLocaleChunk.gzip,
    );
  }
  collectWarn(
    warnings,
    'entryStylesheet.raw',
    'entry CSS raw',
    entryCss.raw,
    (budgets.entryStylesheet ?? budgets.stylesheet).raw,
  );
  collectWarn(
    warnings,
    'entryStylesheet.gzip',
    'entry CSS gzip',
    entryCss.gzip,
    (budgets.entryStylesheet ?? budgets.stylesheet).gzip,
  );
  collectWarn(
    warnings,
    'initialCss.raw',
    'initial CSS raw',
    initialCssTotal.raw,
    initialCssBudget.raw,
  );
  collectWarn(
    warnings,
    'initialCss.gzip',
    'initial CSS gzip',
    initialCssTotal.gzip,
    initialCssBudget.gzip,
  );
  collectWarn(
    warnings,
    'totalStylesheets.raw',
    'total CSS raw',
    totalCss.raw,
    budgets.totalStylesheets.raw,
  );
  collectWarn(
    warnings,
    'totalStylesheets.gzip',
    'total CSS gzip',
    totalCss.gzip,
    budgets.totalStylesheets.gzip,
  );
  if (creditsChunk && budgets.openSourceCreditsChunk) {
    collectWarn(
      warnings,
      'openSourceCreditsChunk.raw',
      'credits chunk raw',
      creditsChunk.raw,
      budgets.openSourceCreditsChunk.raw,
    );
    collectWarn(
      warnings,
      'openSourceCreditsChunk.gzip',
      'credits chunk gzip',
      creditsChunk.gzip,
      budgets.openSourceCreditsChunk.gzip,
    );
  }
  if (largestStylesheet && budgets.stylesheet) {
    collectWarn(
      warnings,
      'largestStylesheet.raw',
      `largest CSS (${largestStylesheet.filename}) raw`,
      largestStylesheet.raw,
      budgets.stylesheet.raw,
    );
    collectWarn(
      warnings,
      'largestStylesheet.gzip',
      `largest CSS (${largestStylesheet.filename}) gzip`,
      largestStylesheet.gzip,
      budgets.stylesheet.gzip,
    );
  }

  return {
    distDir,
    entryScript,
    entry,
    initialJsTotal,
    vendorFluent,
    vendorReact,
    entryCss,
    initialCssTotal,
    largestChunk,
    largestNonLocaleChunk,
    largestLocaleCoreChunk,
    largestLocaleFeatureChunk,
    largestLocaleChunk,
    largestLocaleTotal,
    localeTotals: localeTotalsList,
    creditsChunk,
    largestStylesheet,
    totalCss,
    scriptCount: scripts.length,
    stylesheetCount: stylesheets.length,
    violations,
    warnings,
    forbiddenInlineFindings,
    passed: violations.length === 0 && forbiddenInlineFindings.length === 0,
  };
}

function runCli(argv) {
  const isJson = argv.includes('--json');
  const positional = argv.filter((a) => !a.startsWith('--'));
  const distDir = positional[0] ? path.resolve(positional[0]) : DEFAULT_DIST_DIR;

  const result = checkBundleBudget(distDir);
  const distMainDir = path.join(path.dirname(distDir), 'main');
  const mainResult = checkMainBundleBudget(distMainDir);
  const allWarnings = [...result.warnings, ...(mainResult?.warnings ?? [])];
  const allViolations = [...result.violations, ...(mainResult?.violations ?? [])];
  const overallPassed = result.passed && (mainResult ? mainResult.passed : true);

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          passed: overallPassed,
          distDir: result.distDir,
          entry: result.entry,
          initialJsTotal: result.initialJsTotal,
          vendorFluent: result.vendorFluent,
          vendorReact: result.vendorReact,
          entryCss: result.entryCss,
          initialCssTotal: result.initialCssTotal,
          largestChunk: result.largestChunk,
          largestNonLocaleChunk: result.largestNonLocaleChunk,
          largestLocaleCoreChunk: result.largestLocaleCoreChunk,
          largestLocaleFeatureChunk: result.largestLocaleFeatureChunk,
          largestLocaleChunk: result.largestLocaleChunk,
          largestLocaleTotal: result.largestLocaleTotal,
          localeTotals: result.localeTotals,
          creditsChunk: result.creditsChunk,
          largestStylesheet: result.largestStylesheet,
          totalCss: result.totalCss,
          mainBundle: mainResult,
          scriptCount: result.scriptCount,
          stylesheetCount: result.stylesheetCount,
          violations: allViolations,
          warnings: allWarnings,
          forbiddenInlineFindings: result.forbiddenInlineFindings,
        },
        null,
        2,
      ),
    );
    return overallPassed ? 0 : 1;
  }

  if (!overallPassed) {
    console.error('[bundle-size] FAIL: 构建产物超出预算或触发红线:');
    for (const item of allViolations) {
      const isMain = item.kind === 'totalMainJs' || item.kind === 'maxMainChunk';
      console.error(
        isMain
          ? `  - [${item.kind}] ${item.filename}: ${formatMiB(item.raw)} / ${formatMiB(item.budget.raw)}`
          : `  - [${item.kind}] ${item.filename}: raw ${formatKiB(item.raw)} / ${formatKiB(item.budget.raw)}, ` +
              `gzip ${formatKiB(item.gzip)} / ${formatKiB(item.budget.gzip)}`,
      );
    }
    for (const msg of result.forbiddenInlineFindings) {
      console.error(`  - [forbidden-inline] ${msg}`);
    }
    return 1;
  }

  console.log(
    `[bundle-size] PASS: entry ${result.entry.filename} ${formatKiB(result.entry.raw)} / ${formatKiB(BUNDLE_BUDGETS.entryScript.raw)} (${formatKiB(result.entry.gzip)} gzip) | ` +
      `initial JS (${result.initialJsTotal.count} preloaded) ${formatKiB(result.initialJsTotal.raw)} / ${formatKiB(BUNDLE_BUDGETS.initialJsTotal.raw)} (${formatKiB(result.initialJsTotal.gzip)} gzip)`,
  );
  if (result.vendorFluent || result.vendorReact) {
    const parts = [];
    if (result.vendorFluent) {
      parts.push(
        `vendor-fluent ${formatKiB(result.vendorFluent.raw)} / ${formatKiB(BUNDLE_BUDGETS.vendorFluent.raw)} (${formatKiB(result.vendorFluent.gzip)} gzip)`,
      );
    }
    if (result.vendorReact) {
      parts.push(
        `vendor-react ${formatKiB(result.vendorReact.raw)} / ${formatKiB(BUNDLE_BUDGETS.vendorReact.raw)} (${formatKiB(result.vendorReact.gzip)} gzip)`,
      );
    }
    console.log(`[bundle-size] vendors: ${parts.join(' | ')}`);
  }
  if (result.largestNonLocaleChunk) {
    console.log(
      `[bundle-size] largest non-locale JS chunk: ${result.largestNonLocaleChunk.filename} ${formatKiB(result.largestNonLocaleChunk.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxNonLocaleChunk.raw)} (${formatKiB(result.largestNonLocaleChunk.gzip)} gzip)`,
    );
  }
  if (result.largestLocaleCoreChunk) {
    console.log(
      `[bundle-size] largest locale core chunk: ${result.largestLocaleCoreChunk.filename} ${formatKiB(result.largestLocaleCoreChunk.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleCoreChunk.raw)} (${formatKiB(result.largestLocaleCoreChunk.gzip)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleCoreChunk.gzip)} gzip)`,
    );
  }
  if (result.largestLocaleFeatureChunk) {
    console.log(
      `[bundle-size] largest locale feature chunk: ${result.largestLocaleFeatureChunk.filename} ${formatKiB(result.largestLocaleFeatureChunk.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleFeatureChunk.raw)} (${formatKiB(result.largestLocaleFeatureChunk.gzip)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleFeatureChunk.gzip)} gzip)`,
    );
  }
  if (
    result.largestLocaleChunk &&
    !result.largestLocaleCoreChunk &&
    !result.largestLocaleFeatureChunk
  ) {
    console.log(
      `[bundle-size] largest locale JS chunk: ${result.largestLocaleChunk.filename} ${formatKiB(result.largestLocaleChunk.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleChunk.raw)} (${formatKiB(result.largestLocaleChunk.gzip)} gzip)`,
    );
  }
  if (result.largestLocaleTotal) {
    console.log(
      `[bundle-size] largest locale total (${result.largestLocaleTotal.shards.length} shards): ${result.largestLocaleTotal.locale} ${formatKiB(result.largestLocaleTotal.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleTotal.raw)} (${formatKiB(result.largestLocaleTotal.gzip)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleTotal.gzip)} gzip)`,
    );
  }
  if (mainResult) {
    console.log(
      `[bundle-size] dist/main (${mainResult.fileCount} files): total ${formatMiB(mainResult.totalBytes)} / ${formatMiB(MAIN_BUNDLE_BUDGETS.totalMainJs)} | ` +
        `max ${mainResult.maxFile} ${formatMiB(mainResult.maxBytes)} / ${formatMiB(MAIN_BUNDLE_BUDGETS.maxMainChunk)}`,
    );
  } else {
    console.warn(
      `[bundle-size] WARN: dist/main not found at ${distMainDir} (skipped main budget check)`,
    );
  }
  if (result.creditsChunk) {
    console.log(
      `[bundle-size] credits page chunk: ${result.creditsChunk.filename} ${formatKiB(result.creditsChunk.raw)} (${formatKiB(result.creditsChunk.gzip)} gzip)`,
    );
  }
  if (result.entryCss) {
    console.log(
      `[bundle-size] entry CSS: ${result.entryCss.filename} ${formatKiB(result.entryCss.raw)} / ${formatKiB(BUNDLE_BUDGETS.entryStylesheet.raw)} (${formatKiB(result.entryCss.gzip)} gzip) | ` +
        `initial (${result.initialCssTotal.count} files) ${formatKiB(result.initialCssTotal.raw)} / ${formatKiB(BUNDLE_BUDGETS.initialCss.raw)} (${formatKiB(result.initialCssTotal.gzip)} gzip)`,
    );
  }
  if (result.largestStylesheet) {
    console.log(
      `[bundle-size] CSS: max ${result.largestStylesheet.filename} ${formatKiB(result.largestStylesheet.raw)} (${formatKiB(result.largestStylesheet.gzip)} gzip) | ` +
        `total (${result.totalCss.count} files) ${formatKiB(result.totalCss.raw)} / ${formatKiB(BUNDLE_BUDGETS.totalStylesheets.raw)} (${formatKiB(result.totalCss.gzip)} gzip)`,
    );
  }
  for (const w of allWarnings) {
    console.warn(`\x1b[33m[WARN >= 85%]\x1b[0m [${w.kind}] ${w.message}`);
  }
  return 0;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  try {
    process.exitCode = runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`[bundle-size] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
