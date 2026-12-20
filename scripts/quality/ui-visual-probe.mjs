#!/usr/bin/env node
/**
 * Closure isolated hidden-window CDP visual & 8-invariant regression probe.
 * Usage:
 *   node scripts/quality/ui-visual-probe.mjs --self-test [--json]
 *   node scripts/quality/ui-visual-probe.mjs [--screenshots <dir>] [--json]
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const SHELL_DIR = path.resolve(path.dirname(__filename), '..', '..', 'apps/desktop/client/shell');
const BIN = process.platform === 'win32' ? 'electron.exe' : 'electron';
const ELECTRON_EXE = path.join(SHELL_DIR, 'node_modules/electron/dist', BIN);
const MAIN_ENTRY = path.join(SHELL_DIR, 'dist/main/index.cjs');

export const PROBE_VIEWPORTS = {
  standard: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  narrow: { width: 1100, height: 760, deviceScaleFactor: 1, mobile: false },
};
export const RAW_UI_EMOJI_RE =
  /[\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u2713\u2714\u2715\u2716\u2717\u2718\u26A0\u2705\u274C\u2728\u2B50\u2605\u2606\u23F3\u23F0\u231A\u231B]/u;

export function parseRgbLuminance(cssColor) {
  const s = String(cssColor || '');
  const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i.exec(s);
  if (srgb)
    return srgb[4] !== undefined && Number(srgb[4]) === 0
      ? null
      : 255 * (0.2126 * +srgb[1] + 0.7152 * +srgb[2] + 0.0722 * +srgb[3]);
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(s);
  if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return null;
  return 0.2126 * +m[1] + 0.7152 * +m[2] + 0.0722 * +m[3];
}

/** Pure 8-invariant evaluator shared by live CDP runs and `--self-test`. */
export function evaluateProbeSnapshot(snap) {
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, passed: Boolean(ok), detail });
  const len = (a) => a?.length ?? 0;
  const [cErr, pErr, hErr] = [len(snap.consoleErrors), len(snap.pageErrors), len(snap.httpErrors)];
  add('zero-runtime-errors', cErr + pErr + hErr === 0, { cErr, pErr, hErr });
  const recent = Array.isArray(snap.recentProjects) ? snap.recentProjects : [];
  const sb = recent.filter((p) => p?.projectId === '00000' || p?.isSandboxShowcase).length;
  add('no-sandbox-recent-projects', sb === 0, { sandboxCount: sb });
  const [bareKeys, rawEmojis] = [len(snap.bareI18nKeys), len(snap.rawEmojiNodes)];
  add('no-bare-i18n-or-raw-emoji', bareKeys === 0 && rawEmojis === 0, { bareKeys, rawEmojis });
  const lum =
    typeof snap.darkBookshelfLuminance === 'number'
      ? snap.darkBookshelfLuminance
      : parseRgbLuminance(snap.darkBookshelfBg);
  add('dark-bookshelf-luminance', lum !== null && lum < 50, {
    lum,
    bg: snap.darkBookshelfBg ?? null,
  });
  const titles = Array.isArray(snap.statusBarTitles) ? snap.statusBarTitles : [];
  const missing = titles.filter((t) => !t || !String(t.title || '').trim()).length;
  add('statusbar-page-title-non-empty', titles.length > 0 && missing === 0, {
    sampled: titles.length,
    missing,
  });
  const [vh, dr] = [snap.viewportHeight ?? PROBE_VIEWPORTS.standard.height, snap.drawerRect];
  const drOk = dr == null ? !snap.requireDrawer : dr.top >= 36 && dr.bottom <= vh - 22;
  add('app-drawer-geometry', drOk, { drawerRect: dr ?? null, viewportHeight: vh });
  const micro = (snap.reducedMotionAnimDurationsMs ?? []).filter(
    (ms) => ms > 0 && ms <= 0.05,
  ).length;
  add('reduced-motion-no-microsecond-anims', micro === 0, { microCount: micro });
  const [escOk, scrims, railW] = [
    snap.paletteEscapeClosed !== false,
    snap.paletteResidualOverlays,
    snap.collapsedIconRailBottomWidth,
  ];
  const validRail = typeof railW === 'number' && railW > 0 && railW <= 52;
  const railOk = snap.requireCollapsedRail ? validRail : railW == null || validRail;
  const detail = { escOk, scrims: scrims ?? null, railW: railW ?? null };
  if (scrims > 0 && snap.paletteResidualDiag) detail.diag = snap.paletteResidualDiag;
  add('palette-and-icon-rail-invariants', escOk && scrims === 0 && railOk, detail);
  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.id);
  return { passed: failedChecks.length === 0, checks, failedChecks };
}

export function runSelfTest() {
  const base = {
    consoleErrors: [],
    pageErrors: [],
    httpErrors: [],
    recentProjects: [{ projectId: 'bk-1' }],
    bareI18nKeys: [],
    rawEmojiNodes: [],
    darkBookshelfBg: 'rgb(26, 28, 27)',
    statusBarTitles: [{ page: 'overview', title: '概览' }],
    viewportHeight: 800,
    drawerRect: { top: 38, bottom: 776 },
    requireDrawer: true,
    reducedMotionAnimDurationsMs: [0, 150],
    paletteEscapeClosed: true,
    paletteResidualOverlays: 0,
    collapsedIconRailBottomWidth: 48,
    requireCollapsedRail: true,
  };
  const passRes = evaluateProbeSnapshot(base);
  assert.equal(passRes.passed && passRes.checks.length === 8, true);
  assert.equal(parseRgbLuminance('rgba(0, 0, 0, 0)'), null);
  assert.equal(Math.round(parseRgbLuminance('color(srgb 0.1 0.11 0.1 / 0.92)')), 27);
  for (const ch of '⏳⏰⌚⌛') assert.equal(RAW_UI_EMOJI_RE.test(ch), true);
  const failRes = evaluateProbeSnapshot({
    ...base,
    consoleErrors: [{ text: 'err' }],
    httpErrors: [{ status: 403, url: 'http://localhost/403' }],
    recentProjects: [{ projectId: '00000' }],
    bareI18nKeys: ['outlinePage.missingKey'],
    rawEmojiNodes: ['⏳ Loading'],
    darkBookshelfBg: null,
    statusBarTitles: [{ page: 'writing', title: '' }],
    drawerRect: null,
    reducedMotionAnimDurationsMs: [0.01],
    paletteEscapeClosed: false,
    paletteResidualOverlays: 1,
    collapsedIconRailBottomWidth: 180,
  });
  assert.deepEqual(
    [failRes.passed, failRes.failedChecks],
    [false, passRes.checks.map((c) => c.id)],
  );
  return { passed: true, checksVerified: 8 };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safe = (fn) => {
  try {
    fn();
  } catch {}
};
const findFreePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer().on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address()?.port || 0;
      srv.close(() => (port ? resolve(port) : reject(new Error('No free port'))));
    });
  });

function killProcessTree(pid) {
  if (!pid) return;
  safe(() =>
    process.platform === 'win32'
      ? execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          stdio: 'ignore',
          timeout: 8000,
        })
      : process.kill(pid, 'SIGKILL'),
  );
}

async function waitForCdpPage(port, timeoutMs = 45000) {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(350)) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(2500),
      });
      const list = res.ok ? await res.json() : [];
      const page = list.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl && !/^devtools:/.test(t.url || ''),
      );
      if (page) return page;
    } catch {}
  }
  throw new Error(`Timed out waiting for CDP target on port ${port}`);
}

function createCdpClient(wsUrl) {
  const pending = new Map();
  const [consoleErrors, pageErrors, httpErrors] = [[], [], []];
  let [ws, seq] = [null, 1];
  const send = (method, params = {}, timeoutMs = 20000) =>
    new Promise((resolve, reject) => {
      const id = seq++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r?.exceptionDetails) throw new Error(r.exceptionDetails.text || 'eval error');
    return r?.result?.value;
  };
  const connect = async () => {
    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP connect timeout')), 15000);
      ws.addEventListener('open', () => (clearTimeout(t), resolve()));
      ws.addEventListener('error', (e) => (clearTimeout(t), reject(e?.error || new Error('WS'))));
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
        if (msg.error) it.reject(new Error(`${it.method}: ${msg.error.message}`));
        else it.resolve(msg.result);
        return;
      }
      const p = msg.params;
      if (msg.method === 'Runtime.consoleAPICalled' && p?.type === 'error') {
        const t = (p.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        consoleErrors.push({ text: t.slice(0, 300) });
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const ex = p?.exceptionDetails;
        pageErrors.push({
          text: String(ex?.exception?.description || ex?.text || 'err').slice(0, 300),
        });
      } else if (msg.method === 'Network.responseReceived') {
        const st = p?.response?.status ?? 0;
        if (st === 403 || st >= 500) httpErrors.push({ status: st, url: p?.response?.url || '' });
      }
    });
    for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable']) await send(m);
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  };
  const screenshot = async (outFile) => {
    let lastErr;
    for (let i = 0; i < 3; i++) {
      try {
        await evalJs(RAF_SETTLE_EXPR).catch(() => {});
        const res = await send(
          'Page.captureScreenshot',
          { format: 'png', fromSurface: true },
          25000,
        );
        const buf = Buffer.from(res?.data || '', 'base64');
        if (!buf.length) throw new Error('Empty screenshot payload');
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, buf);
        if (fs.statSync(outFile).size === 0) throw new Error('Zero-byte screenshot file');
        return;
      } catch (err) {
        lastErr = err;
        await sleep(300);
      }
    }
    throw new Error(
      `Screenshot failed (${path.basename(outFile)}): ${lastErr?.message || lastErr}`,
    );
  };
  const pressKey = async ({ key, code, vk, modifiers = 0 }) => {
    const p = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...p });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...p });
  };
  const waitFor = async (expr, timeoutMs = 15000, pollMs = 150) => {
    for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(pollMs)) {
      const v = await evalJs(expr).catch(() => null);
      if (v) return v;
    }
    return null;
  };
  const close = () => safe(() => ws?.close());
  return {
    connect,
    send,
    eval: evalJs,
    screenshot,
    pressKey,
    waitFor,
    close,
    errors: { consoleErrors, pageErrors, httpErrors },
  };
}

const DOM_TEXT_AUDIT_EXPR = `(() => { const e = /${RAW_UI_EMOJI_RE.source}/u, k = /^[a-z][a-zA-Z0-9]*\\.[a-zA-Z0-9_.-]{2,}$/, bareI18nKeys = [], rawEmojiNodes = []; for (const el of document.querySelectorAll('button, nav a, [role="tab"], h1, h2, h3')) { const r = el.getBoundingClientRect(), t = r.width && r.height ? (el.innerText || '').trim() : ''; if (!t) continue; if (k.test(t) && !/\\.(?:md|yaml|json|png|ts|tsx)$/i.test(t)) bareI18nKeys.push(t); if (e.test(t.replace(/\\u2726/g, ''))) rawEmojiNodes.push(t.slice(0, 60)); } return { bareI18nKeys, rawEmojiNodes }; })()`;
const REDUCED_MOTION_AUDIT_EXPR = `(() => { const toMs = (v) => { const m = /^(\\d+(?:\\.\\d+)?)(m?s)$/i.exec(String(v || '').trim()); return m ? Number(m[1]) * (m[2].toLowerCase() === 's' ? 1000 : 1) : 0; }; const out = (document.getAnimations?.() || []).map((a) => Number(a.effect?.getTiming?.().duration) || 0); for (const el of document.querySelectorAll('button,.icon-rail,.status-bar,.closure-app-drawer,.cmd-palette')) { const cs = getComputedStyle(el); for (const raw of [...cs.transitionDuration.split(','), ...cs.animationDuration.split(',')]) { const ms = toMs(raw); if (ms > 0) out.push(ms); } } return out; })()`;
const DARK_BG_EXPR = `(() => { for (const s of ['.projects-page', '.projects-welcome', '.app-shell', '.fui-FluentProvider', 'body', 'html']) { const el = document.querySelector(s), bg = el ? getComputedStyle(el).backgroundColor : ''; if (bg && !/rgba\\([^)]*,\\s*0\\s*\\)$/i.test(bg) && bg !== 'transparent') return bg; } return null; })()`;
const VISUAL_SETTLED_EXPR = `(() => { if (document.documentElement.dataset.themeSwitching) return false; for (const a of document.getAnimations?.() || []) { if (a.playState !== 'running' && a.playState !== 'pending') continue; const p = a.effect?.pseudoElement || '', t = a.effect?.getTiming?.(), dur = Number(t?.duration) || 0; if (p.startsWith('::view-transition') || (t?.iterations !== Infinity && dur > 0 && dur <= 2000)) return false; } return true; })()`;
const STRIP_ENV = 'ELECTRON_RUN_AS_NODE ORISON_SMOKE CLOSURE_SMOKE ELECTRON_RENDERER_URL'.split(
  ' ',
);
const ELECTRON_FLAGS = [
  MAIN_ENTRY,
  ...'--force-device-scale-factor=1 --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows'.split(
    ' ',
  ),
];
const CTRL_SHIFT_P = { key: 'P', code: 'KeyP', vk: 80, modifiers: 10 };
const ESC_KEY = { key: 'Escape', code: 'Escape', vk: 27, modifiers: 0 };
const SCRIM_SEL = '.cmd-palette, .cmd-palette-backdrop, .fui-DialogSurface__backdrop';
const RAF_SETTLE_EXPR = `new Promise((r) => { const t = setTimeout(r, 1500); requestAnimationFrame(() => (clearTimeout(t), r())); })`;
const SCRIM_DIAG_EXPR = `(() => { const nodes = [...document.querySelectorAll(${JSON.stringify(SCRIM_SEL)})].map((el) => ({ className: String(el.className || ''), opacity: getComputedStyle(el).opacity, animations: (el.getAnimations?.() || []).map((a) => ({ state: a.playState, dur: a.effect?.getTiming?.().duration ?? null })) })); return { count: nodes.length, hasModal: document.body.classList.contains('closure-has-modal'), nodes }; })()`;

async function runLiveProbe({ screenshotsDir = null } = {}) {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-probe-'));
  const cdpPort = await findFreePort();
  const env = {
    ...process.env,
    CLOSURE_PRIVATE_PROFILE: profileDir,
    CLOSURE_BACKGROUND_WINDOW: '1',
    CLOSURE_CDP_PORT: String(cdpPort),
  };
  for (const k of STRIP_ENV) delete env[k];
  const outFd = fs.openSync(path.join(profileDir, 'electron.log'), 'w');
  let [proc, cdp] = [null, null];
  try {
    proc = spawn(ELECTRON_EXE, ELECTRON_FLAGS, {
      cwd: SHELL_DIR,
      env,
      stdio: ['ignore', outFd, outFd],
      windowsHide: true,
    });
    cdp = createCdpClient((await waitForCdpPage(cdpPort)).webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Emulation.setDeviceMetricsOverride', PROBE_VIEWPORTS.standard);
    const click = (s) => cdp.eval(`document.querySelector(${JSON.stringify(s)})?.click()`);
    const waitSel = (s, ms = 12000) =>
      cdp.waitFor(`Boolean(document.querySelector(${JSON.stringify(s)}))`, ms);
    const shot = (n) => (screenshotsDir ? cdp.screenshot(path.join(screenshotsDir, n)) : null);

    // 1. Wait for Onboarding Step 1 -> switch to real Dark theme -> dismiss -> Dark Bookshelf
    const shelfBtnSel = '[data-testid="welcome-open-showcase-btn"], .projects-recent button';
    if (await waitSel('[data-theme-choice="dark"]', 15000)) {
      await click('[data-theme-choice="dark"]');
      await cdp.waitFor(`document.documentElement.dataset.theme === 'dark'`, 6000);
      await click('[data-testid="onboarding-skip-btn"], [data-testid="onboarding-close-btn"]');
      await cdp.waitFor(
        `!document.querySelector('[data-testid="onboarding-skip-btn"], .fui-DialogSurface')`,
        8000,
      );
    }
    await waitSel(shelfBtnSel, 12000);
    await cdp.waitFor(VISUAL_SETTLED_EXPR, 8000);
    await shot('01-dark-bookshelf-1280x800.png');
    const darkBookshelfBg = await cdp.eval(DARK_BG_EXPR);
    const darkBookshelfLuminance = parseRgbLuminance(darkBookshelfBg);
    const shelfAudit = await cdp.eval(DOM_TEXT_AUDIT_EXPR);

    // 2. Enter showcase 00000 workspace & sample real .status-bar page titles (no fake fallback)
    await click(shelfBtnSel);
    await waitSel('[data-testid="status-bar-demo-readonly"]', 25000);
    if (await waitSel('[data-testid="spotlight-skip-btn"]', 5000)) {
      await click('[data-testid="spotlight-skip-btn"]');
      await cdp.waitFor(`!document.querySelector('[data-testid="spotlight-tour-overlay"]')`, 5000);
    }
    await sleep(300);
    const readTitle = () =>
      cdp.eval(
        `(document.querySelector('.status-bar .status-bar-page')?.textContent || '').trim()`,
      );
    const overviewTitle = await readTitle();
    await cdp.eval(
      `document.querySelectorAll('.icon-rail .icon-rail-group')[1]?.querySelectorAll('button.icon-rail-btn')[4]?.click()`,
    );
    await waitSel('[data-testid="writing-cocreation-menu-btn"]', 12000);
    await sleep(350);
    const writingTitle = await readTitle();
    const wsAudit = await cdp.eval(DOM_TEXT_AUDIT_EXPR);
    const recentProjects = await cdp.eval(
      `(() => { try { return JSON.parse(localStorage.getItem('closure_recent_projects') || '[]') || []; } catch { return []; } })()`,
    );

    // 3. Open real right-side AppDrawer & measure geometry (requireDrawer: true)
    await click('[data-testid="writing-cocreation-menu-btn"]');
    await waitSel('[data-testid="writing-cocreation-open-style"]', 5000);
    await click('[data-testid="writing-cocreation-open-style"]');
    await cdp.waitFor(
      `(() => { const r = document.querySelector('.closure-app-drawer-root')?.getBoundingClientRect(); return Boolean(r && r.width > 0 && r.height > 0); })()`,
      8000,
    );
    await cdp.waitFor(VISUAL_SETTLED_EXPR, 5000);
    await shot('02-writing-drawer-1280x800.png');
    const drawerRect = await cdp.eval(
      `document.querySelector('.closure-app-drawer-root')?.getBoundingClientRect().toJSON() ?? null`,
    );
    await cdp.pressKey(ESC_KEY);
    await cdp.waitFor(`!document.querySelector('.closure-app-drawer-root')`, 5000);
    await sleep(250);

    // 4. Real CommandPalette Ctrl+Shift+P -> Esc -> 3x 120ms rapid toggle
    await cdp.pressKey(CTRL_SHIFT_P);
    const opened = Boolean(await waitSel('.cmd-palette', 4000));
    await cdp.pressKey(ESC_KEY);
    const paletteEscapeClosed =
      opened && Boolean(await cdp.waitFor(`!document.querySelector('.cmd-palette')`, 5000));
    const hasModalExpr = `document.body.classList.contains('closure-has-modal')`;
    for (let i = 0; i < 3; i++) {
      await cdp.pressKey(CTRL_SHIFT_P);
      await cdp.waitFor(
        `Boolean(document.querySelector('.cmd-palette')) && ${hasModalExpr}`,
        1500,
        25,
      );
      await sleep(120);
      await cdp.pressKey(ESC_KEY);
      await cdp.waitFor(`!${hasModalExpr}`, 1500, 25);
      await sleep(120);
    }
    await cdp.waitFor(`document.querySelectorAll(${JSON.stringify(SCRIM_SEL)}).length === 0`, 6000);
    const paletteResidualDiag = await cdp.eval(SCRIM_DIAG_EXPR);
    const paletteResidualOverlays = paletteResidualDiag.count;

    // 5. Real collapsed .icon-rail-bottom width (<= 52px) & prefers-reduced-motion check
    await cdp.eval(
      `if (document.querySelector('.icon-rail.icon-rail--labelled')) document.querySelector('[data-nav-toggle="true"] button')?.click()`,
    );
    await waitSel('.icon-rail:not(.icon-rail--labelled) .icon-rail-bottom', 5000);
    await sleep(300);
    const collapsedIconRailBottomWidth = await cdp.eval(
      `(() => { const el = document.querySelector('.icon-rail:not(.icon-rail--labelled) .icon-rail-bottom'); return el ? Math.round(el.getBoundingClientRect().width) : null; })()`,
    );
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await sleep(250);
    const reducedMotionAnimDurationsMs = await cdp.eval(REDUCED_MOTION_AUDIT_EXPR);
    await cdp.send('Emulation.setDeviceMetricsOverride', PROBE_VIEWPORTS.narrow);
    await cdp.waitFor(`window.innerWidth === ${PROBE_VIEWPORTS.narrow.width}`, 3000);
    await cdp.waitFor(VISUAL_SETTLED_EXPR, 4000);
    if (screenshotsDir) await shot('03-narrow-1100x760.png');

    const snapshot = {
      ...cdp.errors,
      recentProjects,
      darkBookshelfBg,
      darkBookshelfLuminance,
      drawerRect,
      requireDrawer: true,
      bareI18nKeys: [...new Set([...shelfAudit.bareI18nKeys, ...wsAudit.bareI18nKeys])],
      rawEmojiNodes: [...new Set([...shelfAudit.rawEmojiNodes, ...wsAudit.rawEmojiNodes])],
      statusBarTitles: [
        { page: 'overview', title: overviewTitle },
        { page: 'writing', title: writingTitle },
      ],
      viewportHeight: PROBE_VIEWPORTS.standard.height,
      reducedMotionAnimDurationsMs,
      paletteEscapeClosed,
      paletteResidualOverlays,
      ...(paletteResidualOverlays > 0 ? { paletteResidualDiag } : {}),
      collapsedIconRailBottomWidth,
      requireCollapsedRail: true,
    };
    return { mode: 'live', ...evaluateProbeSnapshot(snapshot), snapshot };
  } finally {
    cdp?.close();
    killProcessTree(proc?.pid);
    safe(() => fs.closeSync(outFd));
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }),
    );
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const shotIdx = argv.indexOf('--screenshots');
  const screenshotsDir = shotIdx >= 0 && argv[shotIdx + 1] ? path.resolve(argv[shotIdx + 1]) : null;
  const modeRes = argv.includes('--self-test')
    ? { mode: 'self-test', ...runSelfTest() }
    : await runLiveProbe({ screenshotsDir });
  if (modeRes.mode === 'self-test' && !argv.includes('--json'))
    return console.log(`[ui-visual-probe] self-test PASS (${modeRes.checksVerified} invariants)`);
  console.log(JSON.stringify(modeRes, null, 2));
  if (!modeRes.passed) process.exitCode = 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === __filename)
  main().catch((e) => (console.error(`[ui-visual-probe] ERROR: ${e}`), process.exit(1)));
