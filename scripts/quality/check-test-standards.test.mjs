/**
 * Unit tests for Closure test hygiene guard (`scripts/quality/check-test-standards.mjs`).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  OFFICIAL_T1_ALLOWLIST,
  OFFICIAL_T2_ALLOWLIST,
  RULES,
  analyzeTestFile,
  compareAgainstBaseline,
  runSelfTest,
  scanTestFiles,
} from './check-test-standards.mjs';

test('built-in --self-test passes all assertions', () => {
  const res = runSelfTest();
  assert.equal(res.passed, true);
  assert.equal(res.checks, 12);
});

test('T1: detects direct, variable-bound, and wrapper-helper repo source readFileSync locks', () => {
  const direct = analyzeTestFile(
    'apps/desktop/client/ui/test/directCss.test.tsx',
    `import { readFileSync } from 'node:fs';\nconst css = readFileSync(path.resolve(__dirname, '../src/styles/app.css'), 'utf8');`,
  );
  assert.deepEqual(
    direct.map((f) => f.rule),
    [RULES.T1],
  );

  const viaVar = analyzeTestFile(
    'apps/desktop/agent/test/promptLock.test.ts',
    `const p = path.join(import.meta.dirname, '../prompts/writer.yaml');\nconst text = readFileSync(p, 'utf8');`,
  );
  assert.deepEqual(
    viaVar.map((f) => f.rule),
    [RULES.T1],
  );

  const viaHelper = analyzeTestFile(
    'apps/desktop/client/ui/test/helperLock.test.tsx',
    `const readSrc = (rel: string) => readFileSync(resolve(__dirname, '../src', rel), 'utf8');\nconst tsx = readSrc('features/foo/Bar.tsx');`,
  );
  assert.deepEqual(
    viaHelper.map((f) => f.rule),
    [RULES.T1],
  );

  const viaTypedFn = analyzeTestFile(
    'apps/desktop/client/ui/test/typedFnLock.test.tsx',
    `function readCss(relPath: string): string {\n  return readFileSync(resolve(__dirname, '../src', relPath), 'utf8');\n}\nconst css = readCss('shared/styles/app.css');`,
  );
  assert.deepEqual(
    viaTypedFn.map((f) => f.rule),
    [RULES.T1],
  );

  const viaTypedArrow = analyzeTestFile(
    'apps/desktop/client/ui/test/typedArrowLock.test.tsx',
    `const readCss = (relPath: string): string => readFileSync(resolve(__dirname, '../src', relPath), 'utf8');\nconst css = readCss('shared/styles/app.css');`,
  );
  assert.deepEqual(
    viaTypedArrow.map((f) => f.rule),
    [RULES.T1],
  );

  const skillAndI18n = analyzeTestFile(
    'apps/desktop/agent/test/skillAndI18n.test.ts',
    `readFileSync('apps/desktop/agent/skills/foo/SKILL.md', 'utf8');`,
  );
  assert.equal(
    skillAndI18n.some((f) => f.rule === RULES.T1),
    true,
  );
});

test('T1: ignores comments and synthetic tmpDir fixture reads', () => {
  const commented = analyzeTestFile(
    'apps/desktop/client/ui/test/commentOnly.test.tsx',
    `// readFileSync('../src/styles/app.css', 'utf8')\n/* readFileSync('../src/foo/Bar.tsx', 'utf8') */`,
  );
  assert.equal(commented.length, 0);

  const tmpFixture = analyzeTestFile(
    'apps/desktop/client/shell/test/tmpFixture.test.ts',
    `
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'css-'));
      writeFileSync(path.join(tmpDir, 'custom.css'), 'body {}');
      const css = readFileSync(path.join(tmpDir, 'custom.css'), 'utf8');
    `,
  );
  assert.equal(tmpFixture.length, 0);
});

test('T1 & T2: official allowlists exempt canonical guards but not spoofed nested paths', () => {
  for (const allowed of OFFICIAL_T1_ALLOWLIST) {
    const res = analyzeTestFile(
      allowed,
      `const css = readFileSync(resolve(__dirname, '../src/styles/app.css'), 'utf8');`,
    );
    assert.equal(
      res.some((f) => f.rule === RULES.T1),
      false,
      `${allowed} must be exempt from T1`,
    );
  }
  const spoofed = analyzeTestFile(
    'apps/desktop/client/ui/test/nested/designSystemGuards.test.ts',
    `const css = readFileSync(resolve(__dirname, '../src/styles/app.css'), 'utf8');`,
  );
  assert.equal(
    spoofed.some((f) => f.rule === RULES.T1),
    true,
  );

  for (const allowed of OFFICIAL_T2_ALLOWLIST) {
    const res = analyzeTestFile(allowed, '');
    assert.equal(
      res.some((f) => f.rule === RULES.T2),
      false,
      `${allowed} must be exempt from T2`,
    );
  }
  const blockedI18n = analyzeTestFile(
    'apps/desktop/client/ui/test/settingsPageI18n.behavior.test.tsx',
    '',
  );
  assert.deepEqual(
    blockedI18n.map((f) => f.rule),
    [RULES.T2],
  );
});

test('T1: catches .ts, .mjs, .cjs, .json repo-source readFileSync locks while keeping tmpDir exempt', () => {
  for (const target of ['../src/foo.ts', '../scripts/gen.mjs', '../cfg.cjs', '../data.json']) {
    const res = analyzeTestFile(
      'apps/desktop/client/shell/test/srcLock.test.ts',
      `const x = readFileSync(path.resolve(__dirname, '${target}'), 'utf8');`,
    );
    assert.equal(
      res.some((f) => f.rule === RULES.T1),
      true,
      `expected T1 for ${target}`,
    );
  }
  const tmpJson = analyzeTestFile(
    'apps/desktop/client/shell/test/tmpJson.test.ts',
    `const tmpDir = mkdtempSync('x-'); const data = readFileSync(path.join(tmpDir, 'state.json'), 'utf8');`,
  );
  assert.equal(tmpJson.length, 0);

  const syntheticDirJson = analyzeTestFile(
    'apps/desktop/agent/test/syntheticJson.test.ts',
    `const dir = makeProject(); const data = readFileSync(path.join(dir, 'atlas.json'), 'utf8');`,
  );
  assert.equal(syntheticDirJson.length, 0);

  const fixtureJson = analyzeTestFile(
    'apps/desktop/client/shell/test/fixtureJson.test.ts',
    `const data = readFileSync(path.resolve(__dirname, 'test/fixtures/sample.json'), 'utf8');`,
  );
  assert.equal(fixtureJson.length, 0);

  const repoPkgJson = analyzeTestFile(
    'apps/desktop/agent/test/pkgLock.test.ts',
    `const pkg = readFileSync(path.resolve(__dirname, '../package.json'), 'utf8');`,
  );
  assert.deepEqual(
    repoPkgJson.map((f) => f.rule),
    [RULES.T1],
  );
});

test('T3: flags wave/round/polish/p[0-3]/w[0-9]+[a-z]?/cr[0-9]+ fragment filenames and allows domain names', () => {
  for (const bad of [
    'apps/desktop/client/ui/test/wave15Motion.test.tsx',
    'apps/desktop/agent/test/round3Fix.test.ts',
    'apps/desktop/client/shell/test/polishBanner.behavior.test.ts',
    'apps/desktop/client/ui/test/p1m2DomainFixes.test.tsx',
    'apps/desktop/client/shell/test/w4Guard.test.ts',
    'apps/desktop/agent/test/cr12Hotfix.test.ts',
  ]) {
    assert.equal(
      analyzeTestFile(bad, '').some((f) => f.rule === RULES.T3),
      true,
      `expected T3 for ${bad}`,
    );
  }
  for (const good of [
    'apps/desktop/client/ui/test/commandPalette.test.tsx',
    'apps/desktop/agent/test/leaderPersona.test.ts',
    'apps/desktop/client/shell/test/securitySurface.test.ts',
  ]) {
    assert.equal(analyzeTestFile(good, '').length, 0, `expected 0 findings for ${good}`);
  }
});

test('T4/T5/T6: enforces vi.mock cap, mock-call mirror detection, and 600-line cap with per-file ratchets', () => {
  const threeMocks = `vi.mock('a');\nvi.mock('b');\nvi.mock('c');\n`;
  const fourMocks = `${threeMocks}vi.mock('d');\n`;
  assert.equal(
    analyzeTestFile('apps/a/test/ok.test.ts', threeMocks).some((f) => f.rule === RULES.T4),
    false,
  );
  const t4Hit = analyzeTestFile('apps/a/test/manyMocks.test.ts', fourMocks).find(
    (f) => f.rule === RULES.T4,
  );
  assert.equal(t4Hit?.maxCount, 4);

  const mirror = `${threeMocks}${'expect(fn).toHaveBeenCalledWith(1);\n'.repeat(15)}`;
  assert.equal(
    analyzeTestFile('apps/a/test/mirror.test.ts', mirror).some((f) => f.rule === RULES.T5),
    true,
  );
  const doMockHit = analyzeTestFile(
    'apps/a/test/doMocks.test.ts',
    `vi.mock('a');\nvi.doMock('b');\nvi.doMock('c');\nvi.doMock('d');\n`,
  ).find((f) => f.rule === RULES.T4);
  assert.equal(doMockHit?.maxCount, 4);
  const multilineAsyncRead = analyzeTestFile(
    'apps/a/test/asyncRead.test.ts',
    `const p = path.join(\n  __dirname,\n  '../src/foo.ts',\n);\nconst txt = await readFile(p, 'utf8');`,
  );
  assert.equal(
    multilineAsyncRead.some((f) => f.rule === RULES.T1),
    true,
  );
  const nonMirror = `${threeMocks}${'expect(fn).toHaveBeenCalled();\n'.repeat(14)}`;
  assert.equal(
    analyzeTestFile('apps/a/test/nonMirror.test.ts', nonMirror).some((f) => f.rule === RULES.T5),
    false,
  );

  const okLines = Array.from({ length: 600 }, (_, i) => `const x${i} = ${i};`).join('\n');
  const overLines = `${okLines}\nconst x600 = 600;`;
  assert.equal(
    analyzeTestFile('apps/a/test/okLen.test.ts', okLines).some((f) => f.rule === RULES.T6),
    false,
  );
  const t6Hit = analyzeTestFile('apps/a/test/overLen.test.ts', overLines).find(
    (f) => f.rule === RULES.T6,
  );
  assert.equal(t6Hit?.maxLines, 601);

  // Per-file ratchet blocks growth on T4/T6 and rewards shrink
  const growT4 = compareAgainstBaseline(
    [{ rule: RULES.T4, file: 'apps/a/test/m.test.ts', maxCount: 5 }],
    [{ rule: RULES.T4, file: 'apps/a/test/m.test.ts', maxCount: 4 }],
  );
  assert.equal(growT4.added.length, 1);

  const shrinkT6 = compareAgainstBaseline(
    [{ rule: RULES.T6, file: 'apps/a/test/l.test.ts', maxLines: 620 }],
    [{ rule: RULES.T6, file: 'apps/a/test/l.test.ts', maxLines: 650 }],
  );
  assert.equal(shrinkT6.added.length, 0);
  assert.equal(shrinkT6.removed.length, 1);
});

test('ratchet detects regressions and shrinkable debt accurately', () => {
  const baseline = [
    { rule: RULES.T1, file: 'apps/a/test/one.test.ts' },
    { rule: RULES.T3, file: 'apps/a/test/wave1.test.ts' },
  ];
  const current = [
    { rule: RULES.T1, file: 'apps/a/test/one.test.ts' },
    { rule: RULES.T3, file: 'apps/a/test/wave2.test.ts' },
  ];
  const cmp = compareAgainstBaseline(current, baseline);
  assert.deepEqual(cmp.added, [{ rule: RULES.T3, file: 'apps/a/test/wave2.test.ts' }]);
  assert.deepEqual(cmp.removed, [{ rule: RULES.T3, file: 'apps/a/test/wave1.test.ts' }]);
  assert.deepEqual(cmp.unchanged, [{ rule: RULES.T1, file: 'apps/a/test/one.test.ts' }]);
});

test('scanTestFiles supports scoped --files filtering without false matches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-test-std-'));
  try {
    const targetDir = path.join(root, 'apps/demo/test');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'clean.test.ts'), 'export const ok = 1;\n');
    fs.writeFileSync(path.join(targetDir, 'wave9.test.ts'), 'export const bad = 1;\n');

    const full = scanTestFiles(root);
    assert.equal(full.filesScanned, 2);
    assert.equal(full.findings.length, 1);

    const scoped = scanTestFiles(root, { files: ['apps/demo/test/clean.test.ts'] });
    assert.equal(scoped.filesScanned, 1);
    assert.equal(scoped.findings.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI has zero regressions on current repository baseline and --files ignores scripts/ tests', () => {
  const out = execFileSync(
    process.execPath,
    ['scripts/quality/check-test-standards.mjs', '--json'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.counts[RULES.T2], 0);
  assert.equal(parsed.added.length, 0);

  const scriptsScoped = execFileSync(
    process.execPath,
    [
      'scripts/quality/check-test-standards.mjs',
      '--files',
      'scripts/quality/check-i18n-guards.test.mjs',
      '--json',
    ],
    { encoding: 'utf8' },
  );
  const scriptsParsed = JSON.parse(scriptsScoped);
  assert.equal(scriptsParsed.ok, true);
  assert.equal(scriptsParsed.filesScanned, 0);
});
