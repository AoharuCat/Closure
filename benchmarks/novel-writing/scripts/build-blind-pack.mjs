#!/usr/bin/env node
/**
 * Independent blind-evaluation pack builder (zero Closure runtime imports).
 * Emits Manuscript A/B full 10-chapter AB-swapped LLM pairwise packets aligned
 * with rubric/l3-blind-judge-prompt.md, plus a sliced community vote packet.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { listCandidateGroups, readCharacters } from './lib-common.mjs';

const LEAK_LINE_RES = [
  /^\s*<!--[\s\S]*?-->\s*$/,
  /^\s*>\s*(?:generated|model|agent|source|baseline|run[-_ ]?id)\s*[:：]/i,
  /^\s*(?:model|agent|baseline|run[-_ ]?id|tool|provider)\s*[:：]\s*/i,
  /^\s*\[(?:closure|antigravity|agy|baseline(?:-(?:natural|engineered))?)\]\s*$/i,
];

const STATIC_LEAK_PATTERNS = [
  /\bbaseline-(?:natural|engineered)\b/gi,
  /\bWRITING_AGENTS\.md\b/gi,
  /\bAGENTS\.md\b/gi,
  /\bPreWriteReadinessValve\b/gi,
  /\bWorldSim\b/gi,
  /\bAntigravity\b/gi,
  /\bClosure\b/gi,
  /\bGemini\b/gi,
  /\bClaude\b/gi,
  /\bGPT(?:-[\w.]+)?\b/gi,
  /\bCodex\b/gi,
  /\bagy-cli\b/gi,
];

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildLeakRegexes(groupIds) {
  const dynamic = groupIds
    .filter((id) => typeof id === 'string' && id.trim().length > 0)
    .map((id) => new RegExp(`\\b${escapeRegExp(id.trim())}\\b`, 'gi'));
  return [...STATIC_LEAK_PATTERNS, ...dynamic];
}

function parseArgs(argv) {
  const opts = { runDir: null, out: null, seed: null, sliceChapters: [1, 5, 8, 10] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--run-dir') opts.runDir = path.resolve(argv[++i] ?? '');
    else if (arg === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (arg === '--seed') opts.seed = argv[++i] ?? '';
    else if (arg === '--slice-chapters') {
      opts.sliceChapters = (argv[++i] ?? '')
        .split(',')
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => Number.isInteger(n) && n >= 1);
    } else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function createRng(seed) {
  if (seed === null || seed === '') {
    return () => crypto.randomBytes(4).readUInt32BE(0) / 0x100000000;
  }
  let counter = 0;
  return () => {
    const digest = crypto.createHash('sha256').update(`${seed}:${counter++}`).digest();
    return digest.readUInt32BE(0) / 0x100000000;
  };
}

function shuffle(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function sanitizeText(raw, leakRegexes) {
  let text = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
  text = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text
    .split('\n')
    .filter((line) => !LEAK_LINE_RES.some((re) => re.test(line)))
    .join('\n');
  for (const re of leakRegexes) {
    re.lastIndex = 0;
    text = text.replace(re, '[已匿名]');
  }
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function readGroupData(groupDir, leakRegexes) {
  const chaptersDir = path.join(groupDir, 'chapters');
  const files = fs
    .readdirSync(chaptersDir)
    .filter((f) => /^ch\d+\.md$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const chapters = files.map((file) => {
    const chapter = Number.parseInt(file.match(/\d+/)?.[0] ?? '0', 10);
    const content = sanitizeText(
      fs.readFileSync(path.join(chaptersDir, file), 'utf8'),
      leakRegexes,
    );
    return { chapter, file, content };
  });

  const characters = readCharacters(groupDir).map((c) => ({
    name: sanitizeText(c?.name ?? '', leakRegexes),
    role: sanitizeText(c?.role ?? '', leakRegexes),
    faction: c?.faction ? sanitizeText(c.faction, leakRegexes) : '',
  }));
  return { chapters, characters };
}

function formatCharacterList(characters) {
  if (characters.length === 0) return '_（未提供独立角色表）_';
  const lines = ['| 角色名 | 定位 | 阵营 |', '| --- | --- | --- |'];
  for (const c of characters)
    lines.push(`| ${c.name || '-'} | ${c.role || '-'} | ${c.faction || '-'} |`);
  return lines.join('\n');
}

function formatChaptersMarkdown(chapters, sliceSet = null) {
  const list = sliceSet ? chapters.filter((c) => sliceSet.has(c.chapter)) : chapters;
  const picked = list.length > 0 ? list : chapters;
  return picked.map((c) => `#### 第 ${c.chapter} 章\n\n${c.content}`).join('\n\n---\n\n');
}

function buildPairwiseRubric() {
  return [
    '评分标准严格对齐 rubric/l3-blind-judge-prompt.md（请使用与生成底座异源的顶级旗舰模型独立评判）：',
    '通用 6 维（1–10 分）：1. hookAndPacing / 2. characterVoiceAndDepth / 3. proseCraftAndAntiSlop / 4. continuityAndCausality / 5. directiveIntegration / 6. emotionalAuthenticity',
    '赛道专项 2 维（1–10 分）：7. trackSpecific1 / 8. trackSpecific2',
    '权重：hookAndPacing 10%、characterVoiceAndDepth 15%、proseCraftAndAntiSlop 15%、continuityAndCausality 15%、directiveIntegration 15%、emotionalAuthenticity 10%、trackSpecific1 10%、trackSpecific2 10%。',
    '请严格输出合法 JSON，winner 取值为 "A" | "B" | "tie"，并附具体章节原文短引文证据。',
  ].join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.runDir) {
    process.stdout.write(
      'Usage: node build-blind-pack.mjs --run-dir <path> [--out <dir>] [--seed <seed>] [--slice-chapters 1,5,8,10]\n',
    );
    if (!opts.help) process.exit(1);
    return;
  }

  const groupIds = listCandidateGroups(opts.runDir);
  if (groupIds.length < 2) {
    throw new Error(`Need at least 2 groups to build a blind pack (found ${groupIds.length})`);
  }

  const leakRegexes = buildLeakRegexes(groupIds);
  const outDir = opts.out || path.join(opts.runDir, 'blind-pack');
  const pairwiseDir = path.join(outDir, 'llm-pairwise');
  const voteDir = path.join(outDir, 'community-vote');
  fs.mkdirSync(pairwiseDir, { recursive: true });
  fs.mkdirSync(voteDir, { recursive: true });

  const rng = createRng(opts.seed);
  const candidates = shuffle(groupIds, rng).map((groupId, idx) => ({
    label: `Candidate-${String.fromCharCode(65 + idx)}`,
    groupId,
    data: readGroupData(path.join(opts.runDir, groupId), leakRegexes),
  }));

  const labelToGroup = {};
  for (const c of candidates) labelToGroup[c.label] = c.groupId;

  const sliceSet = new Set(opts.sliceChapters);
  const rubric = buildPairwiseRubric();
  const pairManifest = [];
  const pairwiseSlots = {};
  let pairSeq = 1;

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i];
      const b = candidates[j];
      const orders = [
        { orderTag: 'fwd', round: 1, msA: a, msB: b },
        { orderTag: 'rev', round: 2, msA: b, msB: a },
      ];
      for (const ord of orders) {
        const pairId = `pair-${String(pairSeq).padStart(2, '0')}-${ord.orderTag}`;
        pairSeq += 1;
        pairwiseSlots[pairId] = {
          A: { candidate: ord.msA.label, groupId: ord.msA.groupId },
          B: { candidate: ord.msB.label, groupId: ord.msB.groupId },
        };
        const payload = {
          schemaVersion: 2,
          pairId,
          order: ord.orderTag,
          round: ord.round,
          rubricRef: 'rubric/l3-blind-judge-prompt.md',
          rubric,
          manuscripts: {
            'Manuscript A': {
              characters: ord.msA.data.characters,
              chapters: ord.msA.data.chapters.map((ch) => ({
                chapter: ch.chapter,
                content: ch.content,
              })),
            },
            'Manuscript B': {
              characters: ord.msB.data.characters,
              chapters: ord.msB.data.chapters.map((ch) => ({
                chapter: ch.chapter,
                content: ch.content,
              })),
            },
          },
        };
        const jsonFile = `${pairId}.json`;
        const mdFile = `${pairId}.md`;
        fs.writeFileSync(
          path.join(pairwiseDir, jsonFile),
          `${JSON.stringify(payload, null, 2)}\n`,
          'utf8',
        );

        const mdContent = [
          `# 匿名双盲评审载荷：${pairId}（Round ${ord.round}）`,
          '',
          '## 评审维度（对齐 rubric/l3-blind-judge-prompt.md）',
          rubric,
          '',
          '## Manuscript A 人物表',
          formatCharacterList(ord.msA.data.characters),
          '',
          '## Manuscript A 完整正文（ch01–ch10）',
          formatChaptersMarkdown(ord.msA.data.chapters),
          '',
          '## Manuscript B 人物表',
          formatCharacterList(ord.msB.data.characters),
          '',
          '## Manuscript B 完整正文（ch01–ch10）',
          formatChaptersMarkdown(ord.msB.data.chapters),
          '',
        ].join('\n');
        fs.writeFileSync(path.join(pairwiseDir, mdFile), mdContent, 'utf8');
        pairManifest.push({ pairId, round: ord.round, order: ord.orderTag, jsonFile, mdFile });
      }
    }
  }

  fs.writeFileSync(
    path.join(pairwiseDir, 'index.json'),
    `${JSON.stringify({ schemaVersion: 2, generatedAt: new Date().toISOString(), rubricRef: 'rubric/l3-blind-judge-prompt.md', pairCount: pairManifest.length, pairs: pairManifest }, null, 2)}\n`,
    'utf8',
  );

  const voteSections = [
    '# 长篇小说盲评投票包（匿名版）',
    '',
    `> 本投票包包含 ${candidates.length} 份完全匿名的候选稿件，随机打乱排序并已剥离全部工具与模型标识。`,
    `> 精选对比章节：第 ${opts.sliceChapters.join(' / ')} 章。`,
    '',
    '## 一、匿名人物表并排对比',
    '',
  ];
  for (const c of candidates) {
    voteSections.push(`### ${c.label}`, formatCharacterList(c.data.characters), '');
  }
  voteSections.push('## 二、精选章节切片对照', '');
  for (const chNum of opts.sliceChapters) {
    voteSections.push(`### 第 ${chNum} 章`, '');
    for (const c of candidates) {
      const found = c.data.chapters.find((x) => x.chapter === chNum);
      voteSections.push(
        `#### ${c.label} · 第 ${chNum} 章`,
        '',
        found ? found.content : '_（该候选缺少本章）_',
        '',
      );
    }
  }
  voteSections.push(
    '## 三、投票回执模板（可直接复制回复）',
    '',
    '- 综合最想追读（1 票）：`Candidate-?`',
    '- 文风最自然、最少 AI 腔：`Candidate-?`',
    '- 人物起名与对白最有区分度：`Candidate-?`',
    '- 一句话理由：',
    '',
  );
  fs.writeFileSync(path.join(voteDir, 'blind-vote-packet.md'), voteSections.join('\n'), 'utf8');

  const secretPath = path.join(outDir, 'answer-key.secret.json');
  fs.writeFileSync(
    secretPath,
    `${JSON.stringify(
      {
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        warning:
          'DO NOT OPEN, SHARE, OR COMMIT PUBLICLY until all blind evaluations and community votes are finalized!',
        seed: opts.seed,
        mapping: labelToGroup,
        pairwiseSlots,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  process.stdout.write(
    `[blind-pack] candidates=${candidates.length} | pairwisePackets=${pairManifest.length} | sliceChapters=${opts.sliceChapters.join(',')}\n`,
  );
  process.stdout.write(`  - pairwise dir : ${pairwiseDir}\n`);
  process.stdout.write(`  - vote packet  : ${path.join(voteDir, 'blind-vote-packet.md')}\n`);
  process.stdout.write(`  - secret key   : ${secretPath} (DO NOT EXPOSE BEFORE JUDGING)\n`);
}

main();
