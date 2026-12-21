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
  assert.equal(res.checks, 8);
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

test('T3: flags wave/round/polish fragment filenames and allows domain names', () => {
  for (const bad of [
    'apps/desktop/client/ui/test/wave15Motion.test.tsx',
    'apps/desktop/agent/test/round3Fix.test.ts',
    'apps/desktop/client/shell/test/polishBanner.behavior.test.ts',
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

test('CLI --strict-ratchet passes on current repository baseline and --files ignores scripts/ tests', () => {
  const out = execFileSync(
    process.execPath,
    ['scripts/quality/check-test-standards.mjs', '--strict-ratchet', '--json'],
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
