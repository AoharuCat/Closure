const j = JSON.stringify;

export const SHOWCASE_PAGES = Object.freeze(['world-sandbox', 'character-graph']);
const SAMPLE_SHORTHAND =
  'name:str 魔导器名称 | resonance:num(0..100)[%]=78 共鸣率 | tier:enum(初阶|中阶|高阶)=中阶 阶位 | active:bool=true 激活 | tags:list 特性词条 | exp:prog(lv->level;100,300,800) 熟练度';

async function mustWait(cdp, expr, label, theme, ms = 15_000) {
  if (!(await cdp.waitFor(expr, ms))) {
    const diag = await cdp
      .eval(
        '({ url: location.href, readyState: document.readyState, navs: [...document.querySelectorAll(".icon-rail button.icon-rail-btn")].map((b) => (b.getAttribute("aria-label") || b.textContent || "").trim()).slice(0, 20), body: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 300) })',
      )
      .catch((e) => ({ evalErr: String(e?.message || e) }));
    const errs = {
      consoleErrors: cdp.errors.consoleErrors.slice(-8),
      pageErrors: cdp.errors.pageErrors.slice(-8),
      httpErrors: cdp.errors.httpErrors.slice(-8),
    };
    throw new Error(
      `World/CG fixture timeout waiting for ${label} (${theme}) diag=${j(diag)} errors=${j(errs)}`,
    );
  }
}

const clickSel = (cdp, sel) => cdp.eval(`document.querySelector(${j(sel)})?.click()`);
const waitSel = (cdp, sel, label, theme, ms) =>
  mustWait(cdp, `Boolean(document.querySelector(${j(sel)}))`, label, theme, ms);

const logStep = (msg) =>
  console.error(`[world-cg-fixture] ${new Date().toISOString().slice(11, 19)} ${msg}`);

async function setRightAgentPane(cdp, shouldOpen, sleep) {
  const curW = () =>
    cdp
      .eval(
        `Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0)`,
      )
      .catch(() => 0);
  if (shouldOpen) {
    if ((await curW()) > 200) return true;
    const clicked = await cdp.eval(`(() => {
      const btn = document.querySelector('button.workspace-workbench-rail-button, .workspace-workbench-rail button, button.agent-side-tab:not(.is-open)');
      if (!btn) return null;
      btn.click();
      return btn.className || 'btn';
    })()`);
    if (!clicked) {
      logStep('setRightAgentPane(true): missing workbench rail / agent-side-tab button');
      return false;
    }
    await cdp.waitFor(
      '(document.querySelector(".workspace-agent-pane")?.getBoundingClientRect().width || 0) > 200',
      5000,
    );
    await sleep(280);
    return (await curW()) > 200;
  }
  if ((await curW()) <= 50) return true;
  await cdp.eval(`(() => {
    const tab = document.querySelector('button.agent-side-tab.is-open');
    if (tab) { tab.click(); return true; }
    const close = document.querySelector('.workspace-agent-pane [aria-label*="收起"], .workspace-agent-pane [aria-label*="关闭"], .workspace-agent-pane [aria-label*="Collapse"], .workspace-agent-pane [aria-label*="Close"]');
    close?.click();
    return Boolean(close);
  })()`);
  await cdp
    .waitFor(
      '(document.querySelector(".workspace-agent-pane")?.getBoundingClientRect().width || 0) < 50',
      5000,
    )
    .catch(() => {});
  await sleep(240);
  return true;
}

function measureNarrowFacts(cdp, radioSel, topbarSel) {
  return cdp.eval(`(() => {
    const main = document.querySelector('#main-content')?.getBoundingClientRect();
    const agent = document.querySelector('.workspace-agent-pane')?.getBoundingClientRect();
    const top = document.querySelector(${j(topbarSel)});
    const topRect = top?.getBoundingClientRect();
    const radios = [...document.querySelectorAll(${j(radioSel)})];
    const firstTop = radios.length > 0 ? Math.round(radios[0].getBoundingClientRect().top) : 0;
    const wrappedRadioCount = radios.filter((el) => {
      const r = el.getBoundingClientRect();
      return Math.abs(Math.round(r.top) - firstTop) > 2 || r.height > 32;
    }).length;
    const topbarOverflowX = top ? top.scrollWidth > top.clientWidth + 2 : false;
    return {
      mainPaneW: main ? Math.round(main.width) : 0,
      agentPaneW: agent ? Math.round(agent.width) : 0,
      topbarH: topRect ? Math.round(topRect.height) : 0,
      radioCount: radios.length,
      wrappedRadioCount,
      topbarOverflowX,
    };
  })()`);
}

const PROBE_SEQUENCE = [
  {
    page: 'overview',
    labelRe: '总览|Overview',
    sel: '[data-testid="overview-page"], .overview-page, #main-content',
  },
  { page: 'setting', labelRe: '设定|Settings|Cards', sel: '.setting-page' },
  {
    page: 'structure',
    labelRe: '结构|Structure',
    sel: '.structure-v3-shell, .structure-v3-header, [data-structure-layout="v3"]',
  },
  {
    page: 'world_sandbox',
    labelRe: '世界沙盘|World Sandbox',
    sel: '[data-testid="world-sandbox-page"]',
  },
  {
    page: 'characterGraph',
    labelRe: '人物关系|Character relationships',
    sel: '.closure-character-graph__canvas, .char-graph-topbar',
  },
  {
    page: 'rules',
    labelRe: '写作规则|Writing Rules|规则',
    sel: '[data-testid="writing-rules-page"]',
  },
  {
    page: 'world_sandbox',
    labelRe: '世界沙盘|World Sandbox',
    sel: '[data-testid="world-sandbox-page"]',
  },
  {
    page: 'characterGraph',
    labelRe: '人物关系|Character relationships',
    sel: '.closure-character-graph__canvas, .char-graph-topbar',
  },
];

async function runPageSwitchLatencyProbe(cdp, helpers) {
  const { sleep } = helpers;
  await cdp
    .eval(`(() => {
    window.__closurePerfLongTasks = [];
    try {
      window.__closurePerfObserver?.disconnect?.();
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__closurePerfLongTasks.push({ start: e.startTime, dur: e.duration });
        }
      });
      obs.observe({ type: 'longtask', buffered: false });
      window.__closurePerfObserver = obs;
    } catch {}
  })()`)
    .catch(() => {});

  const results = [];
  for (const step of PROBE_SEQUENCE) {
    const res = await cdp
      .eval(`(async () => {
      const re = new RegExp(${j(step.labelRe)}, 'i');
      const btns = [...document.querySelectorAll('.icon-rail button.icon-rail-btn')];
      const target = btns.find((b) => re.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
      if (!target) return { ok: false, reason: 'nav-not-found' };
      const ltStart = (window.__closurePerfLongTasks || []).length;
      const t0 = performance.now();
      target.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rafPaintMs = Math.round((performance.now() - t0) * 10) / 10;
      const sel = ${j(step.sel)};
      const isVis = (el) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
      };
      const hasVisibleMatch = () => [...document.querySelectorAll(sel)].some(isVis);
      const deadline = performance.now() + 4000;
      while (!hasVisibleMatch() && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 16));
      }
      const settledMs = Math.round((performance.now() - t0) * 10) / 10;
      const matched = hasVisibleMatch();
      await new Promise((r) => setTimeout(r, 40));
      const newTasks = (window.__closurePerfLongTasks || []).slice(ltStart);
      const longTaskMaxMs = newTasks.reduce((m, t) => Math.max(m, t.dur), 0);
      const longTaskSumMs = newTasks.reduce((s, t) => s + t.dur, 0);
      return {
        ok: true,
        matched,
        rafPaintMs,
        settledMs,
        longTaskCount: newTasks.length,
        longTaskMaxMs: Math.round(longTaskMaxMs * 10) / 10,
        longTaskSumMs: Math.round(longTaskSumMs * 10) / 10,
      };
    })()`)
      .catch((err) => ({ ok: false, reason: String(err?.message || err) }));
    results.push({ page: step.page, ...res });
    logStep(`latency ${step.page}: ${j(res)}`);
    await sleep(220);
  }
  await cdp.eval(`(() => { window.__closurePerfObserver?.disconnect?.(); })()`).catch(() => {});
  return results;
}

async function dismissTourModal(cdp, sleep) {
  const skipBtn = await cdp
    .eval(`(() => {
      const el = document.querySelector('[data-testid="spotlight-skip-btn"],[data-testid="onboarding-skip-btn"],[data-testid="onboarding-close-btn"]');
      if (!el) return null;
      el.click();
      return el.getAttribute('data-testid') || 'btn';
    })()`)
    .catch((e) => {
      logStep(`dismissTourModal err: ${e?.message || e}`);
      return null;
    });
  if (skipBtn) {
    logStep(`dismissTourModal clicked ${skipBtn}`);
    await sleep(300);
  }
}

async function openShowcaseFromHome(cdp, helpers) {
  const { dismissModals, inWorkspaceExpr, sleep } = helpers;
  await dismissModals(cdp);
  logStep('openShowcaseFromHome: checking workspace');
  if (await cdp.waitFor(inWorkspaceExpr, 2500)) {
    const isDemo = await cdp
      .eval(
        'document.body.innerText.includes("魔法少女米浴") || Boolean(document.querySelector(\'[data-testid="world-sandbox-readonly-badge"]\'))',
      )
      .catch(() => false);
    if (isDemo) {
      await dismissTourModal(cdp, sleep);
      return;
    }
  }
  const homeExpr =
    'Boolean(document.querySelector(\'[data-testid="home-shell"]\')) || Boolean(document.querySelector("button"))';
  await mustWait(cdp, homeExpr, 'home-shell', 'boot');
  await dismissModals(cdp);
  const clicked = await cdp.eval(`(() => {
    const btns = [...document.querySelectorAll('button, [role="button"]')];
    const target = btns.find((el) => /魔法少女米浴|Rice Shower|体验.*示范书|Live Demo/i.test((el.textContent || el.getAttribute('aria-label') || '').trim()));
    if (!target) return false;
    target.click();
    return true;
  })()`);
  if (!clicked) throw new Error('Could not find 00000 showcase button on Home Hub');
  logStep('openShowcaseFromHome: clicked demo button, waiting for workspace');
  await mustWait(cdp, inWorkspaceExpr, 'showcase-workspace', 'boot', 25_000);
  logStep('openShowcaseFromHome: workspace mounted, waiting for spotlight tour');
  await cdp.waitFor(
    'Boolean(document.querySelector(\'[data-testid="spotlight-skip-btn"]\'))',
    4000,
  );
  await dismissTourModal(cdp, sleep);
  await sleep(300);
  logStep('openShowcaseFromHome: workspace ready');
}

async function setControlledValue(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${j(selector)});
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, ${j(value)});
    else el.value = ${j(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`Missing controlled input: ${selector}`);
}

async function captureWorldSandbox(cdp, theme, helpers, take) {
  const { openNavByLabel, sleep } = helpers;
  logStep(`ws(${theme}): opening nav`);
  await openNavByLabel(cdp, '世界沙盘|World Sandbox');
  logStep(`ws(${theme}): waiting undercurrent`);
  await waitSel(cdp, '[data-testid="world-sandbox-undercurrent"]', 'ws-undercurrent', theme);
  await cdp
    .waitFor(
      'document.querySelectorAll("[data-world-sim-clock],[data-world-sim-actor]").length>0',
      8000,
    )
    .catch(() => {});
  await sleep(320);
  await take(
    'world-sandbox-undercurrent',
    await cdp.eval(
      '({ hasReadonlyBadge: Boolean(document.querySelector(\'[data-testid="world-sandbox-readonly-badge"]\')), clocks: document.querySelectorAll("[data-world-sim-clock]").length, actors: document.querySelectorAll("[data-world-sim-actor]").length, ripples: document.querySelectorAll("[data-world-sim-ripple]").length })',
    ),
  );

  // Narrow-pane capture with right Agent panel open (~820px main pane at 1280x800).
  const wsNarrowOpened = await setRightAgentPane(cdp, true, sleep);
  if (wsNarrowOpened) {
    const wsNarrowFacts = await measureNarrowFacts(
      cdp,
      '.ws-context-bar [role="radio"], .ws-context-bar .closure-segmented__option',
      '.world-sandbox-header',
    );
    await take('world-sandbox-narrow-undercurrent', wsNarrowFacts);
    if (wsNarrowFacts.wrappedRadioCount !== 0 || wsNarrowFacts.topbarOverflowX) {
      logStep(`WARNING world-sandbox-narrow-undercurrent failed layout check: ${j(wsNarrowFacts)}`);
    }
    await setRightAgentPane(cdp, false, sleep);
  }

  await clickSel(cdp, '[data-world-sandbox-tab="epistemic"]');
  await waitSel(cdp, '[data-testid="world-sandbox-epistemic"]', 'ws-epistemic', theme);
  await sleep(360);
  await take(
    'world-sandbox-epistemic',
    await cdp.eval(
      '({ hasBanner: Boolean(document.querySelector(\'[data-world-epistemic-banner="true"]\')), hasStrip: Boolean(document.querySelector(\'[data-world-epistemic-strip="true"]\')), conflicts: document.querySelectorAll("[data-world-epistemic-conflict]").length, outdated: document.querySelectorAll("[data-world-epistemic-outdated]").length, entries: document.querySelectorAll("[data-world-epistemic-entry]").length })',
    ),
  );

  await clickSel(cdp, '[data-world-sandbox-tab="tables"]');
  await waitSel(cdp, '[data-testid="world-sandbox-tables"]', 'ws-tables', theme);
  await sleep(360);
  await take(
    'world-sandbox-tables',
    await cdp.eval(
      '({ hasDataEditor: Boolean(document.querySelector(\'[data-testid="world-sys-data-editor"]\')), hasQuickShorthandBtn: Boolean(document.querySelector(\'[data-testid="world-tables-quick-shorthand-btn"]\')), rows: document.querySelectorAll(\'[data-testid^="world-sys-row-"]\').length })',
    ),
  );

  await clickSel(cdp, '[data-testid="world-tables-quick-shorthand-btn"]');
  await waitSel(cdp, '[data-testid="quick-shorthand-table-dialog"]', 'ws-shorthand', theme);
  await setControlledValue(cdp, '[data-shorthand-name="true"]', '夜雾魔导器台账');
  await setControlledValue(cdp, '[data-shorthand-id="true"]', 'mist_relics');
  await setControlledValue(cdp, '[data-shorthand-input="true"]', SAMPLE_SHORTHAND);
  const rowsExpr =
    'document.querySelectorAll(\'[data-shorthand-preview-table="true"] tbody tr\').length >= 6';
  await mustWait(cdp, rowsExpr, 'shorthand-preview-rows', theme);
  await sleep(220);
  await take(
    'world-sandbox-shorthand',
    await cdp.eval(
      '({ previewRows: document.querySelectorAll(\'[data-shorthand-preview-table="true"] tbody tr\').length, submitDisabled: Boolean(document.querySelector(\'[data-shorthand-submit="true"]\')?.disabled) })',
    ),
  );
  await cdp.pressEscape();
  await sleep(220);
  if (
    await cdp.eval(
      'Boolean(document.querySelector(\'[data-testid="quick-shorthand-table-dialog"]\'))',
    )
  ) {
    await cdp.pressEscape();
    await sleep(200);
  }

  await clickSel(cdp, '[data-world-sandbox-tab="state"]');
  await waitSel(cdp, '[data-testid="world-sandbox-history"]', 'ws-history', theme);
  await dismissTourModal(cdp, sleep);
  // Switch to "按角色与事物看" (By entity) so SubjectSnapshotPane + rewind slider are visible.
  await cdp.eval(`(() => {
    const b = [...document.querySelectorAll('[data-testid="world-sandbox-history"] button,[data-testid="world-sandbox-history"] [role="radio"]')].find((el) => /按角色与事物看|By entity/i.test((el.textContent || '').trim()));
    b?.click();
  })()`);
  await cdp
    .waitFor('document.querySelectorAll("[data-world-patch-path]").length>0', 8000)
    .catch(() => {});
  await sleep(420);
  await take(
    'world-sandbox-history',
    await cdp.eval(
      '({ patches: document.querySelectorAll("[data-world-patch-path]").length, hasRewindSlider: Boolean(document.querySelector(\'[data-ws-rewind-slider="true"]\')), hasLocateAtlas: Boolean(document.querySelector("[data-world-locate-atlas]")), hasOpenCard: Boolean(document.querySelector("[data-world-open-setting-card]")) })',
    ),
  );
}

async function captureCharacterGraph(cdp, theme, helpers, take) {
  const { openNavByLabel, sleep } = helpers;
  await openNavByLabel(cdp, '人物关系|Character relationships');
  await waitSel(cdp, '.closure-character-graph__canvas', 'cg-root', theme);
  const canvasExpr =
    '(() => { const w = document.querySelector(".closure-character-graph__canvas"); return Boolean(w && [...w.querySelectorAll("canvas")].some((c) => c.width > 100 && c.height > 100)); })()';
  await mustWait(cdp, canvasExpr, 'cg-canvas-painted', theme);
  await cdp
    .waitFor('document.querySelectorAll(".closure-character-graph__person-row").length>0', 8000)
    .catch(() => {});
  await sleep(650);
  await take(
    'character-graph-default',
    await cdp.eval(`(() => {
      const wrap = document.querySelector('.closure-character-graph__canvas');
      const r = wrap?.getBoundingClientRect();
      const top = document.querySelector('.char-graph-topbar')?.getBoundingClientRect();
      return { rosterCount: document.querySelectorAll('.closure-character-graph__person-row').length, canvasCount: wrap?.querySelectorAll('canvas').length || 0, canvasW: r ? Math.round(r.width) : 0, canvasH: r ? Math.round(r.height) : 0, topbarH: top ? Math.round(top.height) : 0, hasDetailPane: Boolean(document.querySelector('.closure-detail-pane')) };
    })()`),
  );

  // Narrow-pane verification with right Agent panel open (~820px main pane at 1280x800).
  await dismissTourModal(cdp, sleep);
  const cgNarrowOpened = await setRightAgentPane(cdp, true, sleep);
  if (cgNarrowOpened) {
    await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('.closure-character-graph__board-modes [role="radio"], .char-graph-topbar button')].find((el) => /作者蓝图|Authored/i.test((el.textContent || '').trim()));
      btn?.click();
    })()`);
    await sleep(320);
    const narrowAuthoredFacts = await measureNarrowFacts(
      cdp,
      '.closure-character-graph__board-modes [role="radio"]',
      '.char-graph-topbar',
    );
    await take('character-graph-narrow-authored', narrowAuthoredFacts);
    if (narrowAuthoredFacts.wrappedRadioCount !== 0 || narrowAuthoredFacts.topbarOverflowX) {
      logStep(`ASSERT FAILED character-graph-narrow-authored: ${j(narrowAuthoredFacts)}`);
    }

    await cdp.eval(`(() => {
      const btn = [...document.querySelectorAll('.closure-character-graph__board-modes [role="radio"], .char-graph-topbar button')].find((el) => /客观真实局势|Objective/i.test((el.textContent || '').trim()));
      btn?.click();
    })()`);
    await sleep(320);
    const narrowObjectiveFacts = await measureNarrowFacts(
      cdp,
      '.closure-character-graph__board-modes [role="radio"]',
      '.char-graph-topbar',
    );
    await take('character-graph-narrow-objective', narrowObjectiveFacts);
    if (narrowObjectiveFacts.wrappedRadioCount !== 0 || narrowObjectiveFacts.topbarOverflowX) {
      logStep(`ASSERT FAILED character-graph-narrow-objective: ${j(narrowObjectiveFacts)}`);
    }
    await setRightAgentPane(cdp, false, sleep);
  }

  // Switch to 客观真实局势 so clicking a core S-tier character opens the 360px ActorChessDetail drawer.
  await dismissTourModal(cdp, sleep);
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.char-graph-topbar button,.char-graph-topbar [role="radio"]')].find((el) => /客观真实局势|Objective/i.test((el.textContent || '').trim()));
    btn?.click();
  })()`);
  await sleep(420);
  const picked = await cdp.eval(`(() => {
    const rows = [...document.querySelectorAll('.closure-character-graph__person-row')];
    const target = rows.find((el) => /米浴|Rice Shower/i.test(el.textContent || '')) || rows[0];
    if (!target) return null;
    target.click();
    return (target.textContent || '').trim().slice(0, 40);
  })()`);
  if (!picked) throw new Error(`No character roster rows found (${theme})`);
  await waitSel(cdp, '.closure-detail-pane', 'cg-detail-pane', theme);
  await sleep(420);
  await take(
    'character-graph-focus',
    await cdp.eval(
      `({ selectedLabel: ${j(picked)}, hasDetailPane: Boolean(document.querySelector('.closure-detail-pane')), detailW: Math.round(document.querySelector('.closure-detail-pane')?.getBoundingClientRect().width || 0) })`,
    ),
  );

  const switched = await cdp.eval(`(() => {
    const tab = [...document.querySelectorAll('.char-graph-view-tabs [role="tab"]')].find((el) => /表格|Table/i.test((el.textContent || '').trim()));
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (!switched) throw new Error(`Missing table view tab in character graph (${theme})`);
  await waitSel(cdp, '[data-cg-table-view="true"]', 'cg-table-view', theme);
  await sleep(320);
  await take(
    'character-graph-table',
    await cdp.eval(
      '({ relationRows: document.querySelectorAll(".char-graph-table-row").length, hasTableHead: Boolean(document.querySelector(".char-graph-table-head")) })',
    ),
  );
}

export async function runShowcaseWorldCg(opts, targetPages, env) {
  const {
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
    domAuditExpr,
    inWorkspaceExpr,
    summarizeAuditResults,
    sleep,
    safe,
  } = env;
  const [startedAt, pids, shots] = [Date.now(), new Set(), []];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-world-cg-'));
  let session = null;
  const cleanup = () => {
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    );
  };
  const onInt = () => (cleanup(), process.exit(130));
  const onTerm = () => (cleanup(), process.exit(143));
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  const watchdog = setTimeout(() => {
    cleanup();
    console.error('[cdp-visual-harness] HARD TIMEOUT (240s world-cg)');
    process.exit(124);
  }, 240_000);
  watchdog.unref?.();
  try {
    session = await withTimeout(
      launchElectron(profileDir, await findFreePort(), opts.viewport, 'world-cg.log', pids),
      40_000,
      'world-cg launch',
    );
    const { cdp } = session;
    const bridgeExpr =
      'typeof window.closureDesktop?.project?.listRegisteredProjects === "function"';
    const setTheme = async (theme, extra = {}) => {
      logStep(`setTheme(${theme}) start`);
      await cdp.eval(
        `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, ...${j({ theme, ...extra })} }); })()`,
      );
      await cdp.send('Page.reload', { ignoreCache: false });
      await sleep(900);
      await mustWait(cdp, bridgeExpr, 'bridge-ready', theme);
      logStep(`setTheme(${theme}) done`);
    };
    await dismissModals(cdp);
    await setTheme(opts.themes[0], {
      locale: 'zh-CN',
      windowMaterial: 'none',
      onboardingCompleted: true,
    });
    const isolation = assertProfileIsolation(profileDir);
    const helpers = { dismissModals, openNavByLabel, inWorkspaceExpr, sleep };
    await openShowcaseFromHome(cdp, helpers);
    for (let ti = 0; ti < opts.themes.length; ti++) {
      const theme = opts.themes[ti];
      if (ti > 0) {
        await setTheme(theme);
        await openShowcaseFromHome(cdp, helpers);
      }
      const take = async (name, domFacts) => {
        await dismissTourModal(cdp, sleep);
        await sleep(220);
        const audit = await cdp.eval(domAuditExpr);
        const snap = await cdp.screenshot(
          path.join(opts.outDir, `${name}-${theme}.png`),
          opts.minPngBytes,
        );
        shots.push({ page: name, theme, file: snap.file, bytes: snap.bytes, ...audit, domFacts });
        console.error(`[cdp-visual-harness] ${name}/${theme} domFacts=${j(domFacts)}`);
      };
      if (targetPages.includes('world-sandbox'))
        await captureWorldSandbox(cdp, theme, helpers, take);
      if (targetPages.includes('character-graph'))
        await captureCharacterGraph(cdp, theme, helpers, take);
    }
    const latencyProbe = await runPageSwitchLatencyProbe(cdp, helpers).catch((err) => [
      { page: 'probe-error', ok: false, reason: String(err?.message || err) },
    ]);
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
      pages: targetPages,
      themes: opts.themes,
      isolation,
      shots,
      latencyProbe,
      consoleErrors,
      pageErrors,
      httpErrors,
      leakedKeys,
      rawEmojis,
      overflowX,
    };
  } catch (err) {
    const logPath = path.join(profileDir, 'world-cg.log');
    if (fs.existsSync(logPath)) {
      console.error(`[world-cg.log tail]\n${fs.readFileSync(logPath, 'utf8').slice(-2500)}`);
    }
    throw err;
  } finally {
    clearTimeout(watchdog);
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    await stopElectron(session, pids);
    for (const pid of pids) killTree(pid);
    safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }),
    );
  }
}
