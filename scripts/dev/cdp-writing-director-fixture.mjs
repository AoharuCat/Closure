import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RAW_UI_EMOJI_RE } from '../quality/ui-visual-probe.mjs';

const j = JSON.stringify;
const SHOWCASE_SRC_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
  'apps/desktop/client/shell/resources/showcase-project',
);

export const WRITING_DIRECTOR_PAGES = Object.freeze(['writing-director']);

const PROJECT_DISPLAY_NAME = '雾城档案（导演工作台样本）';
const VP_1440 = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false };
const VP_1280 = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
const logStep = (msg) =>
  console.error(`[writing-director-fixture] ${new Date().toISOString().slice(11, 19)} ${msg}`);
const clickId = (cdp, id) => cdp.eval(`document.querySelector('[data-testid=${j(id)}]')?.click()`);
const modeExpr = (mode) =>
  `document.querySelector('[data-testid="director-workbench-shell"]')?.getAttribute("data-director-mode") === ${j(mode)}`;
const focusExpr = (on) =>
  `document.querySelector(".writing-page")?.getAttribute("data-focus-mode") === ${j(on ? 'true' : 'false')}`;

function seedDirectorProject(projectDir, projectId, now, fallbackWriteScaffold) {
  if (!fs.existsSync(path.join(SHOWCASE_SRC_DIR, 'project.yaml'))) {
    fallbackWriteScaffold(projectDir, now, true);
    return;
  }
  fs.cpSync(SHOWCASE_SRC_DIR, projectDir, { recursive: true });
  const yamlPath = path.join(projectDir, 'project.yaml');
  let raw = fs
    .readFileSync(yamlPath, 'utf8')
    .replaceAll('work-showcase-rice-shower', 'work-writing-director-visual')
    .replace(/^(\s*id:\s*).+$/m, '$1work-writing-director-visual')
    .replace(/^(\s*name:\s*).+$/m, `$1${PROJECT_DISPLAY_NAME}`)
    .replace(/^(\s*project_id:\s*).+$/m, `$1"${projectId}"`);
  if (!/^\s*project_id:/m.test(raw)) {
    raw = raw.replace(/^meta:\s*$/m, `meta:\n  project_id: "${projectId}"`);
  }
  fs.writeFileSync(yamlPath, raw, 'utf8');
}

async function mustWait(cdp, expr, label, ms = 15_000) {
  if (await cdp.waitFor(expr, ms)) return;
  const diag = await cdp
    .eval(
      '({ tier: document.querySelector(".writing-page")?.getAttribute("data-layout-tier") || null, focus: document.querySelector(".writing-page")?.getAttribute("data-focus-mode") || null, director: document.querySelector(\'[data-testid="director-workbench-shell"]\')?.getAttribute("data-director-mode") || null, body: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 200) })',
    )
    .catch(() => null);
  throw new Error(`Writing director fixture timeout waiting for ${label} diag=${j(diag)}`);
}

async function setViewport(cdp, vp, sleep) {
  await cdp.send('Emulation.setDeviceMetricsOverride', vp);
  await sleep(320);
}

async function setRightAgentPane(cdp, shouldOpen, sleep) {
  const wExpr =
    "Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0)";
  const curW = () => cdp.eval(wExpr).catch(() => 0);
  const done = (w) => (shouldOpen ? w > 200 : w <= 50);
  if (done(await curW())) return true;
  const sel = shouldOpen
    ? 'button.workspace-workbench-rail-button, .workspace-workbench-rail button, button.agent-side-tab:not(.is-open)'
    : 'button.agent-side-tab.is-open, .workspace-agent-pane [aria-label*="收起"], .workspace-agent-pane [aria-label*="关闭"], .workspace-agent-pane [aria-label*="Collapse"], .workspace-agent-pane [aria-label*="Close"]';
  await cdp.eval(
    `(() => { const b = document.querySelector(${j(sel)}) || [...document.querySelectorAll('.icon-rail button.icon-rail-btn')].find((el) => /工作台|Workbench|Agent/i.test((el.getAttribute('aria-label') || el.textContent || '').trim())); b?.click(); return Boolean(b); })()`,
  );
  await cdp.waitFor(`(${wExpr}) ${shouldOpen ? '> 200' : '<= 50'}`, 6000).catch(() => {});
  await sleep(280);
  return done(await curW());
}

const DIRECTOR_METRICS_EXPR = `(() => {
  const body = document.body, txt = body.innerText || '';
  const keyRe = /\\b(writingPage|writing|writingReferenceDrawer|decon|materials|craft|writingRulesStudio|openingArena|overview|settings|nav)\\.[a-zA-Z0-9_.-]{2,}\\b/g;
  const emojiRe = /${RAW_UI_EMOJI_RE.source}/u;
  const rawI18nKeys = [...new Set((txt.match(keyRe) || []).filter((x) => !/\\.(?:md|yaml|json|txt|png|ts|tsx)$/i.test(x)))];
  const rawEmoji = [...document.querySelectorAll('button,nav a,[role="tab"],h1,h2,h3')].map((el) => (el.innerText || '').trim()).filter((x) => x && emojiRe.test(x.replace(/\\u2726/g, ''))).slice(0, 10);
  const q = (s) => document.querySelector(s);
  const w = (el) => Math.round(el?.getBoundingClientRect().width || 0);
  const proseEl = q('.writing-manuscript-sheet') || q('.writing-main');
  const agentEl = q('.workspace-agent-pane'), dirEl = q('[data-testid="director-workbench-shell"]'), pageEl = q('.writing-page');
  const directorMode = dirEl?.getAttribute('data-director-mode') || 'hidden';
  const agentWidth = w(agentEl), agentHidden = agentEl ? agentEl.getAttribute('aria-hidden') === 'true' : true;
  return {
    proseWidth: w(proseEl), writingHostWidth: w(pageEl), scrollOverflowX: body.scrollWidth > body.clientWidth + 2,
    rawI18nKeys, rawEmoji, workbenchOpen: agentWidth > 200 && !agentHidden, agentWidth,
    directorOverlayOpen: directorMode === 'overlay', directorMode, directorTab: dirEl?.getAttribute('data-director-tab') || null,
    layoutTier: Number(pageEl?.getAttribute('data-layout-tier') || 0), focusMode: pageEl?.getAttribute('data-focus-mode') === 'true',
    navWidth: w(q('.icon-rail')), hasFocusStrip: Boolean(q('[data-testid="director-workbench-focus-strip"]')),
    hasSteeringInput: Boolean(q('[data-testid="director-steering-input"]')),
    hasSpatialRadarSvg: Boolean(q('[data-testid="spatial-mini-radar-svg"]')),
    hasAntiSpoilerBanner: Boolean(q('[data-testid="anti-spoiler-banner"], [data-testid="suppression-hard-alert"], [data-testid="director-sec-infoRelease"]')),
    viewport: window.innerWidth + 'x' + window.innerHeight,
  };
})()`;

async function enterWritingManuscript(cdp, env) {
  await env.openNavByLabel(cdp, '写作|Writing');
  await mustWait(
    cdp,
    'Boolean(document.querySelector(\'[data-tour-target="tour-writing-stage"]\'))',
    'writing-stage',
  );
  await env.dismissModals(cdp);
  await env.sleep(280);
  if (!(await cdp.eval('Boolean(document.querySelector(".writing-manuscript-sheet"))'))) {
    await cdp.eval(
      `(() => { const b = document.querySelector('[data-writing-chapter-id="ch03"] button.writing-chapter-open') || document.querySelector('button.writing-chapter-open'); b?.click(); return Boolean(b); })()`,
    );
    await cdp
      .waitFor('Boolean(document.querySelector(".writing-manuscript-sheet, .ProseMirror"))', 10_000)
      .catch(() => {});
  }
  await env.sleep(320);
}

async function ensureDirectorDocked(cdp, sleep) {
  if (await cdp.eval(modeExpr('docked'))) return;
  await clickId(cdp, 'writing-toggle-director-btn');
  await cdp.waitFor(modeExpr('docked'), 6000).catch(() => {});
  await sleep(260);
}

export async function runWritingDirector(opts, env) {
  const [startedAt, now, pids, shots, metricsList] = [
    Date.now(),
    new Date().toISOString(),
    new Set(),
    [],
    [],
  ];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-writing-director-'));
  const projectDir = path.join(profileDir, 'documents/Closure/writing-director-visual');
  let session = null;
  const cleanup = () => {
    for (const pid of pids) env.killTree(pid);
    env.safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    );
  };
  const [onInt, onTerm] = [
    () => (cleanup(), process.exit(130)),
    () => (cleanup(), process.exit(143)),
  ];
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  const watchdog = setTimeout(() => {
    cleanup();
    console.error('[cdp-visual-harness] HARD TIMEOUT (180s writing-director)');
    process.exit(124);
  }, 180_000);
  watchdog.unref?.();

  try {
    seedDirectorProject(projectDir, env.projectId, now, env.writeScaffold);
    session = await env.withTimeout(
      env.launchElectron(profileDir, await env.findFreePort(), VP_1440, 'wd-p1.log', pids),
      35_000,
      'writing-director phase1',
    );
    await env.dismissModals(session.cdp);
    const p1Res = await session.cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, locale: 'zh-CN', theme: 'light', windowMaterial: 'none', onboardingCompleted: true }); const reg = await window.closureDesktop.project.ensureProjectRegistration({ projectId: ${j(env.projectId)}, name: ${j(PROJECT_DISPLAY_NAME)}, type: 'novel', localFingerprint: ${j(projectDir)}, path: ${j(projectDir)} }); const list = await window.closureDesktop.project.listRegisteredProjects(); return { reg, listLen: Array.isArray(list) ? list.length : -1 }; })()`,
    );
    logStep(`phase1 registered=${j(p1Res)}`);
    if (!p1Res?.listLen) {
      const p1Log = path.join(profileDir, 'wd-p1.log');
      if (fs.existsSync(p1Log)) {
        console.error(`[wd-p1.log tail]\n${fs.readFileSync(p1Log, 'utf8').slice(-2000)}`);
      }
      throw new Error(`Phase 1 project registration not listed: ${j(p1Res)}`);
    }
    await env.stopElectron(session, pids, true);
    session = null;
    const isolation = env.assertProfileIsolation(profileDir);

    session = await env.withTimeout(
      env.launchElectron(profileDir, await env.findFreePort(), VP_1440, 'wd-p2.log', pids),
      40_000,
      'writing-director phase2',
    );
    const { cdp } = session;
    const take = async (filename, page, theme, extraFacts = {}) => {
      await env.sleep(300);
      const m = await cdp.eval(DIRECTOR_METRICS_EXPR);
      const snap = await cdp.screenshot(path.join(opts.outDir, filename), opts.minPngBytes);
      const domFacts = { ...m, ...extraFacts };
      metricsList.push({ file: filename, name: page, theme, ...domFacts });
      shots.push({
        page,
        theme,
        file: snap.file,
        bytes: snap.bytes,
        leakedKeys: m.rawI18nKeys,
        rawEmojis: m.rawEmoji,
        overflowX: m.scrollOverflowX,
        domFacts,
      });
      console.error(`[cdp-visual-harness] ${filename} metrics=${j(domFacts)}`);
      return m;
    };

    await env.openWorkspace(cdp, projectDir, now, false);
    // Warm World Atlas store once so SpatialMiniRadarCard renders live triangle radar on reference tab.
    await env.openNavByLabel(cdp, '世界图册|Atlas');
    await env.sleep(850);
    await enterWritingManuscript(cdp, env);

    // 1. 1440x900 light 3-column director workbench (live tab + autonomy control + steering input)
    logStep('1/6 writing-director-1440-light');
    await setViewport(cdp, VP_1440, env.sleep);
    await setRightAgentPane(cdp, false, env.sleep);
    await ensureDirectorDocked(cdp, env.sleep);
    await clickId(cdp, 'director-tab-live');
    await env.sleep(240);
    await take('writing-director-1440-light.png', 'writing-director-1440', 'light');

    // 2. 1440x900 workbench open: narrow rail + auto-parked director + slide-over anti-dual-input
    logStep('2/6 writing-director-1440-workbench-open');
    await setRightAgentPane(cdp, true, env.sleep);
    await cdp
      .waitFor(
        'document.querySelector(".writing-page")?.getAttribute("data-layout-tier") === "2" && document.querySelector(\'[data-testid="writing-toggle-director-btn"]\') !== null',
        5000,
      )
      .catch(() => {});
    await env.sleep(240);
    const parked1440 = await cdp.eval(DIRECTOR_METRICS_EXPR);
    await clickId(cdp, 'writing-toggle-director-btn');
    await cdp.waitFor(modeExpr('overlay'), 6000).catch(() => {});
    await take(
      'writing-director-1440-workbench-open.png',
      'writing-director-1440-workbench-open',
      'light',
      {
        parkedProseWidth: parked1440.proseWidth,
        parkedDirectorMode: parked1440.directorMode,
        parkedNavWidth: parked1440.navWidth,
      },
    );
    await clickId(cdp, 'director-collapse-btn');
    await env.sleep(240);

    // 3. 1280x800 workbench open: Tier 1 dual parking + click Director yields Workbench
    logStep('3/6 writing-director-1280-workbench-open');
    await setViewport(cdp, VP_1280, env.sleep);
    await setRightAgentPane(cdp, true, env.sleep);
    await cdp
      .waitFor(
        'document.querySelector(".writing-page")?.getAttribute("data-layout-tier") === "1"',
        5000,
      )
      .catch(() => {});
    await env.sleep(260);
    await clickId(cdp, 'writing-toggle-director-btn');
    await cdp
      .waitFor(
        `${modeExpr('overlay')} && (document.querySelector(".workspace-agent-pane")?.getAttribute("aria-hidden") === "true" || (document.querySelector(".workspace-agent-pane")?.getBoundingClientRect().width || 0) <= 50)`,
        4000,
      )
      .catch(() => {});
    await env.sleep(360);
    const afterTier1 = await cdp.eval(DIRECTOR_METRICS_EXPR);
    await clickId(cdp, 'director-collapse-btn');
    await env.sleep(320);
    await setRightAgentPane(cdp, true, env.sleep);
    await take(
      'writing-director-1280-workbench-open.png',
      'writing-director-1280-workbench-open',
      'light',
      {
        tier1MutualExclusionVerified:
          afterTier1.directorOverlayOpen === true && afterTier1.workbenchOpen === false,
        afterDirectorClickWorkbenchOpen: afterTier1.workbenchOpen,
        afterDirectorClickAgentWidth: afterTier1.agentWidth,
        afterDirectorClickOverlayOpen: afterTier1.directorOverlayOpen,
        afterDirectorClickTier: afterTier1.layoutTier,
      },
    );

    // 4. 1440x900 focus mode
    logStep('4/6 writing-director-1440-focus');
    await setViewport(cdp, VP_1440, env.sleep);
    await clickId(cdp, 'writing-focus-mode-toggle');
    await mustWait(cdp, focusExpr(true), 'focus-mode-on');
    await take('writing-director-1440-focus.png', 'writing-director-1440-focus', 'light');
    await clickId(cdp, 'writing-focus-mode-toggle');
    await mustWait(cdp, focusExpr(false), 'focus-mode-off');

    // 5. 1440x900 reference & spatial radar tab
    logStep('5/6 writing-director-1440-reference');
    await setRightAgentPane(cdp, false, env.sleep);
    await ensureDirectorDocked(cdp, env.sleep);
    await clickId(cdp, 'director-tab-reference');
    await mustWait(
      cdp,
      'Boolean(document.querySelector(\'[data-testid="director-reference-tab"]\'))',
      'director-reference-tab',
    );
    await env.sleep(450);
    await cdp.eval(
      `(() => { const b = document.querySelector('[data-testid="spatial-mini-radar-toggle"]'); if (b && b.getAttribute('aria-expanded') !== 'true') b.click(); })()`,
    );
    await cdp
      .waitFor('Boolean(document.querySelector(\'[data-testid="spatial-mini-radar-svg"]\'))', 5000)
      .catch(() => {});
    await take('writing-director-1440-reference.png', 'writing-director-1440-reference', 'light');

    // 6. 1440x900 dark 3-column director workbench
    logStep('6/6 writing-director-1440-dark');
    await cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, theme: 'dark' }); })()`,
    );
    await cdp.eval('location.reload()');
    await env.sleep(900);
    await cdp.waitFor(
      'typeof window.closureDesktop?.project?.listRegisteredProjects === "function"',
    );
    await env.openWorkspace(cdp, projectDir, now, false);
    await enterWritingManuscript(cdp, env);
    await setViewport(cdp, VP_1440, env.sleep);
    await setRightAgentPane(cdp, false, env.sleep);
    await ensureDirectorDocked(cdp, env.sleep);
    await clickId(cdp, 'director-tab-live');
    await env.sleep(240);
    await take('writing-director-1440-dark.png', 'writing-director-1440', 'dark');

    const { consoleErrors, pageErrors, httpErrors } = cdp.errors;
    const audit = env.summarizeAuditResults({ shots, consoleErrors, pageErrors, httpErrors });
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(
      path.join(opts.outDir, 'writing-director-metrics.json'),
      j({ ok: audit.ok, generatedAt: new Date().toISOString(), shots: metricsList }, null, 2),
      'utf8',
    );
    return {
      ...audit,
      durationMs: Date.now() - startedAt,
      outDir: opts.outDir,
      viewport: '1440x900+1280x800',
      pages: [...WRITING_DIRECTOR_PAGES],
      themes: ['light', 'dark'],
      isolation,
      shots,
      consoleErrors,
      pageErrors,
      httpErrors,
    };
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    await env.stopElectron(session, pids);
    cleanup();
  }
}
