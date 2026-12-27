#!/usr/bin/env node
// Isolated 48-chapter non-showcase Electron page-switch perf benchmark (os.tmpdir(), auto-cleaned).
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHELL_DIR = path.join(ROOT, 'apps/desktop/client/shell');
const MAIN_ENTRY = path.join(SHELL_DIR, 'dist/main/index.cjs');
const reqShell = createRequire(path.join(SHELL_DIR, 'package.json'));
const Database = reqShell('better-sqlite3');
const YAML = reqShell('yaml');
const j = JSON.stringify;
const jp = JSON.parse;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (fn) => {
  try {
    fn();
  } catch {}
};
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const CHARS =
  '沈知言,陆沉舟,苏砚青,顾临风,白露微,陈守港,周明远,林雪岚,秦墨川,叶清歌,谢长亭,唐晚舟,许知微,裴景行,温如玉,江无涯'.split(
    ',',
  );
const TIERS = 'SSAAAABBBBBCCCCC';
const BAD_CDP_PORTS = new Set(
  '4045,5060,5061,6000,6566,6665,6666,6667,6668,6669,6697,10080'.split(',').map(Number),
);

const PROFILER_SRC = [
  `const {ipcMain}=require('electron'),{performance}=require('node:perf_hooks'),fs=require('node:fs'),M=require('node:module'),T=process.env.CLOSURE_PERF_TRACE_FILE,c={realpath:0,yamlParse:0,dbOpen:0};`,
  `const w=(o,k,f)=>{const g=o[k];if(typeof g==='function')o[k]=function(...a){c[f]++;return g.apply(this,a);};};w(fs.realpathSync,'native','realpath');`,
  `const ol=M._load;M._load=function(r,p,m){const e=ol.call(this,r,p,m);if(r==='yaml'&&e?.parse&&!e.__p){w(e,'parse','yamlParse');e.__p=1;}if(r==='better-sqlite3'&&e&&!e.__p){const O=e;function W(f,o){c.dbOpen++;return new O(f,o);}Object.setPrototypeOf(W,O);W.prototype=O.prototype;W.__p=1;return W;}return e;};`,
  `const emit=(r)=>{if(T)try{fs.appendFileSync(T,JSON.stringify(r)+'\\n');}catch{}};const oh=ipcMain.handle.bind(ipcMain);`,
  `ipcMain.handle=function(ch,fn){return oh(ch,async function(ev,...a){const t0=performance.now();try{return await fn.call(this,ev,...a);}finally{emit({kind:'ipc',ch,wallMs:Math.round((performance.now()-t0)*10)/10,tot:{...c}});}});};`,
  `let l=performance.now();setInterval(()=>{const n=performance.now(),g=n-l-10;if(g>25)emit({kind:'stall',stallMs:Math.round(g*10)/10,tot:{...c}});l=n;},10).unref();require(process.env.CLOSURE_PERF_MAIN_ENTRY);`,
].join('\n');

function makePng(w, h, seed) {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let v = n;
    for (let k = 0; k < 8; k++) v = v & 1 ? 0xedb88320 ^ (v >>> 1) : v >>> 1;
    tbl[n] = v >>> 0;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    let v = 0xffffffff;
    for (let i = 0; i < body.length; i++) v = tbl[(v ^ body[i]) & 0xff] ^ (v >>> 8);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE((v ^ 0xffffffff) >>> 0, 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2], 8);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * (w * 3 + 1) + 1 + x * 3;
      raw.set([(x + seed * 37) & 255, (y + seed * 73) & 255, ((x ^ y) + seed * 19) & 255], i);
    }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildSynthetic48ChapterProject(dir, pid, nowIso) {
  for (const r of ['canon', 'chapters', 'assets/images', 'assets/studio', 'maps/assets'])
    fs.mkdirSync(path.join(dir, r), { recursive: true });
  const workId = `work-real-48ch-${pid}`;
  const lore = '旧港长夜的铁桥下，雾气沿石阶漫上铜钟塔，历代守闸人记录着每一次潮汐涨落与暗流交锋。';
  const [chapters, episodes, cards, media, uses, nodes, edges] = [[], [], [], [], [], [], []];
  for (let i = 0; i < 48; i++) {
    const n = String(i + 1).padStart(3, '0');
    const body = `---\ntitle: "第${i + 1}章 雾港暗涌${n}"\nstatus: final\n---\n\n# 第${i + 1}章 雾港暗涌${n}\n\n${Array.from({ length: 14 }, (_, p) => `第${i + 1}章第${p + 1}段：${lore}`).join('\n\n')}`;
    const cf = `chapters/ch-${n}.md`;
    fs.writeFileSync(path.join(dir, cf), body, 'utf8');
    const [ch, ep] = jp(
      `[{"id":"ch-${n}","title":"第${i + 1}章 雾港暗涌${n}","sort_order":${i},"summary":"摘要：${lore}","summary_source":"user","status":"final","word_count":${body.length},"chapter_kind":"mainline","display_number":"${i + 1}","sections":[{"id":"ch-${n}-sec-1","sort_order":0,"content_file":"${cf}","word_count":${body.length}}]},{"id":"ep-${n}","index":${i},"phase_ref":"${i < 24 ? 'phase-1' : 'phase-2'}","title":"第${i + 1}幕","summary":"详纲：${lore}","character_progressions":[],"emotional_beats":[],"pacing_beats":[],"foreshadowing":[],"payoffs":[],"dependsOn":[]}]`,
    );
    chapters.push(ch);
    episodes.push(ep);
  }
  for (let i = 0; i < 16; i++) {
    const id = `char-${String(i + 1).padStart(2, '0')}`;
    const png = makePng(256, 256, i + 1);
    const h = sha(png);
    const rel = `assets/images/studio-${h}.png`;
    fs.writeFileSync(path.join(dir, rel), png);
    const [m, u, c] = jp(
      `[{"assetId":"asset-${id}","version":1,"novelId":"${workId}","registryId":"${pid}","relativePath":"${rel}","sha256":"${h}","mimeType":"image/png","width":256,"height":256,"stage":"bound","error":null},{"target":{"kind":"character-avatar","subjectId":"${id}","slot":"avatar"},"assetId":"asset-${id}","revision":1},{"id":"${id}","type":"character","name":"${CHARS[i]}","characterTier":"${TIERS[i]}","summary":"${CHARS[i]}：${lore}","tags":["核心角色"],"status":"active","locked":false,"basics":{"role":"${i < 2 ? '主角' : '人物'}"},"relationships":[],"sourceRefs":[]}]`,
    );
    media.push(m);
    uses.push(u);
    cards.push(c);
  }
  for (let i = 0; i < 8; i++)
    cards.push(
      jp(
        `{"id":"loc-${String(i + 1).padStart(2, '0')}","type":"location","name":"雾港地标${i + 1}","summary":"${lore}","tags":["世界设定"],"status":"active","locked":false,"relationships":[],"sourceRefs":[]}`,
      ),
    );
  fs.writeFileSync(path.join(dir, 'assets/studio/workbench.json'), j({ version: 1, media, uses }));
  for (let i = 0; i < 10; i++)
    nodes.push(
      jp(
        `{"id":"node-char-${String(i + 1).padStart(2, '0')}","assetCardId":"char-${String(i + 1).padStart(2, '0')}","label":"${CHARS[i]}","type":"character","locked":false}`,
      ),
    );
  for (let i = 0; i < 10 && edges.length < 24; i++)
    for (let k = i + 1; k < 10 && edges.length < 24; k++)
      edges.push(
        jp(
          `{"id":"edge-${String(edges.length + 1).padStart(2, '0')}","from":"${nodes[i].id}","to":"${nodes[k].id}","relationType":"custom","originalRelationType":"${(i + k) % 2 ? 'ally' : 'rival'}","label":"${CHARS[i]}与${CHARS[k]}","actuality":"established","direction":"directed","assertionKind":"objective","polarity":"${(i + k) % 3 === 0 ? 'negative' : 'positive'}","visibility":"public","strength":7,"sourceRefs":[],"locked":false}`,
        ),
      );
  const mapPng = makePng(512, 512, 99);
  fs.writeFileSync(path.join(dir, 'maps/assets/map-base.png'), mapPng);
  const atlasJson = `{"schemaVersion":1,"projectId":"${pid}","revision":1,"domains":{"dom-1":{"version":1,"domainId":"dom-1","title":"雾港域","geometryKind":"plane","dimension":2,"capabilities":{"read":true,"write":true,"compute":[],"generate":[],"render":[]},"ruleRefs":[]}},"frames":{"frm-1":{"version":1,"frameId":"frm-1","domainId":"dom-1","spaceKind":"image-pixels","unit":"px","precision":"1"}},"floors":{},"objects":{},"connections":{},"maps":{"map-1":{"version":1,"mapId":"map-1","title":"旧港总图","domainId":"dom-1","viewKind":"region","frameId":"frm-1","submapLinks":[],"baseImageRef":"asset-map-base","baseImagePlacement":{"schemaVersion":1,"frameId":"frm-1","origin":{"x":0,"y":0},"xAxis":{"x":512,"y":0},"yAxis":{"x":0,"y":512}}}},"layers":{"lyr-1":{"version":1,"layerId":"lyr-1","mapId":"map-1","title":"地标层","order":0,"visible":true,"locked":false}},"features":{},"bindings":{},"assets":{"asset-map-base":{"version":1,"assetId":"asset-map-base","relativePath":"assets/map-base.png","mediaType":"image/png","contentDigest":"${sha(mapPng)}","byteSize":${mapPng.length},"origin":"bench"}},"history":[],"receipts":{}}`;
  fs.writeFileSync(path.join(dir, 'maps/atlas.json'), atlasJson, 'utf8');

  const shards = {
    outline: YAML.stringify({
      outline: {
        phases: jp(
          '[{"id":"phase-1","title":"第一卷 雾港暗潮","estimated_chapters":24},{"id":"phase-2","title":"第二卷 钟塔长夜","estimated_chapters":24}]',
        ),
      },
      novel: { chapters },
      episode_outlines: episodes,
    }),
    scenes: '{}\n',
    cards: YAML.stringify({ asset_cards: cards, relationship_graph: { version: 1, nodes, edges } }),
    promises: '{}\n',
  };
  const canonShards = {};
  for (const [k, v] of Object.entries(shards)) {
    const buf = Buffer.from(v, 'utf8');
    fs.writeFileSync(path.join(dir, `canon/${k}.yaml`), buf);
    canonShards[k] = sha(buf);
  }
  const rootDoc = jp(
    `{"canon_layout_version":2,"meta":{"id":"${workId}","project_id":"${pid}","version":12,"name":"雾城长夜（48章实测本）","type":"novel","logline":"48章真实性能基准项目。","genre":"悬疑","target_audience":"adult","distribution_profile":"public_serialized","default_rating_track":"all_ages","created_at":"${nowIso}","updated_at":"${nowIso}"},"narrative_domain":{"version":1,"cardNodes":[],"issues":[]},"creative_brief":{"rawRequirement":"${lore}","genre":"悬疑"},"field_metadata":{"relationship_graph":{"version":3,"source":"user","locked":false,"stale":false,"dependsOn":[]}},"storyboard":{"shots":[]}}`,
  );
  rootDoc.canon_shards = canonShards;
  fs.writeFileSync(path.join(dir, 'project.yaml'), YAML.stringify(rootDoc), 'utf8');
}

const bindFreePort = async () => {
  for (let i = 0; i < 24; i++) {
    const p = await new Promise((res, rej) => {
      const s = net.createServer().on('error', rej);
      s.listen(0, '127.0.0.1', () => {
        const port = s.address()?.port || 0;
        s.close(() => (port ? res(port) : rej(new Error('no port'))));
      });
    });
    if (p >= 1024 && p <= 65535 && !BAD_CDP_PORTS.has(p)) return p;
  }
  throw new Error('No safe free CDP port');
};

async function connectCdp(port) {
  let wsUrl = null;
  for (const end = Date.now() + 30_000; Date.now() < end && !wsUrl; await sleep(200)) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2000),
      });
      const list = r.ok ? await r.json() : [];
      wsUrl = list.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl && !/^devtools:/.test(t.url || ''),
      )?.webSocketDebuggerUrl;
    } catch {}
  }
  if (!wsUrl) throw new Error(`CDP target timeout on port ${port}`);
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  let seq = 1;
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('WS timeout')), 15_000);
    ws.addEventListener('open', () => (clearTimeout(t), res()));
    ws.addEventListener('error', (e) => (clearTimeout(t), rej(e?.error || new Error('WS'))));
  });
  ws.addEventListener('message', ({ data }) => {
    const msg = jp(String(data));
    const it = msg.id ? pending.get(msg.id) : null;
    if (!it) return;
    pending.delete(msg.id);
    clearTimeout(it.timer);
    msg.error ? it.rej(new Error(msg.error.message)) : it.res(msg.result);
  });
  const send = (method, params = {}, ms = 25_000) =>
    new Promise((res, rej) => {
      const id = seq++;
      const timer = setTimeout(
        () => (pending.delete(id), rej(new Error(`CDP timeout: ${method}`))),
        ms,
      );
      pending.set(id, { res, rej, timer });
      ws.send(j({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r?.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r?.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  const vp = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
  await send('Emulation.setDeviceMetricsOverride', vp).catch(() => {});
  const waitFor = async (expr, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(80))
      if (await evalJs(expr).catch(() => null)) return true;
    return false;
  };
  return { send, eval: evalJs, waitFor, close: () => safe(() => ws.close()) };
}

const TOUR_STEPS = `overview||总览|Overview||.overview-page,.overview-shell,input[placeholder]
character_graph||人物关系|Character||.char-graph-topbar,.closure-character-graph
world_map||世界图册|Atlas|World map||.atlas-workspace,.atlas-shell,[data-testid*="atlas"]
world_sandbox||世界沙盘|世界演进|World Sandbox||[data-testid="world-sandbox-page"]
structure||结构|Structure||.structure-v3-shell,[data-structure-layout="v3"]
setting||设定|Setting||.setting-layout,[data-tour-target="tour-setting-workspace"]
outline||大纲|Outline||[data-testid="outline-sandbox-view"],.outline-editor
writing||写作|Writing||[data-tour-target="tour-writing-stage"]
character_graph_warm||人物关系|Character||.char-graph-topbar,.closure-character-graph
world_map_warm||世界图册|Atlas|World map||.atlas-workspace,.atlas-shell,[data-testid*="atlas"]`
  .split('\n')
  .map((row) => row.split('||'));

async function main() {
  if (!fs.existsSync(MAIN_ENTRY)) throw new Error(`Built Electron main missing: ${MAIN_ENTRY}`);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-real-perf-'));
  const projectDir = path.join(profileDir, 'projects', 'real-48ch-book');
  const tracePath = path.join(profileDir, 'main-trace.jsonl');
  const wrapperPath = path.join(profileDir, 'profiler-entry.cjs');
  const nowIso = new Date().toISOString();
  let proc = null;
  let cdp = null;
  try {
    buildSynthetic48ChapterProject(projectDir, '99048', nowIso);
    fs.writeFileSync(wrapperPath, PROFILER_SRC, 'utf8');
    const port = await bindFreePort();
    const env = Object.assign({}, process.env, {
      CLOSURE_PRIVATE_PROFILE: profileDir,
      CLOSURE_BACKGROUND_WINDOW: '1',
      CLOSURE_CDP_PORT: String(port),
      CLOSURE_PERF_TRACE_FILE: tracePath,
      CLOSURE_PERF_MAIN_ENTRY: MAIN_ENTRY,
    });
    for (const k of 'ELECTRON_RUN_AS_NODE,ORISON_SMOKE,CLOSURE_SMOKE,ELECTRON_RENDERER_URL'.split(
      ',',
    ))
      delete env[k];
    const logFd = fs.openSync(path.join(profileDir, 'electron.log'), 'a');
    const flags = [
      wrapperPath,
      ...'--force-device-scale-factor=1,--disable-background-timer-throttling,--disable-renderer-backgrounding,--disable-backgrounding-occluded-windows,--disable-features=CalculateNativeWinOcclusion'.split(
        ',',
      ),
    ];
    proc = spawn(reqShell('electron'), flags, {
      cwd: SHELL_DIR,
      env,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    safe(() => fs.closeSync(logFd));

    cdp = await connectCdp(port);
    const bridgeOk = await cdp.waitFor(
      'typeof window.closureDesktop?.project?.listRegisteredProjects==="function"',
      20_000,
    );
    if (!bridgeOk) throw new Error('Bridge timeout');
    const sql =
      'INSERT OR REPLACE INTO projects (project_id,project_name,project_type,project_path,local_fingerprint,last_opened_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)';
    const db = new Database(path.join(profileDir, 'home/.closure/data/projects.db'));
    try {
      const rec = [
        '99048',
        '雾城长夜（48章实测本）',
        'novel',
        projectDir,
        projectDir,
        nowIso,
        nowIso,
        nowIso,
      ];
      db.prepare(sql).run(...rec);
    } finally {
      db.close();
    }
    await cdp.eval(
      `(async()=>{const s=window.closureDesktop.settings,p=await s.loadUserPreferences();await s.saveUserPreferences({...p,locale:'zh-CN',theme:'light',windowMaterial:'none',onboardingCompleted:true});})()`,
    );
    await cdp.send('Page.reload', { ignoreCache: false });
    await sleep(800);
    await cdp.waitFor('document.body.innerText.includes("雾城长夜")', 15_000);
    await cdp.eval(
      `(()=>{[...document.querySelectorAll('button,[role="button"],.project-card')].find(e=>(e.textContent||'').includes('雾城长夜'))?.click();})()`,
    );
    const wsOk = await cdp.waitFor(
      'Boolean(document.querySelector(".icon-rail"))&&!document.querySelector(\'[data-testid="home-shell"]\')',
      20_000,
    );
    if (!wsOk) throw new Error('Workspace open timeout');
    await sleep(400);
    await cdp.eval(
      `(()=>{window.__perfLt=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries())window.__perfLt.push({s:e.startTime,d:Math.round(e.duration*10)/10});}).observe({type:'longtask',buffered:false});}catch{}})()`,
    );

    let cursor = 0;
    const drain = () => {
      if (!fs.existsSync(tracePath)) return [];
      const lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean);
      const out = lines.slice(cursor).flatMap((l) => {
        try {
          return [jp(l)];
        } catch {
          return [];
        }
      });
      cursor = lines.length;
      return out;
    };
    let prevTot = { dbOpen: 0, yamlParse: 0, realpath: 0 };
    const initEv = drain();
    if (initEv.length && initEv.at(-1).tot) prevTot = initEv.at(-1).tot;
    const max = (arr, k) => arr.reduce((a, x) => Math.max(a, x[k] || 0), 0);
    const rows = [];
    for (const [id, labelRe, sel] of TOUR_STEPS) {
      const m = await cdp.eval(
        `(async()=>{const lt0=(window.__perfLt||[]).length,t0=performance.now(),re=new RegExp(${j(labelRe)},'i');const btn=[...document.querySelectorAll('.icon-rail button.icon-rail-btn')].find(b=>re.test((b.getAttribute('aria-label')||b.textContent||'').trim()));if(!btn)return{ok:false,reason:'nav-not-found'};let f1DomMs=null,sawSkeleton=false,settledMs=null;const isVis=(s)=>{const el=document.querySelector(s);if(!el)return false;const r=el.getBoundingClientRect();return r.width>0&&r.height>0;};const check=()=>{const dt=Math.round((performance.now()-t0)*10)/10;if(document.querySelector('[data-testid="workspace-page-skeleton"]')){sawSkeleton=true;if(f1DomMs===null)f1DomMs=dt;}if(f1DomMs===null&&btn.getAttribute('aria-current')==='page')f1DomMs=dt;if(settledMs===null&&isVis(${j(sel)}))settledMs=dt;};const mo=new MutationObserver(check);mo.observe(document.body,{childList:true,subtree:true,attributes:true});btn.click();const syncClickMs=Math.round((performance.now()-t0)*10)/10;check();for(const end=t0+12000;settledMs===null&&performance.now()<end;await new Promise(r=>setTimeout(r,8)))check();await new Promise(r=>setTimeout(r,200));mo.disconnect();const lts=(window.__perfLt||[]).slice(lt0);return{ok:settledMs!==null,syncClickMs,f1DomMs,sawSkeleton,settledMs,longTaskCount:lts.length,maxLongTaskMs:lts.reduce((a,x)=>Math.max(a,x.d),0)};})()`,
      );
      const ev = drain();
      const ipcs = ev.filter((e) => e.kind === 'ipc');
      const stalls = ev.filter((e) => e.kind === 'stall');
      const top = ipcs.reduce((a, x) => (!a || x.wallMs > a.wallMs ? x : a), null);
      const endTot = ev.length && ev.at(-1).tot ? ev.at(-1).tot : prevTot;
      rows.push({
        step: id,
        ...m,
        mainStallMaxMs: max(stalls, 'stallMs'),
        ipcCount: ipcs.length,
        topIpc: top ? `${top.ch}(${top.wallMs}ms)` : '',
        dbOpens: endTot.dbOpen - prevTot.dbOpen,
        yamlParses: endTot.yamlParse - prevTot.yamlParse,
        realpath: endTot.realpath - prevTot.realpath,
      });
      prevTot = endTot;
    }
    console.log('\n=== Real 48-Chapter Page Switch Benchmark ===');
    console.table(rows);
    console.log(j({ project: 'synthetic-48ch-sharded', results: rows }, null, 2));
    if (rows.some((r) => !r.ok)) throw new Error('One or more benchmark tour steps failed');
  } finally {
    cdp?.close();
    const pid = proc?.pid;
    if (pid)
      safe(() => execFileSync('taskkill', ['/PID', `${pid}`, '/T', '/F'], { stdio: 'ignore' }));
    await sleep(300);
    safe(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  }
}
main().catch((err) => {
  console.error('[bench-real-pages-perf] FAILED:', err);
  process.exit(1);
});
