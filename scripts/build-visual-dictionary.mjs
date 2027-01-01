#!/usr/bin/env node
/**
 * Closure Wave 9B Batch 9B.1 — Offline Visual Knowledge Base Builder
 *
 * Builds `apps/desktop/client/shell/resources/visual-kb/visual-dictionary.sqlite`
 * and `manifest.json` deterministically from:
 *   1. In-repo DanbooruSearchOnline (DSO) CSV (GB18030, 52,475 tags + multi-synonyms)
 *      & tag_groups.json (93 groups) & dso-dictionary.json (10-way categories)
 *   2. In-repo studioDictionary.ts curated tags & NAPS v5Controls.ts (16 V5 controls)
 *   3. Built-in curated a1111-tagcomplete Cat 5 Meta & Cat 1 Artist whitelist (general)
 *   4. Built-in 5 Web-Novel Genre Presets & 3 Platform Cover Presets & Quality/UC Presets
 *   5. Read-only distillation of the TWO general-rail Suozhang Codex .docx files
 *      (strictly excluding any explicit/adult files or explicit entries via fail-closed filter)
 *   6. 20 formal credits & license attributions (`visual_credits_attributions`)
 *
 * Compliance & Fail-Closed Guard:
 *   - NEVER reads, lists, or touches any explicit/adult .docx files.
 *   - Enforces deterministic `rail IN ('general', 'adult_only')` classification.
 *   - DSO `nsfw=1` tags and sensitive tags are isolated in `rail = 'adult_only'`.
 *   - Public views `v_general_tags`, `v_general_recipes`, `v_general_guides` strictly
 *     filter `WHERE rail = 'general'` and are verified for 0 leaks before exit.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..');
const SHELL_PKG = path.join(ROOT, 'apps', 'desktop', 'client', 'shell', 'package.json');
const require = createRequire(SHELL_PKG);

const Database = require('better-sqlite3');
const JSZip = require('jszip');
const mammoth = require('mammoth');

// ── Paths & Vendored Seed Contracts ──────────────────────────────────────────

const NOVELAI_CORE_ROOT = path.join(ROOT, 'packages', 'novelai-core');
const DSO_ROOT = path.join(NOVELAI_CORE_ROOT, 'third_party', 'DanbooruSearchOnline');
const STUDIO_DICT_TS_PATH = path.join(
  ROOT,
  'packages',
  'media-research',
  'src',
  'imageStudio',
  'studioDictionary.ts',
);

const VENDORED_SEED_SPECS = {
  dsoCsv: {
    label: 'DanbooruSearchOnline tags_enhanced.csv',
    defaultPath: path.join(DSO_ROOT, 'origin_database', 'tags_enhanced.csv.br'),
    envVar: 'CLOSURE_VISUAL_DICT_DSO_CSV',
    expectedSha256: '9b494660aa3e7ab45ea440b6c16223634c33be54a7e03f58749842ecbfec77fe',
  },
  dsoGroups: {
    label: 'DanbooruSearchOnline tag_groups.json',
    defaultPath: path.join(DSO_ROOT, 'origin_database', 'tag_groups.json.br'),
    envVar: 'CLOSURE_VISUAL_DICT_DSO_GROUPS',
    expectedSha256: 'bfe7529f70ba8d367667b879f7db0d4302978aa8f7c2ff72273014533d6bee96',
  },
  dsoDict: {
    label: 'DanbooruSearchOnline dso-dictionary.json',
    defaultPath: path.join(DSO_ROOT, 'dso-dictionary.json.br'),
    envVar: 'CLOSURE_VISUAL_DICT_DSO_DICT',
    expectedSha256: '86b18115d17bb5cc90a9eb0ae016f4fa4db71ffc67ac5dd85d3c64a82ff5e094',
  },
  v5Controls: {
    label: 'NovelAI Prompt Studio v5Controls.ts',
    defaultPath: path.join(NOVELAI_CORE_ROOT, 'src', 'lib', 'v5Controls.ts'),
    envVar: 'CLOSURE_VISUAL_DICT_V5_CONTROLS',
    expectedSha256: null,
  },
};

const MIN_REQUIRED_DANBOORU_TAGS = 50_000;
const MIN_REQUIRED_V5_CONTROLS = 16;

function toRepoRelativePosix(absPath) {
  const rel = path.relative(ROOT, absPath).split(path.sep).join('/');
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : path.basename(absPath);
}

function resolveSeedPath(spec) {
  const envOverride = (process.env[spec.envVar] || '').trim();
  if (envOverride) {
    const resolved = path.resolve(envOverride);
    return {
      filePath: resolved,
      isVendoredDefault: resolved === path.resolve(spec.defaultPath),
    };
  }
  if (fs.existsSync(spec.defaultPath)) {
    return { filePath: spec.defaultPath, isVendoredDefault: true };
  }
  if (spec.defaultPath.endsWith('.br')) {
    const rawFallback = spec.defaultPath.slice(0, -3);
    if (fs.existsSync(rawFallback)) {
      return { filePath: rawFallback, isVendoredDefault: true };
    }
    const gzFallback = `${rawFallback}.gz`;
    if (fs.existsSync(gzFallback)) {
      return { filePath: gzFallback, isVendoredDefault: true };
    }
  }
  return { filePath: spec.defaultPath, isVendoredDefault: true };
}

function readSeedBuffer(spec) {
  const { filePath, isVendoredDefault } = resolveSeedPath(spec);
  const relativePath = toRepoRelativePosix(filePath);
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `FAIL-CLOSED ABORT: Required visual-dictionary seed missing (${spec.label}): ${relativePath}`,
    );
  }
  const raw = fs.readFileSync(filePath);
  let decompressed = raw;
  if (filePath.endsWith('.br')) {
    decompressed = zlib.brotliDecompressSync(raw);
  } else if (filePath.endsWith('.gz')) {
    decompressed = zlib.gunzipSync(raw);
  }
  const rawSha256 = createHash('sha256').update(decompressed).digest('hex');
  if (isVendoredDefault && spec.expectedSha256 && rawSha256 !== spec.expectedSha256) {
    throw new Error(
      `FAIL-CLOSED ABORT: Seed SHA-256 mismatch for ${spec.label} (${relativePath}): expected ${spec.expectedSha256}, got ${rawSha256}`,
    );
  }
  return { buffer: decompressed, relativePath, rawSha256 };
}

// External general-rail codex source directory — must be supplied via CLI `--source-dir <dir>`
// or env `CLOSURE_VISUAL_DICT_SOURCE_DIR` (or explicitly skipped via `--offline-only`).
// Strictly reads ONLY the 2 general-rail codex files — NEVER lists or accesses anything else in that directory.
function printUsage(stream = process.stderr) {
  stream.write(
    [
      'Usage: node scripts/build-visual-dictionary.mjs --source-dir <dir>',
      '   or: CLOSURE_VISUAL_DICT_SOURCE_DIR=<dir> node scripts/build-visual-dictionary.mjs',
      '   or: node scripts/build-visual-dictionary.mjs --offline-only',
      '',
      'Options:',
      '  --source-dir <dir>  Directory containing the two general-rail codex .docx files.',
      '  --offline-only      Build using in-repo dictionaries and built-in offline fallback recipes only.',
      '  -h, --help          Show this usage guide and exit.',
      '',
      'Environment:',
      '  CLOSURE_VISUAL_DICT_SOURCE_DIR  Fallback source directory when --source-dir is not passed.',
      '',
    ].join('\n'),
  );
}

function resolveCliConfig(argv) {
  let sourceDir = '';
  let offlineOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--offline-only') {
      offlineOnly = true;
    } else if (arg === '--source-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        console.error('[visual-kb] Error: --source-dir requires a directory path.\n');
        printUsage(process.stderr);
        process.exit(1);
      }
      sourceDir = next;
      i++;
    } else if (arg.startsWith('--source-dir=')) {
      sourceDir = arg.slice('--source-dir='.length);
    } else {
      console.error(`[visual-kb] Error: Unknown argument "${arg}".\n`);
      printUsage(process.stderr);
      process.exit(1);
    }
  }

  if (help) {
    printUsage(process.stdout);
    process.exit(0);
  }

  const resolvedSourceDir = (sourceDir || process.env.CLOSURE_VISUAL_DICT_SOURCE_DIR || '').trim();
  if (!offlineOnly && !resolvedSourceDir) {
    console.error(
      '[visual-kb] Missing codex source directory. Provide --source-dir <dir>, set CLOSURE_VISUAL_DICT_SOURCE_DIR, or pass --offline-only.\n',
    );
    printUsage(process.stderr);
    process.exit(1);
  }

  if (!offlineOnly && !fs.existsSync(resolvedSourceDir)) {
    console.error(`[visual-kb] Error: Source directory does not exist: ${resolvedSourceDir}\n`);
    printUsage(process.stderr);
    process.exit(1);
  }

  return { sourceDir: offlineOnly ? '' : path.resolve(resolvedSourceDir), offlineOnly };
}

function buildCodexGeneralDocs(codexBaseDir) {
  return [
    {
      key: 'n45',
      sourceDoc: 'N4.5所长常规法典',
      naVersion: 'v4.5',
      filePath: codexBaseDir
        ? path.join(codexBaseDir, 'N4.5所长常规NovelAI个人法典（2026.10.13版，一般所长整理）.docx')
        : '',
    },
    {
      key: 'n5',
      sourceDoc: 'N5所长常规法典',
      naVersion: 'v5',
      filePath: codexBaseDir
        ? path.join(codexBaseDir, 'N5所长常规NovelAI个人法典（2026.10.13版，一般所长整理）.docx')
        : '',
    },
  ];
}

const OUT_DIR = path.join(ROOT, 'apps', 'desktop', 'client', 'shell', 'resources', 'visual-kb');
const OUT_DB_PATH = path.join(OUT_DIR, 'visual-dictionary.sqlite');
const OUT_MANIFEST_PATH = path.join(OUT_DIR, 'manifest.json');

// ── Deterministic Sensitive / Adult-Only Filter (Fail-Closed) ────────────────

// Multi-word patterns allow [ _-]+ so underscored and space-separated variants are both caught.
const SENSITIVE_EN_RE = new RegExp(
  String.raw`\b(` +
    [
      'nsfw',
      'r-?18g?',
      'explicit',
      'gore(?![ _-]+magala\\b)',
      'guro',
      'self[ _-]+harm',
      'dissect(?:ion|ed|ing)?',
      'intestines?',
      'severed[ _-]+(?:heads?|hands?|limbs?|arms?|legs?|fingers?)',
      'disembodied',
      'neck[ _-]+sliced',
      'wrists?[ _-]+slashed',
      'gushing[ _-]+out',
      'spurting[ _-]+out',
      'blood[ _-]+gushing',
      'body[ _-]+horror',
      'noose',
      'rope[ _-]+around[ _-]+neck',
      'heart[ _-]+out[ _-]+of[ _-]+chest',
      'blood[ _-]+on[ _-]+eyeball',
      'flesh[ _-]+mask',
      'physical[ _-]+cutting',
      'public[ _-]+indecency',
      'exhibitionism',
      'glory[ _-]+(?:wall|hole)',
      'bestiality',
      'zoophilia',
      'necrophilia',
      'snuff',
      'ryona',
      'vore',
      'peeing',
      'pissing',
      'urination',
      'scat',
      'enema',
      'ass[ _-]+focus',
      'nude',
      'naked',
      'nipples?',
      'areolae?',
      'breasts?',
      'boobs?',
      'tits',
      'titties',
      'underboob',
      'sideboob',
      'cleavage',
      'bikini',
      'lingerie',
      'underwear',
      'panties',
      'panty',
      'pantyshot',
      'bra',
      'thong',
      'g[ _-]+string',
      'pussy',
      'vagina',
      'vaginal',
      'vulva',
      'clitoris',
      'penis',
      'cock',
      'dick',
      'testicles?',
      'scrotum',
      'cum',
      'cumshot',
      'semen',
      'ejaculat(?:e|ion)',
      'orgasm',
      'masturbat(?:e|ion|ing)',
      'fingering',
      'fisting',
      'fellatio',
      'cunnilingus',
      'paizuri',
      'footjob',
      'handjob',
      'titjob',
      'boobjob',
      'rimjob',
      'blowjob',
      'deepthroat',
      'anal',
      'anus',
      'buttplug',
      'dildo',
      'vibrator',
      'sex',
      'sexual',
      'erotic',
      'hentai',
      'lewd',
      'ecchi',
      'ahegao',
      'bdsm',
      'bondage',
      'shibari',
      'creampie',
      'gangbang',
      'bukkake',
      'rape',
      'molest',
      'incest',
      'loli',
      'shota',
      'cameltoe',
      'camel[ _-]+toe',
      'upskirt',
      'up[ _-]+skirt',
      'downblouse',
      'spread[ _-]+legs',
      'pubic',
      'genitals?',
      'genitalia',
      'crotch',
      'groin',
      'lactation',
      'lactating',
      'futanari',
      'yaoi',
      'mating[ _-]+press',
      'missionary',
      'cowgirl[ _-]+position',
      'doggystyle',
      'topless',
      'bottomless',
      'no[ _-]+clothes',
      'unclothed',
      'uncensored',
      'censored',
      'censored[ _-]+nipples',
      'covered[ _-]+nipples',
      'micro[ _-]+bikini',
      'micro[ _-]+skirt',
      'see[ _-]+through[ _-]+clothes',
      'skindentation',
      'exposed[ _-]+breasts',
      'exposure',
      'prostitut\\w*',
      'stripper',
      'stripping',
      'erection',
      'boner',
      'precum',
      'squirting',
      'tentacle[ _-]+sex',
      'oviposition',
      'mind[ _-]+break',
      'internal[ _-]+cumshot',
      'sex[ _-]+toy',
      'hitachi',
      'magic[ _-]+wand',
      'massager',
      'voyeur',
      'grope',
      'groping',
      'fondling',
      'half[ _-]+dressed',
      'no[ _-]+bra',
      'no[ _-]+panties',
      'seductive',
      'sexy',
      'bodystocking',
      'love[ _-]+hotel',
      'oiled',
      'saliva[ _-]+trail',
      'thigh[ _-]+gap',
      'thick[ _-]+thighs',
      'clothing[ _-]+cutout',
      'chest[ _-]+harness',
      'naked[ _-]+shirt',
      'naked[ _-]+towel',
      'naked[ _-]+apron',
      'covering[ _-]+privates',
      'between[ _-]+breasts',
      'underbust',
      'mole[ _-]+on[ _-]+breast',
      'swimsuit',
      'leotard',
      'garter[ _-]+straps?',
      'skirt[ _-]+lift',
      'torn[ _-]+clothes',
      'suicide',
      'gun[ _-]+to[ _-]+own[ _-]+head',
      "hand[ _-]+on[ _-]+another[ _']+s[ _-]+chest",
    ].join('|') +
    String.raw`)\b`,
  'i',
);

// Strict Chinese/Japanese/Korean explicit keywords.
// Note: avoids matching benign phrases like 裸足 (barefoot), 露肩 (off-shoulder), 露出尖牙 (fangs), 胸袋 (breast pocket).
const SENSITIVE_ZH_RE = new RegExp(
  [
    '色情',
    '露点',
    '裸体',
    '全裸',
    '半裸',
    '裸身',
    '赤裸',
    '裸穿',
    '裸围裙',
    '乳头',
    '乳晕',
    '乳房',
    '巨乳',
    '爆乳',
    '贫乳',
    '美乳',
    '欧派',
    '乳沟',
    '下乳',
    '遮胸',
    '夹乳',
    '胸部痣',
    '阴部',
    '私处',
    '阴蒂',
    '阴茎',
    '肉棒',
    '鸡巴',
    '阳具',
    '阴道',
    '小穴',
    '蜜穴',
    '高潮',
    '潮吹',
    '射精',
    '精液',
    '颜射',
    '中出',
    '内射',
    '自慰',
    '手淫',
    '口交',
    '口爆',
    '乳交',
    '足交',
    '肛交',
    '性交',
    '做爱',
    '交配',
    '性爱',
    '性器官',
    '生殖器',
    '下体',
    '走光',
    '内衣',
    '内裤',
    '胸罩',
    '文胸',
    '丁字裤',
    '比基尼',
    '泳装',
    '情趣',
    '性感姿势',
    '挑逗',
    '调教',
    '触手play',
    '里番',
    '工口',
    '成人向',
    '18禁',
    '禁漫',
    '痴汉',
    '强奸',
    '轮奸',
    '乱伦',
    '猥亵',
    '按摩棒',
    '跳蛋',
    '飞机杯',
    '勃起',
    '吻痕',
    '咬痕',
    '娇喘',
    '呻吟',
    '发情',
    '春药',
    '催情',
    '媚药',
    '爱液',
    '淫水',
    '淫靡',
    '淫荡',
    '放荡',
    '娼妓',
    '援交',
    '骆驼趾',
    '不穿内裤',
    '不穿胸罩',
    '液体污渍',
    '液体涂抹',
    '正常内衣',
    '掀裙',
    '露底',
    '吊袜带',
    '情色',
    '色气',
    '色诱',
    '艳丽诱惑',
    '自杀',
    '猎奇血腥',
    '割腕',
    '割喉',
    '自残',
    '血肉内脏',
    '内脏',
    '解剖自己',
    '自我解剖',
    '满脑色色',
    '色色',
    '露胸',
    '上吊',
    '断头(?!台)',
    '血肉内里',
    '眼球摘取',
    '挖眼',
    '食人',
    '拉链缝合躯体',
    '섹스',
    '가슴',
    '팬티',
    '알몸',
    'えっち',
    'おっぱい',
    'パンツ',
    'ちんこ',
    'まんこ',
  ].join('|'),
  'i',
);

const SENSITIVE_TAG_SAFE_EXCEPTIONS = new Set([
  'breast_pocket',
  'double-breasted',
  'breastplate',
  'gore_magala',
  'barefoot',
  'bare_shoulders',
  'bare_arms',
  'off_shoulder',
  'off-shoulder',
  'fang_out',
  'upper_teeth_only',
  'lower_teeth_only',
]);

function isSensitiveText(text) {
  const raw = String(text || '');
  if (!raw) return false;
  const spaced = raw.replace(/[_/]+/g, ' ');
  return SENSITIVE_EN_RE.test(spaced) || SENSITIVE_EN_RE.test(raw) || SENSITIVE_ZH_RE.test(raw);
}

function classifyTagRail({ tagNorm, tagSpace, zhAliases, dsoNsfw }) {
  if (Number(dsoNsfw) === 1) return 'adult_only';
  if (SENSITIVE_TAG_SAFE_EXCEPTIONS.has(tagNorm)) return 'general';
  const zhSpaced = String(zhAliases || '').replace(/[_/]+/g, ' ');
  if (
    SENSITIVE_EN_RE.test(tagSpace) ||
    SENSITIVE_EN_RE.test(tagNorm) ||
    SENSITIVE_EN_RE.test(zhSpaced) ||
    SENSITIVE_ZH_RE.test(zhAliases)
  ) {
    return 'adult_only';
  }
  return 'general';
}

function sanitizeNegativePrompt(raw) {
  if (!raw) return '';
  const parts = String(raw)
    .split(/[,，]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((token) => !isSensitiveText(token));
  return parts.join(', ');
}

function sanitizeInlinePromptNoise(raw) {
  return String(raw || '')
    .replace(/,\s*censored\s*,/gi, ', ')
    .replace(/\bcensored\s*,/gi, '')
    .replace(/,\s*censored\b/gi, '')
    .trim();
}

// ── Search Tokenization (Bilingual CJK + English for FTS5 unicode61) ─────────

const zhSegmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });

function buildSearchTokens(parts, maxLen = 320, basePlainText = '') {
  const baseWords = new Set(
    String(basePlainText || '')
      .toLowerCase()
      .split(/[\s,，.:;'"()[\]{}/_]+/)
      .filter(Boolean),
  );
  const seen = new Set();
  for (const part of parts) {
    const s = String(part || '').trim();
    if (!s) continue;
    const normSpace = s.replace(/[_/[\]"`]+/g, ' ');
    for (const seg of zhSegmenter.segment(normSpace)) {
      const w = seg.segment.trim().toLowerCase();
      if (w && !/^[,\s.:;'"()[\]{}（）【】《》、—+-]+$/.test(w) && !baseWords.has(w)) {
        seen.add(w);
      }
    }
    const cjkRuns = s.match(/[\u4e00-\u9fff]{2,}/g);
    if (cjkRuns) {
      for (const run of cjkRuns) {
        if (run.length <= 8 && !baseWords.has(run)) seen.add(run);
        for (let i = 0; i <= run.length - 2; i++) {
          const g2 = run.slice(i, i + 2);
          if (!baseWords.has(g2)) seen.add(g2);
          if (i <= run.length - 3) {
            const g3 = run.slice(i, i + 3);
            if (!baseWords.has(g3)) seen.add(g3);
          }
          if (i <= run.length - 4) {
            const g4 = run.slice(i, i + 4);
            if (!baseWords.has(g4)) seen.add(g4);
          }
        }
      }
    }
  }
  let result = '';
  for (const tok of seen) {
    const next = result ? `${result} ${tok}` : tok;
    if (next.length > maxLen) break;
    result = next;
  }
  return result;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function normalizeTagKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

function toSpaceTagKey(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ');
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQ = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQ = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

function sha256File(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// ── 1. Load In-Repo DSO + StudioDictionary + V5 Controls ──────────────────────

function loadRepoTagSources() {
  const tags = new Map(); // tag_norm -> record

  // 1a. NAPS dso-dictionary.json (10-way categories)
  let dsoCategories = [
    'Unsorted',
    'ArtistEra',
    'Subject',
    'Identity',
    'Body',
    'Clothing',
    'Action',
    'Environment',
    'Composition',
    'StyleQuality',
  ];
  const dsoCatMap = new Map();
  const dsoDictSeed = readSeedBuffer(VENDORED_SEED_SPECS.dsoDict);
  const dsoJson = JSON.parse(dsoDictSeed.buffer.toString('utf8'));
  if (Array.isArray(dsoJson.categories)) dsoCategories = dsoJson.categories;
  if (dsoJson.entries && typeof dsoJson.entries === 'object') {
    for (const [tag, tuple] of Object.entries(dsoJson.entries)) {
      const catIdx = Array.isArray(tuple) ? Number(tuple[1]) : 0;
      dsoCatMap.set(normalizeTagKey(tag), dsoCategories[catIdx] || 'Unsorted');
    }
  }

  // 1b. tag_groups.json (93 tag groups)
  let tagToGroups = {};
  const dsoGroupsSeed = readSeedBuffer(VENDORED_SEED_SPECS.dsoGroups);
  const groupsJson = JSON.parse(dsoGroupsSeed.buffer.toString('utf8'));
  if (groupsJson.tag_to_groups && typeof groupsJson.tag_to_groups === 'object') {
    tagToGroups = groupsJson.tag_to_groups;
  }

  // 1c. DanbooruSearchOnline/origin_database/tags_enhanced.csv (GB18030, 52,475 tags)
  const dsoCsvSeed = readSeedBuffer(VENDORED_SEED_SPECS.dsoCsv);
  const csvText = new TextDecoder('gb18030').decode(dsoCsvSeed.buffer);
  const lines = csvText.split(/\r?\n/);
  let dsoTagCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = parseCsvLine(line);
    if (cols.length < 6) continue;
    const rawName = cols[0].trim();
    const rawCn = cols[1].trim();
    const rawWiki = cols[2].trim();
    const popularity = Math.max(0, Number.parseInt(cols[3], 10) || 0);
    const danbooruCat = Number.parseInt(cols[4], 10) || 0;
    const dsoNsfw = Number.parseInt(cols[5], 10) || 0;
    const tagNorm = normalizeTagKey(rawName);
    if (!tagNorm) continue;
    const tagSpace = toSpaceTagKey(rawName);
    const aliases = rawCn
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const zhName = aliases[0] || tagSpace;
    const zhAliases = aliases.join(', ');
    const category = dsoCatMap.get(tagNorm) || 'Unsorted';
    const groups = Array.isArray(tagToGroups[rawName])
      ? tagToGroups[rawName]
      : Array.isArray(tagToGroups[tagNorm])
        ? tagToGroups[tagNorm]
        : [];
    const rail = classifyTagRail({ tagNorm, tagSpace, zhAliases, dsoNsfw });
    const preserveParens = /\((?:medium|style|object|cosplay)\)$/i.test(tagNorm) ? 1 : 0;
    tags.set(tagNorm, {
      tag_norm: tagNorm,
      tag_space: tagSpace,
      zh_name: zhName,
      zh_aliases: zhAliases,
      en_aliases: '',
      wiki_summary: rail === 'general' ? rawWiki.slice(0, 260) : '',
      category,
      danbooru_cat: danbooruCat,
      tier: 'danbooru_dso',
      tag_groups_json: JSON.stringify(groups),
      popularity,
      preserve_parens: preserveParens,
      rail,
      source_pack: 'danbooru-search-online',
    });
    dsoTagCount++;
  }

  // 1d. Merge existing studioDictionary.ts (~404 entries; clean dirty keys `' duo'`, `' framing'`, NEVER flip adult_only back to general)
  if (!fs.existsSync(STUDIO_DICT_TS_PATH)) {
    throw new Error(
      `FAIL-CLOSED ABORT: Required studio dictionary source missing: ${toRepoRelativePosix(STUDIO_DICT_TS_PATH)}`,
    );
  }
  const tsSrc = fs.readFileSync(STUDIO_DICT_TS_PATH, 'utf8');
  const re = /\[\s*'([^']+)'\s*,\s*'([^']+)'\s*,\s*'([^']+)'\s*\]/g;
  for (const m of tsSrc.matchAll(re)) {
    const tagNorm = normalizeTagKey(m[1]);
    const zh = m[2].trim();
    const cat = m[3].trim();
    if (!tagNorm || !zh) continue;
    const tagSpace = toSpaceTagKey(tagNorm);
    const existing = tags.get(tagNorm);
    if (existing) {
      if (existing.rail === 'general') {
        const mergedSet = new Set([
          ...existing.zh_aliases.split(/,\s*/).filter(Boolean),
          ...zh
            .split(/[/,，]/)
            .map((s) => s.trim())
            .filter(Boolean),
        ]);
        existing.zh_aliases = Array.from(mergedSet).join(', ');
        if (existing.category === 'Unsorted' && cat) existing.category = cat;
      }
    } else {
      const rail = classifyTagRail({ tagNorm, tagSpace, zhAliases: zh, dsoNsfw: 0 });
      tags.set(tagNorm, {
        tag_norm: tagNorm,
        tag_space: tagSpace,
        zh_name: zh.split(/[/,，]/)[0].trim() || zh,
        zh_aliases: zh,
        en_aliases: '',
        wiki_summary: '',
        category: cat || 'Unsorted',
        danbooru_cat: cat === 'ArtistEra' ? 1 : 5,
        tier: 'builtin_curated',
        tag_groups_json: '[]',
        popularity: 50000,
        preserve_parens: /\((?:medium|style|object)\)$/i.test(tagNorm) ? 1 : 0,
        rail,
        source_pack: 'closure-studio-dictionary',
      });
    }
  }

  // 1e. Merge NAPS v5Controls.ts (16 official V5 controls across 5 groups)
  const v5ControlItems = [];
  const v5ControlsSeed = readSeedBuffer(VENDORED_SEED_SPECS.v5Controls);
  const v5Src = v5ControlsSeed.buffer.toString('utf8');
  const itemRe = /\{\s*tag:\s*'([^']+)'\s*,\s*short:\s*'([^']+)'\s*,\s*help:\s*'([^']+)'\s*\}/g;
  for (const m of v5Src.matchAll(itemRe)) {
    v5ControlItems.push({ tag: m[1].trim(), short: m[2].trim(), help: m[3].trim() });
  }
  for (const item of v5ControlItems) {
    const tagNorm = normalizeTagKey(item.tag);
    const tagSpace = toSpaceTagKey(item.tag);
    const zh = `${item.short}, V5控制词`;
    const rail = classifyTagRail({ tagNorm, tagSpace, zhAliases: zh, dsoNsfw: 0 });
    tags.set(tagNorm, {
      tag_norm: tagNorm,
      tag_space: item.tag,
      zh_name: item.short,
      zh_aliases: `${item.short}, V5控制词, ${item.help}`,
      en_aliases: tagSpace,
      wiki_summary: item.help,
      category: 'StyleQuality',
      danbooru_cat: 9,
      tier: 'nai_control',
      tag_groups_json: '["nai_v5_control"]',
      popularity: 950000,
      preserve_parens: 0,
      rail,
      source_pack: 'novelai-prompt-studio',
    });
  }

  return {
    tags,
    dsoTagCount,
    v5ControlsCount: v5ControlItems.length,
    seedPaths: {
      dsoCsv: dsoCsvSeed.relativePath,
      dsoGroups: dsoGroupsSeed.relativePath,
      dsoDict: dsoDictSeed.relativePath,
      v5Controls: v5ControlsSeed.relativePath,
      studioDictionary: toRepoRelativePosix(STUDIO_DICT_TS_PATH),
    },
  };
}

// ── 2. Curated a1111-tagcomplete Cat 5 Meta & Cat 1 Artist Whitelist ─────────

const CURATED_META_AND_CONTROLS = [
  // Cat 5 Meta — Medium & Disambiguation Parens (preserve_parens = 1)
  ['watercolor_(medium)', '水彩画风,水彩媒介,传统水彩', 'StyleQuality', 5, 1, 520000],
  ['oil_painting_(medium)', '油画质感,古典油画媒介', 'StyleQuality', 5, 1, 480000],
  ['acrylic_paint_(medium)', '丙烯厚涂,丙烯画媒介', 'StyleQuality', 5, 1, 210000],
  ['traditional_media', '传统手绘媒介,纸本手绘', 'StyleQuality', 5, 0, 610000],
  ['faux_traditional_media', '拟真手绘质感,数字仿传统媒介', 'StyleQuality', 5, 0, 180000],
  ['digital_illustration', '数字插画,板绘精绘', 'StyleQuality', 5, 0, 410000],
  ['colored_pencil_(medium)', '彩铅手绘,彩色铅笔', 'StyleQuality', 5, 1, 230000],
  ['pencil_drawing', '铅笔素描,手绘铅笔线稿', 'StyleQuality', 5, 0, 260000],
  ['graphite_(medium)', '石墨铅笔素描,素描灰阶', 'StyleQuality', 5, 1, 290000],
  ['pastel_(medium)', '粉彩画,色粉笔质感', 'StyleQuality', 5, 1, 140000],
  ['marker_(medium)', '马克笔手绘,酒精马克笔', 'StyleQuality', 5, 1, 195000],
  ['gouache_(medium)', '水粉画,不透明水彩', 'StyleQuality', 5, 1, 120000],
  ['crayon_(medium)', '蜡笔画,彩蜡质感', 'StyleQuality', 5, 1, 95000],
  ['ink_wash_painting', '水墨画,国画水墨风', 'StyleQuality', 5, 0, 240000],
  ['charcoal_(medium)', '木炭画,炭笔素描', 'StyleQuality', 5, 1, 80000],
  ['blender_(medium)', 'Blender3D渲染,三渲二模型', 'StyleQuality', 5, 1, 160000],
  ['unity3d_(medium)', 'Unity引擎渲染,3D游戏质感', 'StyleQuality', 5, 1, 110000],
  ['zbrush_(medium)', 'ZBrush高精度3D雕塑', 'StyleQuality', 5, 1, 90000],
  ['mikumikudance_(medium)', 'MMD 3D模型渲染', 'StyleQuality', 5, 1, 170000],
  ['flipnote_studio_(medium)', 'Flipnote像素涂鸦风', 'StyleQuality', 5, 1, 75000],
  ['card_(medium)', '卡牌卡面设计,实体卡牌质感', 'Composition', 5, 1, 140000],
  ['photo_(medium)', '写实摄影媒介,胶片实拍感', 'StyleQuality', 5, 1, 220000],
  ['photo_(object)', '实体照片道具', 'Environment', 5, 1, 110000],
  ['poster_(object)', '海报物品,招贴画', 'Environment', 5, 1, 130000],
  ['anime_coloring', '日式动画赛璐璐上色', 'StyleQuality', 5, 0, 560000],
  ['anime_screencap', '动画截图质感,番剧画面', 'StyleQuality', 5, 0, 490000],
  ['cel_shading', '赛璐璐平涂明暗交界', 'StyleQuality', 5, 0, 420000],
  ['painterly', '厚涂笔触感,绘画肌理', 'StyleQuality', 5, 0, 380000],
  ['impasto', '厚涂堆色肌理,油画刀质感', 'StyleQuality', 5, 0, 140000],
  ['flat_color', '平涂色块,无渐变平涂', 'StyleQuality', 5, 0, 340000],
  ['pixel_art', '像素艺术,点阵像素画', 'StyleQuality', 5, 0, 350000],
  ['vector_art', '矢量图形,扁平几何插画', 'StyleQuality', 5, 0, 120000],
  ['ukiyo-e', '浮世绘版画风', 'StyleQuality', 5, 0, 145000],
  ['nihonga', '日本传统重彩画', 'StyleQuality', 5, 0, 88000],
  ['woodblock_print', '木刻版画风格', 'StyleQuality', 5, 0, 92000],
  ['art_nouveau', '新艺术运动装饰风', 'StyleQuality', 5, 0, 175000],
  ['stained_glass', '圣堂彩绘玻璃风格', 'StyleQuality', 5, 0, 190000],
  ['mosaic_art', '马赛克拼贴艺术', 'StyleQuality', 5, 0, 82000],
  ['outrun_(style)', '蒸汽波合成器复古霓虹风', 'StyleQuality', 5, 1, 76000],
  ['toon_(style)', '美式卡通粗线风格', 'StyleQuality', 5, 1, 84000],
  ['1990s_(style)', '90年代复古赛璐璐动画风', 'ArtistEra', 5, 1, 310000],
  ['1980s_(style)', '80年代复古手绘动画风', 'ArtistEra', 5, 1, 210000],
  ['retro_artstyle', '复古怀旧画风', 'ArtistEra', 5, 0, 420000],
  // Cat 5 Meta — Resolution, Quality, Format, Typography & Layout
  ['absurdres', '超高分辨率,精细画质锚点', 'StyleQuality', 5, 0, 3200000],
  ['incredibly_absurdres', '极限超高分辨率', 'StyleQuality', 5, 0, 650000],
  ['highres', '高分辨率', 'StyleQuality', 5, 0, 5200000],
  ['lowres', '低分辨率(UC负面常见)', 'StyleQuality', 5, 0, 980000],
  ['masterpiece', '杰作,高质量锚点', 'StyleQuality', 9, 0, 2900000],
  ['best_quality', '最佳画质,高质量锚点', 'StyleQuality', 9, 0, 2800000],
  ['amazing_quality', '惊艳画质,高质量锚点', 'StyleQuality', 9, 0, 1500000],
  ['great_quality', '优秀画质', 'StyleQuality', 9, 0, 900000],
  ['very_aesthetic', '极具美感,NAI质量前缀', 'StyleQuality', 9, 0, 2600000],
  ['aesthetic', '唯美构图美学', 'StyleQuality', 9, 0, 950000],
  ['official_art', '官方原画品质', 'StyleQuality', 5, 0, 1100000],
  ['official_style', '官方美术风格还原', 'StyleQuality', 5, 0, 740000],
  ['detailed_background', '精细刻画背景', 'Environment', 5, 0, 1650000],
  ['ultra-detailed', '极致细节刻画', 'StyleQuality', 9, 0, 1400000],
  ['fine_fabric_emphasis', '精细织物纹理强调', 'StyleQuality', 9, 0, 320000],
  ['no_text', '无文字水印(渲染Text时必删)', 'StyleQuality', 5, 0, 1800000],
  ['english_text', '英文文字渲染', 'StyleQuality', 5, 0, 920000],
  ['chinese_text', '中文汉字渲染', 'StyleQuality', 5, 0, 410000],
  ['japanese_text', '日文文字渲染', 'StyleQuality', 5, 0, 680000],
  ['speech_bubble', '漫画对白气泡', 'Composition', 5, 0, 760000],
  ['thought_bubble', '思考云朵气泡', 'Composition', 5, 0, 160000],
  ['comic', '多格漫画排版', 'Composition', 5, 0, 1450000],
  ['2koma', '二格漫画分镜', 'Composition', 5, 0, 180000],
  ['3koma', '三格漫画分镜', 'Composition', 5, 0, 95000],
  ['4koma', '四格漫画分镜', 'Composition', 5, 0, 480000],
  ['silent_comic', '无对白默剧漫画', 'Composition', 5, 0, 130000],
  ['book_cover', '书籍封面构图', 'Composition', 5, 0, 210000],
  ['cover_page', '扉页封面设计', 'Composition', 5, 0, 290000],
  ['magazine_cover', '杂志封面排版', 'Composition', 5, 0, 140000],
  ['character_sheet', '角色设定三视图', 'Composition', 5, 0, 260000],
  ['reference_sheet', '设定参考表', 'Composition', 5, 0, 240000],
  ['turnaround', '人物三视图转身设定', 'Composition', 5, 0, 150000],
  ['multiple_views', '多视角拼图(单图时放UC抑制)', 'Composition', 5, 0, 840000],
  ['artist_collaboration', '多画师拼接合绘(防拆图放-1.5::)', 'StyleQuality', 5, 0, 230000],
  ['variant_set', '差分集(防拆图放UC)', 'Composition', 5, 0, 190000],
  ['bad_anatomy', '人体结构崩坏(UC负面)', 'StyleQuality', 5, 0, 1100000],
  ['bad_hands', '手部结构崩坏(UC负面)', 'StyleQuality', 5, 0, 1050000],
  ['worst_quality', '最差画质(UC负面)', 'StyleQuality', 5, 0, 1500000],
  ['bad_quality', '低劣画质(UC负面)', 'StyleQuality', 5, 0, 1350000],
  ['jpeg_artifacts', '压缩噪点伪影(UC负面)', 'StyleQuality', 5, 0, 1200000],
  ['watermark', '水印字样(UC负面)', 'StyleQuality', 5, 0, 1450000],
  ['signature', '画师签名(UC负面)', 'StyleQuality', 5, 0, 1250000],
  ['chromatic_aberration', '光学色差特效', 'Composition', 5, 0, 540000],
  ['depth_of_field', '摄影景深虚化', 'Composition', 5, 0, 1750000],
  ['bokeh', '散景光斑虚化', 'Environment', 5, 0, 620000],
  ['film_grain', '胶片颗粒质感', 'StyleQuality', 5, 0, 310000],
  ['motion_blur', '动态速度模糊', 'Composition', 5, 0, 490000],
  ['lens_flare', '镜头逆光光晕', 'Environment', 5, 0, 510000],
  ['foreshortening', '透视缩短强纵深', 'Composition', 5, 0, 440000],
  ['dutch_angle', '荷兰倾斜构图', 'Composition', 5, 0, 390000],
  ['fisheye', '鱼眼广角畸变镜头', 'Composition', 5, 0, 220000],
  ['vanishing_point', '远景灭点强透视', 'Composition', 5, 0, 160000],
  ['panorama', '全景宽幅视界', 'Composition', 5, 0, 145000],
  ['establishing_shot', '大远景交代环境镜头', 'Composition', 5, 0, 115000],
  ['empty_upper_space', '上部大留白(放书名)', 'Composition', 9, 0, 190000],
  ['negative_space', '构图负空间留白', 'Composition', 5, 0, 310000],
  ['rule_of_thirds', '三分法构图', 'Composition', 5, 0, 175000],
  ['rotational_symmetry', '旋转对称阴阳鱼构图', 'Composition', 5, 0, 140000],
  ['split_screen', '分屏对比构图', 'Composition', 5, 0, 185000],
  ['first-person_view', '第一人称视角(通用替代词)', 'Composition', 0, 0, 280000],
  ['source#', 'NAI有向互动施动者前缀', 'Action', 9, 0, 450000],
  ['target#', 'NAI有向互动受动者前缀', 'Action', 9, 0, 450000],
  ['mutual#', 'NAI双向互动作前缀', 'Action', 9, 0, 450000],
  ['year_2024', '2024年绘画流行风格锚点', 'ArtistEra', 9, 0, 980000],
  ['year_2025', '2025年绘画流行风格锚点', 'ArtistEra', 9, 0, 1120000],
  ['year_2026', '2026年绘画流行风格锚点', 'ArtistEra', 9, 0, 1180000],
];

// Curated Cat 1 Artist Whitelist (General Rail safe artists distilled from NAPS/PromptCard/Codex general presets)
const CURATED_ARTIST_WHITELIST = [
  ['artist:wlop', 'WLOP, 光影厚涂, 华丽史诗光感', 920000],
  ['artist:ask_(askzy)', 'ASK, 清透细腻日系插画, 构图高级', 890000],
  ['artist:yoneyama_mai', '米山舞, 潮流笔触与光影色散, 动感构图', 870000],
  ['artist:ciloranko', 'Ciloranko, 清爽通透二次元厚涂', 850000],
  ['artist:hiten', 'Hiten, 透明感空气光影, 细腻少女立绘', 840000],
  ['artist:mika_pikazo', 'Mika Pikazo, 高饱和潮酷流行撞色', 830000],
  ['artist:rella', 'Rella, 空灵华丽幻想构图, 精细光影', 820000],
  ['artist:loundraw', 'Loundraw, 清新青春电影空气感, 柔和光晕', 790000],
  ['artist:kantoku', '监督, 精致清亮格子裙与光影', 780000],
  ['artist:anmi', 'Anmi, 轻盈水彩感少女插画', 770000],
  ['artist:freng', 'Freng, 浓厚冷暖光影对比与华丽笔触', 760000],
  ['artist:nixeu', 'NIXEU, 写实感厚涂人像光影', 750000],
  ['artist:liduke', 'Liduke, 明日方舟主美级冷峻战术机能风', 740000],
  ['artist:chomoran', 'Chomoran, 暗调精细线条与冷冽氛围', 710000],
  ['artist:lack', 'Lack, 日系奇幻卡牌厚涂与强对比', 730000],
  ['artist:lam_(ramdayo)', 'LAM, 锐利潮流瞳色与高对比度时尚感', 720000],
  ['artist:ohisashiburi', 'Ohisashiburi, 立体感赛璐璐平涂与干练线条', 710000],
  ['artist:channel_(caststation)', 'Channel, 灵动潮流夸张表现力线条', 705000],
  ['artist:mx2j', 'Mx2j, 蔚蓝档案风明快清透平涂厚涂结合', 700000],
  ['artist:blue_gk', 'Blue GK, 清润通透人物上色', 690000],
  ['artist:momokumo', 'Momokumo, 柔和清新日系上色', 680000],
  ['artist:hyulla', 'Hyulla, 精致面部塑造与柔光', 675000],
  ['artist:eonsang', 'Eonsang, 清爽利落二次元线稿与光影', 670000],
  ['artist:misaka_12003-gou', 'Misaka 12003, 细腻柔润通透画风', 665000],
  ['artist:ningen_mame', 'Ningen Mame, 柔和梦幻色调与厚涂质感', 660000],
  ['artist:dino_(dinoartforame)', 'Dino, 明丽炫彩赛璐璐质感', 655000],
  ['artist:kase_daiki', 'Kase Daiki, 清透日系都市与光感', 650000],
  ['artist:takeshima_eku', '竹嶋えく, 清甜柔和少女漫色彩', 645000],
  ['artist:terada_tera', '寺田てら, 无线稿潮流扁平波普插画', 640000],
  ['artist:onineko', 'Onineko, 梦幻繁复童话奇幻色调', 635000],
  ['artist:morino_hon', '森仓圆/Morino Hon, 温柔日系质感', 630000],
  ['artist:pottsness', 'Pottsness, 锐利对比二次元造型', 625000],
  ['artist:takeuchi_takashi', '武内崇, 型月经典二次元人物造型', 620000],
  ['artist:koyama_hirokazu', '小山广和, 细腻清透光泽上色', 615000],
  ['artist:araki_hirohiko', '荒木飞吕彦, JOJO硬派强对比风格', 610000],
  ['artist:clamp_(circle)', 'CLAMP, 华丽复古少女漫画细长比例', 605000],
  ['artist:vincent_van_gogh', '梵高, 后印象派漩涡厚涂笔触', 600000],
  ['artist:gustav_klimt', '克里姆特, 金箔装饰主义华丽纹样', 595000],
  ['artist:alfons_mucha', '穆夏, 新艺术运动繁复花框装饰线', 590000],
  ['artist:tianliang_duohe_fangdongye', '天亮多喝防冻液, 精致华美插画光效', 585000],
  ['artist:torino_aqua', 'Torino Aqua, 极致繁花光影通透风景', 580000],
  ['artist:akakura', 'Akakura, 甜美复古洋装绘本色调', 575000],
  ['artist:bacheally', 'Bacheally, V5细腻织物与光影混搭', 570000],
  ['artist:na_tarapisu153', 'Na Tarapisu153, 清新空气感线稿上色', 565000],
  ['artist:takashima_shoa', 'Takashima Shoa, 现代柔和质感上色', 560000],
  ['artist:urotsuki_(ku9625)', 'Urotsuki, 柔和光感人物细节', 555000],
  ['artist:kanzarin', 'Kanzarin, 明快清晰日系立绘', 550000],
  ['artist:kobinbin', 'Kobinbin, 轻快通透笔触', 545000],
  ['artist:mochimochi_momo', 'Mochimochi Momo, 软萌柔和日系质感', 540000],
  ['artist:ie_(raarami)', 'Ie (Raarami), 灵动柔光混搭基底', 535000],
  ['artist:ebora', 'Ebora, 干净硬朗二次元造型', 530000],
  ['artist:atdan', 'ATDAN, 极致清透光影与细节塑造', 525000],
  ['artist:xipa', 'Xipa, 细腻柔和面部与光影', 520000],
  ['artist:takiki', 'Takiki, 明快二次元角色立绘', 515000],
  ['artist:wanke', 'Wanke, 柔和空灵唯美光影', 510000],
  ['artist:meion', 'Meion, 柔亮通透人像质感', 505000],
  ['artist:mamimi_(mamamimi)', 'Mamimi, 奇幻瑰丽色调厚涂', 500000],
  ['artist:toraishi666', 'Toraishi666, 质感厚重写实二次元', 495000],
  ['artist:kcccc', 'Kcccc, 干净通透高完成度混搭', 490000],
  ['artist:iumu', 'Iumu, 轻盈清甜二次元上色', 485000],
  ['artist:betabeet', 'Betabeet, 清爽立绘线条混搭', 480000],
  ['artist:jima', 'Jima, 温柔柔和光感混搭', 475000],
  ['artist:hagi_(ame_hagi)', 'Hagi, 通透清雅上色风格', 470000],
  ['artist:modare', 'Modare, 精致轻盈少女插画', 465000],
  ['artist:ke-ta', 'Ke-ta, 东方华丽梦幻色调', 460000],
  ['artist:piromizu', 'Piromizu, 轻小说清透水润瞳色与光影', 455000],
  ['artist:40hara', '40hara, 灵动生活感清新笔触', 450000],
  ['artist:quasarcake', 'Quasarcake, 柔亮干净动漫质感', 445000],
  ['artist:houkisei', 'Houkisei, 轻快柔和色彩搭配', 440000],
  ['artist:rei_(sanbonzakura)', 'Rei (Sanbonzakura), 浓郁笔触张力厚涂', 435000],
  ['artist:mochizuki_kei', '望月けい, 锐利尖角潮流暗色系插画', 430000],
  ['artist:yumenouchi_chiharu', 'Yumenouchi Chiharu, 梦幻精细插画', 425000],
  ['artist:akizero1510', 'Akizero1510, 细腻唯美光影', 420000],
  ['artist:binggong_asylum', 'Binggong Asylum, 冷峻精细立绘', 415000],
  ['artist:k-suwabe', 'K-Suwabe, 暗黑奇幻怪诞厚重质感', 410000],
  ['artist:okazu', 'Okazu, 古典奇幻细腻描线', 405000],
  ['artist:ogipote', 'Ogipote, 清新日系动画感立绘', 400000],
  ['artist:morikura_en', '森仓圆 (Morikura En), 通透日常少女光影', 395000],
  ['artist:menma_(enaic31)', 'Menma, 复古赛璐璐明暗对比', 390000],
  ['artist:bluethebone', 'Bluethebone, 复古戏剧张力光影', 385000],
  ['artist:sho_(sho_lwlw)', 'Sho, 利落硬朗动画线条', 380000],
  ['artist:endou_okito', 'Endou Okito, 黑白手绘传统纸面素描感', 375000],
  ['artist:ebifurya', 'Ebifurya, 经典手绘上色线稿质感', 370000],
  ['artist:reoen', 'Reoen, 重返未来1999式复古电影感', 365000],
  ['artist:xilmo', 'Xilmo, 复古油画质感二次元', 360000],
  ['artist:fkey', 'Fkey, 强烈个人笔触与氛围感', 355000],
  ['artist:potg_(piotegu)', 'POTG, 高对比立体质感', 350000],
  ['artist:vanripper', 'Vanripper, 欧美粗线条简洁高对比风', 345000],
  ['artist:horuhara', 'Horuhara, Q版简笔萌系画风', 340000],
  ['artist:massakasama', 'Massakasama, Q版圆润萌系表情包画风', 335000],
  ['artist:miratsu_(miratsu169)', 'Miratsu, 表情包Q版搞怪风', 330000],
  ['artist:diyap', 'Diyap, 嘟嘟脸Q版萌系风', 325000],
  ['artist:yutokamizu', 'Yutokamizu, 明亮清透游戏CG风', 320000],
  ['artist:doremi_(doremi4704)', 'Doremi, 蔚蓝档案明快日系CG', 315000],
  ['artist:ukai_saki', 'Ukai Saki, 立体3D质感游戏角色渲染', 310000],
  ['artist:remsrar', 'Remsrar, 高饱和霓虹音游撞色风', 305000],
  ['artist:cogecha', 'Cogecha, 复古潮流霓虹色块风', 300000],
  ['artist:kankan33333', 'Kankan33333, 视觉冲击力潮流插画', 295000],
  ['artist:nogiwa_kaede', 'Nogiwa Kaede, 黑白铅笔素描扫图质感', 290000],
  ['artist:yamamoto_souichirou', '山本崇一朗, 柔和日常漫画风', 285000],
  ['artist:tripdancer', 'Tripdancer, 油画刮刀涂抹质感', 280000],
  ['artist:96yottea', '96yottea, 冷调写实绘画质感', 275000],
  ['artist:kyezzzz', 'Kyezzzz, 厚重丙烯涂抹肌理', 270000],
  ['artist:umemaro_(siona0908)', 'Umemaro, 现代日系剧场美感', 265000],
  ['artist:kobuichi', 'こぶいち, 轻小说甜美明快画风', 260000],
  ['artist:muririn', 'むりりん, 经典日系游戏CG通透质感', 255000],
  ['artist:harada_takehito', '原田雄一, 灵动幻想RPG角色风格', 250000],
  ['artist:higashide_irodori', 'Higashide Irodori, 渐灰线稿漫画质感', 245000],
  ['artist:maki_keigo', 'Maki Keigo, 细密黑白/低饱和插画', 240000],
  ['artist:m&m_(mickey_and_mackey)', 'M&M, 复古Galgame赛璐璐质感', 235000],
  ['artist:squeaky_(artist)', 'Squeaky, 手绘美漫粗犷线条感', 230000],
  ['artist:chronozbergh', 'Chronozbergh, 硬派手绘涂鸦线稿感', 225000],
];

// ── 3. Built-In 5 Web-Novel Genres, 3 Cover Presets & Quality/UC Presets ────

const BUILTIN_RECIPES = [
  // ── 5 大网文流派预设模板 ──
  {
    recipe_key: 'genre_xianxia_cultivation',
    title: '东方玄幻仙侠预设模板（御剑灵气 × 宋唐古风）',
    recipe_kind: 'webnovel_genre',
    domain: 'xianxia',
    na_version: 'v4.5+v5',
    prompt_positive:
      'hanfu, wide sleeves, floating sword, sword, talisman, magic circle, aura, light particles, fog, floating hair, mountain, clouds, volumetric lighting, -1.5::artist collaboration::, -2::multiple views::, standing poised atop a gleaming double-edged Chinese jian hovering above a sea of mountain mist, translucent cyan spiritual qi and golden geometric Daoist runes orbiting silently in mid-air',
    prompt_negative:
      'kimono, yukata, obi, geta, haori, western knight armor, European broadsword, sci-fi lightsaber, modern clothes, multiple views, artist collaboration, turnaround, worst quality, bad quality, lowres, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      'DSO实测无 xianxia/flying_sword，必须用 hanfu + floating sword + talisman + magic circle + 英文 NLU 绑定双刃汉剑与道纹灵气，并用 UC 强制隔离日式和服与西式骑士甲。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.45,
      noise_schedule: 'karras',
      resolution: '832x1216',
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '东方玄幻',
      '仙侠',
      '御剑',
      'hanfu',
      'floating_sword',
      'magic_circle',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派预设模板',
    rail: 'general',
  },
  {
    recipe_key: 'genre_urban_supernatural_ln',
    title: '都市异能轻小说预设模板（霓虹夜战 × 现代奇幻）',
    recipe_kind: 'webnovel_genre',
    domain: 'urban_supernatural',
    na_version: 'v4.5+v5',
    prompt_positive:
      'cityscape, night, neon lights, rain, street, glowing eyes, energy, sparks, chromatic aberration, depth of field, anime coloring, dynamic angle, -1.5::artist collaboration::, -2::multiple views::, crisp light-novel illustration set in a rain-slicked modern metropolis at twilight, glowing supernatural sigils reflecting on wet asphalt and glass skyscrapers, luminous rim lighting along silhouette',
    prompt_negative:
      'medieval armor, hanfu, flat color, simple background, dated, 1990s (style), multiple views, artist collaboration, worst quality, bad quality, lowres, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      '适合都市异能、现代学院战斗与轻小说立绘；通过 neon lights + rain + chromatic aberration + luminous rim lighting 保持高对比现代感。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.4,
      noise_schedule: 'karras',
      resolution: '832x1216',
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '都市异能',
      '轻小说',
      '霓虹',
      'cityscape',
      'neon_lights',
      'anime_coloring',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派预设模板',
    rail: 'general',
  },
  {
    recipe_key: 'genre_western_fantasy_epic',
    title: '西幻史诗预设模板（圣堂巨构 × 魔导骑士）',
    recipe_kind: 'webnovel_genre',
    domain: 'western_fantasy',
    na_version: 'v4.5+v5',
    prompt_positive:
      'fantasy, castle, knight, armor, cape, magic, stained glass, ruins, dramatic lighting, volumetric lighting, painterly, depth of field, -1.5::artist collaboration::, -2::multiple views::, grand epic fantasy illustration featuring weathered stone fortresses beneath swirling storm clouds, intricate engraved plate armor and velvet cloaks illuminated by golden crepuscular rays',
    prompt_negative:
      'modern clothes, smartphone, sci-fi, neon lights, chibi, flat color, cartoon, multiple views, artist collaboration, worst quality, bad quality, lowres, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      '适合西幻史诗、奇幻剑与魔法、DND风格；painterly 搭配 volumetric lighting 降低 CFG 至 5.0 避免厚涂过烤。',
    params_json: JSON.stringify({
      sampler: 'k_dpmpp_2m_sde',
      steps: 28,
      scale: 5.0,
      cfg_rescale: 0.35,
      noise_schedule: 'karras',
      resolution: '1216x832',
      opus_free: true,
    }),
    tags_json: JSON.stringify(['西幻史诗', '奇幻', '城堡', 'fantasy', 'armor', 'stained_glass']),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派预设模板',
    rail: 'general',
  },
  {
    recipe_key: 'genre_scifi_cyberpunk',
    title: '科幻赛博预设模板（赛博义体 × 全息霓虹巨构）',
    recipe_kind: 'webnovel_genre',
    domain: 'scifi_cyberpunk',
    na_version: 'v4.5+v5',
    prompt_positive:
      'science fiction, cyberpunk, cyborg, neon lights, hologram, cityscape, rain, night, mechanical, glowing, backlighting, dutch angle, -1.5::artist collaboration::, -2::multiple views::, high-contrast cyberpunk nocturnal scene with rain-streaked glass megastructures, cyan and magenta holographic interfaces reflecting across matte-carbon tactical gear and sleek cybernetic seams',
    prompt_negative:
      'medieval, wooden pavilion, parchment, pastoral, bright noon daylight, rustic, chibi, multiple views, artist collaboration, worst quality, bad quality, lowres, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      '适合赛博朋克、星际科幻、近未来机械义体；利用 dutch angle 与冷暖霓虹对比增强压迫感与科技尺度。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.45,
      noise_schedule: 'karras',
      resolution: '1216x832',
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '科幻赛博',
      '赛博朋克',
      '全息',
      'cyberpunk',
      'hologram',
      'science_fiction',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派预设模板',
    rail: 'general',
  },
  {
    recipe_key: 'genre_ancient_mystery',
    title: '悬疑古风预设模板（雨夜廊檐 × 宋明汉服冷暖明暗）',
    recipe_kind: 'webnovel_genre',
    domain: 'ancient_mystery',
    na_version: 'v4.5+v5',
    prompt_positive:
      'hanfu, chinese clothes, oil-paper umbrella, paper lantern, pavilion, bamboo forest, night, rain, fog, chiaroscuro, sidelighting, backlighting, moonlight, -1.5::artist collaboration::, -2::multiple views::, rain-drenched Song-dynasty courtyard beneath curved dark-tiled timber eaves at midnight, cold silver moonlight slicing through wet bamboo leaves against the solitary warm amber glow of a hanging paper lantern',
    prompt_negative:
      'kimono, yukata, obi, geta, haori, katana, samurai, japanese torii, modern clothes, bright cheerful daylight, multiple views, artist collaboration, worst quality, bad quality, lowres, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      '适合悬疑古风、江湖探案、朝堂权谋；必须锁死 kimono/obi/katana 排斥词并使用油纸伞+灯笼+月光冷暖明暗对照。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.45,
      noise_schedule: 'karras',
      resolution: '1216x832',
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '悬疑古风',
      '古风',
      '宋制汉服',
      'hanfu',
      'oil-paper_umbrella',
      'chiaroscuro',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派预设模板',
    rail: 'general',
  },
  {
    recipe_key: 'genre_urban_noir_clueboard',
    title: '现代都市悬疑线索板预设（红线软木板 × 百叶窗霓虹）',
    recipe_kind: 'webnovel_genre',
    domain: 'urban_noir',
    na_version: 'v4.5+v5',
    prompt_positive:
      'detective, trench coat, office, dark room, bulletin board, window blinds, desk, desk lamp, papers, newspaper, coffee mug, neon lights, night, rain, chiaroscuro, sidelighting, a cluttered cork bulletin board pinned with black-and-white surveillance photos linked by taut red threads, warm brass desk lamp contrasting with cold cyan rain-streaked neon slicing through venetian blinds',
    prompt_negative:
      'bright daylight, pastel colors, clean minimalist room, chibi, multiple views, artist collaboration, worst quality, bad quality, lowres, bad anatomy',
    char_captions_json: '[]',
    nlu_notes:
      'DSO无 cork_board/red_thread，必须用 bulletin board + window blinds + 英文 NLU 线索板短句组合；如需海报文字须置 tag_hint_qt=0。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.4,
      noise_schedule: 'karras',
      resolution: '1216x832',
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '都市悬疑',
      '线索板',
      '侦探',
      'bulletin_board',
      'window_blinds',
      'chiaroscuro',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '5大网文流派扩展模板',
    rail: 'general',
  },

  // ── 封面三大平台构图预设 ──
  {
    recipe_key: 'cover_qidian_tomato_3x4',
    title: '起点 / 番茄 3:4 竖版书封构图预设（顶15%底12%安全区 × 100px缩略高反差）',
    recipe_kind: 'cover_preset',
    domain: 'cover_qidian_tomato',
    na_version: 'v4.5+v5',
    prompt_positive:
      '1girl, upper body, book cover, empty upper space, negative space, off-center composition, rule of thirds, clean focus, rim lighting, dramatic lighting, looking at viewer, -1.5::artist collaboration::, -2::multiple views::, high-contrast focal silhouette framed in the lower-two-thirds with an uncluttered atmospheric upper zone reserved for bold platform cover typography, no text',
    prompt_negative:
      'text, letters, watermark, signature, logo, cluttered top edge, cropped head, multiple views, artist collaboration, lowres, worst quality, bad quality, bad anatomy',
    char_captions_json: '[]',
    nlu_notes:
      '起点/番茄 3:4 封面规范：顶部 15% 避让分类角标、底部 12% 避让字数统计栏；确保 100px 手机端列表缩略图下主体轮廓一眼可读。默认 832x1216（<=1MP Opus 0-Anlas），出口可本地 Real-ESRGAN 2x 至 1664x2432。',
    params_json: JSON.stringify({
      resolution: '832x1216',
      aspect: '3:4 / 2:3',
      safe_area: { top_reserved_pct: 15, bottom_reserved_pct: 12, thumb_check_px: 100 },
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '书封',
      '起点',
      '番茄',
      '封面构图',
      'book_cover',
      'rim_lighting',
      'negative_space',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '封面三大平台构图预设',
    rail: 'general',
  },
  {
    recipe_key: 'cover_light_novel_b6',
    title: '日系轻小说 B6 书封构图预设（主视觉中心 × 腰封留白）',
    recipe_kind: 'cover_preset',
    domain: 'cover_light_novel',
    na_version: 'v4.5+v5',
    prompt_positive:
      '1girl, cowboy shot, book cover, cover page, empty upper space, depth of field, vibrant colors, crisp lineart, light particles, dynamic pose, looking at viewer, -1.5::artist collaboration::, -2::multiple views::, transparent airy light-novel cover illustration with clean sky or soft bokeh upper margin for title placement and calm lower band for obi strip clearance, no text',
    prompt_negative:
      'text, letters, barcode, watermark, signature, logo, multiple views, artist collaboration, muddy colors, lowres, worst quality, bad quality',
    char_captions_json: '[]',
    nlu_notes:
      '日系轻小说 B6（刺猬猫/轻库/实体 B6）封面规范：上部保留书名视觉中心留白，底部 18% 预留腰封（Obi）与书脊中轴安全区，强调清透空气光影与角色动态感。',
    params_json: JSON.stringify({
      resolution: '832x1216',
      aspect: '2:3 (B6)',
      safe_area: { top_title_zone_pct: 22, bottom_obi_reserved_pct: 18, spine_margin_pct: 5 },
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '书封',
      '轻小说',
      'B6封面',
      'book_cover',
      'cover_page',
      'depth_of_field',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '封面三大平台构图预设',
    rail: 'general',
  },
  {
    recipe_key: 'cover_jjwxc_aesthetic',
    title: '晋江言情 / 古风高雅书封构图预设（大留白意境 × 雅致排版）',
    recipe_kind: 'cover_preset',
    domain: 'cover_jjwxc',
    na_version: 'v4.5+v5',
    prompt_positive:
      '1girl, wide shot, book cover, watercolor (medium), soft lighting, empty upper space, negative space, muted palette, falling petals, poetic atmosphere, looking afar, -1.5::artist collaboration::, -2::multiple views::, serene high-aesthetic editorial illustration with expansive misty negative space on the upper and right quadrant for vertical calligraphy title overlay, no text',
    prompt_negative:
      'text, letters, neon colors, harsh flash, cluttered background, chibi, multiple views, artist collaboration, watermark, signature, lowres, worst quality',
    char_captions_json: '[]',
    nlu_notes:
      '晋江言情/古风高雅书封规范：大面积水彩留白（上方与右侧适合竖排书法标题），低饱和高级色板与诗意意境；默认输出干净无字底图叠加 Konva 无损矢量书名。',
    params_json: JSON.stringify({
      resolution: '832x1216',
      aspect: '3:4',
      safe_area: { top_reserved_pct: 28, right_vertical_title_pct: 22 },
      opus_free: true,
    }),
    tags_json: JSON.stringify([
      '书封',
      '晋江',
      '言情封面',
      '古风留白',
      'watercolor_(medium)',
      'negative_space',
    ]),
    source_doc: 'Closure-W9B-Builtin',
    source_section: '封面三大平台构图预设',
    rail: 'general',
  },

  // ── NAPS / NovelAI 官方质量与 UC 基线配方 ──
  {
    recipe_key: 'official_v5_quality_uc_baseline',
    title: 'NovelAI V5 官方质量与防崩坏 UC 基线配方（不含露骨词）',
    recipe_kind: 'quality_uc',
    domain: 'quality_uc',
    na_version: 'v5',
    prompt_positive: 'high complexity, very aesthetic, masterpiece, no text',
    prompt_negative:
      'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page, @_@, mismatched pupils, glowing eyes, bad anatomy, bad hands, artist collaboration, variant set, turnaround',
    char_captions_json: '[]',
    nlu_notes:
      'V5 Full / Curated 黄金参数窗：Steps 23–28（Effort Medium 锁死 14 步），CFG 5.0–6.0（水彩厚涂 3.5–5.0），cfg_rescale 0.3–0.7，Noise 固定 karras。若画面需要渲染 Text: 文字，必须去除 no text 并从 UC 剔除 text/comic。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.45,
      noise_schedule: 'karras',
      dynamic_thresholding: false,
    }),
    tags_json: JSON.stringify([
      'V5质量词',
      '负面预设',
      'UC',
      'masterpiece',
      'very_aesthetic',
      'high_complexity',
    ]),
    source_doc: 'NAPS-AutoPrompt',
    source_section: 'V5 Official Quality & UC',
    rail: 'general',
  },
  {
    recipe_key: 'official_v45_quality_uc_baseline',
    title: 'NovelAI V4.5 官方质量与 Human Focus UC 基线配方',
    recipe_kind: 'quality_uc',
    domain: 'quality_uc',
    na_version: 'v4.5',
    prompt_positive: 'very aesthetic, masterpiece, no text',
    prompt_negative:
      'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page, @_@, mismatched pupils, glowing eyes, bad anatomy, bad hands',
    char_captions_json: '[]',
    nlu_notes:
      'V4.5 Full 适合搭配 CRef（Strength=1.0, Fidelity=0.50–0.78，互斥 Vibe）；Steps 23–28，CFG 5.0–6.0，cfg_rescale 0.0–0.3。',
    params_json: JSON.stringify({
      sampler: 'k_euler_ancestral',
      steps: 28,
      scale: 5.5,
      cfg_rescale: 0.2,
      noise_schedule: 'karras',
      dynamic_thresholding: false,
    }),
    tags_json: JSON.stringify(['V4.5质量词', 'Human_Focus', 'UC', 'masterpiece', 'very_aesthetic']),
    source_doc: 'NAPS-AutoPrompt',
    source_section: 'V4.5 Official Quality & UC',
    rail: 'general',
  },
];

// ── 4. DOCX General-Rail Parser & Distiller ──────────────────────────────────

function extractParaLines(pXml) {
  const withNl = pXml.replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n');
  let out = '';
  for (const m of withNl.matchAll(/(<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|\n)/g)) {
    if (m[1] === '\n') out += '\n';
    else {
      out += m[2]
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'");
    }
  }
  return out
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function isLikelyRecipeTitle(line) {
  if (!line || line.length > 48) return false;
  if (
    /^(char\d+|负面|设置|Steps:|Sampler:|Prompt Guidance|Undesired|原版|附带|翻译|改编后|Tag版本|http|ps[:：]|PS\d|[1-8]，|—+)/i.test(
      line,
    )
  ) {
    return false;
  }
  if (/,/.test(line) && /[a-zA-Z]{3,}/.test(line)) return false;
  return /[\u4e00-\u9fff]/.test(line) && !/^\{|^\[|^\d+(?:\.\d+)?::/.test(line);
}

function classifyDocxRecipeKindAndDomain(h0, h1, h2, h3, title) {
  const joined = `${h0} ${h1} ${h2} ${h3} ${title}`;
  if (/常用画师组|各种风格|画风搜集/.test(joined)) {
    return { recipe_kind: 'artist_style', domain: 'style' };
  }
  if (/质量词/.test(joined)) {
    return { recipe_kind: 'quality_uc', domain: 'quality_uc' };
  }
  if (/视角与打光/.test(joined)) {
    if (/光|影|色|日|夜|灯|暗|亮/.test(title)) {
      return { recipe_kind: 'lighting_color', domain: 'lighting' };
    }
    return { recipe_kind: 'composition', domain: 'composition' };
  }
  if (/漫画展示|koma|格漫画/i.test(joined)) {
    return { recipe_kind: 'comic_koma', domain: 'comic_koma' };
  }
  if (h0 === '自然语言') {
    return { recipe_kind: 'natural_language', domain: 'hybrid_nlu' };
  }
  if (/中国/.test(h2) || /汉服|旗袍|仙侠|道士|武侠|侠客|唐装/.test(title)) {
    return { recipe_kind: 'scene_costume', domain: 'chinese_costume' };
  }
  if (/西幻|魔法|野族|中近世纪/.test(h2)) {
    return { recipe_kind: 'scene_costume', domain: 'western_fantasy' };
  }
  if (/未来科幻/.test(h2)) {
    return { recipe_kind: 'scene_costume', domain: 'scifi' };
  }
  return { recipe_kind: 'scene_costume', domain: h2 || h1 || h0 || 'general' };
}

function parseDocxSettingLine(paramLines) {
  const joined = paramLines.join(' ');
  const out = {};
  const steps = joined.match(/Steps:\s*(\d+)/i);
  if (steps) out.steps = Number(steps[1]);
  const sampler = joined.match(/Sampler:\s*([a-z0-9_ ()+-]+)/i);
  if (sampler) out.sampler = sampler[1].trim();
  const cfg = joined.match(/Prompt Guidance:\s*([0-9.]+)/i);
  if (cfg) out.scale = Number(cfg[1]);
  const rescale = joined.match(/Prompt Guidance Rescale:\s*([0-9.]+)/i);
  if (rescale) out.cfg_rescale = Number(rescale[1]);
  return out;
}

function parseGlossaryLines(lines, category, extraTagsMap) {
  const items = [];
  for (const line of lines) {
    const m = line.match(/^([a-zA-Z0-9 _/+()-]+)[：:]\s*(.+)$/);
    if (!m) continue;
    const rawKey = m[1].trim();
    const desc = m[2].trim();
    if (!rawKey || !desc || isSensitiveText(`${rawKey} ${desc}`)) continue;
    items.push({ tag: rawKey, desc });
    // Also enrich single clean tag names into visual_tags if applicable
    if (!rawKey.includes('+') && !rawKey.includes('xxx') && !rawKey.includes('/')) {
      const cleanTag = rawKey.replace(/\([^)]*\)/g, '').trim();
      const tagNorm = normalizeTagKey(cleanTag);
      if (tagNorm && !isSensitiveText(tagNorm)) {
        const shortZh = desc.split(/[，,。；;]/)[0].trim();
        if (shortZh) {
          extraTagsMap.set(tagNorm, {
            tag_norm: tagNorm,
            tag_space: toSpaceTagKey(cleanTag),
            zh_name: shortZh,
            zh_aliases: shortZh,
            wiki_summary: desc.slice(0, 220),
            category,
          });
        }
      }
    }
  }
  return items;
}

async function parseCodexDocx(docSpec, extraTagsMap) {
  if (!docSpec.filePath || !fs.existsSync(docSpec.filePath)) {
    return {
      present: false,
      recipes: [],
      glossary: { camera: [], lighting: [], color: [] },
      stats: { rawParas: 0 },
    };
  }

  const buf = fs.readFileSync(docSpec.filePath);
  // Sanity-check raw text readability via mammoth alongside structured XML parsing via jszip
  const mammothRes = await mammoth.extractRawText({ buffer: buf });
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml').async('string');
  const pMatches = [...xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)];

  let h0 = '';
  let h1 = '';
  let h2 = '';
  let h3 = '';
  let eraPeriod = '';
  let cur = null;
  let seq = 0;

  const rawEntries = [];
  const glossary = { camera: [], lighting: [], color: [] };
  let activeGlossaryKind = null;

  function flush() {
    if (cur && (cur.lines.length > 0 || cur.chars.length > 0)) {
      rawEntries.push(cur);
    }
    cur = null;
  }

  for (const m of pMatches) {
    const inner = m[1];
    const st = inner.match(/<w:pStyle\s+w:val="([^"]+)"/)?.[1] || 'Normal';
    if (['3', '6', '7', '8'].includes(st)) continue; // skip Word TOC paragraphs
    const outLvl = inner.match(/<w:outlineLvl\s+w:val="([^"]+)"/)?.[1];
    const lines = extractParaLines(inner);
    if (lines.length === 0) continue;

    if (outLvl !== undefined && Number(outLvl) <= 3) {
      flush();
      activeGlossaryKind = null;
      eraPeriod = '';
      const heading = lines.join(' ');
      const lvl = Number(outLvl);
      if (lvl === 0) {
        h0 = heading;
        h1 = '';
        h2 = '';
        h3 = '';
      } else if (lvl === 1) {
        h1 = heading;
        h2 = '';
        h3 = '';
      } else if (lvl === 2) {
        h2 = heading;
        h3 = '';
      } else if (lvl === 3) {
        h3 = heading;
      }
      continue;
    }

    // Skip foreword / site links / footer / copyrighted fanart OC sections / underwear subsection
    if (
      h0 === '一些前言' ||
      h0 === '法典相关网站' ||
      h0 === '页尾' ||
      h0 === 'OC杂项' ||
      h1 === '编纂者OC' ||
      h1 === '编纂者oc二则' ||
      h2.includes('内衣')
    ) {
      continue;
    }

    for (const line of lines) {
      if (/^—+以下正文—+$/.test(line)) continue;
      if (/^(?:ps[:：]|注意[:：])/i.test(line)) continue;

      if (h1 === '编纂者常用画师组' && /^NAI\d+(?:\.\d+)?时期/.test(line)) {
        flush();
        eraPeriod = line.replace(/[：:]$/, '').trim();
        continue;
      }

      if (h1 === '视角与打光') {
        if (line === '常规视角tag') {
          flush();
          activeGlossaryKind = 'camera';
          continue;
        }
        if (line === '常规光影tag') {
          flush();
          activeGlossaryKind = 'lighting';
          continue;
        }
        if (line === '常规色彩tag') {
          flush();
          activeGlossaryKind = 'color';
          continue;
        }
      }

      if (activeGlossaryKind) {
        if (/^[a-zA-Z0-9 _/+()-]+[：:]/.test(line)) {
          const cat = activeGlossaryKind === 'camera' ? 'Composition' : 'Environment';
          glossary[activeGlossaryKind].push(...parseGlossaryLines([line], cat, extraTagsMap));
          continue;
        } else {
          activeGlossaryKind = null;
        }
      }

      if (/^char\d+[：:]/i.test(line)) {
        if (!cur) {
          cur = {
            h0,
            h1,
            h2,
            h3,
            eraPeriod,
            title: h3 || h2 || h1 || h0,
            lines: [],
            chars: [],
            neg: [],
            params: [],
            notes: [],
          };
        }
        cur.chars.push(line);
        continue;
      }

      if (/^(?:负面提示词|负面)[：:]?/i.test(line)) {
        if (!cur) {
          cur = {
            h0,
            h1,
            h2,
            h3,
            eraPeriod,
            title: h3 || h2 || h1 || h0,
            lines: [],
            chars: [],
            neg: [],
            params: [],
            notes: [],
          };
        }
        const cleaned = line.replace(/^(?:负面提示词|负面)[：:]?\s*/i, '');
        if (cleaned) cur.neg.push(cleaned);
        cur.expectNeg = !cleaned;
        continue;
      }

      if (cur?.expectNeg) {
        cur.neg.push(line);
        cur.expectNeg = false;
        continue;
      }

      if (/^(?:设置|Steps:|Sampler:|Prompt Guidance|Undesired Content Strength)/i.test(line)) {
        if (!cur) {
          cur = {
            h0,
            h1,
            h2,
            h3,
            eraPeriod,
            title: h3 || h2 || h1 || h0,
            lines: [],
            chars: [],
            neg: [],
            params: [],
            notes: [],
          };
        }
        cur.params.push(line);
        continue;
      }

      if (/^(?:附带翻译|翻译|附带一点翻译)[：:]?/i.test(line)) {
        if (cur) cur.notes.push(line.replace(/^(?:附带翻译|翻译|附带一点翻译)[：:]?\s*/i, ''));
        continue;
      }

      if (
        /^(?:原Tag|原版(?:部分内容|动作|服装|人物)?|改编后|Tag版本改编后|其他版本\d*|其[一二三]|[23]版|附带tag)[：:]?$/i.test(
          line,
        )
      ) {
        if (cur && /其他版本|其[一二三]|[23]版/.test(line)) {
          const baseTitle = cur.title.replace(/\s*\([^)]+\)$/, '');
          flush();
          cur = {
            h0,
            h1,
            h2,
            h3,
            eraPeriod,
            title: `${baseTitle} (${line})`,
            lines: [],
            chars: [],
            neg: [],
            params: [],
            notes: [],
          };
        } else if (cur && /^附带tag$/i.test(line)) {
          cur.inExtraTag = true;
        }
        continue;
      }

      if (/^(?:原Tag|原版(?:自然语言)?|改编后|Tag版本改编后)[：:]/i.test(line)) {
        if (!cur) {
          cur = {
            h0,
            h1,
            h2,
            h3,
            eraPeriod,
            title: h3 || h2 || h1 || h0,
            lines: [],
            chars: [],
            neg: [],
            params: [],
            notes: [],
          };
        }
        cur.lines.push(
          line.replace(/^(?:原Tag|原版(?:自然语言)?|改编后|Tag版本改编后)[：:]\s*/i, ''),
        );
        continue;
      }

      if (
        h1 === '编纂者常用画师组' &&
        (/^[1-8]，/.test(line) || (eraPeriod === 'NAI3时期' && !cur))
      ) {
        flush();
        const hasNum = /^[1-8]，/.test(line);
        const num = hasNum ? line[0] : '1';
        const prefix = eraPeriod || (docSpec.key === 'n5' ? 'NAI5时期' : 'NAI4.5时期');
        cur = {
          h0,
          h1,
          h2,
          h3,
          eraPeriod,
          title: `${prefix}常用画师组 #${num}`,
          lines: [hasNum ? line.slice(2) : line],
          chars: [],
          neg: [],
          params: [],
          notes: [],
        };
        continue;
      }

      if (isLikelyRecipeTitle(line) && h0 !== '自然语言') {
        flush();
        cur = {
          h0,
          h1,
          h2,
          h3,
          eraPeriod,
          title: line,
          lines: [],
          chars: [],
          neg: [],
          params: [],
          notes: [],
        };
        continue;
      }

      // Natural language section entries start on 原Tag / standalone prose blocks
      if (h0 === '自然语言' && cur && cur.notes.length > 0 && !/^(?:翻译|改编)/.test(line)) {
        flush();
      }

      if (!cur) {
        cur = {
          h0,
          h1,
          h2,
          h3,
          eraPeriod,
          title: h3 || h2 || h1 || h0,
          lines: [],
          chars: [],
          neg: [],
          params: [],
          notes: [],
        };
      }
      if (!cur.inExtraTag) {
        cur.lines.push(line);
      } else if (isSensitiveText(line)) {
        cur.hasSensitiveExtra = true;
      } else {
        cur.lines.push(line);
      }
    }
  }
  flush();

  const recipes = [];
  const seenPrompts = new Set();

  for (const entry of rawEntries) {
    if (entry.hasSensitiveExtra) continue;
    const rawPos = sanitizeInlinePromptNoise(entry.lines.join(', '));
    const rawNeg = sanitizeNegativePrompt(entry.neg.join(', '));
    const charsClean = entry.chars.map((c) => sanitizeInlinePromptNoise(c));
    const notesClean = entry.notes.join(' | ');
    const sectionPath = [entry.h0, entry.h1, entry.h2, entry.h3].filter(Boolean).join(' > ');
    const joinedCheck = [entry.title, rawPos, rawNeg, ...charsClean, notesClean, sectionPath].join(
      ' ',
    );

    // Strict fail-closed check: never insert explicit or sensitive entries into general recipes
    if (!rawPos && charsClean.length === 0) continue;
    if (isSensitiveText(joinedCheck)) continue;

    // Deduplicate identical recipes across N4.5/N5 shared sections (preserving first/version-specific)
    const dedupeKey = `${docSpec.key}::${rawPos.slice(0, 160)}::${charsClean.join('|').slice(0, 100)}`;
    if (seenPrompts.has(dedupeKey)) continue;
    seenPrompts.add(dedupeKey);

    seq += 1;
    const { recipe_kind, domain } = classifyDocxRecipeKindAndDomain(
      entry.h0,
      entry.h1,
      entry.h2,
      entry.h3,
      entry.title,
    );
    let naVersion = docSpec.naVersion;
    if (/NAI5/.test(entry.eraPeriod)) naVersion = 'v5';
    else if (/NAI4\.5/.test(entry.eraPeriod)) naVersion = 'v4.5';
    else if (/NAI3/.test(entry.eraPeriod)) naVersion = 'v3';

    const extractedTags = rawPos
      .split(/[,，]/)
      .map((t) =>
        t
          .replace(/^[0-9.\-+:]+::|::$/g, '')
          .replace(/[{}[\]]/g, '')
          .trim(),
      )
      .filter((t) => t && t.length <= 42)
      .slice(0, 12);

    const parsedParams = parseDocxSettingLine(entry.params);

    recipes.push({
      recipe_key: `${docSpec.key}_codex_${String(seq).padStart(4, '0')}`,
      title: entry.title.slice(0, 100),
      recipe_kind,
      domain,
      na_version: naVersion,
      prompt_positive: rawPos,
      prompt_negative: rawNeg,
      char_captions_json: JSON.stringify(charsClean),
      nlu_notes: notesClean.slice(0, 500),
      params_json: JSON.stringify(parsedParams),
      tags_json: JSON.stringify(extractedTags),
      source_doc: docSpec.sourceDoc,
      source_section: sectionPath,
      rail: 'general',
    });
  }

  return {
    present: true,
    recipes,
    glossary,
    stats: {
      rawChars: mammothRes.value.length,
      rawEntries: rawEntries.length,
      cleanRecipes: recipes.length,
      filteredOut: rawEntries.length - recipes.length,
    },
  };
}

// ── 5. Distilled Technique & Pitfall Guides (N4.5 + N5 + Closure) ───────────

function buildDistilledGuides({ n45Glossary, n5Glossary }) {
  const formatGlossary = (items) => items.map((x) => `${x.tag}：${x.desc}`);

  const cameraRules =
    n45Glossary.camera.length > 0
      ? formatGlossary(n45Glossary.camera)
      : [
          'wide shot：广角镜头，缩小人物比例以展示更多背景空间',
          'cowboy shot：七分身牛仔景别（大腿中部以上），平衡神态与服饰展示',
          'fisheye：鱼眼镜头，产生夸张近大远小透视张力',
          'close-up：面部或主体特写，一般能有效改善远景人脸糊化问题',
          'dutch angle：荷兰斜角构图，倾斜地平线打破呆板居中并制造紧张感',
          'vanishing point：远景灭点透视',
          'panorama：全景超宽视角，环境叙事感强于 wide shot',
          'foreshortening：正前缩距透视，强化肢体或兵器向镜头伸出的立体张力',
        ];

  const lightingRules =
    n45Glossary.lighting.length > 0
      ? formatGlossary(n45Glossary.lighting)
      : [
          'high contrast：高对比度，拉开画面暗部与亮部明暗层次',
          'bokeh / blurry foreground：前景虚化与散景光斑，显著增强空间纵深',
          'lens flare：镜头光晕炫光',
          'cinematic lighting：电影级氛围布光',
          'see-through silhouette：透视光照射半透明材质（如纱裙/幕帘）形成的轮廓剪影',
          'light particles：浮尘光粒特效',
          'volumetric lights：体积光（丁达尔效应光束，常用于窗光/林间穿射）',
          'backlighting / sidelighting：逆光与侧光，适合塑造边缘轮廓光',
          'chiaroscuro：强烈明暗对照（戏剧化悬疑/对峙布光）',
          'rim lighting：边缘轮廓光，将角色从暗背景中剥离出来',
          'dappled sunlight：斑驳阳光（树荫叶隙光影，实测表现优异）',
          'sunshine through window：透过窗户射入室内的阳光光束',
        ];

  const colorRules =
    n45Glossary.color.length > 0
      ? formatGlossary(n45Glossary.color)
      : [
          'xxx theme：色调主题锚点（如 blue theme 让画面主色调向蓝色偏移）',
          'monochrome / black and white：黑白单色画面，常用于轻小说内页黑白插图',
          'limited palette：有限调色板，收敛杂色提升高级感与插画统一性',
          'greyscale：纯灰度去色',
          'spot color：局部点缀色（黑白主调中保留单一鲜明色彩焦点）',
          'ff gradient：彩色渐变滤镜',
        ];

  const n5HighlightCount =
    n5Glossary.camera.length + n5Glossary.lighting.length + n5Glossary.color.length;

  return [
    // ── Distilled from N4.5所长常规法典 ──
    {
      guide_key: 'guide_n45_artist_mix_and_brackets',
      title: 'N4.5 画师串混搭与括号/数值权重配比指南',
      topic: 'artist_mix',
      na_version: 'v4.5',
      summary:
        '蒸馏自《N4.5所长常规法典》编纂者常用画师组（NAI4.5 5组与 NAI3 8组）：N4.5 期同时兼容 {} / [] 与 :: 数值权重，但多层花括号易引起过烤或结构撕裂，建议统一归一化为闭合的 weight::artist:name:: 形式，并结合 year 2024 / year 2025 稳定年代画风底盘。',
      rules_json: JSON.stringify([
        '多位画师混用时采用主次配比：主画师 0.8–1.2，辅画师 0.5–0.8，过强势画师压至 0.5–0.7。',
        '闭合 :: 前保留 1 个空格（如 0.8::artist:name ::），防止结尾带数字的画师 ID 粘连误判。',
        '若发现多画师互相排斥导致裂图拼接，注入 -3::artist collaboration:: 或 -1.5::artist collaboration::, -2::multiple views::。',
        '年代锚点 year 2024 / year 2025 可显著拉齐多位不同时代画师的现代上色水准。',
      ]),
      examples_json: JSON.stringify([
        '0.7::artist:freng::, 0.7::artist:modare::, 1.0::artist:blue gk::, year 2024, year 2025, -1.5::artist collaboration::',
      ]),
      source_doc: 'N4.5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n45_camera_perspective_rules',
      title: '构图、景别、视角与镜头规则完整速查（N4.5 常规法典蒸馏）',
      topic: 'composition_camera',
      na_version: 'v4.5+v5',
      summary:
        '完整蒸馏自《N4.5所长常规法典》“视角与打光 -> 常规视角tag”及 40+ 分割/对称/透视构图案例：明确景别（wide shot / cowboy shot / close-up）、机位（from above / from below / dutch angle）与透视拉伸（fisheye / foreshortening）对人物比例与背景展示的决定性作用。',
      rules_json: JSON.stringify(cameraRules),
      examples_json: JSON.stringify([
        '半身叙事推荐：cowboy shot, from side, depth of field, blurry foreground',
        '大场景气势推荐：wide shot, from below, foreshortening, vanishing point',
        '镜像对立构图：split screen, rotational symmetry, water reflection',
      ]),
      source_doc: 'N4.5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n45_lighting_color_material_rules',
      title: '光影、色彩、材质与氛围配方规则完整速查（N4.5 常规法典蒸馏）',
      topic: 'lighting_color',
      na_version: 'v4.5+v5',
      summary:
        '完整蒸馏自《N4.5所长常规法典》“视角与打光 -> 常规光影tag / 常规色彩tag”与“各种风格”：覆盖冷暖双光、斑驳阳光（dappled sunlight）、体积光（volumetric lights）、明暗对照（chiaroscuro）、边缘轮廓光（rim lighting）及有限色板/水彩/油画/水墨材质锚点。',
      rules_json: JSON.stringify([...lightingRules, ...colorRules]),
      examples_json: JSON.stringify([
        '冷暖悬疑光影：night, backlighting, chiaroscuro, moonlight, warm amber lantern light contrasting with cold silver moonlight',
        '林荫通透日常：day, dappled sunlight, light particles, bokeh, soft lighting, watercolor (medium)',
        '水墨黑白氛围：monochrome, limited palette, ink wash painting, traditional media, high contrast',
      ]),
      source_doc: 'N4.5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n45_quality_and_uc_pitfalls',
      title: '质量词模板与 N4.5→N5 废词避坑指南（N4.5 质量词实测蒸馏）',
      topic: 'quality_controls',
      na_version: 'v4.5',
      summary:
        '蒸馏自《N4.5所长常规法典》“质量词”与“各种风格”编纂注记：法典明确标记多套早期 SD/N3 时代流传的质量词（如 8k wallpaper、unity、ray tracing、repeating the great）在 NovelAI T5 架构下实际几乎无效或会干扰画风，应当替换为精简官方质量前缀与定向负面词。',
      rules_json: JSON.stringify([
        '避坑 1：剔除 4k / 8k wallpaper / ray tracing / unreal engine / extremely detailed cg unity 等 SD 伪造质量噪声词。',
        '避坑 2：不要与软件自带 Quality Toggle 预设重复堆叠 masterpiece / best quality / very aesthetic，以免权重过饱和。',
        '避坑 3：若需保留文字渲染（Text:），严禁在质量后缀保留 no text。',
        '避坑 4：材质与风格词如 watercolor (medium)、oil painting (medium)、fine fabric emphasis 必须保留消歧括号。',
      ]),
      examples_json: JSON.stringify([
        'V4.5 精简正质量：very aesthetic, masterpiece, absurdres',
        'V4.5 常规UC避坑：lowres, artistic error, worst quality, bad quality, jpeg artifacts, multiple views, artist collaboration, bad anatomy, bad hands',
      ]),
      source_doc: 'N4.5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n45_nlu_and_chinese_costume',
      title: '古风汉服防和服漂移与自然语言短句改写规则（N4.5 自然语言/中国服饰蒸馏）',
      topic: 'hybrid_syntax',
      na_version: 'v4.5+v5',
      summary:
        '蒸馏自《N4.5所长常规法典》“民族特色服饰 -> 中国”与“自然语言”对照案例：单独输入 hanfu / chinese clothes 极易向日式和服（kimono/obi）漂移，必须配合宋/唐/明制形制特征（aoqun / mamianqun / pankou / hair stick / tassel / oil-paper umbrella）、紧凑英文介词短语及强力防和服 UC。',
      rules_json: JSON.stringify([
        '汉服核心锚点：hanfu, chinese clothes, wide sleeves, sash, hair stick, tassel, chinese knot, oil-paper umbrella, aoqun, mamianqun, pankou。',
        '防和服漂移必配 UC：kimono, yukata, obi, geta, haori, katana, samurai, japanese torii。',
        '色-物死锁绑定：把“红簪蓝衫白玉佩”写成完整介词短语 wearing a dark indigo cross-collar hanfu with a white jade hairpin，绝不拆散为逗号裸色词。',
      ]),
      examples_json: JSON.stringify([
        'hanfu, wide sleeves, wearing a layered Song-dynasty cross-collar silk hanfu with a narrow knotted waist sash and a plain white jade hairpin | UC: kimono, yukata, obi, geta, haori',
      ]),
      source_doc: 'N4.5所长常规法典',
      rail: 'general',
    },

    // ── Distilled from N5所长常规法典 ──
    {
      guide_key: 'guide_n5_artist_decimal_and_anti_split',
      title: 'N5 画师小数权重区间与单幅防拆图（Anti-Split）指南',
      topic: 'artist_mix',
      na_version: 'v5',
      summary:
        '蒸馏自《N5所长常规法典》“编纂者常用画师组（NAI5时期）”与“画风搜集”：V5（2.5× U-Net + 多语 T5）对画师权重极度敏感，小数权重区间收敛到 0.40–0.85（法典统计 :: 用法已反超 {} 达 3.55–4.9×），同时高频使用正向内嵌负权重 -1::simple illustration, flat color::, -2::multiple views:: 防止多人或强画师导致的裂图拼接。',
      rules_json: JSON.stringify([
        'V5 画师推荐小数区间：0.40–0.85（主画师 0.70–0.95，伴随画师 0.40–0.65，极强势画师压低至 0.35–0.60）。',
        '单幅防拆图默认注入：-1.5::artist collaboration::, -2::multiple views::，并在 UC 中锁定 artist collaboration, multiple views, variant set, turnaround。',
        '利用正向内嵌负权 -1::simple illustration, flat color:: 或 -2::poster (object), photo (object):: 定向压制画师自带的平涂或相框副作用，而不污染主 UC。',
        '年代组合锚点：year 2026, year 2025 与 fine fabric emphasis, ultra-detailed, high complexity 配合效果稳定。',
      ]),
      examples_json: JSON.stringify([
        '0.7::artist:urotsuki_(ku9625) ::, 0.5::artist:kanzarin ::, 0.8::artist:takashima_shoa ::, year 2025, year 2026, -1.5::artist collaboration::, -2::multiple views::, high complexity, very aesthetic, masterpiece',
      ]),
      source_doc: 'N5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n5_hybrid_nlu_and_bilingual',
      title: 'V4.5 / V5 自然语言与 Danbooru Tag 混合写法（混写三元融合黄金模板）',
      topic: 'hybrid_syntax',
      na_version: 'v5',
      summary:
        '蒸馏自《N5所长常规法典》“前言PS1”、“战斗华丽”、“人物环境”及“自然语言”高阶混写混排实证：V5 升级多语 T5 编码器（容量 ~1,471 tokens），不仅英文自然短句服从度大幅提升，也支持高精度中文长景描与中文数值加权（如 1.3::火花飞溅::），最佳实践为「结构化槽位 × Danbooru 锚点 × 句点隔离的 NLU 绑定短句」。',
      rules_json: JSON.stringify([
        '分隔符铁律：Tag 与独立短语槽间用 ASCII `, `；多句自然语言环境描写间用 `. ` 句点隔离（利用 T5 句界收敛阻断跨句颜色串染）；`\\n` 只保留在最末行隔离 `\\nText: "..."`。',
        '严禁在数值权重开头（`1.2::` 前）插入换行符，否则解析器会将其当成普通文本。',
        'Base Prompt 黄金 6 段顺序：[1 主体计数+镜头] -> [2 小数画师+年代+防拆图负权] -> [3 环境Tag + 1-2句空间光影NLU短句] -> [4 全局微粒/氛围] -> [5 V5复杂度与质量尾缀] -> [6 末行 \\nText: "..."]。',
        'Char[i] 黄金 5 段顺序：[C1 性别/物种] -> [C2 永久生理DNA] -> [C3 当前阶段服饰 + 色-物绑定短语] -> [C4 神态姿势 + 因果动作] -> [C5 source#/target#/mutual# 互动]。',
        '中式/奇幻专有概念（如“御剑悬停”、“内缚印”、“红线线索板”）禁止生造假下划线 Tag（如 xianxia_sword_qi），一律以英文 NLU 短句或 V5 中文短句表达。',
      ]),
      examples_json: JSON.stringify([
        '1girl, 1boy, wide shot, from side, depth of field, 0.7::artist:ask_(askzy) ::, year 2025, bamboo forest, night, rain, Two figures face each other across wet flagstones beneath timber eaves. Cold silver moonlight cuts through wet leaves while a single amber lantern glows on the left., high complexity, very aesthetic, masterpiece, no text',
      ]),
      source_doc: 'N5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n5_text_rendering_and_koma',
      title: 'V5 Text: 文字渲染规范、漫画分格与 tag_hint_qt=0 防误杀铁律',
      topic: 'text_rendering',
      na_version: 'v5',
      summary:
        '蒸馏自《N5所长常规法典》“漫画展示”（4格漫画/2koma）、“表情包”实证及 `novelaiAutoPrompt.js` 边界审计：V5 极大扩展了文字与漫画分格渲染能力，但客户端或自动质量后缀若暗藏 `no text` 或 UC 含 `text / comic`，会直接杀死全部画面文字。',
      rules_json: JSON.stringify([
        '官方文字块格式：在 `base_caption` 绝对末尾另起一行写 `\\nText: "精确文字"`，其后严禁再接任何逗号或标签。',
        '气泡对白写法（源自 N5 漫画实证）：在对应角色或气泡辅助槽中写 `speech bubble, say:"对白内容"`，配合 `2koma` / `3koma` / `4koma` 与各格自然语言描述（`in the top-left panel, ...`）。',
        '字数安全上限：V4.5 `Text:` 约 <= 118 字符；V5 Curated <= 374 字符；V5 Full <= 750 字符。',
        '关键 P0 防误杀守卫：只要存在任何文字渲染需求，编译与请求边界必须强制将 `tag_hint_qt` 设为 `0`（禁用自动拼 `no text`），并从 Base Prompt 与 UC（含预设展开词）中剥离 `no text`、`text`、`english text`、`chinese text`、`speech bubble`、`comic`。',
      ]),
      examples_json: JSON.stringify([
        'Base末行: ... text, chinese text, speech bubble, high complexity, very aesthetic, masterpiece\\nText: "寻人启事：第7号档案"',
        '辅助气泡槽: speech bubble, chinese text, clean white dialogue balloon in upper right corner, say:"七年前失踪的人，今天又出现了。"',
      ]),
      source_doc: 'N5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n5_multi_char_coords_and_interactions',
      title: '多人站位 coords 防串色、角色槽隔离与有向互动（source#/target#）指南',
      topic: 'multi_char_coords',
      na_version: 'v4.5+v5',
      summary:
        '蒸馏自《N5所长常规法典》“多人互动”、“战斗华丽（与角斗士交锋）”及“视角与打光（左右分割/水面分割）”案例：多角色必须严禁在 Base 混用旧式 `|` 管道符，而是使用独立 `char_captions` + 5×5 `coords` 网格与字节级配对的 `source#`/`target#`/`mutual#` 互动标签。',
      rules_json: JSON.stringify([
        '角色槽硬上限：V4 / V4.5 最多 6 个 `char_captions`；V5 最多 22 个 `char_captions`。多角色模式严禁输出旧式 `|` 分隔符。',
        '坐标防融合：启用 `use_coords: true` 时，利用 5×5 网格（A1–E5，中心点步进 0.20）；非亲密拥抱互动时，任意两角色中心欧氏距离若 `< 0.18`，强制推离至 `>= 0.22` 以防肢体融合。',
        '有向互动字节级配对：单向动作在施动者槽加 `source#<action>`、受动者槽加 `target#<action>`（如 `source#attack` ↔ `target#attack`）；双向互动作双方同写 `mutual#<action>`。绝不留悬空单边标签。',
        '角色专属 UC 反串色：当角色 A 与 B 拥有不同发色/瞳色或关键道具（如 A 黑发配白玉簪、B 银发戴斗笠），在各自 `char_negative` 中互相排除对方特征词。',
      ]),
      examples_json: JSON.stringify([
        'Char0 (B3: 0.3, 0.5): girl, black hair, hanfu, source#glaring | Char0 UC: brown eyes, conical hat',
        'Char1 (D3: 0.7, 0.5): boy, brown eyes, cloak, conical hat, target#glaring | Char1 UC: jade hairpin, hanfu skirt',
      ]),
      source_doc: 'N5所长常规法典',
      rail: 'general',
    },
    {
      guide_key: 'guide_n5_controls_and_params_matrix',
      title: 'N5 官方控制词（16项）、Variety+ 与采样参数黄金区间',
      topic: 'quality_controls',
      na_version: 'v5',
      summary: `蒸馏自《N5所长常规法典》“画风搜集”实测参数（Steps 14–28、CFG 3.0–4.5、Rescale 0–0.22、k_euler_ancestral karras）及 NAPS v5Controls.ts 16 项官方控制词（共汇总 N5 视角/光影补充 ${n5HighlightCount} 组实测）。`,
      rules_json: JSON.stringify([
        'V5 复杂度互斥组：low complexity / medium complexity / high complexity / ultra complexity（同提示词仅可保留一个）。',
        'V5 透明与视觉小说控制词：transparent background / has alpha / alpha transparency；visual novel art / bg / cg / sprite / chibi；depthness（明暗深度）；attractive male。',
        'CFG（Prompt Guidance）黄金窗：常规精绘 5.0–6.0，强画师串/水彩厚涂 3.0–5.0（避免默认 7.0 导致过烤焦黑）；cfg_rescale 0.2–0.7；V5 锁定 noise_schedule = karras，关闭 Decrisper。',
        'Variety+（skip_cfg_above_sigma）应通过 API 参数层下发（V4.5 原生支持），编译器须拦截误写在正文末尾的裸文本 "Variety+" 避免干扰词表。',
        'V5 Effort Medium 锁死 14 步 + Euler Ancestral + Heavy UC（此时自定义 UC 与 Rescale 不可用）。',
      ]),
      examples_json: JSON.stringify([
        'V5 标准参数: model=nai-diffusion-5-full, sampler=k_euler_ancestral, noise=karras, steps=28, scale=5.0, cfg_rescale=0.4',
      ]),
      source_doc: 'N5所长常规法典',
      rail: 'general',
    },

    // ── Cross-Version Engineering Guides (Opus Cost + UC Pitfalls) ──
    {
      guide_key: 'guide_opus_free_tier_optimization',
      title: 'Opus 免费档分辨率 / 步数优化与零费超分接力指南',
      topic: 'opus_params',
      na_version: 'v4.5+v5',
      summary:
        '固化 NovelAI Opus 会员 0-Anlas 免费生成红线、img2img 草图补全实际有效步数公式、V4.5→V5 双模接力与本地 Real-ESRGAN 零费 2x 超分策略。',
      rules_json: JSON.stringify([
        'Opus 0-Anlas 分辨率红线（总像素 <= 1,048,576 且宽高为 64 倍数）：头像方图 1024×1024（1.05MP 内标准免费方图）、竖版书封/立绘 832×1216（1,011,712 px）、横版 CG/场景 1216×832（1,011,712 px）。',
        'Opus 0-Anlas 步数红线：单张图 Steps <= 28。img2img 实际去噪步数为 round(steps * strength)，因此草图补全必须设满 Steps = 28（例如 strength 0.65 时约执行 18 步精细去噪）。',
        '轻草图两段式安全窗：平涂色块推荐 strength 0.62–0.72 / noise 0.05–0.10；火柴人线条推荐 strength 0.72–0.82 / noise 0.08–0.15；严禁对歪扭草稿先走 Director lineart/sketch。',
        'V4.5 锁脸 → V5 升维接力：因 V5 暂不支持 CRef/Vibe，需要强锁角色脸型时，先在 V4.5 Full 用 CRef（strength=1.0, fidelity=0.50–0.78，+5 Anlas）出底图，再传 V5 做 img2img（strength=0.32–0.42）白嫖质感升级。',
        '印刷级高清导出：优先使用 832×1216 免费出图 + 本地按需 Real-ESRGAN ncnn-Vulkan 2x 超分至 1664×2432（消耗 0 Anlas）。',
      ]),
      examples_json: JSON.stringify([
        '免费竖版书封链路: 832x1216 (Steps=28, 0 Anlas) -> 本地 Real-ESRGAN 2x -> 1664x2432',
      ]),
      source_doc: 'Closure-W9B-Distilled',
      rail: 'general',
    },
    {
      guide_key: 'guide_uc_negative_weight_and_healing',
      title: '负向提示词 (UC) 避坑规则与 6 大画面崩坏自愈矩阵',
      topic: 'negative_uc',
      na_version: 'v4.5+v5',
      summary:
        '针对 UC 中误用负权重导致的反向强化灾难、UC 预设重复叠权、以及过烤/油腻/构图雷同/串色/坏手/丢字 6 大典型故障提供确定性排查与修补策略。',
      rules_json: JSON.stringify([
        'UC 严禁出现负号 `-x::`：在 Undesired Content 框内，`> 1.0` 权重表示更强抑制；若误写 `-1::bad hands::`，模型会反向加强生成坏手！正向抑制才用 `-x::...::`。',
        '去重防发灰：编译器合并自定义 UC 与预设模板（Heavy / Light / Human Focus）时必须去重，避免同一词被双重加权导致画面发灰或质感僵死。',
        '过烤/焦黑修复：CFG 降 0.5–1.0（落回 4.5–5.5），cfg_rescale 提至 0.35–0.6，关闭 Decrisper，压缩正向权重 <= 1.4。',
        '油腻塑胶感修复：关闭 Decrisper，UC 追加 glossy skin, plastic texture, over-rendered，并添加 watercolor (medium) 或 painterly 柔和锚点。',
        '局部坏手/五官微瑕：整体达标（>= 80 分）时切勿重抽全图，改用 Focused Inpainting（4px 膨胀 + 20px 羽化，strength 0.65–0.85 + Human Focus）。',
      ]),
      examples_json: JSON.stringify([
        '三层负面分工: Global UC (画质/解剖/防和服) | Char UC (互防串色) | 正向内嵌 -1.5::artist collaboration:: (压制副作用)',
      ]),
      source_doc: 'Closure-W9B-Distilled',
      rail: 'general',
    },
  ];
}

// ── 6. 20 Formal Credits & License Attributions ──────────────────────────────

const CREDITS_ATTRIBUTIONS = [
  {
    pack_id: 'novelai-prompt-studio',
    name: 'NovelAI Prompt Studio (v2.0.10)',
    authors: 'LBEILC（路北路陈）',
    source_url: 'https://github.com/LBEILC/NovelAIPromptStudio',
    license_spdx: 'GPL-3.0-only',
    license_notice:
      'Copyright (c) LBEILC — GPL-3.0-only（依据 AGPLv3 §13 / GPLv3 §13 互操作条款在 Closure 中合规集成，保留原 LICENSE 与版权声明）',
    scope_summary:
      'promptDocument / versionTree / BranchMap / versionDiff / v5Controls / randomPrompt / novelaiAutoPrompt 与图库隐私算法内核',
    rail: 'general',
    sort_order: 1,
  },
  {
    pack_id: 'promptcard-studio',
    name: 'PromptCard-Studio',
    authors: 'monineko（殷琬汐 等）',
    source_url: 'https://github.com/monineko/PromptCard-Studio',
    license_spdx: 'GPL-3.0',
    license_notice:
      'Copyright (c) monineko — GPL-3.0（依据 AGPLv3 §13 合规移植，保留原版权声明与许可证全文）',
    scope_summary:
      'Split-Beta 画风进化与 Gen-1 回交算法、<分类:名称> 卡包、xlsx(WPS) 导卡、笛卡尔积/批量卡面、Anlas 熔断、发布线与 51,718 多中文同义词设计',
    rail: 'general',
    sort_order: 2,
  },
  {
    pack_id: 'auto-novelai-refactor',
    name: 'Auto-NovelAI-Refactor (ANR)',
    authors: 'zhulinyv',
    source_url: 'https://github.com/zhulinyv/Auto-NovelAI-Refactor',
    license_spdx: 'GPL-3.0',
    license_notice: 'Copyright (c) zhulinyv — GPL-3.0（二级上游协议致谢与请求结构归属）',
    scope_summary: 'NovelAI API 请求结构规范、Vibe 模型映射键与串行冷却机制参考来源',
    rail: 'general',
    sort_order: 3,
  },
  {
    pack_id: 'danbooru-search-online',
    name: 'DanbooruSearchOnline (DSO)',
    authors: 'SuzumiyaAkizuki（Sakizuki）',
    source_url: 'https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline',
    license_spdx: 'GPL-3.0',
    license_notice:
      'Copyright (c) SuzumiyaAkizuki — GPL-3.0（保留仓内 DanbooruSearchOnline/LICENSE 与 README.md）',
    scope_summary:
      '52,475 条唯一 Tag（10 维分类、完整中文同义词、热度 post_count、93 组 tag_groups 与 nsfw 分级双轨隔离）',
    rail: 'general',
    sort_order: 4,
  },
  {
    pack_id: 'nekoai-js',
    name: 'NekoAI-JS',
    authors: 'Nya-Foundation',
    source_url: 'https://github.com/Nya-Foundation/NekoAI-JS',
    license_spdx: 'AGPL-3.0',
    license_notice:
      'Copyright (c) Nya-Foundation — AGPL-3.0（与 Closure 根协议 AGPL-3.0-or-later 原生兼容）',
    scope_summary:
      'Tier 0 Stealth PNG Alpha-LSB（stealth_pngcomp）隐写解包、EXIF 解析、Vibe 编码缓存与强类型 V4.5/V5/Director 协议层',
    rail: 'general',
    sort_order: 5,
  },
  {
    pack_id: 'a1111-sd-webui-tagcomplete',
    name: 'a1111-sd-webui-tagcomplete',
    authors: 'DominikDoom & 贡献者',
    source_url: 'https://github.com/DominikDoom/a1111-sd-webui-tagcomplete',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) DominikDoom — MIT License',
    scope_summary:
      '补齐 DSO 缺失盲区的 Danbooru Cat 5 Meta（媒介/版式/分辨率与消歧括号白名单）及 Cat 1 Artist 高频通用画师白名单',
    rail: 'general',
    sort_order: 6,
  },
  {
    pack_id: 'nai-prompt-studio',
    name: 'nai-prompt-studio (Artist Mixer)',
    authors: 'shiza2xx',
    source_url: 'https://github.com/shiza2xx/nai-prompt-studio',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) shiza2xx — MIT License',
    scope_summary: '主画师（0.70–0.95）+ 伴随画师（0.40–0.65）双轨混搭工作区数据模型与收藏回滚思路',
    rail: 'general',
    sort_order: 7,
  },
  {
    pack_id: 'naiweaver',
    name: 'NAIWeaver',
    authors: 'ststoryweaver（词解依源署 Danbooru CC-BY-SA-4.0）',
    source_url: 'https://github.com/ststoryweaver/NAIWeaver',
    license_spdx: 'MIT / CC-BY-SA-4.0',
    license_notice:
      'Copyright (c) ststoryweaver — MIT License；Danbooru wiki 词解依据 CC-BY-SA-4.0 署名',
    scope_summary: '.vpack 可移植风格包结构、5×5 多角色网格与连续剧情分镜队列交互契约',
    rail: 'general',
    sort_order: 8,
  },
  {
    pack_id: 'novelai-prompt-writer',
    name: 'novelai-prompt-writer',
    authors: 'iifaneo',
    source_url: 'https://github.com/iifaneo/novelai-prompt-writer',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) iifaneo — MIT License',
    scope_summary:
      '“LLM 规划 -> 本地词典 Grounding -> 确定性分段拼装”架构与 Danbooru 别名纠错映射模式',
    rail: 'general',
    sort_order: 9,
  },
  {
    pack_id: 'dsh-novelai',
    name: 'dsh-novelai',
    authors: 'xueyue33',
    source_url: 'https://github.com/xueyue33/dsh-novelai',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) xueyue33 — MIT License',
    scope_summary: 'V4.5 / V5（Full / Curated / Medium）模型能力路由矩阵与多角色参数预设模板',
    rail: 'general',
    sort_order: 10,
  },
  {
    pack_id: 'novelai-prompt-tools',
    name: 'NovelAI-Prompt-Tools',
    authors: 'DEX-1101',
    source_url: 'https://github.com/DEX-1101/NovelAI-Prompt-Tools',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) DEX-1101 — MIT License',
    scope_summary: '适配 V5 敏感度的 0.05 精细步进加权规则与前缀过滤逻辑',
    rail: 'general',
    sort_order: 11,
  },
  {
    pack_id: 'novelai-preset-manager-converter',
    name: 'NovelAI-Prompt-Preset-Manager & Converter',
    authors: 'NeviumX',
    source_url: 'https://github.com/NeviumX/NovelAI-Prompt-Preset-Manager',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) NeviumX — MIT License',
    scope_summary:
      'SD (tag:1.3) / ComfyUI 与 NovelAI 1.3::tag:: 双向语法转换 Linter 规则与预设变量替换',
    rail: 'general',
    sort_order: 12,
  },
  {
    pack_id: 'sd-dynamic-prompts',
    name: 'sd-dynamic-prompts',
    authors: 'Adi Eyal (adieyal)',
    source_url: 'https://github.com/adieyal/sd-dynamic-prompts',
    license_spdx: 'MIT',
    license_notice: 'Copyright (c) Adi Eyal — MIT License',
    scope_summary: '{a|b|c} 局部随机槽子集与 __wildcard__ 语法规范（并与多角色旧式管道符严格隔离）',
    rail: 'general',
    sort_order: 13,
  },
  {
    pack_id: 'react19-ui-mit-kit',
    name: 'Konva / react-konva, perfect-freehand, react-compare-slider & @tanstack/react-virtual',
    authors: 'konvajs / Steve Ruiz (perfect-freehand) / react-compare-slider / TanStack Virtual',
    source_url: 'https://github.com/konvajs/konva',
    license_spdx: 'MIT',
    license_notice:
      'Copyright (c) konvajs, Steve Ruiz, react-compare-slider, TanStack — MIT License',
    scope_summary:
      '轻量涂鸦与 1-bit 局部重绘遮罩画板（Konva + perfect-freehand）、前后滑块对比（react-compare-slider）及百千图库 60fps 虚拟列表（@tanstack/react-virtual）',
    rail: 'general',
    sort_order: 14,
  },
  {
    pack_id: 'sillytavern',
    name: 'SillyTavern',
    authors: 'SillyTavern Team',
    source_url: 'https://github.com/SillyTavern/SillyTavern',
    license_spdx: 'AGPL-3.0',
    license_notice: 'Copyright (c) SillyTavern Team — AGPL-3.0',
    scope_summary: '叙事上下文视觉摘要抽取实践与 API 限流退避纪律（坚持零自动扣费重试）',
    rail: 'general',
    sort_order: 15,
  },
  {
    pack_id: 'suozhang-codex-general',
    name: '《所长 NovelAI 个人法典（2026.10.13 版）》常规轨全量蒸馏',
    authors: '一般所长（及 解构原典群 与协助整理者 御堂/神宫寺、KKO、泡面、七号、别里磕夫）',
    source_url: 'https://ngabbs.com/read.php?tid=46533889',
    license_spdx: 'Community-Free-Share',
    license_notice:
      '一般所长无偿免费分享；仅蒸馏《N4.5 常规》与《N5 常规》两卷非露骨通用画风/构图/打光/混合写法/分镜知识，零露骨成人内容入库',
    scope_summary:
      'N4.5 与 N5 常规卷画师混搭、视角与打光辞典、质量词与负面避坑、服饰与场景配方、多格漫画与自然语言混排技法蒸馏',
    rail: 'general',
    sort_order: 16,
  },
  {
    pack_id: 'novelai-multilingual-community',
    name: '多语一线社群实测指南（Anlatan Official / Seesaawiki nai_ch / r/NovelAi / Note.com）',
    authors: 'Anlatan (NovelAI Team)、日本 Seesaawiki nai_ch 编纂社群、Reddit r/NovelAi、Note.com',
    source_url: 'https://docs.novelai.net',
    license_spdx: 'Public-Documentation-Distillation',
    license_notice: '公开官方文档与多语社区技术规律抽象总结（不搬运版权样图与私有站内容）',
    scope_summary:
      'V4.5/V5 采样参数黄金窗、两段式涂鸦 img2img 曲线、V4.5 CRef -> V5 升维接力、防和服漂移 UC 与 6 大自愈矩阵',
    rail: 'general',
    sort_order: 17,
  },
  {
    pack_id: 'optional-local-upscalers',
    name: '可选本地超分引擎（Real-ESRGAN & waifu2x-caffe，按需下载）',
    authors: 'xinntao (Real-ESRGAN) / lltcggie (waifu2x)',
    source_url: 'https://github.com/xinntao/Real-ESRGAN',
    license_spdx: 'BSD-3-Clause / MIT',
    license_notice:
      'Real-ESRGAN (BSD-3-Clause) / waifu2x-caffe (MIT) — 非默认捆绑，按用户确认与 SHA-256 校验后本地按需下载',
    scope_summary: '出版前处理 2x/3x/4x 零 Anlas 本地高清超分引擎清单与适配规格',
    rail: 'general',
    sort_order: 18,
  },
  {
    pack_id: 'optional-local-taggers',
    name: '可选本地反推 Tagger（Camie Tagger v2 / JoyTag / WD14 / Florence-2，按需下载）',
    authors:
      'Camais03 (Camie Tagger v2) / fancyfeast (JoyTag) / SmilingWolf (WD14) / Microsoft (Florence-2)',
    source_url: 'https://github.com/Camais03/camie-tagger-v2',
    license_spdx: 'GPL-3.0 / Apache-2.0 / MIT',
    license_notice:
      'Camie Tagger v2 (GPL-3.0) / JoyTag (Apache-2.0) / WD14 (Apache-2.0) / Florence-2 (MIT) — 非默认捆绑，按需下载插件接口',
    scope_summary: 'Stage 4 Tier 2 本地离线反推插件端口与 7 分类 / 自然语言 / BBox 映射规则',
    rail: 'general',
    sort_order: 19,
  },
  {
    pack_id: 'tipo-methodology',
    name: 'TIPO（仅学术方法论致谢，不搬运代码/权重）',
    authors: 'Shih-Ying Yeh (KBlueLeaf)',
    source_url: 'https://github.com/KBlueLeaf/TIPO',
    license_spdx: 'Kohaku-License-1.0',
    license_notice:
      'Kohaku License 1.0（非 OSI 协议，不打包任何代码或模型权重，仅学术方法论引用致谢）',
    scope_summary: '启发 Stage 2“先核心 Tag 骨架 -> 再自然语言场景扩写”两阶段规划方法论',
    rail: 'general',
    sort_order: 20,
  },
];

// ── 7. Main Build Pipeline ───────────────────────────────────────────────────

async function main() {
  const { sourceDir } = resolveCliConfig(process.argv.slice(2));
  const codexGeneralDocs = buildCodexGeneralDocs(sourceDir);
  const startMs = Date.now();
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 1. Load DSO + studioDictionary.ts + v5Controls.ts
  const { tags: tagsMap, dsoTagCount, v5ControlsCount, seedPaths } = loadRepoTagSources();

  // 2. Merge Curated Cat 5 Meta & Cat 1 Artist Whitelist
  for (const [
    rawTag,
    zhAliases,
    category,
    danbooruCat,
    preserveParens,
    pop,
  ] of CURATED_META_AND_CONTROLS) {
    const tagNorm = normalizeTagKey(rawTag);
    const tagSpace = toSpaceTagKey(rawTag);
    const aliases = zhAliases
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const existing = tagsMap.get(tagNorm);
    const rail = classifyTagRail({
      tagNorm,
      tagSpace,
      zhAliases,
      dsoNsfw: existing?.rail === 'adult_only' ? 1 : 0,
    });
    if (existing) {
      if (existing.rail === 'general' && rail === 'general') {
        const merged = new Set([...existing.zh_aliases.split(/,\s*/).filter(Boolean), ...aliases]);
        existing.zh_aliases = Array.from(merged).join(', ');
        existing.preserve_parens = Math.max(existing.preserve_parens, preserveParens);
        if (existing.category === 'Unsorted') existing.category = category;
        if (existing.danbooru_cat === 0 && danbooruCat !== 0) existing.danbooru_cat = danbooruCat;
      }
    } else {
      tagsMap.set(tagNorm, {
        tag_norm: tagNorm,
        tag_space: tagSpace,
        zh_name: aliases[0] || tagSpace,
        zh_aliases: aliases.join(', '),
        en_aliases: '',
        wiki_summary: '',
        category,
        danbooru_cat: danbooruCat,
        tier: 'danbooru_meta',
        tag_groups_json: '["a1111_tagcomplete_meta"]',
        popularity: pop,
        preserve_parens: preserveParens,
        rail,
        source_pack: 'a1111-sd-webui-tagcomplete',
      });
    }
  }

  for (const [rawTag, zhAliases, pop] of CURATED_ARTIST_WHITELIST) {
    const tagNorm = normalizeTagKey(rawTag);
    const tagSpace = toSpaceTagKey(rawTag);
    const aliases = zhAliases
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const rail = classifyTagRail({ tagNorm, tagSpace, zhAliases, dsoNsfw: 0 });
    tagsMap.set(tagNorm, {
      tag_norm: tagNorm,
      tag_space: tagSpace,
      zh_name: aliases[0] || tagSpace,
      zh_aliases: aliases.join(', '),
      en_aliases: tagSpace.replace(/^artist:/, ''),
      wiki_summary: zhAliases,
      category: 'ArtistEra',
      danbooru_cat: 1,
      tier: 'artist_whitelist',
      tag_groups_json: '["a1111_tagcomplete_artist"]',
      popularity: pop,
      preserve_parens: 0,
      rail,
      source_pack: 'a1111-sd-webui-tagcomplete',
    });
  }

  // 3. Parse ONLY the 2 general-rail .docx files (if present in the configured source directory)
  const extraTagsFromDocx = new Map();
  const n45Parsed = await parseCodexDocx(codexGeneralDocs[0], extraTagsFromDocx);
  const n5Parsed = await parseCodexDocx(codexGeneralDocs[1], extraTagsFromDocx);

  for (const [tagNorm, info] of extraTagsFromDocx.entries()) {
    const existing = tagsMap.get(tagNorm);
    if (existing) {
      if (existing.rail === 'general') {
        const merged = new Set([
          ...existing.zh_aliases.split(/,\s*/).filter(Boolean),
          info.zh_name,
        ]);
        existing.zh_aliases = Array.from(merged).join(', ');
        if (!existing.wiki_summary) existing.wiki_summary = info.wiki_summary;
      }
    } else {
      const rail = classifyTagRail({
        tagNorm,
        tagSpace: info.tag_space,
        zhAliases: info.zh_aliases,
        dsoNsfw: 0,
      });
      tagsMap.set(tagNorm, {
        ...info,
        en_aliases: '',
        danbooru_cat: 0,
        tier: 'builtin_curated',
        tag_groups_json: '["suozhang_glossary"]',
        popularity: 45000,
        preserve_parens: 0,
        rail,
        source_pack: 'suozhang-codex-general',
      });
    }
  }

  // 4. Assemble Recipes & Guides (built-in + distilled docx, with offline fallback if external docx absent)
  const fallbackDocxRecipes = [];
  if (!n45Parsed.present) {
    fallbackDocxRecipes.push(
      {
        recipe_key: 'n45_fallback_artist_mix',
        title: 'N4.5 常用画师组（柔和通透厚涂离线蒸馏）',
        recipe_kind: 'artist_style',
        domain: 'style',
        na_version: 'v4.5',
        prompt_positive:
          '0.7::artist:freng::, 0.7::artist:modare::, 1.0::artist:blue gk::, 1.3::artist:mx2j::, year 2024, year 2025, -1.5::artist collaboration::',
        prompt_negative:
          'lowres, worst quality, bad quality, jpeg artifacts, multiple views, artist collaboration, bad anatomy, bad hands',
        char_captions_json: '[]',
        nlu_notes: '离线兜底蒸馏：N4.5 主次权重配比与年代锚点。',
        params_json: JSON.stringify({ steps: 28, scale: 5.5, sampler: 'k_euler_ancestral' }),
        tags_json: JSON.stringify(['画师', 'N4.5', 'year_2025']),
        source_doc: 'N4.5所长常规法典',
        source_section: '编纂者常用画师组',
        rail: 'general',
      },
      {
        recipe_key: 'n45_fallback_chinese_hanfu',
        title: 'N4.5 宋制汉服雨夜撑伞构图配方（离线蒸馏）',
        recipe_kind: 'scene_costume',
        domain: 'chinese_costume',
        na_version: 'v4.5',
        prompt_positive:
          '1girl, solo, cowboy shot, hanfu, chinese clothes, wide sleeves, sash, hair stick, oil-paper umbrella, holding umbrella, bamboo forest, rain, night, dappled sunlight, backlighting',
        prompt_negative:
          'kimono, yukata, obi, geta, haori, modern clothes, multiple views, worst quality, bad anatomy',
        char_captions_json: '[]',
        nlu_notes: '离线兜底蒸馏：古风汉服 + 油纸伞防和服漂移模板。',
        params_json: JSON.stringify({ steps: 28, scale: 5.5 }),
        tags_json: JSON.stringify(['汉服', '油纸伞', '构图', '光影']),
        source_doc: 'N4.5所长常规法典',
        source_section: '民族特色服饰 > 中国',
        rail: 'general',
      },
    );
  }
  if (!n5Parsed.present) {
    fallbackDocxRecipes.push(
      {
        recipe_key: 'n5_fallback_artist_mix',
        title: 'N5 常用画师组与防拆图模板（离线蒸馏）',
        recipe_kind: 'artist_style',
        domain: 'style',
        na_version: 'v5',
        prompt_positive:
          '0.7::artist:urotsuki_(ku9625) ::, 0.5::artist:kanzarin ::, 0.8::artist:takashima_shoa ::, 0.7::artist:na_tarapisu153 ::, artist:bacheally, year 2025, year 2026, -1.5::artist collaboration::, -2::multiple views::, fine fabric emphasis, ultra-detailed, high complexity',
        prompt_negative:
          'logo, watermark, signature, artist collaboration, variant set, turnaround, multiple views, worst quality, bad quality, lowres, bad anatomy, bad hands',
        char_captions_json: '[]',
        nlu_notes: '离线兜底蒸馏：N5 小数权重区间与防拆图配置。',
        params_json: JSON.stringify({
          steps: 28,
          scale: 4.5,
          cfg_rescale: 0.25,
          sampler: 'k_euler_ancestral',
        }),
        tags_json: JSON.stringify(['画师', 'N5', 'high_complexity']),
        source_doc: 'N5所长常规法典',
        source_section: '编纂者常用画师组 > NAI5时期',
        rail: 'general',
      },
      {
        recipe_key: 'n5_fallback_comic_2koma',
        title: 'N5 双格对比视角与分格对白模板（离线蒸馏）',
        recipe_kind: 'comic_koma',
        domain: 'comic_koma',
        na_version: 'v5',
        prompt_positive:
          '2koma, comic, indoors, blurry background, classroom, dappled sunlight, text, chinese text, speech bubble',
        prompt_negative:
          'multiple views, turnaround, worst quality, bad quality, lowres, bad anatomy',
        char_captions_json: JSON.stringify([
          'girl, from side, reading, holding book, cowboy shot, sitting, desk',
          'girl, from side, looking at viewer, smile, close-up, dappled sunlight',
        ]),
        nlu_notes: '离线兜底蒸馏：N5 多格分镜与双角色独立槽位。',
        params_json: JSON.stringify({ steps: 28, scale: 5.0, noise_schedule: 'karras' }),
        tags_json: JSON.stringify(['2koma', '漫画', '光影', 'dappled_sunlight']),
        source_doc: 'N5所长常规法典',
        source_section: '视角与打光',
        rail: 'general',
      },
    );
  }

  const allRecipes = [
    ...BUILTIN_RECIPES,
    ...n45Parsed.recipes,
    ...n5Parsed.recipes,
    ...fallbackDocxRecipes,
  ].filter((r) => {
    const checkStr = [
      r.title,
      r.prompt_positive,
      r.prompt_negative,
      r.char_captions_json,
      r.nlu_notes,
      r.tags_json,
      r.source_section,
    ].join(' ');
    return r.rail === 'general' && !isSensitiveText(checkStr);
  });

  const allGuides = buildDistilledGuides({
    n45Glossary: n45Parsed.glossary,
    n5Glossary: n5Parsed.glossary,
  }).filter((g) => {
    const checkStr = [g.title, g.summary, g.rules_json, g.examples_json].join(' ');
    return g.rail === 'general' && !isSensitiveText(checkStr);
  });

  // 5. Write SQLite Database (atomic replace via tmp file)
  const tmpDbPath = `${OUT_DB_PATH}.tmp`;
  if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath);

  const db = new Database(tmpDbPath);
  db.pragma('journal_mode = DELETE');
  db.pragma('synchronous = NORMAL');

  db.exec(`
    CREATE TABLE visual_credits_attributions (
      id INTEGER PRIMARY KEY,
      pack_id TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      authors TEXT NOT NULL,
      source_url TEXT NOT NULL,
      license_spdx TEXT NOT NULL,
      license_notice TEXT NOT NULL,
      scope_summary TEXT NOT NULL,
      rail TEXT NOT NULL DEFAULT 'general' CHECK (rail IN ('general', 'adult_only')),
      sort_order INTEGER NOT NULL
    );

    CREATE TABLE visual_tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tag_norm TEXT NOT NULL UNIQUE,
      tag_space TEXT NOT NULL,
      zh_name TEXT NOT NULL DEFAULT '',
      zh_aliases TEXT NOT NULL DEFAULT '',
      en_aliases TEXT NOT NULL DEFAULT '',
      wiki_summary TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL,
      danbooru_cat INTEGER NOT NULL DEFAULT 0,
      tier TEXT NOT NULL,
      tag_groups_json TEXT NOT NULL DEFAULT '[]',
      popularity INTEGER NOT NULL DEFAULT 0,
      preserve_parens INTEGER NOT NULL DEFAULT 0,
      rail TEXT NOT NULL DEFAULT 'general' CHECK (rail IN ('general', 'adult_only')),
      source_pack TEXT NOT NULL,
      search_tokens TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_visual_tags_rail_cat_pop ON visual_tags(rail, category, popularity DESC);
    CREATE INDEX idx_visual_tags_tier ON visual_tags(tier, rail);

    CREATE VIRTUAL TABLE visual_tags_fts USING fts5(
      tag_norm,
      tag_space,
      zh_name,
      zh_aliases,
      en_aliases,
      category,
      search_tokens,
      content='visual_tags',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TABLE visual_recipes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipe_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      recipe_kind TEXT NOT NULL,
      domain TEXT NOT NULL,
      na_version TEXT NOT NULL,
      prompt_positive TEXT NOT NULL,
      prompt_negative TEXT NOT NULL DEFAULT '',
      char_captions_json TEXT NOT NULL DEFAULT '[]',
      nlu_notes TEXT NOT NULL DEFAULT '',
      params_json TEXT NOT NULL DEFAULT '{}',
      tags_json TEXT NOT NULL DEFAULT '[]',
      source_doc TEXT NOT NULL,
      source_section TEXT NOT NULL DEFAULT '',
      rail TEXT NOT NULL DEFAULT 'general' CHECK (rail IN ('general', 'adult_only')),
      search_tokens TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_visual_recipes_rail_kind ON visual_recipes(rail, recipe_kind, domain);
    CREATE INDEX idx_visual_recipes_source ON visual_recipes(source_doc, na_version);

    CREATE VIRTUAL TABLE visual_recipes_fts USING fts5(
      recipe_key,
      title,
      recipe_kind,
      domain,
      na_version,
      prompt_positive,
      nlu_notes,
      tags_json,
      source_doc,
      search_tokens,
      content='visual_recipes',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TABLE visual_guides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guide_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      topic TEXT NOT NULL,
      na_version TEXT NOT NULL,
      summary TEXT NOT NULL,
      rules_json TEXT NOT NULL DEFAULT '[]',
      examples_json TEXT NOT NULL DEFAULT '[]',
      source_doc TEXT NOT NULL,
      rail TEXT NOT NULL DEFAULT 'general' CHECK (rail IN ('general', 'adult_only')),
      search_tokens TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX idx_visual_guides_rail_topic ON visual_guides(rail, topic, source_doc);

    CREATE VIRTUAL TABLE visual_guides_fts USING fts5(
      guide_key,
      title,
      topic,
      na_version,
      summary,
      rules_json,
      examples_json,
      source_doc,
      search_tokens,
      content='visual_guides',
      content_rowid='id',
      tokenize='unicode61'
    );

    -- Fail-Closed General Views (WHERE rail = 'general')
    CREATE VIEW v_general_tags AS
      SELECT id, tag_norm, tag_space, zh_name, zh_aliases, en_aliases, wiki_summary,
             category, danbooru_cat, tier, tag_groups_json, popularity, preserve_parens,
             rail, source_pack
      FROM visual_tags
      WHERE rail = 'general';

    CREATE VIEW v_general_recipes AS
      SELECT id, recipe_key, title, recipe_kind, domain, na_version,
             prompt_positive, prompt_negative, char_captions_json, nlu_notes,
             params_json, tags_json, source_doc, source_section, rail
      FROM visual_recipes
      WHERE rail = 'general';

    CREATE VIEW v_general_guides AS
      SELECT id, guide_key, title, topic, na_version, summary,
             rules_json, examples_json, source_doc, rail
      FROM visual_guides
      WHERE rail = 'general';
  `);

  const insertCredit = db.prepare(`
    INSERT INTO visual_credits_attributions (
      id, pack_id, name, authors, source_url, license_spdx, license_notice, scope_summary, rail, sort_order
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertTag = db.prepare(`
    INSERT INTO visual_tags (
      tag_norm, tag_space, zh_name, zh_aliases, en_aliases, wiki_summary,
      category, danbooru_cat, tier, tag_groups_json, popularity, preserve_parens,
      rail, source_pack, search_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertRecipe = db.prepare(`
    INSERT INTO visual_recipes (
      recipe_key, title, recipe_kind, domain, na_version,
      prompt_positive, prompt_negative, char_captions_json, nlu_notes,
      params_json, tags_json, source_doc, source_section, rail, search_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const insertGuide = db.prepare(`
    INSERT INTO visual_guides (
      guide_key, title, topic, na_version, summary,
      rules_json, examples_json, source_doc, rail, search_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (const c of CREDITS_ATTRIBUTIONS) {
      insertCredit.run(
        c.sort_order,
        c.pack_id,
        c.name,
        c.authors,
        c.source_url,
        c.license_spdx,
        c.license_notice,
        c.scope_summary,
        c.rail,
        c.sort_order,
      );
    }

    const sortedTags = Array.from(tagsMap.values()).sort(
      (a, b) => b.popularity - a.popularity || a.tag_norm.localeCompare(b.tag_norm),
    );
    for (const t of sortedTags) {
      const basePlain = [t.tag_space, t.zh_name, t.zh_aliases, t.en_aliases, t.category].join(' ');
      const tokens =
        t.rail === 'general'
          ? buildSearchTokens(
              [t.tag_space, t.zh_name, t.zh_aliases, t.en_aliases, t.category],
              260,
              basePlain,
            )
          : '';
      insertTag.run(
        t.tag_norm,
        t.tag_space,
        t.zh_name,
        t.zh_aliases,
        t.en_aliases,
        t.wiki_summary,
        t.category,
        t.danbooru_cat,
        t.tier,
        t.tag_groups_json,
        t.popularity,
        t.preserve_parens,
        t.rail,
        t.source_pack,
        tokens,
      );
    }

    for (const r of allRecipes) {
      const basePlain = [
        r.title,
        r.recipe_kind,
        r.domain,
        r.na_version,
        r.prompt_positive,
        r.nlu_notes,
        r.tags_json,
        r.source_doc,
      ].join(' ');
      const tokens = buildSearchTokens(
        [
          r.title,
          r.tags_json,
          r.recipe_kind,
          r.domain,
          r.na_version,
          r.source_doc,
          r.source_section,
          r.nlu_notes,
        ],
        640,
        basePlain,
      );
      insertRecipe.run(
        r.recipe_key,
        r.title,
        r.recipe_kind,
        r.domain,
        r.na_version,
        r.prompt_positive,
        r.prompt_negative,
        r.char_captions_json,
        r.nlu_notes,
        r.params_json,
        r.tags_json,
        r.source_doc,
        r.source_section,
        r.rail,
        tokens,
      );
    }

    for (const g of allGuides) {
      const basePlain = [
        g.title,
        g.topic,
        g.na_version,
        g.summary,
        g.rules_json,
        g.examples_json,
        g.source_doc,
      ].join(' ');
      const tokens = buildSearchTokens(
        [g.title, g.topic, g.na_version, g.summary, g.rules_json, g.examples_json, g.source_doc],
        1200,
        basePlain,
      );
      insertGuide.run(
        g.guide_key,
        g.title,
        g.topic,
        g.na_version,
        g.summary,
        g.rules_json,
        g.examples_json,
        g.source_doc,
        g.rail,
        tokens,
      );
    }
  })();

  // Rebuild FTS5 indexes
  db.exec(`
    INSERT INTO visual_tags_fts(visual_tags_fts) VALUES('rebuild');
    INSERT INTO visual_recipes_fts(visual_recipes_fts) VALUES('rebuild');
    INSERT INTO visual_guides_fts(visual_guides_fts) VALUES('rebuild');
  `);

  // 6. Fail-Closed Self-Audit on v_general_* Views
  const leakAdultInTags = db
    .prepare(`SELECT COUNT(*) AS cnt FROM v_general_tags WHERE rail != 'general'`)
    .get().cnt;
  const leakAdultInRecipes = db
    .prepare(`SELECT COUNT(*) AS cnt FROM v_general_recipes WHERE rail != 'general'`)
    .get().cnt;
  const leakAdultInGuides = db
    .prepare(`SELECT COUNT(*) AS cnt FROM v_general_guides WHERE rail != 'general'`)
    .get().cnt;

  let sensitiveHits = 0;
  const leakSamples = [];

  for (const row of db
    .prepare(`SELECT tag_norm, tag_space, zh_aliases FROM v_general_tags`)
    .iterate()) {
    if (SENSITIVE_TAG_SAFE_EXCEPTIONS.has(row.tag_norm)) continue;
    const zhSpaced = String(row.zh_aliases || '').replace(/[_/]+/g, ' ');
    if (
      SENSITIVE_EN_RE.test(row.tag_space) ||
      SENSITIVE_EN_RE.test(row.tag_norm) ||
      SENSITIVE_EN_RE.test(zhSpaced) ||
      SENSITIVE_ZH_RE.test(row.zh_aliases)
    ) {
      sensitiveHits++;
      if (leakSamples.length < 10) leakSamples.push(`tag:${row.tag_norm}`);
    }
  }
  for (const row of db
    .prepare(
      `SELECT recipe_key, title, prompt_positive, prompt_negative, char_captions_json, nlu_notes, tags_json, source_section FROM v_general_recipes`,
    )
    .iterate()) {
    const joined = [
      row.title,
      row.prompt_positive,
      row.prompt_negative,
      row.char_captions_json,
      row.nlu_notes,
      row.tags_json,
      row.source_section,
    ].join(' ');
    if (isSensitiveText(joined)) {
      sensitiveHits++;
      if (leakSamples.length < 10) leakSamples.push(`recipe:${row.recipe_key}`);
    }
  }
  for (const row of db
    .prepare(`SELECT guide_key, title, summary, rules_json, examples_json FROM v_general_guides`)
    .iterate()) {
    const joined = [row.title, row.summary, row.rules_json, row.examples_json].join(' ');
    if (isSensitiveText(joined)) {
      sensitiveHits++;
      if (leakSamples.length < 10) leakSamples.push(`guide:${row.guide_key}`);
    }
  }

  const totalGeneralLeaks =
    leakAdultInTags + leakAdultInRecipes + leakAdultInGuides + sensitiveHits;
  if (totalGeneralLeaks > 0) {
    db.close();
    fs.unlinkSync(tmpDbPath);
    throw new Error(
      `FAIL-CLOSED ABORT: Detected ${totalGeneralLeaks} adult/sensitive leaks in v_general_*: ${leakSamples.join(', ')}`,
    );
  }

  // Collect exact stats before closing
  const counts = {
    tagsTotal: db.prepare(`SELECT COUNT(*) AS c FROM visual_tags`).get().c,
    tagsGeneral: db.prepare(`SELECT COUNT(*) AS c FROM v_general_tags`).get().c,
    tagsAdultOnly: db
      .prepare(`SELECT COUNT(*) AS c FROM visual_tags WHERE rail = 'adult_only'`)
      .get().c,
    tagsByCategoryGeneral: Object.fromEntries(
      db
        .prepare(
          `SELECT category, COUNT(*) AS c FROM v_general_tags GROUP BY category ORDER BY c DESC`,
        )
        .all()
        .map((r) => [r.category, r.c]),
    ),
    recipesTotal: db.prepare(`SELECT COUNT(*) AS c FROM visual_recipes`).get().c,
    recipesGeneral: db.prepare(`SELECT COUNT(*) AS c FROM v_general_recipes`).get().c,
    recipesFromN45: db
      .prepare(`SELECT COUNT(*) AS c FROM v_general_recipes WHERE source_doc LIKE '%N4.5%'`)
      .get().c,
    recipesFromN5: db
      .prepare(`SELECT COUNT(*) AS c FROM v_general_recipes WHERE source_doc LIKE '%N5%'`)
      .get().c,
    recipesByKind: Object.fromEntries(
      db
        .prepare(
          `SELECT recipe_kind, COUNT(*) AS c FROM v_general_recipes GROUP BY recipe_kind ORDER BY c DESC`,
        )
        .all()
        .map((r) => [r.recipe_kind, r.c]),
    ),
    guidesTotal: db.prepare(`SELECT COUNT(*) AS c FROM visual_guides`).get().c,
    guidesGeneral: db.prepare(`SELECT COUNT(*) AS c FROM v_general_guides`).get().c,
    guidesFromN45: db
      .prepare(`SELECT COUNT(*) AS c FROM v_general_guides WHERE source_doc LIKE '%N4.5%'`)
      .get().c,
    guidesFromN5: db
      .prepare(`SELECT COUNT(*) AS c FROM v_general_guides WHERE source_doc LIKE '%N5%'`)
      .get().c,
    v5ControlsCount,
    creditsTotal: db.prepare(`SELECT COUNT(*) AS c FROM visual_credits_attributions`).get().c,
  };

  // Fail-Closed completeness assertion (never silently emit a stub DB)
  if (
    dsoTagCount < MIN_REQUIRED_DANBOORU_TAGS ||
    counts.tagsTotal < MIN_REQUIRED_DANBOORU_TAGS ||
    v5ControlsCount < MIN_REQUIRED_V5_CONTROLS
  ) {
    db.close();
    fs.unlinkSync(tmpDbPath);
    throw new Error(
      `FAIL-CLOSED ABORT: Rebuilt visual dictionary below minimum completeness threshold (dsoTags=${dsoTagCount}, tagsTotal=${counts.tagsTotal}, required>=${MIN_REQUIRED_DANBOORU_TAGS}; v5Controls=${v5ControlsCount}, required>=${MIN_REQUIRED_V5_CONTROLS})`,
    );
  }

  db.exec(`VACUUM; ANALYZE;`);
  db.close();

  fs.renameSync(tmpDbPath, OUT_DB_PATH);
  const dbSizeBytes = fs.statSync(OUT_DB_PATH).size;
  const dbSha256 = sha256File(OUT_DB_PATH);

  const manifest = {
    schemaVersion: 1,
    artifact: 'visual-dictionary.sqlite',
    dbSizeBytes,
    dbSha256,
    sources: {
      dsoCsvPresent: dsoTagCount > 0,
      dsoGroupsPresent: true,
      dsoDictPresent: true,
      v5ControlsPresent: v5ControlsCount >= MIN_REQUIRED_V5_CONTROLS,
      seedPaths,
      n45GeneralDocxPresent: n45Parsed.present,
      n5GeneralDocxPresent: n5Parsed.present,
      n45DistillStats: n45Parsed.stats,
      n5DistillStats: n5Parsed.stats,
    },
    counts,
    leakAudit: {
      generalViewsAdultCount: leakAdultInTags + leakAdultInRecipes + leakAdultInGuides,
      sensitiveTermHits: sensitiveHits,
      adultTagsIsolated: counts.tagsAdultOnly,
      verified: true,
    },
    creditsSummary: CREDITS_ATTRIBUTIONS.map((c) => ({
      id: c.sort_order,
      packId: c.pack_id,
      name: c.name,
      authors: c.authors,
      licenseSpdx: c.license_spdx,
      sourceUrl: c.source_url,
    })),
  };

  fs.writeFileSync(OUT_MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const elapsedMs = Date.now() - startMs;
  console.log(
    `[visual-kb] Built ${toRepoRelativePosix(OUT_DB_PATH)} (${(dbSizeBytes / (1024 * 1024)).toFixed(2)} MB) in ${elapsedMs}ms`,
  );
  console.log(
    `[visual-kb] Tags: ${counts.tagsTotal} total (${counts.tagsGeneral} general, ${counts.tagsAdultOnly} adult_only isolated)`,
  );
  console.log(
    `[visual-kb] Recipes: ${counts.recipesGeneral} general (N4.5=${counts.recipesFromN45}, N5=${counts.recipesFromN5})`,
  );
  console.log(
    `[visual-kb] Guides: ${counts.guidesGeneral} general (N4.5=${counts.guidesFromN45}, N5=${counts.guidesFromN5})`,
  );
  console.log(`[visual-kb] Credits: ${counts.creditsTotal} formal attributions`);
  console.log(
    `[visual-kb] Fail-closed leak check: adult_only leaks in v_general_* = ${manifest.leakAudit.generalViewsAdultCount}, sensitive hits = ${manifest.leakAudit.sensitiveTermHits} (PASS)`,
  );
}

main().catch((err) => {
  console.error('[visual-kb] Build failed:', err);
  process.exit(1);
});
