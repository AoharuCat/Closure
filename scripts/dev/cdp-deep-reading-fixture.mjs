import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const j = JSON.stringify;

export const DEEP_READING_PAGES = Object.freeze(['deep-reading']);

const SEEDED_SESSION_ID = 'read-dr-visual-001';
const SEEDED_TURN_ID = 'rturn-dr-visual-001';
const SEEDED_SOURCE_SESSION_ID = 'sess-dr-visual-001';
const SEEDED_TITLE = '共读《旧港档案馆百年值班手稿》';

const MAT_LONG_ZH_REL =
  'materials/旧港档案馆百年值班手稿与双生旧誓编年史整理稿_超长文件名截断测试_V2.md';
const MAT_LONG_EN_REL =
  'materials/character-arc-and-foreshadowing-timeline-reference-notes-2026-draft.txt';
const INBOX_MD_REL = 'inbox/雾城对话附件_钟塔时间差核验记录.md';
const INBOX_DERIVED_REL = 'inbox/.derived/海港潮汐图谱与封闸条例摘录.md';
const PRIMARY_DOC_ID = 'mat:旧港档案馆百年值班手稿与双生旧誓编年史整理稿_超长文件名截断测试_V2';
const SECONDARY_DOC_ID = 'inbox:雾城对话附件_钟塔时间差核验记录';
const SAMPLE_FOCUS_PROMPT = '核对第三声铜钟提前五分钟的物理证据与值班册骑缝签章裂隙。';
const SAMPLE_DOCS = [
  {
    rel: MAT_LONG_ZH_REL,
    body: '# 旧港档案馆百年值班手稿与双生旧誓编年史整理稿\n\n## 第一节 · 地下三层的值班册\n\n海雾漫过石阶的第七夜，沈知言在铁柜底层翻出编号 07 的值班册。原本应按日期顺排的骑缝签章出现三页逆序装订。\n\n## 第二节 · 铜钟与主闸的时间差\n\n守闸老人陈守港记录：涨潮前二十五分钟敲响第一声铜钟，第三声落下后主闸落锁。失踪案当晚第三声比潮位表提前了整整五分钟。',
  },
  {
    rel: MAT_LONG_EN_REL,
    body: 'Chapter Arc & Foreshadowing Timeline Reference (Draft 2026)\n\nEp 01: torn counterfoil pass and inverted ledger.\nEp 02: five-minute gap between third chime and gate lock.',
  },
  {
    rel: INBOX_MD_REL,
    body: '# 钟塔时间差核验记录（对话附件）\n\n- 23:38 潮位浮标触及警戒线。\n- 23:40 第三声铜钟提前敲响（常规应为 23:45）。\n- 23:42 北岸主闸闭锁。',
  },
  {
    rel: INBOX_DERIVED_REL,
    body: '# 海港潮汐图谱与封闸条例摘录\n\n## 第十二条 · 双人骑缝签章\n\n凡夜间启闭主闸，须由港务巡警与档案值班员联签通行证；撕口残缺者一律视作无效。',
  },
];
const SEEDED_TURN_MARKDOWN =
  '### 全书鸟瞰 · 首轮核验摘要\n\n1. **核心物证链**：地下三层值班册出现三页逆序装订（物理 p.1），与半张骑缝通行证构成“人为拨快时间”线索。\n2. **时间差异常**：当晚第三声铜钟提前 **5 分钟** 落下（23:40 vs 23:45），阻断北岸末班渡船进港。\n3. **下一步追问**：对照《海港潮汐图谱与封闸条例摘录》核查联签漏洞，并同步至主对话推进第三章。';
const SEEDED_CITATIONS = [
  {
    citationId: 'rcit-dr-visual-001',
    docId: PRIMARY_DOC_ID,
    docTitle: '旧港档案馆百年值班手稿与双生旧誓编年史整理稿_超长文件名截断测试_V2.md',
    quoteExcerpt: '失踪案当晚第三声比潮位表提前了整整五分钟。',
    verifyStatus: 'verified',
    claimedPage: 1,
    physicalPage: 1,
    printedPage: '1',
  },
];

// Mirrors `inquiry_runs`/`inquiry_cards`/`reading_sessions`/`reading_turns` in
// `packages/creative-domains/src/runtime/deepInquiry/sqliteStore.ts`.
const DEEP_READING_DDL = `
CREATE TABLE IF NOT EXISTS inquiry_runs (run_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, slug TEXT NOT NULL, mode TEXT NOT NULL, title TEXT NOT NULL, root_question TEXT NOT NULL, scenario_id TEXT, genre_preset TEXT NOT NULL, scale_preset TEXT NOT NULL, status TEXT NOT NULL, current_phase TEXT NOT NULL, dual_loop_round INTEGER NOT NULL DEFAULT 0, active_sisters_count INTEGER NOT NULL DEFAULT 0, unread_results INTEGER NOT NULL DEFAULT 0, pending_author_decision_count INTEGER NOT NULL DEFAULT 0, tokens_settled INTEGER NOT NULL DEFAULT 0, unlimited_ceiling INTEGER NOT NULL DEFAULT 1, soft_ceiling_tokens INTEGER, lease_health TEXT NOT NULL DEFAULT 'healthy', worldbuilding_coverage_json TEXT, artifact_dir_rel_path TEXT NOT NULL, config_json TEXT NOT NULL DEFAULT '{}', narrative_report_markdown TEXT, audit_report_markdown TEXT, apply_plan_json TEXT, source_session_id TEXT, landing_execution_report_json TEXT, archived_at_ms INTEGER, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS inquiry_cards (card_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES inquiry_runs(run_id) ON DELETE CASCADE, node_id TEXT NOT NULL, sister_id TEXT NOT NULL, sister_persona TEXT NOT NULL, question TEXT NOT NULL, status TEXT NOT NULL, ally_provider TEXT, streaming_text TEXT, tool_trace_json TEXT NOT NULL DEFAULT '[]', delivery_rel_path TEXT, delivery_sha256 TEXT, delivery_bytes INTEGER, summary_excerpt TEXT, error_reason TEXT, retry_state_json TEXT, ordinal INTEGER NOT NULL DEFAULT 0, updated_at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS reading_sessions (session_id TEXT PRIMARY KEY, project_path TEXT NOT NULL, slug TEXT NOT NULL, title TEXT NOT NULL, doc_ids_json TEXT NOT NULL, status TEXT NOT NULL, current_action TEXT, turn_count INTEGER NOT NULL DEFAULT 0, artifact_dir_rel_path TEXT NOT NULL, focus_prompt TEXT, source_session_id TEXT, rating_track TEXT, target_chapter_id TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_reading_sessions_updated ON reading_sessions(project_path, updated_at_ms DESC);
CREATE TABLE IF NOT EXISTS reading_turns (turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES reading_sessions(session_id) ON DELETE CASCADE, action_kind TEXT NOT NULL, page_range_label TEXT, physical_page INTEGER, printed_page TEXT, notes_markdown TEXT NOT NULL, citations_json TEXT NOT NULL DEFAULT '[]', promoted_run_id TEXT, parent_turn_ids_json TEXT, lens TEXT, derives_kind TEXT, relation_edges_json TEXT, ordinal INTEGER NOT NULL DEFAULT 0, created_at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_reading_turns_session ON reading_turns(session_id, ordinal ASC);
`;

const logStep = (msg) =>
  console.error(`[deep-reading-fixture] ${new Date().toISOString().slice(11, 19)} ${msg}`);

function clearSampleDocs(projectDir) {
  for (const dirName of ['materials', 'inbox', 'research', 'references']) {
    const target = path.join(projectDir, dirName);
    if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(projectDir, 'materials/.derived'), { recursive: true });
}

function writeSampleDocs(projectDir) {
  for (const doc of SAMPLE_DOCS) {
    const full = path.join(projectDir, doc.rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, doc.body, 'utf8');
  }
}

function seedDeepReadingDb(projectDir, nowMs, requireFromShell) {
  const dbDir = path.join(projectDir, '.closure');
  fs.mkdirSync(dbDir, { recursive: true });
  const db = new (requireFromShell('better-sqlite3'))(path.join(dbDir, 'workspace.sqlite'));
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(DEEP_READING_DDL);
    db.prepare(
      'INSERT OR REPLACE INTO reading_sessions (session_id, project_path, slug, title, doc_ids_json, status, current_action, turn_count, artifact_dir_rel_path, focus_prompt, source_session_id, rating_track, target_chapter_id, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      SEEDED_SESSION_ID,
      path.resolve(projectDir),
      'dr-visual-archive',
      SEEDED_TITLE,
      j([PRIMARY_DOC_ID, SECONDARY_DOC_ID]),
      'completed',
      'overview',
      1,
      '.closure/reading/dr-visual-archive',
      SAMPLE_FOCUS_PROMPT,
      SEEDED_SOURCE_SESSION_ID,
      'all_ages',
      null,
      nowMs - 60_000,
      nowMs,
    );
    db.prepare(
      'INSERT OR REPLACE INTO reading_turns (turn_id, session_id, action_kind, page_range_label, physical_page, printed_page, notes_markdown, citations_json, promoted_run_id, parent_turn_ids_json, lens, derives_kind, relation_edges_json, ordinal, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      SEEDED_TURN_ID,
      SEEDED_SESSION_ID,
      'overview',
      'P.1',
      1,
      '1',
      SEEDED_TURN_MARKDOWN,
      j(SEEDED_CITATIONS),
      null,
      '[]',
      null,
      'linear',
      '[]',
      1,
      nowMs,
    );
  } finally {
    db.close();
  }
}

async function mustWait(cdp, expr, label, theme, ms = 15_000) {
  if (!(await cdp.waitFor(expr, ms))) {
    const diag = await cdp
      .eval(
        '({ body: (document.body?.innerText || "").replace(/\\s+/g, " ").slice(0, 260), tabs: [...document.querySelectorAll(\'[role="tab"]\')].map((el) => (el.textContent || "").trim()).slice(0, 12) })',
      )
      .catch(() => null);
    throw new Error(`Deep reading fixture timeout waiting for ${label} (${theme}) diag=${j(diag)}`);
  }
}

async function ensureRightAgentPaneOpen(cdp, sleep) {
  const curW = () =>
    cdp
      .eval(
        "Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0)",
      )
      .catch(() => 0);
  if ((await curW()) > 200) return;
  const ok = await cdp.eval(
    `(() => { const b = document.querySelector('button.workspace-workbench-rail-button, .workspace-workbench-rail button, button.agent-side-tab:not(.is-open)'); if (!b) return false; b.click(); return true; })()`,
  );
  if (!ok) throw new Error('Missing right Agent panel toggle button');
  if (
    !(await cdp.waitFor(
      '(document.querySelector(".workspace-agent-pane")?.getBoundingClientRect().width || 0) > 200',
      6000,
    ))
  )
    throw new Error('Right Agent panel failed to expand');
  await sleep(260);
}

async function enterDeepReadingTab(cdp, theme, sleep) {
  await ensureRightAgentPaneOpen(cdp, sleep);
  const clickedTab = await cdp.eval(
    `(() => { const t = [...document.querySelectorAll('.agent-panel-header [role="tab"]')].find((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && /深度创作|Deep Creative/i.test((el.textContent || '').trim()); }); if (!t) return false; t.click(); return true; })()`,
  );
  if (!clickedTab) {
    const opened = await cdp.eval(
      `(() => { const b = document.querySelector('.agent-panel-header .wb-header-tools button[aria-haspopup="menu"]'); if (!b) return false; b.click(); return true; })()`,
    );
    if (!opened) throw new Error(`Missing deep-creative tab and header menu (${theme})`);
    await mustWait(
      cdp,
      'Boolean(document.querySelector(\'[role="menuitem"]\'))',
      'agent-menu',
      theme,
      5000,
    );
    const picked = await cdp.eval(
      `(() => { const m = [...document.querySelectorAll('[role="menuitem"]')].find((el) => /深度创作|Deep Creative/i.test((el.textContent || '').trim())); if (!m) return false; m.click(); return true; })()`,
    );
    if (!picked) throw new Error(`Missing deep-creative item in header menu (${theme})`);
  }
  await mustWait(
    cdp,
    'Boolean(document.querySelector(\'[data-testid="di-mode-read"]\'))',
    'di-mode-read',
    theme,
  );
  await cdp.eval(`document.querySelector('[data-testid="di-mode-read"]')?.click()`);
  await mustWait(
    cdp,
    'Boolean(document.querySelector(\'[data-testid="di-deep-read-workspace"]\')) && Boolean(document.querySelector(\'[data-testid="di-read-launcher-card"]\'))',
    'di-read-launcher-card',
    theme,
  );
  await sleep(280);
}

async function remountDeepReadToRefreshDocs(cdp, theme, sleep) {
  await cdp.eval(`document.querySelector('[data-testid="di-mode-inquiry"]')?.click()`);
  await mustWait(
    cdp,
    '!document.querySelector(\'[data-testid="di-deep-read-workspace"]\')',
    'leave-read-tab',
    theme,
    6000,
  );
  await sleep(160);
  await cdp.eval(`document.querySelector('[data-testid="di-mode-read"]')?.click()`);
  await mustWait(
    cdp,
    'Boolean(document.querySelector(\'[data-testid="di-read-launcher-card"]\')) && document.querySelectorAll("[data-doc-id]").length >= 4',
    'multi-source-docs-loaded',
    theme,
  );
  await sleep(260);
}

async function setTextareaValue(cdp, selector, value) {
  const ok = await cdp.eval(`(() => {
    const el = document.querySelector(${j(selector)});
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(el, ${j(value)});
    else el.value = ${j(value)};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  if (!ok) throw new Error(`Missing textarea: ${selector}`);
}

async function captureDeepReadingTheme(cdp, opts, theme, projectDir, shots, env) {
  const { domAuditExpr, sleep } = env;
  const take = async (name, domFacts) => {
    await sleep(260);
    const audit = await cdp.eval(domAuditExpr);
    const snap = await cdp.screenshot(
      path.join(opts.outDir, `${name}-${theme}.png`),
      opts.minPngBytes,
    );
    shots.push({ page: name, theme, file: snap.file, bytes: snap.bytes, ...audit, domFacts });
    console.error(`[cdp-visual-harness] ${name}/${theme} domFacts=${j(domFacts)}`);
  };

  await enterDeepReadingTab(cdp, theme, sleep);

  await mustWait(
    cdp,
    'Boolean(document.querySelector(\'[data-testid="di-read-empty-docs"]\')) && document.querySelectorAll("[data-doc-id]").length === 0',
    'empty-docs-state',
    theme,
  );
  await take(
    'deep-reading-empty',
    await cdp.eval(`(() => ({
      agentPaneW: Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0),
      hasLauncherCard: Boolean(document.querySelector('[data-testid="di-read-launcher-card"]')),
      hasDropzone: Boolean(document.querySelector('[data-testid="di-read-dropzone"]')),
      hasPickBtn: Boolean(document.querySelector('[data-testid="di-read-pick-files-btn"]')),
      hasEmptyDocsHint: Boolean(document.querySelector('[data-testid="di-read-empty-docs"]')),
      docCount: document.querySelectorAll('[data-doc-id]').length,
      startBtnDisabled: Boolean(document.querySelector('[data-testid="di-start-reading-btn"]')?.disabled),
      hasAutoSyncHint: Boolean(document.querySelector('[data-testid="di-read-auto-sync-hint"]')),
    }))()`),
  );

  writeSampleDocs(projectDir);
  await remountDeepReadToRefreshDocs(cdp, theme, sleep);
  await cdp.eval(`(() => {
    for (const id of [${j(PRIMARY_DOC_ID)}, ${j(SECONDARY_DOC_ID)}]) {
      const el = [...document.querySelectorAll('[data-doc-id]')].find((b) => b.getAttribute('data-doc-id') === id);
      if (el && el.getAttribute('aria-pressed') !== 'true') el.click();
    }
  })()`);
  await setTextareaValue(cdp, '[data-testid="di-read-focus-prompt"]', SAMPLE_FOCUS_PROMPT);
  await mustWait(
    cdp,
    'document.querySelectorAll(\'[data-doc-id][aria-pressed="true"]\').length === 2 && !document.querySelector(\'[data-testid="di-start-reading-btn"]\')?.disabled',
    'docs-selected-ready',
    theme,
    6000,
  );
  await take(
    'deep-reading-docs',
    await cdp.eval(`(() => {
      const titles = [...document.querySelectorAll('.di-read-doc-row__title')];
      return {
        agentPaneW: Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0),
        docCount: document.querySelectorAll('[data-doc-id]').length,
        selectedCount: document.querySelectorAll('[data-doc-id][aria-pressed="true"]').length,
        sources: [...new Set([...document.querySelectorAll('[data-doc-source]')].map((el) => el.getAttribute('data-doc-source')))],
        truncatedTitles: titles.filter((el) => el.scrollWidth > el.clientWidth + 1).length,
        startBtnDisabled: Boolean(document.querySelector('[data-testid="di-start-reading-btn"]')?.disabled),
        hasAutoSyncHint: Boolean(document.querySelector('[data-testid="di-read-auto-sync-hint"]')),
      };
    })()`),
  );

  await mustWait(
    cdp,
    `Boolean(document.querySelector('[data-reading-session-id=${j(SEEDED_SESSION_ID)}]'))`,
    'seeded-reading-session-row',
    theme,
  );
  await cdp.eval(
    `document.querySelector('[data-reading-session-id=${j(SEEDED_SESSION_ID)}]')?.click()`,
  );
  await mustWait(
    cdp,
    `Boolean(document.querySelector('[data-turn-id=${j(SEEDED_TURN_ID)}]')) && Boolean(document.querySelector('[data-testid="di-sync-turn-chat-${SEEDED_TURN_ID}"]'))`,
    'reading-session-turn-card',
    theme,
  );
  await sleep(220);
  await take(
    'deep-reading-session',
    await cdp.eval(`(() => {
      const syncBtn = document.querySelector('[data-testid="di-sync-turn-chat-${SEEDED_TURN_ID}"]');
      return {
        agentPaneW: Math.round(document.querySelector('.workspace-agent-pane')?.getBoundingClientRect().width || 0),
        hasActiveWorkspace: Boolean(document.querySelector('.di-read-active')),
        hasSourceText: Boolean(document.querySelector('.di-read-source-text')?.textContent?.trim()),
        turnCardCount: document.querySelectorAll('.di-read-turn-card').length,
        syncBtnText: (syncBtn?.textContent || '').trim(),
        syncBtnVisible: Boolean(syncBtn && syncBtn.getBoundingClientRect().width > 0),
        hasPromoteBtn: document.querySelectorAll('[data-testid^="di-promote-note-"]').length > 0,
      };
    })()`),
  );
}

export async function runDeepReading(opts, env) {
  const [startedAt, now, pids, shots] = [Date.now(), new Date().toISOString(), new Set(), []];
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-visual-deep-reading-'));
  const projectDir = path.join(profileDir, 'documents/Closure/golden-visual');
  let session = null;
  const cleanup = () => {
    for (const pid of pids) env.killTree(pid);
    env.safe(() =>
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
    );
  };
  const onInt = () => (cleanup(), process.exit(130));
  const onTerm = () => (cleanup(), process.exit(143));
  process.once('SIGINT', onInt);
  process.once('SIGTERM', onTerm);
  const watchdog = setTimeout(() => {
    cleanup();
    console.error('[cdp-visual-harness] HARD TIMEOUT (180s deep-reading)');
    process.exit(124);
  }, 180_000);
  watchdog.unref?.();
  try {
    env.writeScaffold(projectDir, now, false);
    clearSampleDocs(projectDir);
    session = await env.withTimeout(
      env.launchElectron(profileDir, await env.findFreePort(), opts.viewport, 'dr-p1.log', pids),
      35_000,
      'deep-reading phase1',
    );
    await env.dismissModals(session.cdp);
    await session.cdp.eval(
      `(async () => { const s = window.closureDesktop.settings; const p = await s.loadUserPreferences(); await s.saveUserPreferences({ ...p, locale: 'zh-CN', theme: ${j(opts.themes[0])}, windowMaterial: 'none', onboardingCompleted: true }); await window.closureDesktop.project.ensureProjectRegistration({ projectId: ${j(env.projectId)}, name: '雾城档案（黄金样本）', type: 'novel', localFingerprint: ${j(projectDir)}, path: ${j(projectDir)} }); })()`,
    );
    await env.stopElectron(session, pids, true);
    session = null;
    const isolation = env.assertProfileIsolation(profileDir);
    seedDeepReadingDb(projectDir, Date.now(), env.requireFromShell);
    session = await env.withTimeout(
      env.launchElectron(profileDir, await env.findFreePort(), opts.viewport, 'dr-p2.log', pids),
      40_000,
      'deep-reading phase2',
    );
    const { cdp } = session;
    await env.openWorkspace(cdp, projectDir, now, false);
    for (let ti = 0; ti < opts.themes.length; ti++) {
      const theme = opts.themes[ti];
      clearSampleDocs(projectDir);
      if (ti > 0) {
        logStep(`switching theme -> ${theme}`);
        await cdp.eval(
          `(async () => { const p = await window.closureDesktop.settings.loadUserPreferences(); await window.closureDesktop.settings.saveUserPreferences({ ...p, theme: ${j(theme)} }); })()`,
        );
        await cdp.eval('location.reload()');
        await env.sleep(900);
        await cdp.waitFor(
          'typeof window.closureDesktop?.project?.listRegisteredProjects === "function"',
        );
        await env.openWorkspace(cdp, projectDir, now, false);
      }
      await captureDeepReadingTheme(cdp, opts, theme, projectDir, shots, env);
    }
    const { consoleErrors, pageErrors, httpErrors } = cdp.errors;
    const audit = env.summarizeAuditResults({ shots, consoleErrors, pageErrors, httpErrors });
    return {
      ...audit,
      durationMs: Date.now() - startedAt,
      outDir: opts.outDir,
      viewport: `${opts.viewport.width}x${opts.viewport.height}`,
      pages: [...DEEP_READING_PAGES],
      themes: opts.themes,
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
