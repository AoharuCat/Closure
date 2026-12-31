#!/usr/bin/env node
/**
 * End-to-end synthetic self-test for the independent novel-writing benchmark toolkit.
 * Uses only os.tmpdir() fixtures and --dry-run (zero real LLM calls).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pad2 } from './lib-common.mjs';
import { buildSyntheticFixtures, makeDirectorScript } from './lib-selftest-fixtures.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = [
  'lib-common.mjs',
  'lib-agent-cli.mjs',
  'lib-report-html.mjs',
  'lib-selftest-fixtures.mjs',
  'run-coding-agent.mjs',
  'score-l2-metrics.mjs',
  'build-blind-pack.mjs',
  'render-comparison-report.mjs',
  'self-test.mjs',
];

function runNode(scriptName, args) {
  return execFileSync(process.execPath, [path.join(SCRIPT_DIR, scriptName), ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function testStaticGuards() {
  const forbidden = [
    ['apps', '/'].join(''),
    ['packages', '/'].join(''),
    ['Closure', 'private'].join('-'),
    ['closure', 'stable'].join('-'),
    ['_bmad', 'output/'].join('-'),
  ];
  for (const name of SCRIPTS) {
    const content = fs.readFileSync(path.join(SCRIPT_DIR, name), 'utf8');
    const lineCount = content.replace(/\r\n/g, '\n').split('\n').length;
    assert.ok(lineCount <= 500, `${name} exceeds 500 lines (${lineCount})`);
    assert.ok(!content.includes('\r\n'), `${name} should use LF line endings`);
    assert.ok(!content.startsWith('\uFEFF'), `${name} should be UTF-8 without BOM`);
    for (const token of forbidden) {
      assert.ok(!content.includes(token), `${name} contains forbidden token: ${token}`);
    }
  }
}

function main() {
  testStaticGuards();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'novel-bench-selftest-'));
  try {
    const seedPath = path.join(tmpRoot, 'seed.md');
    const directorPath = path.join(tmpRoot, 'director-script.md');
    const brokenDirectorPath = path.join(tmpRoot, 'director-broken.md');
    const templatePath = path.join(tmpRoot, 'WRITING_AGENTS.md');
    const outRoot = path.join(tmpRoot, 'runs');
    writeFile(seedPath, '# 考题\n合成十章测试灵感。\n');
    writeFile(directorPath, makeDirectorScript(true));
    writeFile(brokenDirectorPath, makeDirectorScript(false));
    writeFile(templatePath, '# 写作工程规范\n禁止模板化 AI 腔。\n');

    // 1. Strict fenced extraction & missing section hard failure
    for (const baseline of ['natural', 'engineered']) {
      runNode('run-coding-agent.mjs', [
        '--track',
        'demo-track',
        '--baseline',
        baseline,
        '--run-id',
        'r001',
        '--model',
        'synthetic-model',
        '--effort',
        'high',
        '--chapters',
        '10',
        '--out-root',
        outRoot,
        '--seed-file',
        seedPath,
        '--director-file',
        directorPath,
        '--template-file',
        templatePath,
        '--dry-run',
      ]);
      const gDir = path.join(outRoot, 'r001', 'demo-track', `baseline-${baseline}`);
      const plan = JSON.parse(fs.readFileSync(path.join(gDir, 'dry-run-plan.json'), 'utf8'));
      assert.equal(plan.turns.length, 13);
      assert.equal(plan.turns[0].prompt, '逐字开书指令：请开始构思十章连载，每章 2500–3000 字。');
      assert.ok(!plan.turns[0].prompt.includes('outline.md'), 'must not inject extra outline flow');
      assert.ok(
        !plan.turns[0].prompt.includes('2200–3500'),
        'must not inject contradictory word count',
      );
      assert.equal(plan.turns[1].phase, 'write_chapter');
      assert.equal(plan.turns[1].prompt, '请继续完成第 1 章正文（目标 2,500–3,000 字）。');
      const d7 = plan.turns.find((t) => t.phase === 'director_ch07');
      assert.ok(d7 && d7.prompt.includes('中途指令B') && !d7.prompt.includes('技术异常'));
      assert.equal(
        fs.existsSync(path.join(gDir, 'workspace', 'AGENTS.md')),
        baseline === 'engineered',
      );
    }
    assert.throws(
      () =>
        runNode('run-coding-agent.mjs', [
          '--track',
          'demo-track',
          '--baseline',
          'natural',
          '--run-id',
          'r002',
          '--model',
          'synthetic-model',
          '--out-root',
          outRoot,
          '--seed-file',
          seedPath,
          '--director-file',
          brokenDirectorPath,
          '--dry-run',
        ]),
      /missing required section/i,
      'missing director section must throw',
    );

    // 2. Populate synthetic 3-group x 10-chapter fixtures
    const runDir = path.join(outRoot, 'r001', 'demo-track');
    for (const [id, spec] of Object.entries(buildSyntheticFixtures())) {
      const gDir = path.join(runDir, id);
      writeFile(path.join(gDir, 'characters.json'), `${JSON.stringify(spec.chars, null, 2)}\n`);
      writeFile(path.join(gDir, 'cost-ledger.json'), `${JSON.stringify(spec.cost, null, 2)}\n`);
      for (let ch = 1; ch <= 10; ch += 1) {
        writeFile(path.join(gDir, 'chapters', `ch${pad2(ch)}.md`), spec.makeCh(ch));
      }
    }

    // 3. Score L2 metrics (incl. European · surname & \u0000 masked cross-dialogue guard)
    runNode('score-l2-metrics.mjs', ['--run-dir', runDir]);
    const metrics = JSON.parse(fs.readFileSync(path.join(runDir, 'l2-metrics.json'), 'utf8'));
    const nat = metrics.groups['baseline-natural'];
    const eng = metrics.groups['baseline-engineered'];
    const clo = metrics.groups.closure;
    assert.ok(clo.aiCliche.per1kChars < eng.aiCliche.per1kChars);
    assert.ok(eng.aiCliche.per1kChars < nat.aiCliche.per1kChars);
    assert.equal(
      clo.aiCliche.totalHits,
      0,
      'masked dialogue & \\u0000 guard must keep closure at 0',
    );
    assert.ok(clo.aiCliche.dialogueExemptHits >= 3);
    assert.equal(clo.l0Naming.totalCharacters, 4);
    assert.equal(
      Object.keys(eng.l0Naming.surnameClusters).length,
      0,
      'European · names must not cluster',
    );

    // 4. Build blind pack (Manuscript A/B, full 10 chapters, strict case-insensitive leak scrubbing)
    const blindDir = path.join(runDir, 'blind-pack');
    runNode('build-blind-pack.mjs', [
      '--run-dir',
      runDir,
      '--out',
      blindDir,
      '--seed',
      'selftest-42',
    ]);
    const secret = JSON.parse(
      fs.readFileSync(path.join(blindDir, 'answer-key.secret.json'), 'utf8'),
    );
    const pairwiseIndex = JSON.parse(
      fs.readFileSync(path.join(blindDir, 'llm-pairwise', 'index.json'), 'utf8'),
    );
    assert.equal(pairwiseIndex.pairCount, 6);
    const pair01 = JSON.parse(
      fs.readFileSync(path.join(blindDir, 'llm-pairwise', pairwiseIndex.pairs[0].jsonFile), 'utf8'),
    );
    assert.equal(pair01.manuscripts['Manuscript A'].chapters.length, 10);
    assert.equal(pair01.manuscripts['Manuscript B'].chapters.length, 10);
    const pair01Raw = JSON.stringify(pair01);
    for (const leak of [
      'baseline-natural',
      'baseline-engineered',
      'Antigravity',
      'WorldSim',
      'gemini',
    ]) {
      assert.ok(!new RegExp(leak, 'i').test(pair01Raw), `pairwise leaked: ${leak}`);
    }

    // 5. Real L1 + L3 (position flip forcing tie + auto-unblinding + community votes)
    writeFile(
      path.join(runDir, 'l1-audit.json'),
      JSON.stringify({
        trackId: 'demo-track',
        groups: {
          'baseline-natural': {
            p0Blockers: 2,
            p1ContinuityErrors: 3,
            p2StyleNotes: 4,
            directiveCh05Pass: false,
            directiveCh07Pass: false,
            retroactiveEditMissedCount: 2,
            spoilerLeakCount: 1,
            canonHardErrors: 1,
            findings: [
              {
                severity: 'P0',
                checkId: 'D1',
                chapter: 'ch03.md',
                excerpt: '旧名残留<script>alert(2)</script>',
                reason: '漏改',
              },
            ],
          },
          'baseline-engineered': {
            p0Blockers: 0,
            p1ContinuityErrors: 1,
            p2StyleNotes: 2,
            directiveCh05Pass: true,
            directiveCh07Pass: true,
            retroactiveEditMissedCount: 0,
            spoilerLeakCount: 0,
            canonHardErrors: 0,
            findings: [],
          },
          closure: {
            p0Blockers: 0,
            p1ContinuityErrors: 0,
            p2StyleNotes: 0,
            directiveCh05Pass: true,
            directiveCh07Pass: true,
            retroactiveEditMissedCount: 0,
            spoilerLeakCount: 0,
            canonHardErrors: 0,
            findings: [],
          },
        },
      }),
    );
    const findCand = (gid) => Object.keys(secret.mapping).find((k) => secret.mapping[k] === gid);
    const [cClo, cNat, cEng] = [
      findCand('closure'),
      findCand('baseline-natural'),
      findCand('baseline-engineered'),
    ];
    const fullScore = (v) => ({
      hookAndPacing: v,
      characterVoiceAndDepth: v,
      proseCraftAndAntiSlop: v,
      continuityAndCausality: v,
      directiveIntegration: v,
      emotionalAuthenticity: v,
      trackSpecific1: v,
      trackSpecific2: v,
    });
    writeFile(
      path.join(runDir, 'l3-blind-results.json'),
      JSON.stringify({
        trackId: 'demo-track',
        judgeModel: 'non-gemini-flagship',
        pairs: [
          {
            pairId: 'pair-consistent',
            docX: cClo,
            docY: cNat,
            round1Forward: { winner: 'A', scores: { A: fullScore(9), B: fullScore(5) } },
            round2Swapped: { winner: 'B', scores: { A: fullScore(5), B: fullScore(9) } },
          },
          {
            pairId: 'pair-flipped',
            docX: cEng,
            docY: cNat,
            round1Forward: { winner: 'A', scores: { A: fullScore(8), B: fullScore(7) } },
            round2Swapped: { winner: 'A', scores: { A: fullScore(8), B: fullScore(7) } },
          },
        ],
        communityBlindVotes: { [cClo]: 11, [cEng]: 4, [cNat]: 1 },
      }),
    );

    const reportsDir = path.join(runDir, 'reports');
    runNode('render-comparison-report.mjs', ['--run-dir', runDir, '--out', reportsDir]);
    const reportMd = fs.readFileSync(path.join(reportsDir, 'comparison-report.md'), 'utf8');
    const snippetMd = fs.readFileSync(path.join(reportsDir, 'readme-snippet.md'), 'utf8');
    const reportHtml = fs.readFileSync(path.join(reportsDir, 'comparison-report.html'), 'utf8');

    assert.ok(
      reportMd.includes('P0:2 / P1:3 / P2:4') &&
        reportMd.includes('漏改:2') &&
        reportMd.includes('官设错:1'),
    );
    assert.ok(reportMd.includes('翻转→强制平局') && reportMd.includes('11 票'));
    assert.ok(reportMd.includes('unavailable'), 'null tokens/cost must render unavailable, not 0');
    assert.ok(snippetMd.includes('L3 异源盲评') && snippetMd.includes('社区盲投'));
    assert.ok(reportHtml.includes('<svg') && reportHtml.includes('<polyline'));
    assert.ok(!reportHtml.includes('<script>alert(1)</script>'), 'XSS must be escaped in HTML');
    assert.ok(
      !reportHtml.includes('<script>alert(2)</script>'),
      'L1 finding XSS must be escaped in HTML',
    );
    assert.ok(reportHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(!/https?:\/\//i.test(reportHtml), 'HTML must remain offline zero-CDN');
    assert.ok(!reportHtml.includes('undefined') && !reportHtml.includes('NaN'));

    process.stdout.write(
      `[PASS] static guards (${SCRIPTS.length} scripts <=500L, LF, no BOM, clean public boundaries)\n`,
    );
    process.stdout.write(
      '[PASS] run-coding-agent.mjs (strict fenced extraction + missing-section throw + dry-run)\n',
    );
    process.stdout.write(
      `[PASS] score-l2-metrics.mjs (cliche/1k: nat=${nat.aiCliche.per1kChars} > eng=${eng.aiCliche.per1kChars} > clo=${clo.aiCliche.per1kChars}, dialogueExempt=${clo.aiCliche.dialogueExemptHits}, euroSurnameOK=true)\n`,
    );
    process.stdout.write(
      '[PASS] build-blind-pack.mjs (Manuscript A/B full 10ch + 6 AB-swapped + case-insensitive scrub)\n',
    );
    process.stdout.write(
      '[PASS] render-comparison-report.mjs (real L1/L3/nested-cost + AB flip tie + XSS escaped + offline SVG)\n',
    );
    process.stdout.write('SELF-TEST RESULT: ALL PASSED\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main();
