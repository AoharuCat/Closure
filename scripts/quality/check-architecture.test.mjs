/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Unit tests for Closure architectural boundary AST guards, exact-fingerprint
 * ratcheting, and bundle-size regression checks (`node --test`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  analyzeMainOrphanModules,
  analyzeSourceText,
  compareAgainstBaseline,
  groupFindingsToEntries,
  runSelfTest,
} from '../check-architecture.mjs';
import {
  BUNDLE_BUDGETS,
  MAIN_BUNDLE_BUDGETS,
  checkBundleBudget,
  checkMainBundleBudget,
} from '../check-bundle-size.mjs';
import { findDiffArchaeologyViolations } from '../clean-stale-comments.mjs';
import {
  auditRuntimeTransitiveImports,
  checkSharedContractsSurface,
} from './check-engineering.mjs';

test('check-architecture built-in --self-test passes all 32 AST & ratchet assertions', () => {
  const res = runSelfTest();
  assert.equal(res.passed, true);
  assert.equal(res.checks, 32);
});

test('Rule 9: blocks renderer imports of @closure/shared-contracts/{agent-tools,server} and server-only subpaths while allowing agent/main', () => {
  const rendererHits = analyzeSourceText(
    'apps/desktop/client/ui/src/features/sample/Leak.tsx',
    `
      import { foo } from '@closure/shared-contracts/agent-tools';
      import type { Bar } from '@closure/shared-contracts/server';
      export { baz } from '@closure/shared-contracts/ipc/channelRegistry';
      export async function dyn() { return import('@closure/shared-contracts/contracts/safe-delete'); }
      const req = require('@closure/shared-contracts/server');
      import { safe } from '@closure/shared-contracts';
      import { safe2 } from '@closure/shared-contracts/renderer';
    `,
  ).filter((f) => f.rule === 'no-renderer-server-contract-import');
  assert.equal(rendererHits.length, 5);

  const agentHits = analyzeSourceText(
    'apps/desktop/agent/src/tools/ok.ts',
    `import { foo } from '@closure/shared-contracts/agent-tools'; import { bar } from '@closure/shared-contracts/server';`,
  ).filter((f) => f.rule === 'no-renderer-server-contract-import');
  assert.equal(agentHits.length, 0);

  const mainHits = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/ok.ts',
    `import { bar } from '@closure/shared-contracts/server'; import { ch } from '@closure/shared-contracts/ipc/channelRegistry';`,
  ).filter((f) => f.rule === 'no-renderer-server-contract-import');
  assert.equal(mainHits.length, 0);
});

test('Rule 1-5: AST guard ignores comments, strings, type-only nodes, and exempted single sources', () => {
  const findings = analyzeSourceText(
    'apps/desktop/client/ui/src/features/sample/Clean.tsx',
    `
      // import fs from 'node:fs'
      // localStorage.getItem('x')
      const hint = "new Database('foo'); ipcMain.handle('x', () => 1)";
      type LS = typeof localStorage;
      const bag = { localStorage: 'field' };
      export const val = bag.localStorage;
      import { storage } from '../../shared/store/storage';
      export function readKey(localStorage: { getItem(k: string): string }) {
        return localStorage.getItem('shadowed') || storage.getString('a', '');
      }
    `,
  );
  assert.equal(findings.length, 0);
});

test('Rule 4: catches cross-package relative escape while allowing deep intra-package relative imports', () => {
  const findings = analyzeSourceText(
    'apps/desktop/client/shell/main/runtime/piDurable/example.ts',
    `
      import { ok } from '../../../ipc/pathGuard';
      import { bad } from '../../../../../../../packages/shared-contracts/src/index';
    `,
  );
  const escapes = findings.filter((f) => f.rule === 'no-cross-package-relative-escape');
  assert.equal(escapes.length, 1);
  assert.match(escapes[0].symbol, /apps\/desktop\/client\/shell->packages\/shared-contracts/);
});

test('Rule 6 + Ratchet: blocks new god files and blocks existing god-file line growth', () => {
  const makeLines = (n) =>
    Array.from({ length: n }, (_, i) => `export const x${i} = ${i};`).join('\n');
  const baseEntries = groupFindingsToEntries(
    analyzeSourceText('apps/desktop/agent/src/big.ts', makeLines(850)),
  );
  // Same or smaller stays passing
  const sameCmp = compareAgainstBaseline(
    groupFindingsToEntries(analyzeSourceText('apps/desktop/agent/src/big.ts', makeLines(850))),
    baseEntries,
  );
  assert.equal(sameCmp.strictPassed, true);

  // Shrinking to 820 passes and marks resolved debt (tightenable ceiling)
  const shrunkCmp = compareAgainstBaseline(
    groupFindingsToEntries(analyzeSourceText('apps/desktop/agent/src/big.ts', makeLines(820))),
    baseEntries,
  );
  assert.equal(shrunkCmp.passed, true);
  assert.equal(shrunkCmp.resolved.length, 1);
  assert.equal(shrunkCmp.resolved[0].kind, 'god-file-shrunk');

  // Growing to 851 fails immediately
  const grewCmp = compareAgainstBaseline(
    groupFindingsToEntries(analyzeSourceText('apps/desktop/agent/src/big.ts', makeLines(851))),
    baseEntries,
  );
  assert.equal(grewCmp.passed, false);
  assert.equal(grewCmp.regressions[0].kind, 'god-file-grew');
});

test('check-bundle-size catches oversized credits chunk and inline licenseText payload regression', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-bundle-test-'));
  try {
    const assetsDir = path.join(tmpDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'index.html'),
      '<!doctype html><script type="module" src="./assets/index-AAA.js"></script>',
    );
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.css'), 'body { color: #000; }\n');
    fs.writeFileSync(
      path.join(assetsDir, 'OpenSourceCreditsPage-BBB.js'),
      'export default function Credits() { return null; }\n',
    );

    const ok = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(ok.passed, true);

    // Simulate 600 KiB OpenSourceCreditsPage chunk containing inline licenseText dump
    const fakeCredits = `export const openSourceCredits = [${Array.from({ length: 60 }, (_, i) => `{"name":"pkg${i}","licenseText":"${'A'.repeat(10_500)}"}`).join(',')}];`;
    fs.writeFileSync(path.join(assetsDir, 'OpenSourceCreditsPage-BBB.js'), fakeCredits);
    const bad = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(bad.passed, false);
    assert.ok(bad.violations.some((v) => v.kind === 'openSourceCreditsChunk'));
    assert.ok(bad.forbiddenInlineFindings.length >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('auditRuntimeTransitiveImports catches transitive node:* leaks while ignoring export type / import type', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-purity-test-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'leaf.ts'),
      `import crypto from 'node:crypto';\nexport type LeafType = string;\nexport const h = () => crypto.randomUUID();\n`,
    );
    fs.writeFileSync(path.join(tmpDir, 'mid-runtime.ts'), `export * from './leaf';\n`);
    fs.writeFileSync(
      path.join(tmpDir, 'mid-typeonly.ts'),
      `export type * from './leaf';\nexport const ok = 1;\n`,
    );
    fs.writeFileSync(path.join(tmpDir, 'entry-bad.ts'), `export * from './mid-runtime';\n`);
    fs.writeFileSync(
      path.join(tmpDir, 'entry-good.ts'),
      `import type { LeafType } from './leaf';\nexport * from './mid-typeonly';\nexport type T = LeafType;\n`,
    );

    const isNode = (spec) => spec.startsWith('node:');
    const bad = auditRuntimeTransitiveImports(path.join(tmpDir, 'entry-bad.ts'), isNode);
    assert.equal(bad.violations.length, 1);
    assert.match(bad.violations[0], /node:crypto/);

    const good = auditRuntimeTransitiveImports(path.join(tmpDir, 'entry-good.ts'), isNode);
    assert.equal(good.violations.length, 0);

    // Also verify real repo shared-contracts surface passes recursive transitive purity
    assert.deepEqual(checkSharedContractsSurface(), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Rule 10 + Ratchet: enforces <=500L for new files without double-counting >800L and rewards god-file shrink into 501..800L', () => {
  const makeLines = (n) =>
    Array.from({ length: n }, (_, i) => `export const y${i} = ${i};`).join('\n');
  const file = 'packages/shared-contracts/src/mid.ts';
  assert.equal(analyzeSourceText(file, makeLines(500)).length, 0);

  const f501 = analyzeSourceText(file, makeLines(501));
  assert.equal(f501.length, 1);
  assert.equal(f501[0].rule, 'no-new-file-over-500-lines');

  const f801 = analyzeSourceText(file, makeLines(801));
  assert.equal(f801.length, 1);
  assert.equal(f801[0].rule, 'no-god-file-over-800-lines');

  // Growing existing 501..800L file fails with file-lines-grew
  const growCmp = compareAgainstBaseline(
    groupFindingsToEntries(analyzeSourceText(file, makeLines(502))),
    groupFindingsToEntries(f501),
  );
  assert.equal(growCmp.passed, false);
  assert.equal(growCmp.regressions[0].kind, 'file-lines-grew');

  // Shrinking a baselined >800L god file down to 750L passes as resolved debt (not regression)
  const shrinkFromGodCmp = compareAgainstBaseline(
    groupFindingsToEntries(analyzeSourceText(file, makeLines(750))),
    groupFindingsToEntries(f801),
  );
  assert.equal(shrinkFromGodCmp.passed, true);
  assert.equal(shrinkFromGodCmp.resolved.length, 1);
});

test('Rule 11-15: anti-slop AST rules enforce icon namespace, desktop bridge, setInterval, projectSchema.parse, and raw guarded IPC', () => {
  // Rule 11: 0-debt namespace import ban
  const r11 = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/IconLeak.tsx',
    `
      import * as FluentIcons from '@fluentui/react-icons';
      import * as Lucide from 'lucide-react';
      export * as Hero from '@heroicons/react/24/solid';
      import type * as FluentTypes from '@fluentui/react-components';
      import { SaveRegular } from '@fluentui/react-icons';
      export const refs = [FluentIcons, Lucide, SaveRegular];
      export type FT = typeof FluentTypes;
    `,
  ).filter((f) => f.rule === 'no-fluent-namespace-import');
  assert.equal(r11.length, 3);

  // Rule 12: direct window.closureDesktop outside callDesktop.ts
  const r12 = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/DirectBridge.tsx',
    `
      type BridgeType = typeof window.closureDesktop;
      export function f1() { return window.closureDesktop?.invoke('a'); }
      export function f2() { return window['closureDesktop']?.invoke('b'); }
      export function f3() { const { closureDesktop } = globalThis; return closureDesktop; }
    `,
  ).filter((f) => f.rule === 'no-direct-desktop-bridge');
  assert.equal(r12.length, 3);
  assert.equal(
    analyzeSourceText(
      'apps/desktop/client/ui/src/shared/api/callDesktop.ts',
      `export const ok = () => window.closureDesktop?.ping();`,
    ).filter((f) => f.rule === 'no-direct-desktop-bridge').length,
    0,
  );

  // Rule 13: bare setInterval with inline/preceding allowlist annotation and no leak across lines
  const r13 = analyzeSourceText(
    'apps/desktop/client/ui/src/features/demo/Timers.tsx',
    `
      // interval-guard-allow: visual clock tick
      export const ok1 = setInterval(() => {}, 1000);
      export const ok2 = window.setInterval(() => {}, 1000); // interval-guard-allow: heartbeat
      export const bad1 = setInterval(() => {}, 500);
      export const bad2 = self['setInterval'](() => {}, 500);
    `,
  ).filter((f) => f.rule === 'no-bare-set-interval');
  assert.equal(r13.length, 2);

  // Rule 14: direct projectDocumentSchema.parse vs safeParse / lenient parser
  const r14 = analyzeSourceText(
    'apps/desktop/client/shell/main/sync/loader.ts',
    `
      import { projectDocumentSchema as docSchema } from '@closure/shared-contracts';
      export const safe = docSchema.safeParse({});
      export const lenient = parseProjectDocumentLenient({});
      export const bad = docSchema.parse({});
    `,
  ).filter((f) => f.rule === 'no-unwrapped-project-parse');
  assert.equal(r14.length, 1);

  // Rule 15: raw registerGuardedIpc in shell/main/ipc/** and mixed domainAction detection
  const r15 = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demoDomainIpc.ts',
    `
      import { registerGuardedIpc } from '../security/guardedIpc';
      import { defineDomainAction } from './domainActionRegistrar';
      export function wire() {
        registerGuardedIpc('demo:ping', async () => 'pong');
        return defineDomainAction;
      }
    `,
  ).filter((f) => f.rule === 'no-raw-guarded-ipc-in-new-domain');
  assert.equal(r15.length, 1);
  assert.match(r15[0].symbol, /mixed-domain-action:registerGuardedIpc\(demo:ping\)/);
});

test('Rule 16: blocks bare app.getVersion() in shell/main/** while exempting appVersion.ts, tests, comments, and strings', () => {
  const bad = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demo.ts',
    `
      import { app, app as mainApp } from 'electron';
      import * as electronNs from 'electron';
      // app.getVersion() in comment
      const sample = "electronApp?.getVersion?.()";
      const custom = { getVersion: () => '0.0.1' };
      export function collect(
        electronApp: { getVersion?: () => string },
        electron: { app?: { getVersion?: () => string } },
      ) {
        return [
          sample,
          custom.getVersion(),
          app.getVersion(),
          mainApp?.getVersion?.(),
          electronApp.getVersion(),
          electronApp?.getVersion?.(),
          electron.app?.getVersion?.(),
          electronNs.app['getVersion'](),
        ];
      }
    `,
  ).filter((f) => f.rule === 'no-bare-app-get-version');
  assert.equal(bad.length, 6);

  assert.equal(
    analyzeSourceText(
      'apps/desktop/client/shell/main/appVersion.ts',
      `import { app } from 'electron'; export const read = () => app.getVersion();`,
    ).filter((f) => f.rule === 'no-bare-app-get-version').length,
    0,
  );
  assert.equal(
    analyzeSourceText(
      'apps/desktop/client/shell/main/ipc/demo.test.ts',
      `import { app } from 'electron'; export const read = () => app.getVersion();`,
    ).filter((f) => f.rule === 'no-bare-app-get-version').length,
    0,
  );
  assert.equal(
    analyzeSourceText(
      'apps/desktop/agent/src/runtime/info.ts',
      `export const read = (app: { getVersion: () => string }) => app.getVersion();`,
    ).filter((f) => f.rule === 'no-bare-app-get-version').length,
    0,
  );
});

test('check-bundle-size enforces separate non-locale vs locale core/feature chunk caps and initialJsTotal', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-bundle-v2-test-'));
  try {
    const assetsDir = path.join(tmpDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'index.html'),
      [
        '<!doctype html>',
        '<script type="module" src="./assets/index-AAA.js"></script>',
        '<link rel="modulepreload" href="./assets/vendor-react-BBB.js">',
        '<link rel="stylesheet" href="./assets/index-AAA.css">',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(assetsDir, 'vendor-react-BBB.js'), 'export const r = 1;\n');
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.css'), 'body { color: #000; }\n');
    // 450 KiB core chunk & 190 KiB feature chunk pass (caps 480 / 220 KiB)
    fs.writeFileSync(
      path.join(assetsDir, 'ru-RU-core-CCC.js'),
      `export const dict = "${'a'.repeat(450 * 1024)}";\n`,
    );
    fs.writeFileSync(
      path.join(assetsDir, 'ru-RU-outline-DDD.js'),
      `export const dict = "${'b'.repeat(190 * 1024)}";\n`,
    );
    const okRes = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(okRes.passed, true);

    // Oversized feature chunk (250 KiB > 220 KiB) fails maxLocaleFeatureChunk
    fs.writeFileSync(
      path.join(assetsDir, 'ru-RU-settings-EEE.js'),
      `export const dict = "${'c'.repeat(250 * 1024)}";\n`,
    );
    const badFeat = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(badFeat.passed, false);
    assert.ok(badFeat.violations.some((v) => v.kind === 'maxLocaleFeatureChunk'));
    fs.unlinkSync(path.join(assetsDir, 'ru-RU-settings-EEE.js'));

    // Oversized core chunk (500 KiB > 480 KiB) fails maxLocaleCoreChunk
    fs.writeFileSync(
      path.join(assetsDir, 'zh-CN-core-FFF.js'),
      `export const dict = "${'d'.repeat(500 * 1024)}";\n`,
    );
    const badCore = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(badCore.passed, false);
    assert.ok(badCore.violations.some((v) => v.kind === 'maxLocaleCoreChunk'));
    fs.unlinkSync(path.join(assetsDir, 'zh-CN-core-FFF.js'));

    // 1000 KiB non-locale chunk fails maxNonLocaleChunk (cap 900 KiB)
    fs.writeFileSync(
      path.join(assetsDir, 'SomeFeature-GGG.js'),
      `export const dict = "${'e'.repeat(1000 * 1024)}";\n`,
    );
    const badRes = checkBundleBudget(tmpDir, BUNDLE_BUDGETS);
    assert.equal(badRes.passed, false);
    assert.ok(badRes.violations.some((v) => v.kind === 'maxNonLocaleChunk'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('clean-stale-comments findDiffArchaeologyViolations flags only newly added archaeology comments, ignoring strings & untouched lines', () => {
  const src = [
    '// Wave 12 old untouched comment',
    'const label = "Wave 25 CR-#99 inside string literal";',
    '// Wave 25 new archaeology comment',
    '/* Round 4 cleanup note */',
    '// CR-#42 quick fix',
    '// eslint-disable-next-line Wave 25',
  ].join('\n');
  const addedLines = new Set([2, 3, 4, 5, 6]);
  const hits = findDiffArchaeologyViolations('apps/desktop/agent/src/sample.ts', src, addedLines);
  assert.deepEqual(
    hits.map((h) => [h.line, h.tag]),
    [
      [3, 'Wave 25'],
      [4, 'Round 4'],
      [5, 'CR-#42'],
    ],
  );
});

test('Rule 17-20: sync fs aliases/bracket/destructure, appStore strict object check, main eager side-effect import, and reachability orphan graph', () => {
  // Rule 17: sync fs in shell/main/** with sync-fs-allow exemption, alias bypass, bracket, destructure
  const syncHits = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/demoSync.ts',
    `
      import fs, { readFileSync } from 'node:fs';
      const { appendFileSync: appSync } = fs;
      // sync-fs-allow: boot init
      export const ok = fs.readFileSync('/boot', 'utf8');
      export const bad1 = readFileSync('/a', 'utf8');
      export const bad2 = fs.writeFileSync('/b', '1');
      export const bad3 = fs['statSync']('/c');
      export const bad4 = appSync('/d', '2');
    `,
  ).filter((f) => f.rule === 'no-new-sync-fs-in-main');
  assert.equal(syncHits.length, 4);
  const aliasOnly = analyzeSourceText(
    'apps/desktop/client/shell/main/ipc/alias.ts',
    `import { readFileSync as rfs } from 'node:fs'; export const d = rfs('/a', 'utf8');`,
  ).filter((f) => f.rule === 'no-new-sync-fs-in-main');
  assert.equal(aliasOnly.length, 1);

  // Rule 18: appStore slice allowlist blocks renamed spreads, member calls, and inline properties
  const storeHits = analyzeSourceText(
    'apps/desktop/client/ui/src/shared/store/appStore.ts',
    `
      export const useAppStore = create()((...a) => ({
        ...createProjectSlice(...a),
        ...makeSneakyExtra(...a),
        ...extra.buildSlice(...a),
        inlineFlag: true,
      }));
    `,
  ).filter((f) => f.rule === 'no-new-non-core-appstore-slice');
  assert.equal(storeHits.length, 3);

  // Wave 3 ratchet: none of the 17 extracted domain slices may return to appStore.ts
  const extractedHits = analyzeSourceText(
    'apps/desktop/client/ui/src/shared/store/appStore.ts',
    `
      export const useAppStore = create()((...a) => ({
        ...createDeepInquirySlice(...a),
        ...createVisualStudioSlice(...a),
        ...createWorldStateSlice(...a),
        ...createSourceUpdatesSlice(...a),
        ...createDeconSlice(...a),
        ...createCraftSlice(...a),
        ...createLintSlice(...a),
        ...createMaterialsSlice(...a),
        ...createAtlasEcosystemSlice(...a),
        ...createOutlineViewSlice(...a),
        ...createStructureSlice(...a),
        ...createSettingSlice(...a),
        ...createKbIndexSlice(...a),
        ...createLocalEmbeddingSlice(...a),
        ...createRerankerResourceSlice(...a),
        ...createTasksSlice(...a),
        ...createChapterReviewSlice(...a),
      }));
    `,
  ).filter((f) => f.rule === 'no-new-non-core-appstore-slice');
  assert.equal(extractedHits.length, 17);

  // Rule 19: main/index.ts eager static import count ratchet includes bare side-effect imports
  const eagerEntries = groupFindingsToEntries(
    analyzeSourceText(
      'apps/desktop/client/shell/main/index.ts',
      `import './initSideEffect';\nimport type { T } from './t';\nimport { a } from './a';\nimport { b } from './b';\nexport const r = [a, b];`,
    ),
  ).filter((e) => e.rule === 'no-new-eager-import-in-main-index');
  assert.equal(eagerEntries.length, 1);
  assert.equal(eagerEntries[0].count, 3);

  // Rule 20: reachability graph propagates consumed barrel symbols, ignores dispose-only dynamic imports, catches dead subgraphs, skips pure types
  const orphanRes = analyzeMainOrphanModules(
    new Map([
      [
        'apps/desktop/client/shell/main/index.ts',
        `
          import { run } from './active';
          import { liveHelper } from './sync';
          import { disposeSub } from './onlyDisposed';
          const shutdown = {
            disposeWorker: async () => {
              const mod = await import('./workers/computeWorkerClient');
              if (mod.hasActiveClosureComputeWorker()) await mod.disposeClosureComputeWorker();
            },
          };
          run();
          liveHelper();
          disposeSub();
          export { shutdown };
        `,
      ],
      [
        'apps/desktop/client/shell/main/sync/index.ts',
        `export * from './liveHelper'; export * from './projectShardMigration';`,
      ],
      ['apps/desktop/client/shell/main/sync/liveHelper.ts', `export const liveHelper = () => 1;`],
      ['apps/desktop/client/shell/main/sync/projectShardMigration.ts', `export const m = 1;`],
      ['apps/desktop/client/shell/main/onlyDisposed.ts', `export function disposeSub() {}`],
      [
        'apps/desktop/client/shell/main/workers/computeWorkerClient.ts',
        `import { k } from './computeWorkerKernels'; export const hasActiveClosureComputeWorker = () => k(); export const disposeClosureComputeWorker = async () => {};`,
      ],
      [
        'apps/desktop/client/shell/main/workers/computeWorkerKernels.ts',
        `export const k = () => false;`,
      ],
      ['apps/desktop/client/shell/main/active.ts', `export function run() {}`],
      ['apps/desktop/client/shell/main/db/workspaceSqliteConsolidation.ts', `export const w = 1;`],
      ['apps/desktop/client/shell/main/pureTypes.ts', `export type OnlyType = string;`],
    ]),
  );
  assert.ok(
    orphanRes.orphans.includes('apps/desktop/client/shell/main/sync/projectShardMigration.ts'),
  );
  assert.ok(!orphanRes.orphans.includes('apps/desktop/client/shell/main/sync/liveHelper.ts'));
  assert.ok(
    orphanRes.orphans.includes('apps/desktop/client/shell/main/db/workspaceSqliteConsolidation.ts'),
  );
  assert.ok(
    orphanRes.orphans.includes('apps/desktop/client/shell/main/workers/computeWorkerClient.ts'),
  );
  assert.ok(
    orphanRes.orphans.includes('apps/desktop/client/shell/main/workers/computeWorkerKernels.ts'),
  );
  assert.ok(orphanRes.orphans.includes('apps/desktop/client/shell/main/onlyDisposed.ts'));
  assert.ok(!orphanRes.orphans.includes('apps/desktop/client/shell/main/active.ts'));
  assert.ok(!orphanRes.orphans.includes('apps/desktop/client/shell/main/pureTypes.ts'));
});

test('check-bundle-size enforces per-locale shard total sum, dist/main budget, and >=85% warnings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-bundle-v3-test-'));
  try {
    const rendererDir = path.join(tmpDir, 'renderer');
    const assetsDir = path.join(rendererDir, 'assets');
    const mainDir = path.join(tmpDir, 'main');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(mainDir, { recursive: true });
    fs.writeFileSync(
      path.join(rendererDir, 'index.html'),
      '<!doctype html><script type="module" src="./assets/index-AAA.js"></script>',
    );
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.js'), 'console.log("ok");\n');
    fs.writeFileSync(path.join(assetsDir, 'index-AAA.css'), 'body{}\n');
    // Split ru-RU across core + feature shards whose sum exceeds 1650 KiB cap
    const shard = (tag, kib) => `export const ${tag} = "${'x'.repeat(kib * 1024)}";\n`;
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-core-AAA.js'), shard('c', 450));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-outline-BBB.js'), shard('f1', 210));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-settings-CCC.js'), shard('f2', 210));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-models-DDD.js'), shard('f3', 210));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-visualStudio-EEE.js'), shard('f4', 210));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-setting-FFF.js'), shard('f5', 210));
    fs.writeFileSync(path.join(assetsDir, 'ru-RU-craft-GGG.js'), shard('f6', 210));
    const res = checkBundleBudget(rendererDir, BUNDLE_BUDGETS);
    assert.equal(res.passed, false);
    assert.ok(res.violations.some((v) => v.kind === 'maxLocaleTotal'));

    // Check dist/main warning at 88%
    fs.writeFileSync(path.join(mainDir, 'entry.cjs'), Buffer.alloc(6.5 * 1024 * 1024));
    const mainRes = checkMainBundleBudget(mainDir, MAIN_BUNDLE_BUDGETS);
    assert.equal(mainRes.passed, true);
    assert.ok(mainRes.warnings.some((w) => w.kind === 'maxMainChunk'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
