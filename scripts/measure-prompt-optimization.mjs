#!/usr/bin/env node
// Wave 11: Read-only baseline & optimization measurement script.
// Scans apps/desktop/agent/prompts/*.yaml with js-yaml and benchmarks
// JSON.stringify vs formatCompactPromptKv on representative synthetic payloads.

import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const AGENT_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'agent');
const PROMPTS_DIR = path.join(AGENT_DIR, 'prompts');

const requireFromAgent = createRequire(path.join(AGENT_DIR, 'package.json'));
const yaml = requireFromAgent('yaml');

const compactKvModuleUrl = pathToFileURL(
  path.join(AGENT_DIR, 'src', 'utils', 'compactPromptKv.ts'),
).href;
const { formatCompactPromptKv } = await import(compactKvModuleUrl);

const BOM_CHAR_CODE = 0xfeff;
const TOKEN_ESTIMATE_CHARS_PER_TOKEN = 3.5;

const PILOT_FILES = new Set([
  'draft-writer-agent.yaml',
  'multi-review-agent.yaml',
  'director-agent.yaml',
]);

const ARCHAEOLOGY_RE =
  /(?:\bStory\s+\d+(?:\.\d+)*|\bADR-\d+|\bR\d+\s*§\s*\d+(?:\.\d+)*|\bWave\s*\d+[A-Za-z0-9.-]*|\bCR-[A-Za-z0-9-]+|\bDW-\d+|\bdesign\s*§\s*[\d.]+|\bBMad\b|\bStep\s+\d+|§\s*\d+(?:\.\d+)*)/gi;
const NEGATION_RE =
  /(?:严禁|禁止|不得|不要|切忌|绝不|决不|勿要|\bDo not\b|\bMUST NOT\b|\bNever\b)/g;
const PLACEHOLDER_RE = /\{\{(\w+)\}\}/g;

function estimateTextTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / TOKEN_ESTIMATE_CHARS_PER_TOKEN);
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

function countMatches(text, regex) {
  if (!text) return 0;
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

function parsePromptYaml(rawContent) {
  const bomStripped = rawContent.charCodeAt(0) === BOM_CHAR_CODE ? rawContent.slice(1) : rawContent;
  const parsed = yaml.parse(bomStripped);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { system: '', user: '', parseError: 'Top-level YAML is not a mapping' };
  }
  return {
    system: typeof parsed.system === 'string' ? parsed.system : '',
    user: typeof parsed.user === 'string' ? parsed.user : '',
    parseError: null,
  };
}

function measureAllPromptYamls() {
  const files = readdirSync(PROMPTS_DIR)
    .filter((name) => name.endsWith('.yaml'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const rows = [];
  for (const file of files) {
    const filePath = path.join(PROMPTS_DIR, file);
    const rawContent = readFileSync(filePath, 'utf8');
    let system = '';
    let user = '';
    let parseError = null;
    try {
      const res = parsePromptYaml(rawContent);
      system = res.system;
      user = res.user;
      parseError = res.parseError;
    } catch (err) {
      parseError = err instanceof Error ? err.message : String(err);
    }

    const rawBytes = utf8Bytes(rawContent);
    const systemBytes = utf8Bytes(system);
    const userBytes = utf8Bytes(user);
    const effectiveBytes = systemBytes + userBytes;
    const estimatedTokens = estimateTextTokens(system) + estimateTextTokens(user);
    const combinedVisible = `${system}\n${user}`;
    const archaeologyTagCount = countMatches(combinedVisible, ARCHAEOLOGY_RE);
    const negationCount = countMatches(combinedVisible, NEGATION_RE);
    const placeholderCount = countMatches(user, PLACEHOLDER_RE);

    rows.push({
      file,
      isPilot: PILOT_FILES.has(file),
      rawBytes,
      systemBytes,
      userBytes,
      effectiveBytes,
      estimatedTokens,
      archaeologyTagCount,
      negationCount,
      placeholderCount,
      parseError,
    });
  }

  rows.sort((a, b) => b.effectiveBytes - a.effectiveBytes || (a.file < b.file ? -1 : 1));
  return rows;
}

function buildSyntheticPayloads() {
  const chapterTask = {
    chapterId: 'ch-014',
    episodeId: 'ep-014',
    title: '雨夜断桥与密信真伪',
    wordTarget: 3200,
    goal: '主角在断桥茶楼识破假密信陷阱，反将幕后线人逼入绝境',
    ending: '留钩：黑衣掌柜临死前吐出半枚青铜印信的归属',
    params: {
      pov: 'third_limited_protagonist',
      tone: 'cold_suspense',
      pacing: 'rising_climax',
      spanRole: 'close',
    },
    infoControl: {
      readerKnows: ['密信火漆被人动过手脚', '断桥暗哨已被调离'],
      protagonistKnows: ['茶楼二楼藏着三名弩手', '掌柜左手缺小指'],
      mustHide: ['真正买主是刑部侍郎', '青铜印信共有三枚'],
      hintOnly: ['掌柜袖口沾着城南药铺的苦艾味'],
    },
    forbiddenMoves: [
      '主角提前点破刑部侍郎幕后身份',
      '反派无铺垫自爆全部计划',
      '机械降神援军突然救场',
    ],
    scenes: [
      {
        id: 'sc-14-1',
        role: 'setup',
        pacingRole: '铺垫',
        locationRef: 'loc-broken-bridge-teahouse',
        lineTags: ['main', 'mystery', 'conspiracy'],
        characters: ['char-shen', 'char-shopkeeper', 'char-lin'],
        vad: { v: -0.3, a: 0.4, d: 0.1 },
      },
      {
        id: 'sc-14-2',
        role: 'climax',
        pacingRole: '高潮',
        locationRef: 'loc-broken-bridge-upper',
        lineTags: ['main', 'dark', 'reversal'],
        characters: ['char-shen', 'char-shopkeeper', 'char-assassin-a'],
        vad: { v: -0.6, a: 0.85, d: -0.2 },
      },
      {
        id: 'sc-14-3',
        role: 'hook',
        pacingRole: '收束留钩',
        locationRef: 'loc-riverbank-dock',
        lineTags: ['main', 'foreshadow'],
        characters: ['char-shen', 'char-lin'],
        vad: { v: -0.2, a: 0.5, d: 0.3 },
      },
    ],
    writingMemory: {
      recentChapters: [
        { id: 'ch-012', status: 'accepted', summary: '沈砚在典当行截获残页，锁定断桥接头时间' },
        { id: 'ch-013', status: 'accepted', summary: '林墨试探城防营校尉未果，发现城南药铺异动' },
      ],
      openPromises: [
        { id: 'pr-03', urgency: 'high', label: '断桥密信接头人身份' },
        { id: 'pr-07', urgency: 'medium', label: '沈砚旧伤复发隐患' },
      ],
    },
  };

  const multiReviewVars = {
    storyPlan: {
      episodeId: 'ep-014',
      phaseId: 'phase-2',
      phaseGoal: '揭开漕运黑账第一层护网',
      unitId: 'unit-04',
      beatRole: 'climax_turn',
    },
    worldStateContext: {
      asOfEpisodeId: 'ep-013',
      subjects: [
        {
          id: 'char-shen',
          hp: 72,
          location: 'loc-city-south',
          status: 'injured_left_arm',
          trustLin: 0.7,
        },
        { id: 'char-lin', hp: 95, location: 'loc-city-south', status: 'alert', disguised: false },
        {
          id: 'char-shopkeeper',
          hp: 100,
          location: 'loc-broken-bridge-teahouse',
          status: 'lurking',
          faction: 'fac-shadow',
        },
      ],
      activeGuardrails: ['no-teleport', 'injury-persists-3-chapters', 'silver-shortage'],
    },
    promiseLedger: [
      {
        id: 'pr-03',
        status: 'pending',
        plantedAt: 'ep-008',
        expectedBy: 'ep-014',
        owner: 'char-shen',
        kind: 'mystery',
      },
      {
        id: 'pr-05',
        status: 'pending',
        plantedAt: 'ep-010',
        expectedBy: 'ep-016',
        owner: 'char-lin',
        kind: 'betrayal',
      },
      {
        id: 'pr-07',
        status: 'active',
        plantedAt: 'ep-011',
        expectedBy: 'ep-015',
        owner: 'char-shen',
        kind: 'cost',
      },
    ],
    cognitionContext: {
      entries: [
        {
          factId: 'fact-seal-owner',
          reader: 'hidden',
          protagonist: 'hidden',
          antagonist: 'known',
          mode: 'sustain_unknown',
        },
        {
          factId: 'fact-wax-tampered',
          reader: 'known',
          protagonist: 'known',
          antagonist: 'hidden',
          mode: 'protagonist_advantage',
        },
        {
          factId: 'fact-crossbow-trap',
          reader: 'known',
          protagonist: 'known',
          antagonist: 'known',
          mode: 'reveal_first',
        },
      ],
    },
    lintReport: {
      truncated: false,
      total: 4,
      groups: [
        {
          ruleId: 'hollow-summary-paragraph',
          count: 2,
          severity: 'warn',
          locations: ['p12', 'p28'],
        },
        { ruleId: 'over-explaining-reader', count: 1, severity: 'warn', locations: ['p19'] },
        { ruleId: 'monotone-rhythm', count: 1, severity: 'info', locations: ['p04-p07'] },
      ],
    },
    decidedDecisions: [
      { id: 'dec-09', scope: 'arc-2', summary: '林墨在第二卷结束前不背叛沈砚' },
      { id: 'dec-11', scope: 'global', summary: '主角左臂旧伤未愈前不可单手开重弓' },
    ],
  };

  const directorVars = {
    episodeId: 'ep-014',
    autoApplyFlag: true,
    chapterScenes: [
      {
        id: 'sc-14-1',
        title: '雨夜登楼',
        pacingRole: '铺垫',
        emotion: { v: -0.3, a: 0.4, d: 0.1 },
      },
      {
        id: 'sc-14-2',
        title: '真假密信',
        pacingRole: '高潮',
        emotion: { v: -0.6, a: 0.85, d: -0.2 },
      },
      {
        id: 'sc-14-3',
        title: '断桥残印',
        pacingRole: '钩子',
        emotion: { v: -0.2, a: 0.5, d: 0.3 },
      },
    ],
    existingInfoRelease: [
      {
        entryId: 'ir-101',
        fact: '密信火漆被重熔',
        mode: 'protagonist_advantage',
        revealScene: 'sc-14-1',
      },
      {
        entryId: 'ir-102',
        fact: '刑部侍郎是幕后买主',
        mode: 'sustain_unknown',
        revealScene: 'ep-020',
      },
      {
        entryId: 'ir-103',
        fact: '茶楼暗格藏有账簿抄本',
        mode: 'subjective_mislead',
        revealScene: 'sc-14-2',
      },
    ],
    existingEmotionCurve: [
      { sceneId: 'sc-13-1', v: -0.1, a: 0.3, d: 0.2 },
      { sceneId: 'sc-13-2', v: -0.4, a: 0.6, d: 0.0 },
      { sceneId: 'sc-13-3', v: 0.1, a: 0.4, d: 0.3 },
    ],
    climaxDirectiveContext: {
      reservoirState: 'charged',
      flags: ['under_released_payoff'],
      recommendedMove: '精选 1-2 项信息反转与代价落点，保留青铜印信悬念',
      freeformOverride: false,
      priorForeshadowRefs: ['pr-03', 'pr-07'],
    },
    auditFindings: [
      { severity: 'warn', dimension: 'pacing', note: '前两章铺垫偏长，本章需兑现阶段性反击' },
    ],
  };

  const episodeBatchReviewVars = {
    rangeSummary: {
      fromEpisode: 'ep-011',
      toEpisode: 'ep-015',
      totalEpisodes: 5,
      unitId: 'unit-04',
    },
    reviewedEpisodes: [
      {
        id: 'ep-011',
        index: 11,
        title: '城南异动',
        phase_ref: 'phase-2',
        core_event: '沈砚旧伤复发仍夜探药铺',
        tags: ['setup', 'cost'],
      },
      {
        id: 'ep-012',
        index: 12,
        title: '当铺残页',
        phase_ref: 'phase-2',
        core_event: '截获半张漕运密信残页',
        tags: ['clue', 'progress'],
      },
      {
        id: 'ep-013',
        index: 13,
        title: '校尉试探',
        phase_ref: 'phase-2',
        core_event: '林墨试探军营口风受阻',
        tags: ['friction', 'tension'],
      },
      {
        id: 'ep-014',
        index: 14,
        title: '雨夜断桥',
        phase_ref: 'phase-2',
        core_event: '反杀假线人夺得半枚青铜印信',
        tags: ['climax', 'reversal'],
      },
      {
        id: 'ep-015',
        index: 15,
        title: '余波暗涌',
        phase_ref: 'phase-2',
        core_event: '刑部暗桩察觉茶楼失手启动清洗',
        tags: ['fallout', 'hook'],
      },
    ],
    worldGuardrailsAndRules: {
      axioms: ['无超自然法术', '官场权谋受明律与派系制约', '伤势与银两消耗须持续追踪'],
      taboos: ['主角无铺垫降智', '配角工具人化'],
    },
    pacingAndEmotionCurves: [
      { ep: 'ep-011', tension: 0.45, payoff: 0.15, role: 'dip' },
      { ep: 'ep-012', tension: 0.6, payoff: 0.35, role: 'rise' },
      { ep: 'ep-013', tension: 0.72, payoff: 0.2, role: 'press' },
      { ep: 'ep-014', tension: 0.92, payoff: 0.85, role: 'climax' },
      { ep: 'ep-015', tension: 0.65, payoff: 0.3, role: 'aftermath' },
    ],
  };

  return [
    { name: 'chapterTask (draft-writer)', payload: chapterTask, usePrettyBaseline: false },
    { name: 'multiReviewVars (reader-audit)', payload: multiReviewVars, usePrettyBaseline: false },
    { name: 'directorVars (director)', payload: directorVars, usePrettyBaseline: false },
    {
      name: 'episodeBatchReviewVars (batch-reviewer)',
      payload: episodeBatchReviewVars,
      usePrettyBaseline: true,
    },
  ];
}

function measureSyntheticPayloads() {
  const cases = buildSyntheticPayloads();
  return cases.map(({ name, payload, usePrettyBaseline }) => {
    const jsonCompact = JSON.stringify(payload);
    const jsonPretty = JSON.stringify(payload, null, 2);
    const kv = formatCompactPromptKv(payload);
    const kvRepeat = formatCompactPromptKv(payload);
    const kvSorted = formatCompactPromptKv(payload, { sortKeys: true });

    const jsonCompactBytes = utf8Bytes(jsonCompact);
    const jsonPrettyBytes = utf8Bytes(jsonPretty);
    const kvBytes = utf8Bytes(kv);

    const jsonCompactTokens = estimateTextTokens(jsonCompact);
    const jsonPrettyTokens = estimateTextTokens(jsonPretty);
    const kvTokens = estimateTextTokens(kv);

    const byteDropVsCompactPct = ((jsonCompactBytes - kvBytes) / jsonCompactBytes) * 100;
    const tokenDropVsCompactPct = ((jsonCompactTokens - kvTokens) / jsonCompactTokens) * 100;
    const byteDropVsPrettyPct = ((jsonPrettyBytes - kvBytes) / jsonPrettyBytes) * 100;
    const tokenDropVsPrettyPct = ((jsonPrettyTokens - kvTokens) / jsonPrettyTokens) * 100;

    return {
      name,
      usePrettyBaseline,
      deterministic:
        kv === kvRepeat && kvSorted === formatCompactPromptKv(payload, { sortKeys: true }),
      jsonCompactBytes,
      jsonPrettyBytes,
      kvBytes,
      jsonCompactTokens,
      jsonPrettyTokens,
      kvTokens,
      byteDropVsCompactPct,
      tokenDropVsCompactPct,
      byteDropVsPrettyPct,
      tokenDropVsPrettyPct,
    };
  });
}

function fmtInt(n) {
  return n.toLocaleString('en-US');
}

function fmtPct(n) {
  return `${n >= 0 ? '-' : '+'}${Math.abs(n).toFixed(1)}%`;
}

function sumRows(rows) {
  return rows.reduce(
    (acc, r) => ({
      rawBytes: acc.rawBytes + r.rawBytes,
      systemBytes: acc.systemBytes + r.systemBytes,
      userBytes: acc.userBytes + r.userBytes,
      effectiveBytes: acc.effectiveBytes + r.effectiveBytes,
      estimatedTokens: acc.estimatedTokens + r.estimatedTokens,
      archaeologyTagCount: acc.archaeologyTagCount + r.archaeologyTagCount,
      negationCount: acc.negationCount + r.negationCount,
      placeholderCount: acc.placeholderCount + r.placeholderCount,
      parseErrors: acc.parseErrors + (r.parseError ? 1 : 0),
    }),
    {
      rawBytes: 0,
      systemBytes: 0,
      userBytes: 0,
      effectiveBytes: 0,
      estimatedTokens: 0,
      archaeologyTagCount: 0,
      negationCount: 0,
      placeholderCount: 0,
      parseErrors: 0,
    },
  );
}

function renderMarkdownReport(yamlRows, payloadRows) {
  const lines = [];
  const total = sumRows(yamlRows);
  const pilotRows = yamlRows.filter((r) => r.isPilot);
  const pilotTotal = sumRows(pilotRows);

  lines.push('# Wave 11 Prompt Optimization Measurement Report');
  lines.push('');
  lines.push(`## 1. Agent YAML Prompts Baseline (${yamlRows.length} files)`);
  lines.push('');
  lines.push(
    '| # | File | Raw B | System B | User B | Effective B | Est. Tokens | Archaeology | Negations | Placeholders | Status |',
  );
  lines.push('| :-: | :--- | --: | --: | --: | --: | --: | --: | --: | --: | :-: |');

  yamlRows.forEach((r, idx) => {
    const label = r.isPilot ? `\`${r.file}\` **[Pilot]**` : `\`${r.file}\``;
    const status = r.parseError ? `ERR: ${r.parseError}` : 'OK';
    lines.push(
      `| ${idx + 1} | ${label} | ${fmtInt(r.rawBytes)} | ${fmtInt(r.systemBytes)} | ${fmtInt(r.userBytes)} | ${fmtInt(r.effectiveBytes)} | ${fmtInt(r.estimatedTokens)} | ${r.archaeologyTagCount} | ${r.negationCount} | ${r.placeholderCount} | ${status} |`,
    );
  });

  lines.push(
    `| — | **Pilot Subtotal (${pilotRows.length} files)** | **${fmtInt(pilotTotal.rawBytes)}** | **${fmtInt(pilotTotal.systemBytes)}** | **${fmtInt(pilotTotal.userBytes)}** | **${fmtInt(pilotTotal.effectiveBytes)}** | **${fmtInt(pilotTotal.estimatedTokens)}** | **${pilotTotal.archaeologyTagCount}** | **${pilotTotal.negationCount}** | **${pilotTotal.placeholderCount}** | **${pilotTotal.parseErrors === 0 ? 'OK' : `${pilotTotal.parseErrors} ERR`}** |`,
  );
  lines.push(
    `| — | **Grand Total (${yamlRows.length} files)** | **${fmtInt(total.rawBytes)}** | **${fmtInt(total.systemBytes)}** | **${fmtInt(total.userBytes)}** | **${fmtInt(total.effectiveBytes)}** | **${fmtInt(total.estimatedTokens)}** | **${total.archaeologyTagCount}** | **${total.negationCount}** | **${total.placeholderCount}** | **${total.parseErrors === 0 ? 'OK' : `${total.parseErrors} ERR`}** |`,
  );

  lines.push('');
  lines.push(
    '## 2. Dynamic Context Serialization Benchmark (`JSON.stringify` vs `formatCompactPromptKv`)',
  );
  lines.push('');
  lines.push(
    '| Synthetic Payload | JSON Compact B | KV B | Byte Delta (vs Compact) | JSON Compact Tok | KV Tok | Token Delta (vs Compact) | vs Pretty (`null,2`) B | Deterministic |',
  );
  lines.push('| :--- | --: | --: | :-: | --: | --: | :-: | :-: | :-: |');

  let sumJsonB = 0;
  let sumPrettyB = 0;
  let sumKvB = 0;
  let sumJsonTok = 0;
  let sumKvTok = 0;
  let allDet = true;

  for (const p of payloadRows) {
    sumJsonB += p.jsonCompactBytes;
    sumPrettyB += p.jsonPrettyBytes;
    sumKvB += p.kvBytes;
    sumJsonTok += p.jsonCompactTokens;
    sumKvTok += p.kvTokens;
    allDet = allDet && p.deterministic;
    const prettyCol = `${fmtInt(p.jsonPrettyBytes)} (${fmtPct(p.byteDropVsPrettyPct)})`;
    lines.push(
      `| ${p.name} | ${fmtInt(p.jsonCompactBytes)} | ${fmtInt(p.kvBytes)} | **${fmtPct(p.byteDropVsCompactPct)}** | ${fmtInt(p.jsonCompactTokens)} | ${fmtInt(p.kvTokens)} | **${fmtPct(p.tokenDropVsCompactPct)}** | ${prettyCol} | ${p.deterministic ? 'PASS' : 'FAIL'} |`,
    );
  }

  const totalByteDropPct = ((sumJsonB - sumKvB) / sumJsonB) * 100;
  const totalTokDropPct = ((sumJsonTok - sumKvTok) / sumJsonTok) * 100;
  const totalPrettyDropPct = ((sumPrettyB - sumKvB) / sumPrettyB) * 100;
  lines.push(
    `| **Aggregate (${payloadRows.length} payloads)** | **${fmtInt(sumJsonB)}** | **${fmtInt(sumKvB)}** | **${fmtPct(totalByteDropPct)}** | **${fmtInt(sumJsonTok)}** | **${fmtInt(sumKvTok)}** | **${fmtPct(totalTokDropPct)}** | **${fmtInt(sumPrettyB)} (${fmtPct(totalPrettyDropPct)})** | **${allDet ? 'PASS' : 'FAIL'}** |`,
  );

  return lines.join('\n');
}

const yamlRows = measureAllPromptYamls();
const payloadRows = measureSyntheticPayloads();

if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ yamlRows, payloadRows }, null, 2));
} else {
  console.log(renderMarkdownReport(yamlRows, payloadRows));
}

if (yamlRows.some((r) => r.parseError) || payloadRows.some((p) => !p.deterministic)) {
  process.exitCode = 1;
}
