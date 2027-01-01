#!/usr/bin/env node
/**
 * Closure isolated hidden-window CDP visual capture harness (os.tmpdir() profile, 0 paid calls).
 * Usage: node scripts/dev/cdp-visual-harness.mjs --out <dir>
 *   [--pages overview,decon,craft,materials,writing-rules,settings,model-roles,home-hub]
 *   [--themes light,dark] [--viewport 1280x800] [--workers 1] [--min-png-bytes 4096] [--self-test]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAW_UI_EMOJI_RE } from '../quality/ui-visual-probe.mjs';
import { DEEP_READING_PAGES, runDeepReading } from './cdp-deep-reading-fixture.mjs';
import { captureStructureV3, writeStructureV3Scaffold } from './cdp-structure-v3-fixture.mjs';
import { runShowcaseWorldCg, SHOWCASE_PAGES } from './cdp-world-cg-fixture.mjs';
import { runWritingDirector, WRITING_DIRECTOR_PAGES } from './cdp-writing-director-fixture.mjs';

const __filename = fileURLToPath(import.meta.url);
const SHELL_DIR = path.resolve(path.dirname(__filename), '../..', 'apps/desktop/client/shell');
const requireFromShell = createRequire(path.join(SHELL_DIR, 'package.json'));
const getElectronExe = () => requireFromShell('electron');
const MAIN_ENTRY = path.join(SHELL_DIR, 'dist/main/index.cjs');
export const WORKSPACE_PAGES = Object.freeze([
  'overview',
  'decon',
  'craft',
  'materials',
  'writing-rules',
  'settings',
  'model-roles',
]);
export const OPTIONAL_WORKSPACE_PAGES = Object.freeze([
  'authorial-surfaces',
  'tavern-workbench',
  'structure-v3',
  'world-sandbox',
  'character-graph',
  'deep-reading',
  'writing-director',
]);
const DEFAULT_PAGES = [...WORKSPACE_PAGES, 'home-hub'];
const ALL_PAGES = [...WORKSPACE_PAGES, ...OPTIONAL_WORKSPACE_PAGES, 'home-hub'];
const DEFAULT_MIN_PNG_BYTES = 4096;
export const WHATWG_FETCH_BAD_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6697, 10080,
]);
export const isSafeCdpPort = (port) =>
  Number.isInteger(port) && port >= 1024 && port <= 65535 && !WHATWG_FETCH_BAD_PORTS.has(port);
export const IN_WORKSPACE_EXPR =
  'Boolean(document.querySelector(".icon-rail")) && !document.querySelector(\'[data-testid="home-shell"]\') && Boolean(document.querySelector(".workspace-agent-pane, .workbench-rail, .status-bar"))';
const ALL_THEMES = ['light', 'dark'];
const [TOTAL_MS, STEP_MS] = [120_000, 15_000];
const [PROJECT_ID, SOURCE_PATH] = ['00001', 'materials/golden-sample.txt'];
const [JOB_ID, PACK_ID] = ['decon-a1b2c3d4e5f6', 'pack-decon-golden-0001'];
const STRIP = 'ELECTRON_RUN_AS_NODE ORISON_SMOKE CLOSURE_SMOKE ELECTRON_RENDERER_URL'.split(' ');
const ELECTRON_ARGS = [
  MAIN_ENTRY,
  '--force-device-scale-factor=1',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-features=CalculateNativeWinOcclusion',
];
// Isolated synthetic harness only: bypass macOS Keychain prompts on headless CI and avoid polluting local Keychain.
export const buildElectronArgs = (platform = process.platform) =>
  platform === 'darwin' ? [...ELECTRON_ARGS, '--use-mock-keychain'] : [...ELECTRON_ARGS];
const TITLES =
  '雾起旧港|钟塔暗契|失忆证人|灰烬档案|渡口伏击|镜廊审讯|逆潮回声|黎明封存|黑市残页|铁桥追踪|无名账册|雾散晨光'.split(
    '|',
  );
const ENTITIES =
  '沈知言|person|沈档案员|18;陆沉舟|person|陆队|15;陈伯|person|守闸老人|11;雾港钟塔|place|老钟楼|14;旧港灯塔|place|信号塔|9;灰皮笔记本|item|值班册|12;旧港档案处|organization|档案处|10;七夜失踪案|concept|旧誓案|8';
const CANONS =
  'character|沈知言|exact|p|首席档案员，冷静重证。;character|陆沉舟|exact|p|港务巡警，行动果断。;world|旧港档案馆|exact|s|地下三层保存百年值班手稿。;world|雾港钟塔|exact|s|涨潮前敲响三声铜音。;rule|双人骑缝签章|inferred|r|通行证需两位管理员联签。;rule|三声铜钟封港|inferred|r|第三声落下后主闸关闭。;tone|冷雾悬疑基调|inferred|t|克制白描，低饱和意象。;tone|章末钩子节奏|inferred|t|以物件或倒计时断章。';
const j = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (fn) => {
  try {
    fn();
  } catch {}
};
const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** Exact path identity from apps/desktop/client/shell/main/db/materialId.ts. */
export const computeProjectMaterialId = (pid, src) =>
  `mat-${sha(`project\0${pid}\0${src}`).slice(0, 12)}`;
const MAT_ID = computeProjectMaterialId(PROJECT_ID, SOURCE_PATH);
const MAT_REF = `project:${PROJECT_ID}:${MAT_ID}`;

export function parseViewport(raw = '1280x800') {
  const m = /^(\d{3,4})x(\d{3,4})$/i.exec(String(raw).trim());
  if (!m) throw new Error(`Invalid --viewport "${raw}" (expected WxH)`);
  const [width, height] = [+m[1], +m[2]];
  if (width < 640 || height < 480) throw new Error(`Viewport too small: ${raw}`);
  return { width, height, deviceScaleFactor: 1, mobile: false };
}

export function parseArgs(argv = process.argv.slice(2)) {
  const out = {
    selfTest: false,
    outDir: null,
    pages: [...DEFAULT_PAGES],
    themes: [...ALL_THEMES],
    viewport: parseViewport(),
    workers: 1,
    minPngBytes: DEFAULT_MIN_PNG_BYTES,
  };
  const val = (i, f, inlineVal) => {
    if (inlineVal !== undefined) {
      if (!inlineVal) throw new Error(`Missing value for ${f}`);
      return { value: inlineVal, nextIndex: i };
    }
    if (!argv[i + 1] || argv[i + 1].startsWith('--')) throw new Error(`Missing value for ${f}`);
    return { value: argv[i + 1], nextIndex: i + 1 };
  };
  const pick = (s, ok, f, lc) => {
    const xs = s
      .split(',')
      .map((x) => (lc ? x.trim().toLowerCase() : x.trim()))
      .filter(Boolean);
    const bad = xs.filter((x) => !ok.includes(x));
    if (!xs.length || bad.length) throw new Error(`Invalid ${f}: ${bad.join(',') || 'empty'}`);
    return xs;
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--') continue;
    const eqIdx = raw.startsWith('--') ? raw.indexOf('=') : -1;
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--self-test') out.selfTest = true;
    else if (flag === '--out') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      out.outDir = path.resolve(r.value);
    } else if (flag === '--pages') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      out.pages = pick(r.value, ALL_PAGES, '--pages');
    } else if (flag === '--themes') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      out.themes = pick(r.value, ALL_THEMES, '--themes', true);
    } else if (flag === '--viewport') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      out.viewport = parseViewport(r.value);
    } else if (flag === '--workers') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      const n = Number(r.value);
      if (!Number.isInteger(n) || n !== 1) {
        throw new Error(`Invalid --workers "${r.value}": only serial --workers=1 is permitted`);
      }
      out.workers = n;
    } else if (flag === '--min-png-bytes') {
      const r = val(i, flag, inlineVal);
      i = r.nextIndex;
      const n = Number(r.value);
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new Error(`Invalid --min-png-bytes "${r.value}" (expected positive integer)`);
      }
      out.minPngBytes = n;
    } else throw new Error(`Unknown argument: ${raw}`);
  }
  if (!out.selfTest && !out.outDir) throw new Error('Missing --out <dir> (or use --self-test)');
  return out;
}

const withTimeout = (p, ms, label) => {
  let t;
  return Promise.race([
    p,
    new Promise((_, rej) => {
      t = setTimeout(() => rej(new Error(`Timeout (${ms}ms): ${label}`)), ms);
    }),
  ]).finally(() => clearTimeout(t));
};
const bindFreePortOnce = () =>
  new Promise((res, rej) => {
    const s = net.createServer().on('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address()?.port || 0;
      s.close(() => (p ? res(p) : rej(new Error('No free port'))));
    });
  });
const findFreePort = async (maxAttempts = 24) => {
  for (let i = 0; i < maxAttempts; i++) {
    const p = await bindFreePortOnce();
    if (isSafeCdpPort(p)) return p;
  }
  throw new Error(`Failed to allocate a safe non-blocked CDP port after ${maxAttempts} attempts`);
};
const killTree = (pid) => {
  if (!pid) return;
  if (process.platform === 'win32') {
    safe(() =>
      execFileSync('taskkill', ['/PID', `${pid}`, '/T', '/F'], { stdio: 'ignore', timeout: 8000 }),
    );
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EINVAL' || err?.code === 'ESRCH') {
      safe(() => process.kill(pid, 'SIGKILL'));
    }
  }
};
const normReal = (p) => {
  const abs = path.resolve(p);
  const real = fs.existsSync(abs)
    ? typeof fs.realpathSync.native === 'function'
      ? fs.realpathSync.native(abs)
      : fs.realpathSync(abs)
    : abs;
  return process.platform === 'win32' ? real.toLowerCase() : real;
};
function assertProfileIsolation(profileDir) {
  const adm = JSON.parse(
    fs.readFileSync(path.join(profileDir, 'bootstrap-admission.json'), 'utf8'),
  );
  const root = normReal(profileDir);
  const rootPrefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const inRoot = (p) => Boolean(p) && (p === root || p.startsWith(rootPrefix));
  const rawHome =
    adm?.envRedirect?.[process.platform === 'win32' ? 'USERPROFILE' : 'HOME']?.to ||
    adm?.envRedirect?.USERPROFILE?.to ||
    '';
  const rawUserData = adm?.appPaths?.userData || '';
  const homeEnv = rawHome ? normReal(rawHome) : '';
  const userData = rawUserData ? normReal(rawUserData) : '';
  if (!inRoot(homeEnv) || !inRoot(userData))
    throw new Error(`Isolation failed: home=${homeEnv} userData=${userData}`);
  return { homeEnv, userData };
}

function writeScaffold(projectDir, now, includeAuthorial = false) {
  fs.mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'materials/.derived'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'chapters/ch01.md'),
    '# 第 1 章 雾起旧港\n\n海雾漫过石阶。\n',
  );
  const episodeYaml = includeAuthorial
    ? `episode_outlines:\n  - id: ep-golden-01\n    index: 0\n    title: "雾起旧港"\n    summary: "开篇雾港相遇。"\n    character_progressions: []\n    emotional_beats: []\n    pacing_beats: []\n    foreshadowing: []\n    payoffs: []\n    dependsOn: []\n`
    : `episode_outlines: []\n`;
  fs.writeFileSync(
    path.join(projectDir, 'project.yaml'),
    `meta:\n  id: work-golden-visual\n  project_id: "${PROJECT_ID}"\n  version: 1\n  name: "雾城档案（黄金样本）"\n  type: novel\n  logline: "档案员与巡警追查消失的记录。"\n  genre: "悬疑"\n  target_audience: "adult"\n  distribution_profile: public_serialized\n  default_rating_track: all_ages\n  created_at: "${now}"\n  updated_at: "${now}"\noutline:\n  volumes: []\n  chapters:\n    - id: ch01\n      title: "雾起旧港"\n      sort_order: 0\n      episodeRefs: []\n      summary: "开篇雾港相遇。"\n      summary_source: user\n      status: final\n      word_count: 600\n      chapter_kind: mainline\n      display_number: "1"\n      distribution_mode: public_platform\n      canon_memory_policy: full_canon_merge\n      sections:\n        - id: ch01_main\n          sort_order: 0\n          content_file: chapters/ch01.md\n          word_count: 600\n${episodeYaml}asset_cards: []\nstoryboard:\n  shots: []\nrelationship_graph:\n  nodes: []\n  edges: []\n`,
  );
}

function assertAndSeedDb(profileDir, projectDir, now) {
  const { homeEnv, userData } = assertProfileIsolation(profileDir);
  const dbPath = path.join(profileDir, 'home/.closure/data/projects.db');
  if (!fs.existsSync(dbPath)) throw new Error(`Missing SQLite DB: ${dbPath}`);
  const Database = requireFromShell('better-sqlite3');
  const sections = [];
  const chapters = [];
  let [cur, para] = [0, 0];
  for (let i = 0; i < TITLES.length; i++) {
    const title = `第 ${i + 1} 章 ${TITLES[i]}`;
    const body = `${title}\n\n海雾沿石阶漫上灯柱，沈知言翻开灰皮笔记本，钟塔敲响第三声。\n\n“昨夜记录藏在哪一层？”陆沉舟站在阴影里，声线平缓却带着压迫。\n\n陈守港拎着汽灯走来，把半张泡软的通行证放在石阶中央。\n\n`;
    chapters.push({
      index: i,
      title,
      charStart: cur,
      charEnd: cur + body.length,
      paraStart: para,
      paraEnd: para + 3,
      confidence: 'high',
      method: 'regex',
    });
    sections.push(body);
    cur += body.length;
    para += 4;
  }
  const fullText = sections.join('').replace(/\r\n?/g, '\n');
  fs.writeFileSync(path.join(projectDir, SOURCE_PATH), fullText, 'utf8');
  fs.writeFileSync(path.join(projectDir, 'materials/.derived/golden-sample.md'), fullText, 'utf8');
  const hash = `sha256:${sha(fullText)}`;
  const anchor = '[{"chapterIndex":0,"charStart":0,"charEnd":60,"paraStart":0,"paraEnd":1}]';
  const matProv = `{"medium":"novel","tier":"original","sourcePath":"${SOURCE_PATH}","via":"local_file","extractor":"text","ingestedAt":"${now}","author":"合成样本","lang":"zh-CN","originDate":null,"description":"CDP 视觉回归合成语料。","url":null}`;
  const matQual = `{"ok":true,"scanned":false,"nonUtf8":false,"parseNotes":[],"charCount":${fullText.length},"chapterDetection":{"method":"regex","confidence":"high","matchedFormats":["第N章"]}}`;
  const cost =
    '{"totalTokens":31200,"calls":20,"byPass":{"p1a":{"tokens":2400,"calls":1},"p1b":{"tokens":16000,"calls":12},"p3b":{"tokens":2800,"calls":2}},"estimated":true}';
  const arcs =
    '{"arcs":[{"index":0,"title":"起雾与暗契","fromChapter":0,"toChapter":5,"chapterCount":6,"charCount":2400,"origin":"volume"},{"index":1,"title":"潮落真相","fromChapter":6,"toChapter":11,"chapterCount":6,"charCount":2500,"origin":"volume"}],"audit":{"source":"volume","volumeBoundaries":[{"chapterIndex":0,"title":"起雾与暗契"},{"chapterIndex":6,"title":"潮落真相"}],"candidatesTotal":4,"candidatesUsed":2,"arcsMerged":0,"arcsSplit":0}}';
  const prov = `{"source":"decon","materialId":"${MAT_ID}","bookTitle":"雾城长夜（12章黄金样本）"}`;
  const db = new Database(dbPath);
  try {
    const ins = (t, cols) =>
      db.prepare(
        `INSERT OR REPLACE INTO ${t} (${cols}) VALUES (${cols
          .split(',')
          .map(() => '?')
          .join(',')})`,
      );
    const seed = (t, cols, rows) => {
      const st = ins(t, cols);
      for (const r of rows) st.run(...r);
    };
    seed(
      'closure_material',
      'material_id,scope,project_id,kind,name,source_path,format,provenance_json,quality_json,chapters_json,chunk_spans_json,content_hash,source_byte_hash,char_count,status,rating_scope,updated_at',
      [
        [
          MAT_ID,
          'project',
          PROJECT_ID,
          'prose',
          '雾城长夜（12章黄金样本）',
          SOURCE_PATH,
          'txt',
          matProv,
          matQual,
          j(chapters),
          '[]',
          hash,
          hash,
          fullText.length,
          'ready',
          'general',
          now,
        ],
      ],
    );
    seed(
      'closure_decon_job',
      'job_id,material_ref,tier,dimensions_json,scope_json,concurrency,model_overrides_json,status,budget_json,cost_json,material_content_hash,derived_hash,error,created_at,updated_at',
      [
        [
          JOB_ID,
          MAT_REF,
          'fine',
          '["jiegou","renshe","style"]',
          '{"mode":"full"}',
          2,
          null,
          'done',
          '{"totalTokens":120000,"perPass":{}}',
          cost,
          hash,
          hash,
          null,
          now,
          now,
        ],
      ],
    );
    const passRows = [
      ...['p1a:all', 'p1c:all', 'p3b:arcs', 'p5:book_reading:all'].map((k) => {
        const i = k.lastIndexOf(':');
        return [JOB_ID, k.slice(0, i), k.slice(i + 1), 'done', null, null, null, null, now];
      }),
      ...TITLES.flatMap((_, i) => [
        [
          JOB_ID,
          'p1b',
          `${i}`,
          i === 4 ? 'skipped_error' : 'done',
          null,
          null,
          i === 4 ? 'network_transient' : null,
          i === 4 ? '合成跳过' : null,
          now,
        ],
        [
          JOB_ID,
          'p5:chapter_review',
          `ch:${i}`,
          i === 4 ? 'skipped_error' : 'done',
          null,
          null,
          i === 4 ? 'rate_limit' : null,
          i === 4 ? '限频跳过' : null,
          now,
        ],
      ]),
    ];
    seed(
      'closure_decon_pass_state',
      'job_id,pass,unit,status,output_ref,output_hash,error_kind,error_note,updated_at',
      passRows,
    );
    seed('closure_decon_product', 'job_id,pass,unit,payload_json,updated_at', [
      [JOB_ID, 'p3b', 'arcs', arcs, now],
    ]);
    seed('closure_decon_report', 'job_id,kind,unit,content_md,anchors_json,dimension,updated_at', [
      [JOB_ID, 'book_reading', 'all', '# 全书读法\n\n双弧递进悬疑结构。\n', anchor, null, now],
      [JOB_ID, 'style_report', 'all', '# 文风诊断\n\n短句主导，对白克制。\n', anchor, 'style', now],
      ...TITLES.map((t, i) => [
        JOB_ID,
        'chapter_review',
        `ch:${i}`,
        `## ${t}（${i <= 5 ? '起雾与暗契' : '潮落真相'}）\n\n推进旧港线索，抛出钩子。\n`,
        `[{"chapterIndex":${i},"charStart":0,"charEnd":60,"paraStart":0,"paraEnd":1}]`,
        null,
        now,
      ]),
    ]);
    seed(
      'closure_decon_entity',
      'material_ref,derived_hash,canonical_name,type,aliases_json,mentions_json,audit_json',
      ENTITIES.split(';').map((row) => {
        const [n, t, a, c] = row.split('|');
        return [
          MAT_REF,
          hash,
          n,
          t,
          j([a]),
          `[{"chapterIndex":0,"count":${c}}]`,
          `{"typeVotes":{"${t}":${c}}}`,
        ];
      }),
    );
    seed(
      'closure_decon_entity_override',
      'override_id,material_ref,source_canonical,op,target_name,target_type,add_aliases_json,remove_aliases_json,note,updated_at',
      [
        [
          'ov-golden-rename',
          MAT_REF,
          '陈伯',
          'rename',
          '陈守港',
          'person',
          '["老陈头"]',
          '[]',
          '统一姓名',
          now,
        ],
        [
          'ov-golden-merge',
          MAT_REF,
          '旧港灯塔',
          'merge_into',
          '雾港钟塔',
          null,
          '[]',
          '[]',
          '地标合并',
          now,
        ],
      ],
    );
    seed(
      'closure_canon_entry',
      'job_id,domain,name,payload_json,anchors_json,provenance_json',
      CANONS.split(';').map((row) => {
        const [d, n, ev, k, tx] = row.split('|');
        const p =
          k === 'p'
            ? `{"evidence":"${ev}","aliases":[],"portrait":{"identity":"${tx}","speechPattern":"短句克制","arc":"追索真相"}}`
            : k === 's'
              ? `{"evidence":"${ev}","summary":"${tx}"}`
              : k === 'r'
                ? `{"evidence":"${ev}","statement":"${tx}"}`
                : `{"evidence":"${ev}","baseline":"${tx}"}`;
        return [JOB_ID, d, n, p, anchor, prov];
      }),
    );
  } finally {
    db.close();
  }
  return { homeEnv, userData };
}

async function waitForCdpPage(port, timeoutMs = 30_000) {
  let lastInfo = 'no response';
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(300)) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      const list = r.ok ? await r.json() : [];
      lastInfo = `status=${r.status} targets=${list.length}`;
      const page = list.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl && !/^devtools:/.test(t.url || ''),
      );
      if (page) return page;
    } catch (e) {
      lastInfo = `err=${e?.message || e}`;
    }
  }
  throw new Error(`Timed out waiting for CDP target on port ${port} (${lastInfo})`);
}

const SETTLED_EXPR = `(() => { if (document.documentElement.dataset.themeSwitching) return false; for (const a of document.getAnimations?.() || []) { if (a.playState !== 'running' && a.playState !== 'pending') continue; const p = a.effect?.pseudoElement || '', t = a.effect?.getTiming?.(), d = Number(t?.duration) || 0; if (p.startsWith('::view-transition') || (t?.iterations !== Infinity && d > 0 && d <= 2000)) return false; } return true; })()`;
const DOM_AUDIT_EXPR = `(() => { const r = document.body, t = r.innerText || '', k = /\\b(decon|materials|craft|writingRulesStudio|openingArena|overview|settings|nav)\\.[a-zA-Z0-9_.-]{2,}\\b/g, e = /${RAW_UI_EMOJI_RE.source}/u; return { leakedKeys: [...new Set((t.match(k) || []).filter((x) => !/\\.(?:md|yaml|json|txt|png|ts|tsx)$/i.test(x)))], rawEmojis: [...document.querySelectorAll('button,nav a,[role="tab"],h1,h2,h3')].map((el) => (el.innerText || '').trim()).filter((x) => x && e.test(x.replace(/\\u2726/g, ''))).slice(0, 10), overflowX: r.scrollWidth > r.clientWidth + 2 }; })()`;

function dumpLogTail(profileDir, logNames) {
  for (const name of logNames) {
    const logPath = path.join(profileDir, name);
    if (fs.existsSync(logPath)) {
      const tail = fs.readFileSync(logPath, 'utf8').slice(-2000).trim();
      if (tail) console.error(`[cdp-visual-harness] [${name} tail]\n${tail}`);
    }
  }
}

function createCdpClient(wsUrl) {
  const [pending, consoleErrors, pageErrors, httpErrors] = [new Map(), [], [], []];
  let [ws, seq, phase] = [null, 1, 'init'];
  const send = (method, params = {}, ms = STEP_MS) =>
    new Promise((res, rej) => {
      const id = seq++;
      const exprHint =
        typeof params?.expression === 'string'
          ? ` expr=${j(params.expression.replace(/\s+/g, ' ').slice(0, 140))}`
          : '';
      const timer = setTimeout(
        () => (
          pending.delete(id),
          rej(new Error(`CDP timeout: ${method} after ${ms}ms (phase=${phase}${exprHint})`))
        ),
        ms,
      );
      pending.set(id, { res, rej, timer, method });
      ws.send(j({ id, method, params }));
    });
  const evalJs = async (expression, ms = STEP_MS) => {
    const r = await send(
      'Runtime.evaluate',
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      ms,
    );
    if (r?.exceptionDetails)
      throw new Error(
        r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval',
      );
    return r?.result?.value;
  };
  const connect = async () => {
    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('CDP connect timeout')), STEP_MS);
      ws.addEventListener('open', () => (clearTimeout(t), res()));
      ws.addEventListener('error', (e) => (clearTimeout(t), rej(e?.error || new Error('WS'))));
    });
    ws.addEventListener('message', ({ data }) => {
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const it = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(it.timer);
        return msg.error
          ? it.rej(new Error(`${it.method}: ${msg.error.message}`))
          : it.res(msg.result);
      }
      const p = msg.params;
      if (msg.method === 'Runtime.consoleAPICalled' && p?.type === 'error')
        consoleErrors.push({
          text: (p.args || [])
            .map((a) => a.value ?? a.description ?? '')
            .join(' ')
            .slice(0, 300),
        });
      else if (msg.method === 'Runtime.exceptionThrown')
        pageErrors.push({
          text: String(
            p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'err',
          ).slice(0, 300),
        });
      else if (
        msg.method === 'Network.responseReceived' &&
        (p?.response?.status === 403 || p?.response?.status >= 500)
      )
        httpErrors.push({ status: p.response.status, url: p.response.url || '' });
    });
    for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable']) await send(m);
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  };
  const waitFor = async (expr, ms = STEP_MS) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(150))
      if (await evalJs(expr).catch(() => null)) return true;
    return false;
  };
  const screenshot = async (outFile, minPngBytes = DEFAULT_MIN_PNG_BYTES) => {
    await evalJs(
      `(() => { if (document.getElementById('__cdp_viz_ticker')) return; const st = document.createElement('style'); st.textContent = '@keyframes __cdpViz{from{opacity:.004}to{opacity:.009}}#__cdp_viz_ticker{position:fixed;left:0;bottom:0;width:2px;height:2px;background:#888;pointer-events:none;z-index:2147483647;animation:__cdpViz 200ms linear infinite alternate}'; document.head.appendChild(st); const el = document.createElement('div'); el.id = '__cdp_viz_ticker'; el.setAttribute('aria-hidden', 'true'); document.body.appendChild(el); })()`,
    ).catch(() => {});
    await waitFor(SETTLED_EXPR, 5000);
    await sleep(260);
    const buf = Buffer.from(
      (await send('Page.captureScreenshot', { format: 'png', fromSurface: true }, STEP_MS))?.data ||
        '',
      'base64',
    );
    if (buf.length < minPngBytes)
      throw new Error(
        `Blank/tiny screenshot: ${path.basename(outFile)} (${buf.length}B < min ${minPngBytes}B)`,
      );
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, buf);
    return { file: outFile, bytes: buf.length };
  };
  const pressEscape = async () => {
    const p = {
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
      modifiers: 0,
    };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...p });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
  };
  return {
    connect,
    send,
    eval: evalJs,
    setPhase: (next) => {
      phase = next;
    },
    waitFor,
    screenshot,
    pressEscape,
    close: () => safe(() => ws?.close()),
    errors: { consoleErrors, pageErrors, httpErrors },
  };
}

async function launchElectron(profileDir, port, viewport, logName, pids) {
  const env = {
    ...process.env,
    CLOSURE_PRIVATE_PROFILE: profileDir,
    CLOSURE_BACKGROUND_WINDOW: '1',
    CLOSURE_CDP_PORT: `${port}`,
  };
  for (const k of STRIP) delete env[k];
  const logPath = path.join(profileDir, logName);
  const fd = fs.openSync(logPath, 'a');
  const proc = spawn(getElectronExe(), buildElectronArgs(), {
    cwd: SHELL_DIR,
    env,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  safe(() => fs.closeSync(fd));
  pids.add(proc.pid);
  try {
    const cdp = createCdpClient((await waitForCdpPage(port)).webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Emulation.setDeviceMetricsOverride', viewport).catch(() => {});
    if (
      !(await cdp.waitFor(
        'typeof window.closureDesktop?.project?.listRegisteredProjects === "function"',
      ))
    )
      throw new Error('Bridge init timeout');
    return { proc, cdp };
  } catch (err) {
    killTree(proc.pid);
    pids.delete(proc.pid);
    if (fs.existsSync(logPath)) {
      console.error(`[${logName} tail]\n${fs.readFileSync(logPath, 'utf8').slice(-2000)}`);
    }
    throw err;
  }
}

async function stopElectron(session, pids, graceful = false) {
  if (!session) return;
  if (graceful && session.proc.exitCode === null) {
    await session.cdp.eval('window.close()').catch(() => {});
    for (
      const end = Date.now() + 3000;
      Date.now() < end && session.proc.exitCode === null;
      await sleep(120)
    ) {}
  }
  session.cdp.close();
  if (session.proc.exitCode === null) {
    killTree(session.proc.pid);
    await sleep(450);
  }
  pids.delete(session.proc.pid);
}

async function dismissModals(cdp) {
  for (let i = 0; i < 4; i++) {
    const hit = await cdp
      .eval(
        `(() => { const el = document.querySelector('[data-testid="onboarding-skip-btn"],[data-testid="onboarding-close-btn"],[data-testid="spotlight-skip-btn"]') || [...document.querySelectorAll('button')].find((b) => /^(知道了|不再提示|Got it)$/i.test((b.textContent || '').trim())); if (!el) return false; el.click(); return true; })()`,
      )
      .catch(() => false);
    if (!hit) break;
    await sleep(250);
  }
}

async function openWorkspace(cdp, projectDir, now, seedPack) {
  await dismissModals(cdp);
  if (!(await cdp.waitFor(IN_WORKSPACE_EXPR, 3500))) {
    if (!(await cdp.waitFor('Boolean(document.querySelector("button.projects-card"))')))
      throw new Error('Bookshelf missing');
    await cdp.eval(
      '(() => { const cs = [...document.querySelectorAll("button.projects-card")]; (cs.find((c) => (c.textContent || "").includes("雾城档案")) || cs[0])?.click(); })()',
    );
  }
  if (!(await cdp.waitFor(IN_WORKSPACE_EXPR))) throw new Error('Workspace missing');
  await sleep(400);
  await dismissModals(cdp);
  if (seedPack) {
    cdp.setPhase?.('openWorkspace:saveModelConfig');
    await cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const c = await s.loadModelConfig(); await s.saveModelConfig({ ...c, keys: [{ id: 'key-synth-golden', name: '合成离线通道', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-synth-offline-only', models: [{ id: 'synth-mini', alias: 'Synth Mini', capability: 'text', enabled: true }] }], taskModels: { ...(c?.taskModels || {}), 'writer-draft': { keyId: 'key-synth-golden', modelId: 'synth-mini' } } }); })()`,
      30_000,
    );
    cdp.setPhase?.('openWorkspace:savePack');
    await cdp.eval(
      `window.closureDesktop.settings.savePack(${`{"packId":"${PACK_ID}","kind":"decon_bundle","name":"雾城长夜 · 拆书复用包（黄金样本）","description":"文风白描规范与双弧标尺。","genreTags":["悬疑"],"ratingScope":"general","sourceProjectName":"雾城档案（黄金样本）","projectPath":${j(projectDir)},"payload":{"bundleOrigin":"decon_bundle","deconJobId":"${JOB_ID}","materialRef":"${MAT_REF}","materialName":"雾城长夜（12章黄金样本）","tier":"fine","dimensions":["jiegou","renshe","style"],"canonCount":8,"craftCount":0,"styleSections":{"叙事视角":"第三人称限知。"},"plotRulerProfile":{"id":"ruler-golden","name":"双弧悬疑标尺","version":1,"createdAt":"${now}","updatedAt":"${now}","sourceLabel":"雾城长夜","arcs":[{"label":"起雾与暗契","share":0.5,"targetTension":68},{"label":"潮落真相","share":0.5,"targetTension":90}]}}}`})`,
      30_000,
    );
  }
}

async function openNavByLabel(cdp, re) {
  await cdp.eval(
    `(() => { const r = new RegExp(${j(re)}, 'i'); if (![...document.querySelectorAll('.icon-rail button.icon-rail-btn')].some((b) => r.test(b.getAttribute('aria-label') || '') || r.test(b.textContent || ''))) document.querySelector('[data-testid="sidenav-more-tools-toggle"]')?.click(); })()`,
  );
  await sleep(220);
  await cdp.eval(
    `(() => { const r = new RegExp(${j(re)}, 'i'); [...document.querySelectorAll('.icon-rail button.icon-rail-btn')].find((b) => r.test(b.getAttribute('aria-label') || '') || r.test(b.textContent || ''))?.click(); })()`,
  );
}

async function captureAuthorialSurfaces(cdp, opts, theme, shots) {
  const take = async (name, domFacts) => {
    await sleep(320);
    const audit = await cdp.eval(DOM_AUDIT_EXPR);
    const snap = await cdp.screenshot(
      path.join(opts.outDir, `${name}-${theme}.png`),
      opts.minPngBytes,
    );
    shots.push({ page: name, theme, file: snap.file, bytes: snap.bytes, ...audit, domFacts });
    console.error(`[cdp-visual-harness] ${name}/${theme} domFacts=${j(domFacts)}`);
  };

  await openNavByLabel(cdp, '总览|概览|Overview');
  await cdp.waitFor(
    'Boolean(document.querySelector(\'[data-testid="overview-philosophy-toggle-btn"]\'))',
  );
  await cdp.eval(
    `(() => { const deck = document.querySelector('[data-testid="overview-deck-toggle-btn"]'); if (deck && deck.getAttribute('aria-expanded') !== 'true') deck.click(); const ph = document.querySelector('[data-testid="overview-philosophy-toggle-btn"]'); if (ph && ph.getAttribute('aria-expanded') !== 'true') ph.click(); })()`,
  );
  await cdp.waitFor(
    'Boolean(document.querySelector(\'[data-testid="author-taste-profile-card"]\'))',
  );
  await cdp.eval(
    `(() => { const tg = document.querySelector('[data-testid="author-taste-toggle"]'); if (tg && tg.getAttribute('aria-expanded') !== 'true') tg.click(); document.querySelector('[data-testid="author-taste-profile-card"]')?.scrollIntoView({ block: 'center', behavior: 'instant' }); })()`,
  );
  const tasteFacts = await cdp.eval(
    `({ hasAuthorTasteCard: Boolean(document.querySelector('[data-testid="author-taste-profile-card"]')), tasteExpanded: document.querySelector('[data-testid="author-taste-toggle"]')?.getAttribute('aria-expanded') === 'true' })`,
  );
  await take('authorial-taste', tasteFacts);

  await openNavByLabel(cdp, '写作|Writing');
  await cdp.waitFor(
    'Boolean(document.querySelector(\'[data-testid="writing-cocreation-menu-btn"]\'))',
  );
  await cdp.eval(`document.querySelector('[data-testid="writing-cocreation-menu-btn"]')?.click()`);
  await cdp.waitFor(
    'Boolean(document.querySelector(\'[data-testid="writing-cocreation-open-retro"]\'))',
  );
  await cdp.eval(
    `document.querySelector('[data-testid="writing-cocreation-open-retro"]')?.click()`,
  );
  await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="macro-review-center"]\'))');
  const macroFacts = await cdp.eval(
    `({ hasMacroReviewCenter: Boolean(document.querySelector('[data-testid="macro-review-center"]')) })`,
  );
  await take('authorial-macro-review', macroFacts);
  await cdp.pressEscape();
  await sleep(220);

  await openNavByLabel(cdp, '大纲|Outline');
  await sleep(450);
  await cdp.eval(
    `(() => { const el = document.querySelector('[data-testid="ep-author-pulse"], [data-author-pulse]'); el?.scrollIntoView({ block: 'center', behavior: 'instant' }); })()`,
  );
  const pulseFacts = await cdp.eval(
    `({ hasAuthorPulseControl: Boolean(document.querySelector('[data-testid="ep-author-pulse"], [data-author-pulse]')) })`,
  );
  await take('authorial-pulse', pulseFacts);
}

function buildSeedTavernPresetJson() {
  const prompts = [
    {
      identifier: 'main',
      name: '核心叙事定调',
      role: 'system',
      content: '请以冷静克制的第三人称视角推进小说场景，避免空泛总结。',
    },
    { identifier: 'xml_open_user', name: '<user>', role: 'system', content: '<user>' },
    {
      identifier: 'xml_close_info',
      name: '</user> / <info>',
      role: 'system',
      content: '</user>\n<info>',
    },
    {
      identifier: 'worldInfoBefore',
      name: 'World Info (before)',
      role: 'system',
      marker: true,
      content: '',
    },
    {
      identifier: 'charDescription',
      name: 'Char Description',
      role: 'system',
      marker: true,
      content: '',
    },
    {
      identifier: 'prose_rhythm',
      name: '长短句节奏与白描文风',
      role: 'system',
      content: '使用自然口语与短句白描控制叙述节奏，通过动作和物件呈现情绪变化，少用抽象形容词。',
    },
    {
      identifier: 'general_logic',
      name: '场景因果衔接',
      role: 'system',
      content:
        '确保人物每次行动都有明确动机与前因后果，保持时间线一致。{{setvar::tone_bias::克制}}当前节奏：{{getvar::narrative_pace}}。',
    },
    {
      identifier: 'dialogue_voice',
      name: '人物对白声纹差异',
      role: 'system',
      content: '不同角色使用各自习惯的词汇、句式和停顿方式，避免全员同一腔调。',
    },
    {
      identifier: 'rp_hijack',
      name: '禁止抢话',
      role: 'system',
      content: '不要代替 {{user}} 说话或做决定，保持回合制互动等待回复。',
    },
    {
      identifier: 'disabled_nsfw_draft',
      name: '备用张力提示（已关闭）',
      role: 'system',
      content: '在需要强化戏剧张力时，可增加环境压迫感与节奏收紧细节，保持克制分寸。',
    },
    {
      identifier: 'user_nudge',
      name: '推进提示',
      role: 'user',
      content: '请结合上一场末尾的物件线索自然展开下一段剧情。',
      injection_position: 1,
      injection_depth: 2,
      injection_order: 100,
    },
    {
      identifier: 'empty_note',
      name: '作者备注占位',
      role: 'system',
      content: '',
    },
    {
      identifier: 'detached_extra',
      name: '备用分支规则',
      role: 'system',
      content: '这是一条未加入当前顺序列表的预设自带词条，仅在展开全部后可见。',
    },
  ];
  const order = prompts
    .filter((p) => p.identifier !== 'detached_extra')
    .map((p) => ({
      identifier: p.identifier,
      enabled: p.identifier !== 'disabled_nsfw_draft',
    }));
  for (let i = 1; i <= 10; i++) {
    const id = `rule_extra_${i}`;
    prompts.push({
      identifier: id,
      name: `叙事细节规则 ${String(i).padStart(2, '0')}`,
      role: 'system',
      content: `保持第 ${i} 组动作、环境光影与人物微表情的一致性，避免重复措辞。`,
    });
    order.push({ identifier: id, enabled: true });
  }
  return JSON.stringify({
    prompts,
    prompt_order: [{ character_id: 100001, order }],
    temperature: 0.85,
    top_p: 0.92,
  });
}

async function captureTavernWorkbench(cdp, opts, theme, shots) {
  await dismissModals(cdp);
  const rawPreset = buildSeedTavernPresetJson();
  await cdp.eval(`(async () => {
    const s = window.closureDesktop.settings;
    await s.tavernMutateAsset({
      action: 'accept_disclaimer',
      scope: 'module_unlock',
      targetId: 'tavern-compat-module',
      disclaimerVersion: '2026-12-v1',
    });
    const ov = await s.tavernQuery({ kind: 'overview' });
    let presetId = ov?.presets?.[0]?.id ?? null;
    if (!presetId) {
      const imp = await s.tavernMutateAsset({
        action: 'import_preset',
        rawJson: ${j(rawPreset)},
        originalFilename: 'demo-tavern-preset.json',
      });
      presetId = imp?.preset?.id ?? null;
    }
    if (presetId) {
      const cur = await s.tavernQuery({ kind: 'global_binding' });
      const base = cur?.binding ?? {
        version: 1,
        enabledTracks: { allAges: true, r18: false },
        activationPolicy: 'on_refusal_escalation',
        styleSovereignty: 'tavern_auto_yield',
        routingMode: 'native_per_role',
        activePresetId: null,
        enabledScriptIds: [],
        isolatedScriptIds: [],
        enabledRegexIds: [],
        sceneOverrides: {},
        matrixUserOverrides: [],
        derivedLeaderExcerpts: [],
        modelOverrides: [],
      };
      const saveRes = await s.tavernSaveProjectBinding({
        scope: 'global',
        binding: {
          ...base,
          activePresetId: presetId,
          enabledTracks: { ...(base.enabledTracks ?? {}), allAges: true, r18: Boolean(base.enabledTracks?.r18) },
          tracks: {
            ...(base.tracks ?? {}),
            allAges: {
              ...((base.tracks ?? {}).allAges ?? {}),
              activePresetId: presetId,
            },
          },
        },
      });
      if (!saveRes?.ok) {
        throw new Error('tavernSaveProjectBinding failed: ' + JSON.stringify(saveRes));
      }
    }
  })()`);
  await navigatePage(cdp, 'model-roles');
  if (
    !(await cdp.waitFor(
      'Boolean(document.querySelector(\'[data-testid="model-roles-subtab-enhanced"]\'))',
      10000,
    ))
  ) {
    throw new Error('Missing model-roles-subtab-enhanced');
  }
  await cdp.eval(`document.querySelector('[data-testid="model-roles-subtab-enhanced"]')?.click()`);
  if (
    !(await cdp.waitFor(
      'Boolean(document.querySelector(\'[data-testid="enhanced-mode-card-tavern-compat"]\'))',
      10000,
    ))
  ) {
    throw new Error('Missing enhanced-mode-card-tavern-compat');
  }
  await cdp.eval(`(() => {
    const card = document.querySelector('[data-testid="enhanced-mode-card-tavern-compat"]');
    const input = card?.querySelector('input[type="radio"]');
    if (input) input.click(); else card?.click();
  })()`);
  await sleep(350);
  // Accept unlock disclaimer modal if it popped up before the overview store caught up.
  if (
    await cdp.eval('Boolean(document.querySelector(\'[data-testid="tavern-disclaimer-dialog"]\'))')
  ) {
    await cdp.eval(`document.querySelector('[data-testid="tavern-disclaimer-checkbox"]')?.click()`);
    await sleep(150);
    await cdp.eval(
      `document.querySelector('[data-testid="tavern-disclaimer-confirm-btn"]')?.click()`,
    );
    await sleep(400);
  }
  if (
    !(await cdp.waitFor(
      'Boolean(document.querySelector(\'[data-testid="tavern-open-workbench-btn"]\'))',
      10000,
    ))
  ) {
    throw new Error('Missing tavern-open-workbench-btn');
  }
  await cdp.eval(`document.querySelector('[data-testid="tavern-open-workbench-btn"]')?.click()`);
  if (
    !(await cdp.waitFor(
      'Boolean(document.querySelector(\'[data-testid="tavern-workbench-dialog"]\')) && Boolean(document.querySelector(\'[data-testid="tavern-preset-order-list"]\'))',
      12000,
    ))
  ) {
    throw new Error('Missing tavern-workbench-dialog or tavern-preset-order-list');
  }
  await sleep(600);
  const facts = await cdp.eval(`(() => {
    const list = document.querySelector('[data-testid="tavern-preset-order-list"]');
    const rows = [...document.querySelectorAll('[data-testid^="tavern-preset-row-"]')];
    const listRect = list?.getBoundingClientRect();
    const visibleRows = listRect
      ? rows.filter((el) => {
          const r = el.getBoundingClientRect();
          return r.bottom > listRect.top + 4 && r.top < listRect.bottom - 4;
        }).length
      : 0;
    return {
      totalRenderedRows: rows.length,
      visibleRows,
      listHeight: listRect ? Math.round(listRect.height) : 0,
      hasHiddenNoiseBar: Boolean(document.querySelector('[data-testid="tavern-hidden-noise-bar"]')),
    };
  })()`);
  const audit = await cdp.eval(DOM_AUDIT_EXPR);
  const snap = await cdp.screenshot(
    path.join(opts.outDir, `tavern-workbench-${theme}.png`),
    opts.minPngBytes,
  );
  shots.push({
    page: 'tavern-workbench',
    theme,
    file: snap.file,
    bytes: snap.bytes,
    ...audit,
    domFacts: facts,
  });
  console.error(`[cdp-visual-harness] tavern-workbench/${theme} domFacts=${j(facts)}`);

  if (theme === 'light') {
    await cdp.eval(`document.querySelector('[data-testid="tavern-subview-params"]')?.click()`);
    if (
      !(await cdp.waitFor(
        'Boolean(document.querySelector(\'[data-testid="tavern-preset-params-pane"]\'))',
        10000,
      ))
    ) {
      throw new Error('Missing tavern-preset-params-pane');
    }
    await sleep(350);
    const paramsAudit = await cdp.eval(DOM_AUDIT_EXPR);
    const paramsSnap = await cdp.screenshot(
      path.join(opts.outDir, 'tavern-workbench-params-light.png'),
      opts.minPngBytes,
    );
    shots.push({
      page: 'tavern-workbench-params',
      theme,
      file: paramsSnap.file,
      bytes: paramsSnap.bytes,
      ...paramsAudit,
    });
  }
  await cdp.pressEscape();
  await sleep(220);
  await cdp.pressEscape();
  await sleep(220);
}

async function navigatePage(cdp, page) {
  const click = (s) => cdp.eval(`document.querySelector(${j(s)})?.click()`);
  const wait = async (s) => {
    if (!(await cdp.waitFor(`Boolean(document.querySelector(${j(s)}))`))) {
      const sample = await cdp
        .eval(
          `({ navs: [...document.querySelectorAll('.icon-rail button.icon-rail-btn')].map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim()).slice(0, 15), body: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200) })`,
        )
        .catch(() => null);
      throw new Error(`Missing ${page}: ${s} diag=${j(sample)}`);
    }
  };
  const openNav = async (re) => {
    await cdp.eval(
      `(() => { const r = new RegExp(${j(re)}, 'i'); if (![...document.querySelectorAll('.icon-rail button.icon-rail-btn')].some((b) => r.test(b.getAttribute('aria-label') || '') || r.test(b.textContent || ''))) document.querySelector('[data-testid="sidenav-more-tools-toggle"]')?.click(); })()`,
    );
    await sleep(220);
    await cdp.eval(
      `(() => { const r = new RegExp(${j(re)}, 'i'); [...document.querySelectorAll('.icon-rail button.icon-rail-btn')].find((b) => r.test(b.getAttribute('aria-label') || '') || r.test(b.textContent || ''))?.click(); })()`,
    );
  };
  if (page === 'overview') return openNav('总览|概览|Overview');
  if (page === 'decon') {
    await openNav('拆书|Decon');
    await wait('[data-decon-page="true"]');
    await wait(`[data-decon-job="${JOB_ID}"]`);
    await click(`[data-decon-job="${JOB_ID}"]`);
    await wait('[data-decon-tab="chapters"]');
    await click('[data-decon-tab="chapters"]');
    await wait('[data-decon-unit-filter-bar="true"]');
    await click('[data-decon-report-row]');
  } else if (page === 'craft') {
    await openNav('手艺|Craft');
    await wait('[data-craft-tab="packs"]');
    await click('[data-craft-tab="packs"]');
  } else if (page === 'materials') {
    await openNav('材料|Materials');
    await wait('[data-materials-scope-tab="project"]');
    await click('[data-materials-scope-tab="project"]');
    await wait('[data-materials-more-menu="true"]');
  } else if (page === 'writing-rules') {
    await openNav('文风规则|Writing Rules');
    await wait('[data-testid="writing-rules-page"]');
  } else if (page === 'settings') {
    await click('.icon-rail-bottom button.icon-rail-btn');
    await wait('[role="dialog"]');
  } else if (page === 'model-roles') {
    if (!(await cdp.eval("Boolean(document.querySelector('.settings-dialog-nav-item'))"))) {
      await click('.icon-rail-bottom button.icon-rail-btn');
      await wait('.settings-dialog-nav-item');
    }
    const clicked = await cdp.eval(
      `(() => { const b = [...document.querySelectorAll('.settings-dialog-nav-item')].find((el) => /模型分工|Model roles/i.test((el.textContent || '').trim())); if (!b) return false; b.click(); return true; })()`,
    );
    if (!clicked) throw new Error('Missing model-roles nav item in SettingsDialog');
    await wait('[data-testid="model-roles-subtab-enhanced"]');
    await click('[data-testid="model-roles-subtab-enhanced"]');
    await wait('[data-testid="refusal-retry-ladder-card"]');
    await cdp.eval(
      `document.querySelector('[data-testid="refusal-retry-ladder-card"]')?.scrollIntoView({ block: 'center', behavior: 'instant' })`,
    );
    await sleep(250);
    return await cdp.eval(
      `(() => { const dlg = document.querySelector('[role="dialog"]') || document.body; const txt = dlg.innerText || ''; return { refusalRetryLadderCard: Boolean(document.querySelector('[data-testid="refusal-retry-ladder-card"]')), tavernTrackAllAgesSwitch: Boolean(document.querySelector('[data-testid="tavern-track-all-ages-switch"]')), tavernTrackR18Switch: Boolean(document.querySelector('[data-testid="tavern-track-r18-switch"]')), hardBudgetCapText: txt.includes('启用单次运行硬预算上限'), flagshipRedlineText: txt.includes('旗舰模型文学质量红线') }; })()`,
    );
  }
}

export function summarizeAuditResults({ shots, consoleErrors, pageErrors, httpErrors }) {
  const leakedKeys = [...new Set(shots.flatMap((s) => s.leakedKeys ?? []))];
  const rawEmojis = [...new Set(shots.flatMap((s) => s.rawEmojis ?? []))];
  const overflowX = shots.filter((s) => s.overflowX).map((s) => `${s.page}-${s.theme}`);
  const ok =
    consoleErrors.length +
      pageErrors.length +
      httpErrors.length +
      leakedKeys.length +
      rawEmojis.length +
      overflowX.length ===
    0;
  return { ok, leakedKeys, rawEmojis, overflowX };
}

export function runSelfTest() {
  const p = parseArgs(
    '-- --out ./t --pages decon,craft --themes light --viewport 1440x900 --workers=1 --min-png-bytes=8192'.split(
      ' ',
    ),
  );
  assert.deepEqual(
    [p.pages, p.themes, p.viewport.width, p.viewport.height, p.workers, p.minPngBytes],
    [['decon', 'craft'], ['light'], 1440, 900, 1, 8192],
  );
  assert.equal(parseArgs(['--', '--self-test']).selfTest, true);
  assert.equal(parseArgs(['--out', './t', '--workers', '1']).minPngBytes, DEFAULT_MIN_PNG_BYTES);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'model-roles']).pages, ['model-roles']);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'authorial-surfaces']).pages, [
    'authorial-surfaces',
  ]);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'tavern-workbench']).pages, [
    'tavern-workbench',
  ]);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'structure-v3']).pages, ['structure-v3']);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'world-sandbox']).pages, [
    'world-sandbox',
  ]);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'character-graph']).pages, [
    'character-graph',
  ]);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'deep-reading']).pages, ['deep-reading']);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'writing-director']).pages, [
    'writing-director',
  ]);
  assert.deepEqual(parseArgs(['--out', './t', '--pages', 'home-hub']).pages, ['home-hub']);
  assert.equal(WORKSPACE_PAGES.includes('home-hub'), false);
  assert.equal(WORKSPACE_PAGES.includes('authorial-surfaces'), false);
  assert.equal(WORKSPACE_PAGES.includes('structure-v3'), false);
  assert.equal(WORKSPACE_PAGES.includes('world-sandbox'), false);
  assert.equal(WORKSPACE_PAGES.includes('character-graph'), false);
  assert.equal(WORKSPACE_PAGES.includes('deep-reading'), false);
  assert.equal(WORKSPACE_PAGES.includes('writing-director'), false);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('authorial-surfaces'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('tavern-workbench'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('structure-v3'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('world-sandbox'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('character-graph'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('deep-reading'), true);
  assert.equal(OPTIONAL_WORKSPACE_PAGES.includes('writing-director'), true);
  assert.equal(ALL_PAGES.includes('home-hub'), true);
  assert.equal(ALL_PAGES.includes('authorial-surfaces'), true);
  assert.equal(ALL_PAGES.includes('tavern-workbench'), true);
  assert.equal(ALL_PAGES.includes('structure-v3'), true);
  assert.equal(ALL_PAGES.includes('world-sandbox'), true);
  assert.equal(ALL_PAGES.includes('character-graph'), true);
  assert.equal(ALL_PAGES.includes('deep-reading'), true);
  assert.equal(ALL_PAGES.includes('writing-director'), true);
  assert.throws(() => parseArgs(['--out', './t', '--workers=2']));
  assert.throws(() => parseArgs(['--out', './t', '--workers', '0']));
  assert.throws(() => parseArgs(['--out', './t', '--min-png-bytes=0']));
  assert.throws(() => parseArgs(['--out', './t', '--min-png-bytes', '-10']));
  assert.throws(() => parseViewport('bad'));
  assert.throws(() => parseArgs([]));
  assert.throws(() => parseArgs(['--out', './t', '--pages', 'invalid']));
  assert.equal(isSafeCdpPort(6669), false);
  assert.equal(isSafeCdpPort(10080), false);
  assert.equal(isSafeCdpPort(6000), false);
  assert.equal(isSafeCdpPort(80), false);
  assert.equal(isSafeCdpPort(65536), false);
  assert.equal(isSafeCdpPort(9222), true);
  assert.match(IN_WORKSPACE_EXPR, /!document\.querySelector\('\[data-testid="home-shell"\]'\)/);
  assert.match(MAT_ID, /^mat-[0-9a-f]{12}$/);
  assert.match(JOB_ID, /^decon-[0-9a-f]{12}$/);
  assert.equal(computeProjectMaterialId(PROJECT_ID, SOURCE_PATH), MAT_ID);
  const cleanSum = summarizeAuditResults({
    shots: [{ page: 'decon', theme: 'light', leakedKeys: [], rawEmojis: [], overflowX: false }],
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  });
  assert.equal(cleanSum.ok, true);
  assert.deepEqual(cleanSum.rawEmojis, []);
  const emojiSum = summarizeAuditResults({
    shots: [{ page: 'decon', theme: 'light', leakedKeys: [], rawEmojis: ['⚠'], overflowX: false }],
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
  });
  assert.equal(emojiSum.ok, false);
  assert.deepEqual(emojiSum.rawEmojis, ['⚠']);
  assert.equal(buildElectronArgs('darwin').includes('--use-mock-keychain'), true);
  assert.equal(buildElectronArgs('win32').includes('--use-mock-keychain'), false);
  assert.equal(buildElectronArgs('linux').includes('--use-mock-keychain'), false);
  const src = fs.readFileSync(__filename, 'utf8');
  assert.equal(new RegExp(`\\bclosure-${'stable'}\\b`, 'i').test(src), false);
  assert.equal(new RegExp(`\\bClosure-${'private'}(?!-profile)\\b`, 'i').test(src), false);
  assert.equal(/[A-Za-z]:\\Users\\[^\\]+\\/i.test(src), false);
  return {
    passed: true,
    materialId: MAT_ID,
    checks: [
      'cli-args',
      'workers-serial',
      'min-png-bytes',
      'safe-cdp-port',
      'workspace-expr',
      'pnpm-dashdash',
      'viewport',
      'materialId',
      'audit-summary',
      'sanitized',
    ],
  };
}

async function runHomeHub(opts) {
  const [startedAt, pids, shots] = [Date.now(), new Set(), []];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-harness-'));
  let session = null;
  const forceCleanup = () => {
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    );
  };
  const onSigInt = () => (forceCleanup(), process.exit(130));
  const onSigTerm = () => (forceCleanup(), process.exit(143));
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  const watchdog = setTimeout(() => {
    forceCleanup();
    console.error('[cdp-visual-harness] HARD TIMEOUT (120s)');
    process.exit(124);
  }, TOTAL_MS);
  watchdog.unref?.();
  try {
    getElectronExe();
    session = await withTimeout(
      launchElectron(profileDir, await findFreePort(), opts.viewport, 'home-hub.log', pids),
      40_000,
      'home-hub launch',
    );
    const { cdp } = session;
    cdp.setPhase?.('home-hub:dismissModals');
    await dismissModals(cdp);
    cdp.setPhase?.('home-hub:saveUserPreferences');
    await cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, locale: 'zh-CN', theme: 'light', windowMaterial: 'none', onboardingCompleted: true }); })()`,
      30_000,
    );
    cdp.setPhase?.('home-hub:reload-light');
    await cdp.eval('location.reload()');
    await sleep(900);
    await cdp.waitFor('Boolean(document.querySelector(\'[data-testid="home-shell"]\'))');
    await dismissModals(cdp);
    const isolation = assertProfileIsolation(profileDir);
    const homeFacts = () =>
      cdp.eval(
        `(() => { const rail = document.querySelector('.icon-rail'); const active = rail?.querySelector('[aria-current="page"]'); const ind = rail?.querySelector('.icon-rail-indicator'); const right = document.querySelector('.agent-panel, .workspace-agent, [data-testid="agent-panel"], .copilot-panel, .workbench-panel'); const txt = document.body.innerText || ''; return { hasHomeShell: Boolean(document.querySelector('[data-testid="home-shell"]')), hasRightAgentPanel: Boolean(right), hasNavIndicator: Boolean(ind), activeNav: (active?.getAttribute('aria-label') || active?.textContent || '').trim() || null, railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : null, railExpanded: Boolean(rail?.classList.contains('icon-rail--labelled')), hasProjectScopeTab: Boolean(document.querySelector('[data-materials-scope-tab="project"]')), hasRecoveryBanner: /需要恢复|recovery-required|恢复全局资料库/.test(txt), hasDeconDagBtn: /深读共读\\s*DAG|共读\\s*DAG/.test(txt), hasGoMaterialsBtn: /前往材料|去材料库|导入材料|材料库/.test(txt), hasDoubleScrollbar: document.documentElement.scrollHeight > window.innerHeight + 2 && [...document.querySelectorAll('.workspace-main, .projects-page')].some((el) => el.scrollHeight > el.clientHeight + 2), theme: document.documentElement.dataset.theme || null, bodyLen: txt.trim().length }; })()`,
      );
    const takeShot = async (filename, page, theme) => {
      await sleep(350);
      const audit = await cdp.eval(DOM_AUDIT_EXPR);
      const domFacts = await homeFacts();
      const snap = await cdp.screenshot(path.join(opts.outDir, filename), opts.minPngBytes);
      shots.push({ page, theme, file: snap.file, bytes: snap.bytes, ...audit, domFacts });
      console.error(`[cdp-visual-harness] ${filename} domFacts=${j(domFacts)}`);
    };
    const waitNav = async (sel) => {
      if (!(await cdp.waitFor(`Boolean(document.querySelector(${j(sel)}))`)))
        throw new Error(`Missing home-hub selector: ${sel}`);
    };
    await waitNav('[data-testid="home-nav-projects"]');
    await takeShot('01-home-bookshelf-light.png', 'home-bookshelf', 'light');
    await cdp.eval(`document.querySelector('[data-testid="home-nav-materials"]')?.click()`);
    await waitNav('.materials-page, [data-materials-scope-tab="global"]');
    await sleep(450);
    const globalLibraryStatus = await cdp
      .eval(`window.closureDesktop?.assets?.getGlobalMaterialLibraryStatus?.() ?? null`)
      .catch((e) => ({ error: String(e?.message || e) }));
    await takeShot('02-home-materials-light.png', 'home-materials', 'light');
    await cdp.eval(`document.querySelector('[data-testid="home-nav-decon"]')?.click()`);
    await waitNav('[data-decon-page="true"]');
    await takeShot('03-home-decon-light.png', 'home-decon', 'light');
    await cdp.eval(`document.querySelector('[data-testid="home-nav-craft"]')?.click()`);
    await waitNav('.craft-page, [data-craft-tab]');
    await sleep(450);
    await takeShot('04-home-craft-light.png', 'home-craft', 'light');
    await cdp.eval(`document.querySelector('[data-testid="home-nav-projects"]')?.click()`);
    await sleep(300);
    const isExpanded = await cdp.eval('Boolean(document.querySelector(".icon-rail--labelled"))');
    if (!isExpanded) {
      await takeShot('05-home-rail-collapsed-light.png', 'home-rail-collapsed', 'light');
      await cdp.eval(`document.querySelector('[data-nav-toggle="true"] button')?.click()`);
      await waitNav('.icon-rail--labelled');
      await takeShot('05b-home-rail-expanded-light.png', 'home-rail-expanded', 'light');
    } else {
      await cdp.eval(`document.querySelector('[data-nav-toggle="true"] button')?.click()`);
      await waitNav('.icon-rail:not(.icon-rail--labelled)');
      await takeShot('05-home-rail-collapsed-light.png', 'home-rail-collapsed', 'light');
      await cdp.eval(`document.querySelector('[data-nav-toggle="true"] button')?.click()`);
      await waitNav('.icon-rail--labelled');
      await takeShot('05b-home-rail-expanded-light.png', 'home-rail-expanded', 'light');
    }
    await cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, theme: 'dark' }); })()`,
    );
    await cdp.eval('location.reload()');
    await sleep(900);
    await cdp.waitFor(
      `Boolean(document.querySelector('[data-testid="home-shell"]')) && document.documentElement.dataset.theme === 'dark'`,
    );
    await dismissModals(cdp);
    await waitNav('[data-testid="home-nav-projects"]');
    await cdp.eval(
      `if (!document.querySelector('.icon-rail--labelled')) document.querySelector('[data-nav-toggle="true"] button')?.click()`,
    );
    await waitNav('.icon-rail--labelled');
    await takeShot('06-home-bookshelf-dark.png', 'home-bookshelf', 'dark');
    const { consoleErrors, pageErrors, httpErrors } = cdp.errors;
    const { ok, leakedKeys, rawEmojis, overflowX } = summarizeAuditResults({
      shots,
      consoleErrors,
      pageErrors,
      httpErrors,
    });
    return {
      ok,
      durationMs: Date.now() - startedAt,
      outDir: opts.outDir,
      viewport: `${opts.viewport.width}x${opts.viewport.height}`,
      pages: opts.pages,
      themes: opts.themes,
      isolation,
      globalLibraryStatus,
      shots,
      consoleErrors,
      pageErrors,
      httpErrors,
      leakedKeys,
      rawEmojis,
      overflowX,
    };
  } catch (err) {
    dumpLogTail(profileDir, ['home-hub.log']);
    throw err;
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await stopElectron(session, pids);
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }),
    );
  }
}

async function runWorkspace(opts, workspacePages) {
  const [startedAt, now, pids, shots] = [Date.now(), new Date().toISOString(), new Set(), []];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-harness-'));
  const projectDir = path.join(profileDir, 'documents/Closure/golden-visual');
  let session = null;
  const forceCleanup = () => {
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    );
  };
  const onSigInt = () => {
    forceCleanup();
    process.exit(130);
  };
  const onSigTerm = () => {
    forceCleanup();
    process.exit(143);
  };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  const wsTimeoutMs = workspacePages.includes('structure-v3') ? 240_000 : TOTAL_MS;
  const watchdog = setTimeout(() => {
    forceCleanup();
    console.error(`[cdp-visual-harness] HARD TIMEOUT (${Math.round(wsTimeoutMs / 1000)}s)`);
    process.exit(124);
  }, wsTimeoutMs);
  watchdog.unref?.();
  try {
    getElectronExe();
    if (workspacePages.includes('structure-v3')) {
      writeStructureV3Scaffold(projectDir, PROJECT_ID, now);
    } else {
      writeScaffold(projectDir, now, workspacePages.includes('authorial-surfaces'));
    }
    session = await withTimeout(
      launchElectron(profileDir, await findFreePort(), opts.viewport, 'p1.log', pids),
      35_000,
      'phase1',
    );
    session.cdp.setPhase?.('phase1:dismissModals');
    await dismissModals(session.cdp);
    session.cdp.setPhase?.('phase1:savePrefsAndRegister');
    await session.cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, locale: 'zh-CN', theme: ${j(opts.themes[0])}, windowMaterial: 'none', onboardingCompleted: true }); await window.closureDesktop.project.ensureProjectRegistration({ projectId: ${j(PROJECT_ID)}, name: '雾城档案（黄金样本）', type: 'novel', localFingerprint: ${j(projectDir)}, path: ${j(projectDir)} }); })()`,
      30_000,
    );
    await stopElectron(session, pids, true);
    session = null;
    const isolation = assertAndSeedDb(profileDir, projectDir, now);
    session = await withTimeout(
      launchElectron(profileDir, await findFreePort(), opts.viewport, 'p2.log', pids),
      40_000,
      'phase2',
    );
    const { cdp } = session;
    cdp.setPhase?.('phase2:openWorkspace');
    await openWorkspace(cdp, projectDir, now, true);
    for (let ti = 0; ti < opts.themes.length; ti++) {
      const theme = opts.themes[ti];
      if (ti > 0) {
        await cdp.eval(
          `(async () => { const p = await window.closureDesktop.settings.loadUserPreferences(); await window.closureDesktop.settings.saveUserPreferences({ ...p, theme: ${j(theme)} }); })()`,
        );
        await cdp.eval('location.reload()');
        await sleep(900);
        await cdp.waitFor(
          'typeof window.closureDesktop?.project?.listRegisteredProjects === "function"',
        );
        await openWorkspace(cdp, projectDir, now, false);
      }
      for (const page of workspacePages) {
        if (page === 'authorial-surfaces') {
          await captureAuthorialSurfaces(cdp, opts, theme, shots);
          continue;
        }
        if (page === 'tavern-workbench') {
          await captureTavernWorkbench(cdp, opts, theme, shots);
          continue;
        }
        if (page === 'structure-v3') {
          cdp.setPhase?.(`capture:${page}/${theme}`);
          await captureStructureV3(cdp, opts, theme, shots, {
            openNavByLabel,
            domAuditExpr: DOM_AUDIT_EXPR,
            sleep,
          });
          continue;
        }
        cdp.setPhase?.(`capture:${page}/${theme}`);
        const domFacts = await navigatePage(cdp, page);
        await sleep(320);
        const audit = await cdp.eval(DOM_AUDIT_EXPR);
        const snap = await cdp.screenshot(
          path.join(opts.outDir, `${page}-${theme}.png`),
          opts.minPngBytes,
        );
        shots.push({
          page,
          theme,
          file: snap.file,
          bytes: snap.bytes,
          ...audit,
          ...(domFacts ? { domFacts } : {}),
        });
        if (domFacts)
          console.error(`[cdp-visual-harness] ${page}/${theme} domFacts=${j(domFacts)}`);
        if (page === 'settings' || page === 'model-roles') {
          await cdp.pressEscape();
          await sleep(220);
        }
      }
    }
    const { consoleErrors, pageErrors, httpErrors } = cdp.errors;
    const { ok, leakedKeys, rawEmojis, overflowX } = summarizeAuditResults({
      shots,
      consoleErrors,
      pageErrors,
      httpErrors,
    });
    return {
      ok,
      durationMs: Date.now() - startedAt,
      outDir: opts.outDir,
      viewport: `${opts.viewport.width}x${opts.viewport.height}`,
      pages: workspacePages,
      themes: opts.themes,
      isolation,
      shots,
      consoleErrors,
      pageErrors,
      httpErrors,
      leakedKeys,
      rawEmojis,
      overflowX,
    };
  } catch (err) {
    dumpLogTail(profileDir, ['p1.log', 'p2.log']);
    throw err;
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    await stopElectron(session, pids);
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }),
    );
  }
}

async function runLive(opts) {
  const wantsHomeHub = opts.pages.includes('home-hub');
  const wantsDeepReading = opts.pages.some((p) => DEEP_READING_PAGES.includes(p));
  const wantsWritingDirector = opts.pages.some((p) => WRITING_DIRECTOR_PAGES.includes(p));
  const showcasePages = opts.pages.filter((p) => SHOWCASE_PAGES.includes(p));
  const workspacePages = opts.pages.filter(
    (p) =>
      !SHOWCASE_PAGES.includes(p) &&
      !DEEP_READING_PAGES.includes(p) &&
      !WRITING_DIRECTOR_PAGES.includes(p) &&
      (WORKSPACE_PAGES.includes(p) || OPTIONAL_WORKSPACE_PAGES.includes(p)),
  );
  const sharedEnv = {
    fs,
    os,
    path,
    withTimeout,
    launchElectron,
    stopElectron,
    killTree,
    findFreePort,
    assertProfileIsolation,
    dismissModals,
    openNavByLabel,
    domAuditExpr: DOM_AUDIT_EXPR,
    inWorkspaceExpr: IN_WORKSPACE_EXPR,
    summarizeAuditResults,
    sleep,
    safe,
    projectId: PROJECT_ID,
    writeScaffold,
    openWorkspace,
    requireFromShell,
  };
  if (
    wantsWritingDirector &&
    !workspacePages.length &&
    !showcasePages.length &&
    !wantsHomeHub &&
    !wantsDeepReading
  ) {
    return runWritingDirector(opts, sharedEnv);
  }
  if (
    wantsDeepReading &&
    !workspacePages.length &&
    !showcasePages.length &&
    !wantsHomeHub &&
    !wantsWritingDirector
  ) {
    return runDeepReading(opts, sharedEnv);
  }
  if (
    showcasePages.length &&
    !workspacePages.length &&
    !wantsHomeHub &&
    !wantsDeepReading &&
    !wantsWritingDirector
  ) {
    return runShowcaseWorldCg(opts, showcasePages, sharedEnv);
  }
  if (
    wantsHomeHub &&
    !workspacePages.length &&
    !showcasePages.length &&
    !wantsDeepReading &&
    !wantsWritingDirector
  )
    return runHomeHub(opts);
  if (!wantsHomeHub && !showcasePages.length && !wantsDeepReading && !wantsWritingDirector)
    return runWorkspace(opts, workspacePages);
  const startedAt = Date.now();
  const parts = [];
  if (workspacePages.length) {
    parts.push({
      key: 'workspace',
      res: await runWorkspace({ ...opts, pages: workspacePages }, workspacePages),
    });
  }
  if (wantsWritingDirector) {
    parts.push({
      key: 'writingDirector',
      res: await runWritingDirector({ ...opts, pages: [...WRITING_DIRECTOR_PAGES] }, sharedEnv),
    });
  }
  if (wantsDeepReading) {
    parts.push({
      key: 'deepReading',
      res: await runDeepReading({ ...opts, pages: [...DEEP_READING_PAGES] }, sharedEnv),
    });
  }
  if (showcasePages.length) {
    parts.push({
      key: 'showcase',
      res: await runShowcaseWorldCg({ ...opts, pages: showcasePages }, showcasePages, sharedEnv),
    });
  }
  if (wantsHomeHub) {
    parts.push({
      key: 'homeHub',
      res: await runHomeHub({ ...opts, pages: ['home-hub'] }),
    });
  }
  const shots = parts.flatMap((p) => p.res.shots);
  const consoleErrors = parts.flatMap((p) => p.res.consoleErrors);
  const pageErrors = parts.flatMap((p) => p.res.pageErrors);
  const httpErrors = parts.flatMap((p) => p.res.httpErrors);
  const isolation = Object.fromEntries(parts.map((p) => [p.key, p.res.isolation]));
  const globalLibraryStatus =
    parts.find((p) => p.key === 'homeHub')?.res.globalLibraryStatus ?? null;
  const { ok, leakedKeys, rawEmojis, overflowX } = summarizeAuditResults({
    shots,
    consoleErrors,
    pageErrors,
    httpErrors,
  });
  return {
    ok,
    durationMs: Date.now() - startedAt,
    outDir: opts.outDir,
    viewport: `${opts.viewport.width}x${opts.viewport.height}`,
    pages: opts.pages,
    themes: opts.themes,
    isolation,
    globalLibraryStatus,
    shots,
    consoleErrors,
    pageErrors,
    httpErrors,
    leakedKeys,
    rawEmojis,
    overflowX,
  };
}

async function main() {
  const opts = parseArgs();
  if (opts.selfTest) return console.log(j({ mode: 'self-test', ...runSelfTest() }, null, 2));
  const summary = await runLive(opts);
  fs.mkdirSync(opts.outDir, { recursive: true });
  fs.writeFileSync(path.join(opts.outDir, 'manifest.json'), j(summary, null, 2), 'utf8');
  console.log(j(summary, null, 2));
  if (!summary.ok) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === __filename)
  main().catch((e) => {
    console.error(`[cdp-visual-harness] ERROR: ${e?.stack || e}`);
    process.exit(1);
  });
