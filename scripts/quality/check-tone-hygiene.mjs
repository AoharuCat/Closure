#!/usr/bin/env node
/**
 * Closure 0.5.0+ — Tone & Plain-Language Hygiene Guard (`scripts/quality/check-tone-hygiene.mjs`)
 *
 * Three-tier low-noise guardrail against internal jargon bleed, self-contradicting AI-cliche
 * examples, and slogan inflation:
 *   Tier 1 (zero-tolerance hard block): leaked engineering/theater jargon in user-facing surfaces
 *     (plus `落盘` inside `zh-CN/*.yaml`).
 *   Tier 2 (zero-tolerance example hygiene): AI-cliche names and stale phrases inside positive
 *     examples across presets, UI specimen keys, Skill references, and Craft KB guides.
 *   Tier 3 (ratchet, only down): slogan counts (`铁律`/`死穴`/`焊死`/`拍板`/`抓手`/`拉满`) compared
 *     against `scripts/quality/tone-hygiene-baseline.json`.
 *
 * Flags:
 *   --update-baseline  Write current Tier 3 counts to `tone-hygiene-baseline.json`.
 *   --json             Print structured JSON report.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '../..');
const BASELINE_PATH = path.resolve(path.dirname(__filename), 'tone-hygiene-baseline.json');

const BASELINE_SCHEMA = 'closure.tone-hygiene-baseline.v1';

const TIER1_COMMON_TERMS = [
  '总闸门',
  '写前总阀门',
  '就绪阀门',
  '双层净水',
  '人审闸门',
  '防复学墓碑',
  '活体缺口树',
  '尸检四问',
  '全员向日葵',
  '心智宪法',
  '承重排线',
  '发射台',
];
const TIER1_UI_ONLY_TERMS = ['落盘'];

const TIER2_TERMS = [
  '沈砚',
  '陆沉',
  '林默',
  '陈砚',
  '顾沉',
  '林辰',
  '苏婉',
  '叶玄',
  '半盏冷茶',
  '失温临界',
  '雾银刻度',
];

const TIER3_TERMS = ['铁律', '死穴', '焊死', '拍板', '抓手', '拉满'];

const CRAFT_KB_CATEGORIES = [
  'character',
  'jinshouzhi',
  'kaogu',
  'liliang',
  'pacing',
  'pattern',
  'payoff',
  'playbook',
  'scene',
];

const ALLOWLISTED_BASENAMES = new Set([
  'personaOutputSanitizer.ts',
  'anti-cliche-and-audit-checklist.md',
]);

const ANTI_EXAMPLE_KEY_RE = /(?:antiPattern|blacklist|banned|wordbank)/i;
const SPECIMEN_KEY_RE = /^\s*(?:specThickness_|specDiag_)/;
const ANTI_EXAMPLE_LINE_RE = /(?:❌|黑名单|反例|严禁|禁止|避雷|禁用)/;
const TEST_PATH_RE = /(?:^|\/)(?:test|tests)\/|\.test\.[cm]?[jt]sx?$/i;

const toPosix = (p) => p.replace(/\\/g, '/');

function isAllowlisted(relPath) {
  const posix = toPosix(relPath);
  if (TEST_PATH_RE.test(posix)) return true;
  return ALLOWLISTED_BASENAMES.has(path.posix.basename(posix));
}

function listFiles(absPath, { ext = null, recursive = true, skipDirs = new Set() } = {}) {
  if (!fs.existsSync(absPath)) return [];
  const st = fs.statSync(absPath);
  if (st.isFile()) return [absPath];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (recursive && !skipDirs.has(ent.name)) walk(full);
      } else if (ent.isFile() && (!ext || ext.some((e) => ent.name.endsWith(e)))) {
        out.push(full);
      }
    }
  };
  walk(absPath);
  return out.sort();
}

function listMatchingFiles(relDir, predicate) {
  const absDir = path.join(ROOT, relDir);
  if (!fs.existsSync(absDir)) return [];
  return fs
    .readdirSync(absDir, { withFileTypes: true })
    .filter((ent) => ent.isFile() && predicate(ent.name))
    .map((ent) => path.join(absDir, ent.name))
    .sort();
}

function yamlActiveLines(text) {
  const lines = text.split(/\r?\n/);
  const result = [];
  const stack = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.search(/\S/);
    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
    const keyMatch = raw.match(/^\s*["']?([A-Za-z0-9_.-]+)["']?\s*:/);
    if (keyMatch) {
      stack.push({ indent, key: keyMatch[1] });
    }
    const keyPath = stack.map((item) => item.key).join('.');
    result.push({ lineNo: i + 1, text: raw, keyPath });
  }
  return result;
}

function scanTier1() {
  const violations = [];
  const scanFile = (absPath, isUiYaml) => {
    const rel = toPosix(path.relative(ROOT, absPath));
    if (isAllowlisted(rel)) return;
    const text = fs.readFileSync(absPath, 'utf8');
    const terms = isUiYaml ? [...TIER1_COMMON_TERMS, ...TIER1_UI_ONLY_TERMS] : TIER1_COMMON_TERMS;
    const entries = isUiYaml
      ? yamlActiveLines(text)
      : text.split(/\r?\n/).map((line, idx) => ({ lineNo: idx + 1, text: line, keyPath: '' }));
    for (const entry of entries) {
      if (isUiYaml && ANTI_EXAMPLE_KEY_RE.test(entry.keyPath)) continue;
      for (const term of terms) {
        if (entry.text.includes(term)) {
          violations.push({
            tier: 1,
            file: rel,
            line: entry.lineNo,
            term,
            snippet: entry.text.trim().slice(0, 120),
          });
        }
      }
    }
  };

  for (const f of listFiles(path.join(ROOT, 'apps/desktop/client/ui/src/shared/i18n/zh-CN'), {
    ext: ['.yaml'],
    recursive: false,
  })) {
    scanFile(f, true);
  }
  for (const single of [
    'apps/desktop/client/shell/resources/showcase-project/.closure/showcase-replay.json',
    'apps/desktop/client/ui/src/features/tour/ShowcaseReplayPanel.tsx',
  ]) {
    const abs = path.join(ROOT, single);
    if (fs.existsSync(abs)) scanFile(abs, false);
  }
  for (const f of listMatchingFiles(
    'packages/shared-contracts/src/contracts',
    (name) => name.startsWith('pre-write-valve') && name.endsWith('.ts'),
  )) {
    scanFile(f, false);
  }
  for (const f of listFiles(path.join(ROOT, 'apps/desktop/agent/src/tool/writeChapter'), {
    ext: ['.ts', '.tsx'],
  })) {
    scanFile(f, false);
  }

  return violations;
}

function scanTier2() {
  const violations = [];
  const checkLine = (rel, lineNo, text) => {
    if (ANTI_EXAMPLE_LINE_RE.test(text)) return;
    for (const term of TIER2_TERMS) {
      if (text.includes(term)) {
        violations.push({
          tier: 2,
          file: rel,
          line: lineNo,
          term,
          snippet: text.trim().slice(0, 120),
        });
      }
    }
  };

  const scanPlainFile = (absPath) => {
    const rel = toPosix(path.relative(ROOT, absPath));
    if (isAllowlisted(rel)) return;
    const lines = fs.readFileSync(absPath, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      checkLine(rel, i + 1, lines[i]);
    }
  };

  const presetFile = path.join(
    ROOT,
    'packages/shared-contracts/src/contracts/writing-rules-presets.ts',
  );
  if (fs.existsSync(presetFile)) scanPlainFile(presetFile);

  const writingYaml = path.join(ROOT, 'apps/desktop/client/ui/src/shared/i18n/zh-CN/writing.yaml');
  if (fs.existsSync(writingYaml)) {
    const rel = toPosix(path.relative(ROOT, writingYaml));
    const lines = fs.readFileSync(writingYaml, 'utf8').split(/\r?\n/);
    let inSpecimen = false;
    let specimenIndent = -1;
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = raw.search(/\S/);
      if (inSpecimen && indent <= specimenIndent && !SPECIMEN_KEY_RE.test(raw)) {
        inSpecimen = false;
        specimenIndent = -1;
      }
      if (SPECIMEN_KEY_RE.test(raw)) {
        inSpecimen = true;
        specimenIndent = indent;
        checkLine(rel, i + 1, raw);
      } else if (inSpecimen) {
        checkLine(rel, i + 1, raw);
      }
    }
  }

  const skillsDir = path.join(ROOT, 'apps/desktop/client/shell/resources/skills');
  if (fs.existsSync(skillsDir)) {
    for (const ent of fs.readdirSync(skillsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const refsDir = path.join(skillsDir, ent.name, 'references');
      for (const f of listFiles(refsDir, { ext: ['.md'] })) {
        scanPlainFile(f);
      }
    }
  }

  for (const cat of CRAFT_KB_CATEGORIES) {
    for (const f of listFiles(
      path.join(ROOT, 'apps/desktop/client/shell/resources/craft-kb', cat),
      { ext: ['.md'], recursive: false },
    )) {
      scanPlainFile(f);
    }
  }

  return violations;
}

function measureTier3() {
  const groups = {
    skills: listFiles(path.join(ROOT, 'apps/desktop/client/shell/resources/skills'), {
      ext: ['.md'],
    }),
    prompts: listFiles(path.join(ROOT, 'apps/desktop/agent/prompts'), {
      ext: ['.yaml'],
      recursive: false,
    }),
    zhCN: listFiles(path.join(ROOT, 'apps/desktop/client/ui/src/shared/i18n/zh-CN'), {
      ext: ['.yaml'],
      recursive: false,
    }),
    craftKb: CRAFT_KB_CATEGORIES.flatMap((cat) =>
      listFiles(path.join(ROOT, 'apps/desktop/client/shell/resources/craft-kb', cat), {
        ext: ['.md'],
        recursive: false,
      }),
    ),
  };

  const termRe = new RegExp(TIER3_TERMS.join('|'), 'g');
  const terms = Object.fromEntries(TIER3_TERMS.map((t) => [t, 0]));
  const byGroup = {};
  let total = 0;

  for (const [groupName, files] of Object.entries(groups)) {
    let groupTotal = 0;
    for (const absPath of files) {
      const rel = toPosix(path.relative(ROOT, absPath));
      if (isAllowlisted(rel)) continue;
      const text = fs.readFileSync(absPath, 'utf8');
      const matches = text.match(termRe);
      if (!matches) continue;
      for (const word of matches) {
        terms[word] += 1;
        groupTotal += 1;
        total += 1;
      }
    }
    byGroup[groupName] = groupTotal;
  }

  return { total, terms, byGroup };
}

function run() {
  const startedAt = Date.now();
  const updateBaseline = process.argv.includes('--update-baseline');
  const asJson = process.argv.includes('--json');

  const tier1 = scanTier1();
  const tier2 = scanTier2();
  const tier3 = measureTier3();

  if (updateBaseline) {
    const nextBaseline = {
      schema: BASELINE_SCHEMA,
      total: tier3.total,
      terms: tier3.terms,
      byGroup: tier3.byGroup,
    };
    fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(nextBaseline, null, 2)}\n`, 'utf8');
    console.log(
      `[tone-hygiene] updated baseline -> ${toPosix(path.relative(ROOT, BASELINE_PATH))} (total=${tier3.total}).`,
    );
  }

  const ratchetIssues = [];
  let baseline = null;
  if (!fs.existsSync(BASELINE_PATH)) {
    ratchetIssues.push(
      `Missing baseline file: ${toPosix(path.relative(ROOT, BASELINE_PATH))} (run with --update-baseline)`,
    );
  } else {
    baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    if (tier3.total > baseline.total) {
      ratchetIssues.push(`Tier 3 total slogan count increased: ${tier3.total} > ${baseline.total}`);
    }
    for (const term of TIER3_TERMS) {
      const maxAllowed = baseline.terms?.[term] ?? 0;
      if (tier3.terms[term] > maxAllowed) {
        ratchetIssues.push(`Tier 3 "${term}" increased: ${tier3.terms[term]} > ${maxAllowed}`);
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  const passed = tier1.length === 0 && tier2.length === 0 && ratchetIssues.length === 0;
  const report = {
    passed,
    elapsedMs,
    tier1Violations: tier1,
    tier2Violations: tier2,
    tier3,
    baseline: baseline ? { total: baseline.total, terms: baseline.terms } : null,
    ratchetIssues,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else if (passed) {
    const termSummary = TIER3_TERMS.map((t) => `${t}=${tier3.terms[t]}`).join(' ');
    console.log(
      `[tone-hygiene] PASS (${elapsedMs}ms): tier1=0, tier2=0, tier3=${tier3.total}/${baseline?.total ?? tier3.total} (${termSummary}).`,
    );
  } else {
    console.error(`[tone-hygiene] FAIL (${elapsedMs}ms):`);
    for (const v of tier1) {
      console.error(`  - [tier1] ${v.file}:${v.line} "${v.term}" :: ${v.snippet}`);
    }
    for (const v of tier2) {
      console.error(`  - [tier2] ${v.file}:${v.line} "${v.term}" :: ${v.snippet}`);
    }
    for (const issue of ratchetIssues) {
      console.error(`  - [tier3] ${issue}`);
    }
  }

  process.exitCode = passed ? 0 : 1;
}

run();
