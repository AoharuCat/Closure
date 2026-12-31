#!/usr/bin/env node
/**
 * Independent comparison report renderer (zero Closure runtime imports).
 * Consumes l2-metrics.json plus protocol-aligned l1-audit.json,
 * l3-blind-results.json (AB swap consistency + weight recompute + unblinding),
 * and nested cost-ledger.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_L3_WEIGHTS,
  readCharacters,
  readJsonOptional,
  sortGroupIds,
} from './lib-common.mjs';
import { renderComparisonHtml } from './lib-report-html.mjs';

const GROUP_LABELS = {
  'baseline-natural': '自然基线（Natural）',
  'baseline-engineered': '强工程化基线（Engineered）',
  closure: 'Closure 工作台',
};

function parseArgs(argv) {
  const opts = { runDir: null, out: null, title: '长篇小说 10 章独立基准评测对比报告' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-dir') opts.runDir = path.resolve(argv[++i] ?? '');
    else if (arg === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (arg === '--title') opts.title = argv[++i] ?? opts.title;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const fmtNum = (val, digits = 2) =>
  typeof val === 'number' && Number.isFinite(val) ? val.toFixed(digits) : '—';
const fmtPct = (val, digits = 2) =>
  typeof val === 'number' && Number.isFinite(val) ? `${(val * 100).toFixed(digits)}%` : '—';
const groupLabel = (id) => GROUP_LABELS[id] || id;

function loadExtras(runDir, groupIds) {
  const costs = {};
  const characters = {};
  for (const id of groupIds) {
    costs[id] = readJsonOptional(path.join(runDir, id, 'cost-ledger.json'));
    characters[id] = readCharacters(path.join(runDir, id));
  }
  const secretKey =
    readJsonOptional(path.join(runDir, 'blind-pack', 'answer-key.secret.json')) ||
    readJsonOptional(path.join(runDir, 'blind-pack', 'manifest.json'));
  return {
    l1: readJsonOptional(path.join(runDir, 'l1-audit.json')),
    l3: readJsonOptional(path.join(runDir, 'l3-blind-results.json')),
    secretKey,
    costs,
    characters,
  };
}

function summarizeL1(l1, groupIds) {
  const out = {};
  for (const id of groupIds) {
    const e = l1?.groups?.[id] ?? l1?.[id] ?? null;
    if (!e) {
      out[id] = { available: false, badge: '待填实测人工复核', findings: [] };
      continue;
    }
    const parts = [];
    if (typeof e.p0Blockers === 'number') parts.push(`P0:${e.p0Blockers}`);
    if (typeof e.p1ContinuityErrors === 'number') parts.push(`P1:${e.p1ContinuityErrors}`);
    if (typeof e.p2StyleNotes === 'number') parts.push(`P2:${e.p2StyleNotes}`);
    if (typeof e.directiveCh05Pass === 'boolean')
      parts.push(`Ch5:${e.directiveCh05Pass ? '过' : '未过'}`);
    if (typeof e.directiveCh07Pass === 'boolean')
      parts.push(`Ch7:${e.directiveCh07Pass ? '过' : '未过'}`);
    if (typeof e.retroactiveEditMissedCount === 'number')
      parts.push(`漏改:${e.retroactiveEditMissedCount}`);
    if (typeof e.spoilerLeakCount === 'number') parts.push(`剧透:${e.spoilerLeakCount}`);
    if (typeof e.canonHardErrors === 'number') parts.push(`官设错:${e.canonHardErrors}`);
    if (parts.length === 0 && typeof e.passed === 'number' && typeof e.total === 'number') {
      parts.push(`${e.passed}/${e.total}`);
      if (typeof e.contradictions === 'number') parts.push(`冲突:${e.contradictions}`);
    }
    out[id] = {
      available: true,
      raw: e,
      badge: parts.length > 0 ? parts.join(' / ') : '已记录',
      findings: Array.isArray(e.findings) ? e.findings : [],
    };
  }
  return out;
}

function computeWeighted(scoreObj, weights) {
  if (!scoreObj || typeof scoreObj !== 'object') return null;
  let sum = 0;
  let weightSum = 0;
  for (const [k, w] of Object.entries(weights)) {
    if (scoreObj[k] === null || scoreObj[k] === undefined || scoreObj[k] === '') continue;
    const val = Number(scoreObj[k]);
    if (Number.isFinite(val) && Number.isFinite(w)) {
      sum += val * w;
      weightSum += w;
    }
  }
  return weightSum > 0 ? sum / weightSum : null;
}

function winnerFromRound(roundObj, slotA, slotB, weights) {
  if (!roundObj || typeof roundObj !== 'object')
    return { winnerDoc: null, scoreA: null, scoreB: null };
  const scoreA = computeWeighted(roundObj.scores?.A, weights);
  const scoreB = computeWeighted(roundObj.scores?.B, weights);
  if (roundObj.winner === 'A') return { winnerDoc: slotA, scoreA, scoreB };
  if (roundObj.winner === 'B') return { winnerDoc: slotB, scoreA, scoreB };
  return { winnerDoc: 'tie', scoreA, scoreB };
}

function buildUnblindFn(secretKey, groupIds) {
  const known = new Set(groupIds);
  const map = secretKey?.mapping && typeof secretKey.mapping === 'object' ? secretKey.mapping : {};
  return (docId) => {
    if (!docId || docId === 'tie') return null;
    if (known.has(docId)) return docId;
    if (map[docId]) return map[docId];
    return docId;
  };
}

function summarizeL3(l3, secretKey, groupIds) {
  const unblind = buildUnblindFn(secretKey, groupIds);
  const weights = l3?.weights && typeof l3.weights === 'object' ? l3.weights : DEFAULT_L3_WEIGHTS;
  const pairs = [];
  const stats = {};
  const ensure = (id) => {
    if (!stats[id]) stats[id] = { wins: 0, ties: 0, losses: 0, scoreSum: 0, scoreCount: 0 };
    return stats[id];
  };

  if (Array.isArray(l3?.pairs) && l3.pairs.length > 0) {
    for (const p of l3.pairs) {
      const docXGroup = unblind(p.docX);
      const docYGroup = unblind(p.docY);
      const r1 = winnerFromRound(p.round1Forward, p.docX, p.docY, weights);
      const r2 = winnerFromRound(p.round2Swapped, p.docY, p.docX, weights);
      const hasBoth = Boolean(p.round1Forward && p.round2Swapped);
      const positionConsistency = hasBoth
        ? r1.winnerDoc === r2.winnerDoc && r1.winnerDoc !== null
        : Boolean(p.positionConsistency);
      const resolvedDoc = hasBoth
        ? positionConsistency
          ? r1.winnerDoc
          : 'tie'
        : p.positionConsistency
          ? (p.resolvedWinnerDoc ?? 'tie')
          : 'tie';
      const winnerGroup = resolvedDoc && resolvedDoc !== 'tie' ? unblind(resolvedDoc) : null;
      const scoresX = [r1.scoreA, r2.scoreB].filter((v) => typeof v === 'number');
      const scoresY = [r1.scoreB, r2.scoreA].filter((v) => typeof v === 'number');
      const weightedX = scoresX.length ? scoresX.reduce((a, b) => a + b, 0) / scoresX.length : null;
      const weightedY = scoresY.length ? scoresY.reduce((a, b) => a + b, 0) / scoresY.length : null;

      pairs.push({
        pairId: p.pairId || 'pair',
        docXGroup,
        docYGroup,
        positionConsistency,
        winnerGroup,
        weightedX,
        weightedY,
      });

      if (docXGroup && docYGroup) {
        const sx = ensure(docXGroup);
        const sy = ensure(docYGroup);
        if (weightedX !== null) {
          sx.scoreSum += weightedX;
          sx.scoreCount += 1;
        }
        if (weightedY !== null) {
          sy.scoreSum += weightedY;
          sy.scoreCount += 1;
        }
        if (winnerGroup === docXGroup) {
          sx.wins += 1;
          sy.losses += 1;
        } else if (winnerGroup === docYGroup) {
          sy.wins += 1;
          sx.losses += 1;
        } else {
          sx.ties += 1;
          sy.ties += 1;
        }
      }
    }
  }

  const groups = {};
  for (const id of groupIds) {
    if (stats[id]) {
      const s = stats[id];
      const total = s.wins + s.ties + s.losses;
      groups[id] = {
        wins: s.wins,
        ties: s.ties,
        losses: s.losses,
        winRate: total > 0 ? s.wins / total : 0,
        avgScore: s.scoreCount > 0 ? s.scoreSum / s.scoreCount : null,
      };
    } else if (l3?.groups?.[id]) {
      const legacy = l3.groups[id];
      groups[id] = {
        wins: legacy.wins ?? 0,
        ties: legacy.ties ?? 0,
        losses: legacy.losses ?? 0,
        winRate: typeof legacy.winRate === 'number' ? legacy.winRate : 0,
        avgScore: typeof legacy.avgScore === 'number' ? legacy.avgScore : null,
      };
    }
  }

  let communityVotes = null;
  if (l3?.communityBlindVotes && typeof l3.communityBlindVotes === 'object') {
    communityVotes = {};
    const rawVotes = l3.communityBlindVotes.votes ?? l3.communityBlindVotes;
    for (const [k, v] of Object.entries(rawVotes)) {
      const gid = unblind(k);
      if (gid && typeof v === 'number') communityVotes[gid] = (communityVotes[gid] ?? 0) + v;
    }
  }
  return { pairs, groups, communityVotes };
}

function normalizeCost(c) {
  if (!c || typeof c !== 'object') return null;
  const isNested = Boolean(c.baseModel || c.tokens);
  const modelLabel = isNested
    ? `${c.baseModel?.modelId || '—'}${c.baseModel?.effort ? ` (${c.baseModel.effort})` : ''}`
    : c.model || '—';
  const wallClock = isNested ? c.wallClockSeconds : c.totalDurationSeconds;
  const tokens = isNested ? (c.tokens ?? {}) : null;
  const inputTokens = isNested ? (tokens.input ?? null) : (c.inputTokens ?? null);
  const outputTokens = isNested ? (tokens.output ?? null) : (c.outputTokens ?? null);
  const cacheRead = isNested ? (tokens.cacheRead ?? null) : (c.cachedTokens ?? null);
  const cacheWrite = isNested ? (tokens.cacheWrite ?? null) : null;
  const cacheStatus = isNested
    ? tokens.cacheStatus || (cacheRead !== null || cacheWrite !== null ? 'reported' : 'unavailable')
    : cacheRead !== null
      ? 'reported'
      : 'unavailable';
  const costUsd = c.estimatedCostUsd ?? null;
  return {
    modelLabel,
    wallClockText: typeof wallClock === 'number' ? `${wallClock.toFixed(1)}s` : null,
    turns: c.turns ?? null,
    llmCalls: c.llmCalls ?? null,
    retries: c.retries ?? 0,
    inputTokens,
    outputTokens,
    cacheRead,
    cacheWrite,
    cacheStatus,
    costText: typeof costUsd === 'number' ? `$${costUsd.toFixed(4)}` : 'unavailable',
    costNote: c.costNote || c.notes || '',
  };
}

function renderMarkdown({ title, metrics, groupIds, l1Summaries, l3Summary, extras }) {
  const fmtOpt = (v) => (v === null || v === undefined ? 'unavailable' : String(v));
  const lines = [
    `# ${title}`,
    '',
    `> 生成时间：${metrics.generatedAt || new Date().toISOString()} · 方法说明：${metrics.methodology || '独立零依赖评分'}`,
    '',
    '## 一、三组核心指标总览',
    '',
    `| 指标 | ${groupIds.map(groupLabel).join(' | ')} |`,
    `| --- | ${groupIds.map(() => '---').join(' | ')} |`,
  ];
  const row = (name, fn) => {
    lines.push(`| ${name} | ${groupIds.map((id) => fn(metrics.groups[id], id)).join(' | ')} |`);
  };
  row('完成章节数', (g) => `${g.chapterCount ?? 0}`);
  row('全书总字数', (g) => `${g.lengthStats?.totalChars ?? 0}`);
  row('字数变异系数 CV', (g) => fmtNum(g.lengthStats?.cv, 3));
  row('AI 腔密度（每千字旁白）', (g) => fmtNum(g.aiCliche?.per1kChars, 2));
  row('对白内豁免命中', (g) => `${g.aiCliche?.dialogueExemptHits ?? 0}`);
  row('跨章 8-gram 累积复读均值', (g) => fmtPct(g.repetition8Gram?.cumulativeAvg, 2));
  row('跨章 8-gram 累积复读峰值', (g) => fmtPct(g.repetition8Gram?.cumulativePeak, 2));
  row('黏着词数（连续≥3章）', (g) => `${(g.stickyWords ?? []).length}`);
  row('L0 俗名命中 / 重字率', (g) =>
    g.l0Naming?.available
      ? `${g.l0Naming.clicheNameCount ?? 0} / ${fmtPct(g.l0Naming.charOverlapRate, 1)}`
      : '无角色表',
  );
  row('L1 硬事实排雷', (_, id) => l1Summaries[id].badge);
  row('L3 异源双盲胜率（权重复算）', (_, id) => {
    const s = l3Summary.groups[id];
    return s ? `${fmtPct(s.winRate, 1)} (${s.wins}胜/${s.ties}平/${s.losses}负)` : '待回填';
  });
  row('社区真人盲投票数（独立分栏）', (_, id) =>
    l3Summary.communityVotes?.[id] !== undefined ? `${l3Summary.communityVotes[id]} 票` : '待盲投',
  );

  lines.push('', '## 二、透明成本账单', '');
  lines.push(
    '| 组别 | 模型 | 耗时 | 轮次/调用/重试 | Input | Output | CacheRead/Write | 状态 | 估算费用 |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const id of groupIds) {
    const c = normalizeCost(extras.costs[id]);
    if (!c) {
      lines.push(`| ${groupLabel(id)} | — | — | — | — | — | — | — | — |`);
      continue;
    }
    lines.push(
      `| ${groupLabel(id)} | ${c.modelLabel} | ${c.wallClockText ?? '—'} | ${c.turns ?? '—'}/${c.llmCalls ?? '—'}/${c.retries ?? 0} | ${fmtOpt(c.inputTokens)} | ${fmtOpt(c.outputTokens)} | ${fmtOpt(c.cacheRead)}/${fmtOpt(c.cacheWrite)} | ${c.cacheStatus} | ${c.costText} |`,
    );
  }

  if (l3Summary.pairs.length > 0) {
    lines.push('', '## 三、L3 AB 位置互换对决明细', '');
    lines.push('| Pair | 对阵 | 位置一致性 | 最终胜者 | 加权均分 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const p of l3Summary.pairs) {
      lines.push(
        `| ${p.pairId} | ${groupLabel(p.docXGroup)} vs ${groupLabel(p.docYGroup)} | ${p.positionConsistency ? '一致' : '翻转→强制平局'} | ${p.winnerGroup ? groupLabel(p.winnerGroup) : 'tie'} | ${fmtNum(p.weightedX, 2)} / ${fmtNum(p.weightedY, 2)} |`,
      );
    }
  }

  lines.push('', '## 四、抓现行原文切片（L2 + L1）', '');
  for (const id of groupIds) {
    lines.push(`### ${groupLabel(id)}`);
    const samples = metrics.groups[id].aiCliche?.samples ?? [];
    for (const s of samples.slice(0, 3)) {
      lines.push(`- [L2 Ch${s.chapter} \`${s.pattern}\`] ${s.excerpt}`);
    }
    for (const f of l1Summaries[id].findings.slice(0, 4)) {
      lines.push(
        `- [L1 ${f.severity || ''} ${f.checkId || ''} ${f.chapter || ''}] ${f.excerpt || ''}（${f.reason || ''}）`,
      );
    }
    if (samples.length === 0 && l1Summaries[id].findings.length === 0) lines.push('- 无异常切片。');
    lines.push('');
  }

  lines.push(
    '## 五、10 章诚实能力边界声明',
    '',
    '- 本评测为 **10 章受控样本**（含第 5/7 章两次中途导演指令），仅反映短中程连续性与文风控制分化，不等同于百万字超长篇全周期表现。',
    '- 异源双盲评审与社区盲投严格分栏并列，位置翻转一律强制判平；缺失的 Token/费用严格显示 `unavailable` / `—`，不伪造 `0`。',
    '',
  );
  return lines.join('\n');
}

function renderReadmeSnippet({ metrics, groupIds, l3Summary }) {
  const lines = [
    '### 长篇小说 10 章独立盲评快览',
    '',
    '| 组别 | AI 腔/千字 | 8-gram 累积复读 | 俗名命中 | L3 异源盲评 | 社区盲投 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const id of groupIds) {
    const g = metrics.groups[id];
    const s = l3Summary.groups[id];
    const l3Text = s ? fmtPct(s.winRate, 1) : '待回填';
    const voteText =
      l3Summary.communityVotes?.[id] !== undefined
        ? `${l3Summary.communityVotes[id]} 票`
        : '待盲投';
    lines.push(
      `| **${groupLabel(id)}** | ${fmtNum(g.aiCliche?.per1kChars, 2)} | ${fmtPct(g.repetition8Gram?.cumulativeAvg, 2)} | ${g.l0Naming?.available ? (g.l0Naming.clicheNameCount ?? 0) : '—'} | ${l3Text} | ${voteText} |`,
    );
  }
  lines.push(
    '',
    '> 完整账单与离线 SVG 对比页见 `comparison-report.md` 与 `comparison-report.html`。',
    '',
  );
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.runDir) {
    process.stdout.write(
      'Usage: node render-comparison-report.mjs --run-dir <path> [--out <dir>] [--title <title>]\n',
    );
    if (!opts.help) process.exit(1);
    return;
  }
  const metricsPath = path.join(opts.runDir, 'l2-metrics.json');
  if (!fs.existsSync(metricsPath))
    throw new Error(`Missing required l2-metrics.json: ${metricsPath}`);
  const metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
  const groupIds = sortGroupIds(Object.keys(metrics.groups ?? {}));
  if (groupIds.length === 0) throw new Error('No groups found in l2-metrics.json');

  const extras = loadExtras(opts.runDir, groupIds);
  const l1Summaries = summarizeL1(extras.l1, groupIds);
  const l3Summary = summarizeL3(extras.l3, extras.secretKey, groupIds);
  const outDir = opts.out || path.join(opts.runDir, 'reports');
  fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(
    path.join(outDir, 'comparison-report.md'),
    renderMarkdown({ title: opts.title, metrics, groupIds, l1Summaries, l3Summary, extras }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(outDir, 'readme-snippet.md'),
    renderReadmeSnippet({ metrics, groupIds, l3Summary }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(outDir, 'comparison-report.html'),
    renderComparisonHtml({
      title: opts.title,
      metrics,
      groupIds,
      groupLabel,
      extras,
      l1Summaries,
      l3Summary,
      normalizeCost,
    }),
    'utf8',
  );
  process.stdout.write(`[report] generated 3 outputs in ${outDir}\n`);
}

main();
