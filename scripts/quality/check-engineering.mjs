#!/usr/bin/env node
/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge `scripts/quality/check-engineering.mjs` for Closure 0.5.0+
 * engineering quality gates, strict compiler policy pins, contract purity checks,
 * exact-fingerprint architecture ratcheting, and parallel `@typescript/native` (`tsgo`)
 * fast workspace typechecking.
 *
 * Usage:
 *   node scripts/quality/check-engineering.mjs                   # Run engineering quality & ratchet gate
 *   node scripts/quality/check-engineering.mjs --strict-ratchet  # Fail if resolved baseline debt is unpruned
 *   node scripts/quality/check-engineering.mjs --typecheck-fast  # Run parallel tsgo (TS 7 native) typecheck
 *   node scripts/quality/check-engineering.mjs --json            # Machine-readable JSON output
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  BASELINE_SCHEMA,
  DEFAULT_BASELINE_REL,
  compareAgainstBaseline,
  runSelfTest as runArchitectureSelfTest,
  scanRepository,
} from '../check-architecture.mjs';
import { checkLockIntegrityGuards } from './check-lock-guards.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..', '..');

const FORBIDDEN_RUNTIME_DEPS = [
  '@lancedb/lancedb',
  'apache-arrow',
  'onnxruntime-web',
  '@huggingface/transformers',
  'js-yaml',
];

const WORKSPACE_PACKAGE_JSONS = [
  'package.json',
  'apps/desktop/agent/package.json',
  'apps/desktop/client/shell/package.json',
  'apps/desktop/client/ui/package.json',
  'packages/shared-contracts/package.json',
  'packages/model-protocols/package.json',
  'packages/story-sync/package.json',
  'packages/novelai-core/package.json',
  'packages/native-core/package.json',
  'packages/shell-core/package.json',
  'packages/storage-engine/package.json',
  'packages/pi-runtime-host/package.json',
  'packages/media-research/package.json',
  'packages/creative-domains/package.json',
  'apps/diagnostics-worker/package.json',
];

const STRICT_TSCONFIGS = [
  'tsconfig.base.json',
  'packages/shared-contracts/tsconfig.json',
  'packages/shared-contracts/tsconfig.build.json',
  'packages/native-core/tsconfig.json',
  'packages/native-core/tsconfig.build.json',
  'packages/novelai-core/tsconfig.build.json',
  'packages/model-protocols/tsconfig.json',
  'packages/model-protocols/tsconfig.build.json',
  'packages/story-sync/tsconfig.json',
  'packages/story-sync/tsconfig.build.json',
  'packages/shell-core/tsconfig.json',
  'packages/shell-core/tsconfig.build.json',
  'packages/storage-engine/tsconfig.json',
  'packages/storage-engine/tsconfig.build.json',
  'packages/pi-runtime-host/tsconfig.json',
  'packages/pi-runtime-host/tsconfig.build.json',
  'packages/media-research/tsconfig.json',
  'packages/media-research/tsconfig.build.json',
  'packages/creative-domains/tsconfig.json',
  'packages/creative-domains/tsconfig.build.json',
  'apps/desktop/agent/tsconfig.json',
  'apps/desktop/agent/tsconfig.build.json',
  'apps/desktop/client/shell/tsconfig.json',
  'apps/desktop/client/shell/tsconfig.build.json',
  'apps/desktop/client/ui/tsconfig.json',
  'apps/diagnostics-worker/tsconfig.json',
];

/**
 * Workspace projects checked by `pnpm typecheck:fast` using `@typescript/native` (`tsgo`).
 * Mirrors `turbo run typecheck` workspace coverage (excluding Playwright e2e NodeNext harness
 * unless explicitly requested via `--include-e2e`).
 */
export const TYPECHECK_FAST_PROJECTS = [
  ['shared-contracts', 'packages/shared-contracts/tsconfig.json'],
  ['native-core', 'packages/native-core/tsconfig.json'],
  ['model-protocols', 'packages/model-protocols/tsconfig.json'],
  ['story-sync', 'packages/story-sync/tsconfig.json'],
  ['novelai-core', 'packages/novelai-core/tsconfig.json'],
  ['shell-core', 'packages/shell-core/tsconfig.json'],
  ['storage-engine', 'packages/storage-engine/tsconfig.json'],
  ['pi-runtime-host', 'packages/pi-runtime-host/tsconfig.json'],
  ['media-research', 'packages/media-research/tsconfig.json'],
  ['creative-domains', 'packages/creative-domains/tsconfig.json'],
  ['agent', 'apps/desktop/agent/tsconfig.json'],
  ['agent-fixtures', 'apps/desktop/agent/tsconfig.fixtures.json'],
  ['shell', 'apps/desktop/client/shell/tsconfig.json'],
  ['ui', 'apps/desktop/client/ui/tsconfig.json'],
  ['diagnostics-worker', 'apps/diagnostics-worker/tsconfig.json'],
];

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

/**
 * 1. Enforce strict TypeScript compiler policy pin (ported from StoryForge `readProject`).
 */
export function checkStrictTsconfigs() {
  const issues = [];
  for (const rel of STRICT_TSCONFIGS) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) {
      issues.push(`Missing required tsconfig: ${rel}`);
      continue;
    }
    const read = ts.readConfigFile(abs, ts.sys.readFile);
    if (read.error) {
      issues.push(`${rel}: ${ts.flattenDiagnosticMessageText(read.error.messageText, '\n')}`);
      continue;
    }
    const parsed = ts.parseJsonConfigFileContent(
      read.config,
      ts.sys,
      path.dirname(abs),
      undefined,
      abs,
    );
    if (parsed.errors.length > 0) {
      const msg = parsed.errors
        .map((e) => ts.flattenDiagnosticMessageText(e.messageText, '\n'))
        .join('; ');
      issues.push(`${rel}: config parse error: ${msg}`);
      continue;
    }
    const opts = parsed.options;
    if (
      !opts.strict ||
      opts.noCheck ||
      opts.noResolve ||
      opts.noLib ||
      opts.strictNullChecks === false ||
      opts.noImplicitAny === false
    ) {
      issues.push(`${rel}: strict TypeScript compiler policy weakened`);
    }
  }
  return issues;
}

/**
 * 2. Enforce zero forbidden heavy dependencies in desktop runtime packages
 *    (per `docs/architecture/shell/storage-lifecycle-bundle-contract.md` §3-4).
 */
export function checkForbiddenRuntimeDeps() {
  const issues = [];
  for (const rel of [
    'apps/desktop/client/shell/package.json',
    'apps/desktop/client/ui/package.json',
  ]) {
    const pkg = readJson(rel);
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
    for (const bad of FORBIDDEN_RUNTIME_DEPS) {
      if (bad in deps) {
        issues.push(`${rel}: forbidden heavy runtime dependency "${bad}"`);
      }
    }
  }
  // Enforce single YAML parser (`yaml`) across every workspace manifest (deps, optionalDeps, devDeps).
  for (const rel of WORKSPACE_PACKAGE_JSONS) {
    if (!fs.existsSync(path.join(ROOT, rel))) continue;
    const pkg = readJson(rel);
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.optionalDependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };
    for (const legacyYaml of ['js-yaml', '@types/js-yaml']) {
      if (legacyYaml in allDeps) {
        issues.push(
          `${rel}: forbidden legacy YAML dependency "${legacyYaml}" (use "yaml" instead)`,
        );
      }
    }
  }
  return issues;
}

/**
 * Collect runtime module specifiers from a TypeScript file using the TS Compiler AST,
 * skipping `import type` / `export type` and type-only named specifier lists.
 */
function collectRuntimeModuleSpecifiers(absFile) {
  const text = fs.readFileSync(absFile, 'utf8');
  const sf = ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const clause = stmt.importClause;
      if (clause) {
        if (clause.isTypeOnly) continue;
        if (
          !clause.name &&
          clause.namedBindings &&
          ts.isNamedImports(clause.namedBindings) &&
          clause.namedBindings.elements.length > 0 &&
          clause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          continue;
        }
      }
      specifiers.push(stmt.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      if (stmt.isTypeOnly) continue;
      if (
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause) &&
        stmt.exportClause.elements.length > 0 &&
        stmt.exportClause.elements.every((el) => el.isTypeOnly)
      ) {
        continue;
      }
      specifiers.push(stmt.moduleSpecifier.text);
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
        specifiers.push(arg0.text);
      }
    }
    ts.forEachChild(node, walkDynamic);
  }
  walkDynamic(sf);

  return specifiers;
}

function resolveLocalTsModule(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec.replace(/\.(?:[cm]?js)$/, ''));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Recursively inspect a subpath entrypoint's runtime transitive import/export graph
 * and report any forbidden external specifier along with the full import chain.
 */
export function auditRuntimeTransitiveImports(entryAbs, isForbidden) {
  const visited = new Set();
  const violations = [];

  function walk(absFile, chain) {
    const canonical = path.resolve(absFile);
    if (visited.has(canonical)) return;
    visited.add(canonical);
    const rel = path.relative(ROOT, canonical).replace(/\\/g, '/');
    const nextChain = [...chain, rel];

    for (const spec of collectRuntimeModuleSpecifiers(canonical)) {
      if (isForbidden(spec)) {
        violations.push(`${nextChain.join(' -> ')} -> "${spec}"`);
        continue;
      }
      if (spec.startsWith('.')) {
        const target = resolveLocalTsModule(canonical, spec);
        if (target) walk(target, nextChain);
      }
    }
  }

  walk(entryAbs, []);
  return { visitedCount: visited.size, violations };
}

/**
 * 3. Enforce `@closure/shared-contracts` subpath exports & runtime transitive purity
 *    (`channelRegistry.ts` zero-dep leaf; `./renderer` 0 zod/node:/electron;
 *    `./story-domain` & `./utils/text` 0 node:/electron across the entire runtime graph).
 */
export function checkSharedContractsSurface() {
  const issues = [];
  const pkg = readJson('packages/shared-contracts/package.json');
  const exportsMap = pkg.exports ?? {};

  for (const subpath of [
    '.',
    './renderer',
    './story-domain',
    './utils/text',
    './ipc/channelRegistry',
  ]) {
    const entry = exportsMap[subpath];
    const target = typeof entry === 'string' ? entry : (entry?.import ?? entry?.default);
    if (!target) {
      issues.push(`packages/shared-contracts/package.json missing export "${subpath}"`);
      continue;
    }
    const abs = path.resolve(ROOT, 'packages/shared-contracts', target);
    if (!fs.existsSync(abs)) {
      issues.push(
        `packages/shared-contracts export "${subpath}" points to missing file: ${target}`,
      );
    }
  }

  // `channelRegistry.ts` & its transitive manifest graph must remain zero-external-dependency leaves
  // (only `./manifests/*.manifest` allowed from `channelRegistry.ts`; 0 runtime imports in every manifest).
  const channelRegistryPath = path.join(
    ROOT,
    'packages/shared-contracts/src/ipc/channelRegistry.ts',
  );
  const manifestsDir = path.join(ROOT, 'packages/shared-contracts/src/ipc/manifests');
  const ALLOWED_REGISTRY_MANIFEST_SPEC = /^\.\/manifests\/[A-Za-z0-9_-]+\.manifest$/;
  const channelRegistryAudit = auditRuntimeTransitiveImports(
    channelRegistryPath,
    (spec) => !ALLOWED_REGISTRY_MANIFEST_SPEC.test(spec),
  );
  for (const v of channelRegistryAudit.violations) {
    issues.push(`channelRegistry.ts runtime transitive leaf violation: ${v}`);
  }
  if (fs.existsSync(manifestsDir)) {
    for (const file of fs
      .readdirSync(manifestsDir)
      .filter((f) => f.endsWith('.manifest.ts'))
      .sort()) {
      const manifestAbs = path.join(manifestsDir, file);
      for (const spec of collectRuntimeModuleSpecifiers(manifestAbs)) {
        issues.push(
          `packages/shared-contracts/src/ipc/manifests/${file} violates zero-runtime-import manifest contract by importing "${spec}"`,
        );
      }
    }
  }

  // Recursive runtime transitive graph purity checks for subpath exports
  const subpathPolicies = [
    {
      name: './renderer',
      rel: 'packages/shared-contracts/src/renderer.ts',
      isForbidden: (spec) =>
        spec === 'zod' ||
        spec.startsWith('node:') ||
        spec === 'electron' ||
        spec.startsWith('electron/'),
    },
    {
      name: './story-domain',
      rel: 'packages/shared-contracts/src/story-domain.ts',
      isForbidden: (spec) =>
        spec.startsWith('node:') || spec === 'electron' || spec.startsWith('electron/'),
    },
    {
      name: './utils/text',
      rel: 'packages/shared-contracts/src/utils/text.ts',
      isForbidden: (spec) =>
        spec.startsWith('node:') || spec === 'electron' || spec.startsWith('electron/'),
    },
  ];

  for (const policy of subpathPolicies) {
    const abs = path.join(ROOT, policy.rel);
    if (!fs.existsSync(abs)) continue;
    const audit = auditRuntimeTransitiveImports(abs, policy.isForbidden);
    for (const v of audit.violations) {
      issues.push(`shared-contracts ${policy.name} runtime transitive purity violation: ${v}`);
    }
  }

  return issues;
}

/**
 * 4. Verify architecture baseline integrity + zero-regression ratchet.
 */
export function checkArchitectureRatchet({
  strictRatchet = false,
  baselineRel = DEFAULT_BASELINE_REL,
} = {}) {
  const selfTest = runArchitectureSelfTest();
  const baselineAbs = path.resolve(ROOT, baselineRel);
  if (!fs.existsSync(baselineAbs)) {
    throw new Error(`Missing architecture baseline: ${baselineRel}`);
  }
  const baseline = JSON.parse(fs.readFileSync(baselineAbs, 'utf8'));
  if (baseline?.schema !== BASELINE_SCHEMA || !Array.isArray(baseline.entries)) {
    throw new Error(`Invalid architecture baseline schema in ${baselineRel}`);
  }
  const scan = scanRepository(ROOT);
  const cmp = compareAgainstBaseline(scan.entries, baseline.entries);
  return {
    selfTestChecks: selfTest.checks,
    scannedFiles: scan.scannedFiles,
    elapsedMs: scan.elapsedMs,
    totalViolations: scan.totalViolations,
    byRule: scan.byRule,
    passed: strictRatchet ? cmp.strictPassed : cmp.passed,
    regressions: cmp.regressions,
    resolved: cmp.resolved,
  };
}

/**
 * Parallel `@typescript/native` (`tsgo`) fast workspace typecheck runner.
 */
export async function runTypecheckFast({
  includeE2e = false,
  timeoutMs = 120_000,
  isJson = false,
} = {}) {
  const tsgoBin = path.join(ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc');
  if (!fs.existsSync(tsgoBin)) {
    throw new Error(`@typescript/native (tsgo) binary not found at ${tsgoBin}`);
  }

  const projects = TYPECHECK_FAST_PROJECTS.filter(([, cfg]) => fs.existsSync(path.join(ROOT, cfg)));
  if (includeE2e && fs.existsSync(path.join(ROOT, 'apps/desktop/e2e/tsconfig.json'))) {
    projects.push(['e2e', 'apps/desktop/e2e/tsconfig.json']);
  }

  const startedAt = performance.now();
  const results = await Promise.all(
    projects.map(
      ([name, cfg]) =>
        new Promise((resolve) => {
          const s = performance.now();
          const child = spawn(
            process.execPath,
            [tsgoBin, '--incremental', 'false', '-p', cfg, '--noEmit'],
            { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
          );
          let out = '';
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            child.kill();
          }, timeoutMs);
          child.stdout.on('data', (d) => {
            out += d;
          });
          child.stderr.on('data', (d) => {
            out += d;
          });
          child.on('error', (err) => {
            clearTimeout(timer);
            resolve({
              name,
              cfg,
              code: 1,
              ms: Math.round(performance.now() - s),
              output: String(err),
            });
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve({
              name,
              cfg,
              code: timedOut ? 124 : (code ?? 1),
              ms: Math.round(performance.now() - s),
              output: timedOut ? `Timed out after ${timeoutMs}ms\n${out}` : out.trim(),
            });
          });
        }),
    ),
  );

  const totalMs = Math.round(performance.now() - startedAt);
  const failed = results.filter((r) => r.code !== 0);

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          tool: 'tsgo (@typescript/native)',
          passed: failed.length === 0,
          totalMs,
          projects: results.map(({ name, cfg, code, ms }) => ({
            name,
            cfg,
            passed: code === 0,
            code,
            ms,
          })),
        },
        null,
        2,
      ),
    );
  } else {
    const summary = results
      .map(
        (r) =>
          `${r.name}=${r.code === 0 ? 'PASS' : `FAIL(${r.code})`}(${(r.ms / 1000).toFixed(2)}s)`,
      )
      .join(', ');
    console.log(`[typecheck:fast] tsgo total=${(totalMs / 1000).toFixed(2)}s | ${summary}`);
    for (const f of failed) {
      console.error(`\n[typecheck:fast] FAIL ${f.name} (${f.cfg}):\n${f.output}`);
    }
  }

  return failed.length === 0 ? 0 : 1;
}

export async function main(argv) {
  const args = new Set(argv);
  const isJson = args.has('--json');

  if (args.has('--typecheck-fast')) {
    return runTypecheckFast({
      includeE2e: args.has('--include-e2e'),
      isJson,
    });
  }

  const strictRatchet = args.has('--strict-ratchet');
  const startedAt = Date.now();

  const tsconfigIssues = checkStrictTsconfigs();
  const depIssues = checkForbiddenRuntimeDeps();
  const contractIssues = checkSharedContractsSurface();
  const lockGuards = checkLockIntegrityGuards(ROOT, { strictRatchet, requireBaseline: true });
  const architecture = checkArchitectureRatchet({ strictRatchet });

  const passed =
    tsconfigIssues.length === 0 &&
    depIssues.length === 0 &&
    contractIssues.length === 0 &&
    lockGuards.issues.length === 0 &&
    architecture.passed;

  const report = {
    check: 'closure-engineering-quality-gate',
    passed,
    elapsedMs: Date.now() - startedAt,
    strictTsconfigs: { passed: tsconfigIssues.length === 0, issues: tsconfigIssues },
    forbiddenRuntimeDeps: { passed: depIssues.length === 0, issues: depIssues },
    sharedContractsSurface: { passed: contractIssues.length === 0, issues: contractIssues },
    lockIntegrityGuards: {
      passed: lockGuards.issues.length === 0,
      registeredCodes: lockGuards.registeredCount,
      scannedFiles: lockGuards.scannedFiles,
      issues: lockGuards.issues,
    },
    architectureRatchet: {
      passed: architecture.passed,
      selfTestChecks: architecture.selfTestChecks,
      scannedFiles: architecture.scannedFiles,
      totalViolations: architecture.totalViolations,
      byRule: architecture.byRule,
      regressionCount: architecture.regressions.length,
      resolvedCount: architecture.resolved.length,
    },
  };

  if (isJson) {
    console.log(JSON.stringify(report, null, 2));
  } else if (passed) {
    console.log(
      `[engineering] PASS (${report.elapsedMs}ms) | strict-tsconfigs=${STRICT_TSCONFIGS.length} OK | ` +
        `forbidden-deps=0 | contracts-surface=OK | lock-guards=${lockGuards.registeredCount} codes OK | ` +
        `architecture-ratchet=${architecture.totalViolations} baseline, 0 regressions` +
        (architecture.resolved.length > 0
          ? ` (${architecture.resolved.length} shrinkable via --update-baseline)`
          : ''),
    );
  } else {
    console.error(`[engineering] FAIL (${report.elapsedMs}ms):`);
    for (const issue of [
      ...tsconfigIssues,
      ...depIssues,
      ...contractIssues,
      ...lockGuards.issues,
    ]) {
      console.error(`  - ${issue}`);
    }
    if (!architecture.passed) {
      console.error(
        `  - architecture-ratchet: ${architecture.regressions.length} regression(s), ${architecture.resolved.length} unpruned resolved`,
      );
      for (const r of architecture.regressions.slice(0, 20)) {
        const a = r.actual;
        console.error(`    * [${r.kind}] [${a.rule}] ${a.file}:${a.line} (${a.symbol})`);
      }
      if (strictRatchet && architecture.resolved.length > 0) {
        for (const r of architecture.resolved.slice(0, 20)) {
          const b = r.baseline;
          console.error(`    * [unpruned:${r.kind}] [${b.rule}] ${b.file} (${b.symbol})`);
        }
      }
    }
  }

  return passed ? 0 : 1;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isCli) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[engineering] ERROR: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
}
