/**
 * Unit and CLI tests for `scripts/quality/check-commit-msg.mjs` (`node:test`).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { lintCommitMessage, parseCliArgs } from './check-commit-msg.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('./check-commit-msg.mjs', import.meta.url));
const j = (...parts) => parts.join('');

test('passes clean conventional commits and legitimate public references', () => {
  const cleanMessages = [
    'fix(editor): preserve cursor offset after paste (#15)',
    'fix(sync): retry interrupted upload\n\nFixes #14\nCloses #12\nSee PR #19 and #10',
    'chore(release): prepare v0.5.4 with Electron 45.8.2 and EPUB 3 export',
    'feat(review): support R18 rating track isolation and L1–L4 checks',
    'feat(i18n): add 10-locale keys for v2 chapter outline and Chapter 1 import',
    'refactor(layout): 3-tier cache, 2-phase load, 8-marker split, 75/25 pane, 00000 sandbox',
    'feat(reader): parse 4B quantized index and UTF-8 headings safely',
    'fix(ui): avoid P2P collision and explain 第 1 章 import',
    `feat(models): add gemini-4-${j('ne', 'on')} provider preset`,
    'feat(deconstruct): wire P1–P6 pipeline stages and P1a outline extractor',
    'feat(decon): add P1 fixture and P2 fixed-width column parser',
    'fix(agent): clean up subagent lifecycle on abort',
    'chore(quality): tighten 棘轮 and 硬门禁 checks',
    'feat(uri): follow RFC 3986, RFC 4122, and RFC 3339',
    'perf(search): run 10x faster and run 1000 iterations in benchmark',
    'fix(math): round 0.5 up cleanly',
    'perf(db): batch 100 inserts in one transaction',
    'fix(audio): mute track 1 on export',
    `feat(memory): ${j('hin', 'dsight')} v2 SQLite migration for authorial ${j('hin', 'dsight')}`,
    'fix(ci): run smoke x64 pack',
    'test: smoke a helper',
    'Merge branch "main" into feat/clean-export',
    `Revert "feat: ${j('Wa', 've')} #28 old title"\n\nThis reverts commit deadbeef.`,
    `Revert "Revert "feat: ${j('Wa', 've')} #28 old title""`,
    `Revert "fix "quotes" in ${j('Wa', 've')} #28"`,
    `Reapply "feat: ${j('Wa', 've')} #28 old title"`,
    [
      'fix(store): serialize project writes',
      `# ${j('Wa', 've')} #28 comment ignored`,
      '# ------------------------ >8 ------------------------',
      `# diff mentions ${j('Closure', '-', 'private')} and ${j('hin', 'dsight')} retain`,
      `${j('Bu', 'g')} #99 below scissors must be ignored`,
    ].join('\n'),
  ];

  for (const msg of cleanMessages) {
    const res = lintCommitMessage(msg);
    assert.equal(res.ok, true, `expected pass for:\n${msg}\ngot: ${JSON.stringify(res)}`);
    assert.equal(res.violations.length, 0);
  }
});

test('blocks internal process numbering with accurate rule, line numbers, and deduplication', () => {
  const processCases = [
    `${j('Wa', 've')} #28`,
    `${j('Wa', 've')} # 28`,
    `${j('Wa', 've')} 8B`,
    `${j('WA', 'VE')} A`,
    `${j('Wa', 've')} B12`,
    `fix(${j('wa', 've')}22):`,
    `merge(${j('wa', 've')}4-ui):`,
    'merge(w4-test-fix):',
    `DSG ${j('Bat', 'ch')} D3-D4`,
    `dsg ${j('bat', 'ch')} d3-d4`,
    `${j('BAT', 'CH')} D3-D4`,
    `${j('Bat', 'ch')} 8B.2`,
    `${j('Bat', 'ch')} #3`,
    `${j('Ru', 'n')} 22`,
    `${j('Rou', 'nd')} 2`,
    `${j('Bu', 'g')} #7`,
    `${j('BU', 'G')}-04`,
    `${j('Sto', 'ry')} 8.1`,
    `${j('Pha', 'se')} 3`,
    `${j('RF', 'C')} v6`,
    `${j('RF', 'C')}-v6`,
    `${j('RF', 'C')} #6`,
    `${j('RF', 'C')} 6`,
    `${j('tra', 'ck')}-01`,
    `${j('Tra', 'ck')} 01`,
    `${j('Smo', 'ke')} A`,
    `${j('Smo', 'ke')} B`,
    `${j('SMO', 'KE')} B`,
    `${j('Wa', 've')} B`,
    `${j('WA', 'VE')} C2`,
    '第 3 波',
    '波次',
    '波次 #2',
    '缺陷编号 14',
    'independently reviewed by team',
    'APPROVED 0/0',
    'APPROVED 0/0/0',
    'P0',
    'P0/P1 defects',
    'P1/P2',
    'P1 defect',
    'P2 issues',
    'P3 fix',
    'P3 缺陷',
    'P0-12',
    'R1 APPROVED',
    'R2 review',
    'R1 审查',
    'R2修复',
    'T1–T7',
  ];

  for (const token of processCases) {
    const msg = `fix(core): apply patch\n\nContext: ${token}`;
    const res = lintCommitMessage(msg);
    assert.equal(res.ok, false, `expected failure for "${token}"`);
    assert.ok(
      res.violations.some((v) => v.rule === 'internal-process-id' && v.line === 3),
      `expected internal-process-id on line 3 for "${token}", got: ${JSON.stringify(res)}`,
    );
  }

  const dedupeRes = lintCommitMessage(`fix(${j('wa', 've')}22): patch`);
  assert.equal(dedupeRes.violations.length, 1);
  assert.equal(dedupeRes.violations[0].match, `${j('wa', 've')}22`);
});

test('blocks internal workflow, private repo, paths, trailers, and local extraPatterns', () => {
  const leakCases = [
    j('Closure', '-', 'private'),
    `.${j('trel', 'lis')}/spec/index.md`,
    `${j('trel', 'lis')} session 230`,
    j('mini', '-', 'trel', 'lis'),
    `${j('hin', 'dsight')} retain op 28fd43a9`,
    `${j('hin', 'dsight')} closure bank`,
    `${j('hin', 'dsight')} directive`,
    `${j('hin', 'dsight')} user-global`,
    j('Code', 'Graph'),
    j('Sw', 'arm'),
    j('agy', '-', 'staff'),
    j('bm', 'ad'),
    j('grill', '-', 'me'),
    j('invoke', '_', 'sub', 'agent'),
    `${j('Ne', 'on')} ${j('XH', 'igh')}`,
    `${j('Ne', 'on')} R2`,
    `${j('Ne', 'on')} approved`,
    `by ${j('Ne', 'on')}`,
    `${j('Hel', 'ium')} ${j('Hi', 'gh')}`,
    `${j('Hel', 'ium')} Medium`,
    j('eval', '-', '300k'),
    j('eval', '-', 'rerun'),
    j('closure', '-', 'stable'),
    j('novice', '-', 'blind', '-', 'tester'),
    j('shadow', '-', 'feature', '-', 'auditor'),
    `${j('Memory', '-', 'Sync')}: n/a (no new findings)`,
    `  ${j('Memory', '-', 'Sync')}: done`,
    `- ${j('Memory', '-', 'Sync')}: done`,
    `${j('Closeout', '-', 'Sync')}: n/a (no new findings)`,
    'Docs-Sync: n/a (pure bugfix)',
    'Docs-Sync: updated README',
    '  Docs-Sync: updated README',
    `${j('Lock', '-', 'Audit')}: clean`,
    `${j('Efficacy', '-', 'Check')}: verified`,
    `${j('Structure', '-', 'Audit')}: ok`,
    `C:/${j('A', 'I')}/Closure`,
    `c:\\${j('A', 'I')}\\Closure`,
    'C:/Users/alice/project',
    '/Users/alice/dev/app',
    '/home/alice/dev/app',
    '三层审查',
    '盲审',
  ];

  for (const token of leakCases) {
    const res = lintCommitMessage(token);
    assert.equal(res.ok, false, `expected failure for "${token}"`);
    assert.ok(
      res.violations.some((v) => v.rule === 'internal-workflow-leak' && v.line === 1),
      `expected internal-workflow-leak on line 1 for "${token}", got: ${JSON.stringify(res)}`,
    );
  }

  const localRes = lintCommitMessage('chore: authored by SECRET_HANDLE_TEST', {
    extraPatterns: [{ label: 'local-private-handle', regex: /SECRET_HANDLE_TEST/i }],
  });
  assert.equal(localRes.ok, false);
  assert.equal(localRes.violations[0].match, 'SECRET_HANDLE_TEST');
});

test('handles Revert/Reapply body checks and unclosed-backslash input in linear time', () => {
  const revertRes = lintCommitMessage(
    `Revert "feat: old title"\n\nBroke ${j('Ru', 'n')} 22 checks.`,
  );
  assert.equal(revertRes.ok, false);
  assert.equal(revertRes.violations[0].rule, 'internal-process-id');
  assert.equal(revertRes.violations[0].line, 3);

  const stress = `Revert "unclosed ${'\\'.repeat(50000)}x`;
  const start = performance.now();
  const stressRes = lintCommitMessage(stress);
  assert.ok(performance.now() - start < 200, 'ReDoS guard exceeded 200ms budget');
  assert.equal(stressRes.ok, true);
});

test('parseCliArgs supports --msg-file, --msg-file=, positional path, and --json', () => {
  assert.deepEqual(parseCliArgs(['--msg-file', 'COMMIT_EDITMSG']), {
    msgFile: 'COMMIT_EDITMSG',
    json: false,
  });
  assert.deepEqual(parseCliArgs(['--msg-file=COMMIT_EDITMSG', '--json']), {
    msgFile: 'COMMIT_EDITMSG',
    json: true,
  });
  assert.deepEqual(parseCliArgs(['COMMIT_EDITMSG']), { msgFile: 'COMMIT_EDITMSG', json: false });
  assert.throws(() => parseCliArgs([]), /Missing commit message file/);
});

test('CLI exits 0 for clean message and 1 for dirty message', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-commit-msg-test-'));
  try {
    const cleanFile = path.join(dir, 'clean.txt');
    const dirtyFile = path.join(dir, 'dirty.txt');
    writeFileSync(cleanFile, 'fix(export): escape EPUB 3 metadata (#15)\n', 'utf8');
    writeFileSync(dirtyFile, `fix(export): ${j('Wa', 've')} #28 cleanup\n`, 'utf8');

    execFileSync(process.execPath, [SCRIPT_PATH, '--msg-file', cleanFile], { encoding: 'utf8' });

    let failedCode = 0;
    let failedStdout = '';
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, '--msg-file', dirtyFile, '--json'], {
        encoding: 'utf8',
      });
    } catch (err) {
      failedCode = err.status ?? 0;
      failedStdout = String(err.stdout ?? '');
    }
    assert.equal(failedCode, 1);
    const parsed = JSON.parse(failedStdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.violations[0].rule, 'internal-process-id');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
