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
  maxLocaleChunk: { raw: 1400 * KIB, gzip: 400 * KIB },
  entryStylesheet: { raw: 230 * KIB, gzip: 45 * KIB },
  initialCss: { raw: 240 * KIB, gzip: 48 * KIB },
  stylesheet: { raw: 230 * KIB, gzip: 45 * KIB },
  totalStylesheets: { raw: 1350 * KIB, gzip: 230 * KIB },
  openSourceCreditsChunk: { raw: 175 * KIB, gzip: 52 * KIB },
};

const LOCALE_CHUNK_RE =
  /^(?:zh-CN|zh-TW|en-US|ja-JP|ko-KR|es-ES|fr-FR|de-DE|pt-BR|ru-RU)-.*\.(?:js|mjs)$/;
const VENDOR_FLUENT_RE = /^vendor-fluent-.*\.(?:js|mjs)$/;
const VENDOR_REACT_RE = /^vendor-react-.*\.(?:js|mjs)$/;

const FORBIDDEN_CREDITS_INLINE_THRESHOLD_BYTES = 512 * KIB;

function formatKiB(bytes) {
  return `${(bytes / KIB).toFixed(1)} KiB`;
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
  const forbiddenInlineFindings = [];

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
      const isLocaleChunk = LOCALE_CHUNK_RE.test(filename);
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
        isVendorFluent,
        isVendorReact,
      };
      scripts.push(record);

      const forbiddenMsg = detectForbiddenCreditsInline(filename, content);
      if (forbiddenMsg) {
        forbiddenInlineFindings.push(forbiddenMsg);
      }

      if (isEntry) {
        const b = budgets.entryScript;
        if (raw > b.raw || gzip > b.gzip) {
          violations.push({ kind: 'entryScript', filename, raw, gzip, budget: b });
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
  const largestLocaleChunk =
    scripts.filter((s) => s.isLocaleChunk).sort((a, b) => b.raw - a.raw)[0] ?? null;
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
    largestLocaleChunk,
    creditsChunk,
    largestStylesheet,
    totalCss,
    scriptCount: scripts.length,
    stylesheetCount: stylesheets.length,
    violations,
    forbiddenInlineFindings,
    passed: violations.length === 0 && forbiddenInlineFindings.length === 0,
  };
}

function runCli(argv) {
  const isJson = argv.includes('--json');
  const positional = argv.filter((a) => !a.startsWith('--'));
  const distDir = positional[0] ? path.resolve(positional[0]) : DEFAULT_DIST_DIR;

  const result = checkBundleBudget(distDir);

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          passed: result.passed,
          distDir: result.distDir,
          entry: result.entry,
          initialJsTotal: result.initialJsTotal,
          vendorFluent: result.vendorFluent,
          vendorReact: result.vendorReact,
          entryCss: result.entryCss,
          initialCssTotal: result.initialCssTotal,
          largestChunk: result.largestChunk,
          largestNonLocaleChunk: result.largestNonLocaleChunk,
          largestLocaleChunk: result.largestLocaleChunk,
          creditsChunk: result.creditsChunk,
          largestStylesheet: result.largestStylesheet,
          totalCss: result.totalCss,
          scriptCount: result.scriptCount,
          stylesheetCount: result.stylesheetCount,
          violations: result.violations,
          forbiddenInlineFindings: result.forbiddenInlineFindings,
        },
        null,
        2,
      ),
    );
    return result.passed ? 0 : 1;
  }

  if (!result.passed) {
    console.error('[bundle-size] FAIL: 渲染器构建产物超出预算或触发红线:');
    for (const item of result.violations) {
      console.error(
        `  - [${item.kind}] ${item.filename}: raw ${formatKiB(item.raw)} / ${formatKiB(item.budget.raw)}, ` +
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
  if (result.largestLocaleChunk) {
    console.log(
      `[bundle-size] largest locale JS chunk: ${result.largestLocaleChunk.filename} ${formatKiB(result.largestLocaleChunk.raw)} / ${formatKiB(BUNDLE_BUDGETS.maxLocaleChunk.raw)} (${formatKiB(result.largestLocaleChunk.gzip)} gzip)`,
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
