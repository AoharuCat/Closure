import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildClosureDocRef,
  buildClosureInquiryRef,
  extractMarkdownH1Title,
  materialLibraryReadHandler,
  stripTrailingCardIdSuffix,
} from '../main/ipc/toolHandlers/fileHandlers';
import { deepInquiryReadHandler } from '../main/ipc/toolHandlers/deepInquiryHandlers';
import {
  closeDeepInquiryStoreForProject,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';

function makeProjectYaml(
  name: string,
  profile: 'public_serialized' | 'private_r18' = 'public_serialized',
): string {
  return [
    'meta:',
    `  id: proj-${Math.random().toString(36).slice(2, 8)}`,
    `  name: ${name}`,
    '  type: novel',
    '  version: 1',
    '  created_at: "2026-11-29T00:00:00Z"',
    '  updated_at: "2026-11-29T00:00:00Z"',
    `  book_distribution_profile: ${profile}`,
    'storyboard:',
    '  shots: []',
  ].join('\n');
}

describe('Wave 14: material_library_read & deep_inquiry_read readable titles and closure-ref:// metadata', () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      try {
        closeDeepInquiryStoreForProject(dir);
      } catch {
        // ignore
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  });

  it('validates closure-ref:// inquiry & doc builders strictly and strips card ID suffixes', () => {
    expect(buildClosureInquiryRef('inq-1dd00584-968')).toBe(
      'closure-ref://inquiry/inq-1dd00584-968',
    );
    expect(
      buildClosureInquiryRef('board-ef8aea81-17c', { tab: 'cards', cardId: 'card-ef8aea-1' }),
    ).toBe('closure-ref://inquiry/board-ef8aea81-17c?tab=cards&card=card-ef8aea-1');
    expect(buildClosureInquiryRef('../bad')).toBeUndefined();
    expect(buildClosureInquiryRef('-bad')).toBeUndefined();
    expect(buildClosureInquiryRef('a')).toBeUndefined(); // < 2 chars
    expect(buildClosureInquiryRef('inq-ok', { tab: 'cards', cardId: '../evil' })).toBe(
      'closure-ref://inquiry/inq-ok?tab=cards',
    );

    expect(buildClosureDocRef('references/世界观 笔记.md')).toBe(
      'closure-ref://doc/references/%E4%B8%96%E7%95%8C%E8%A7%82%20%E7%AC%94%E8%AE%B0.md',
    );
    expect(buildClosureDocRef('C:/Users/secret.md')).toBeUndefined();
    expect(buildClosureDocRef('research\\windows\\file.md')).toBeUndefined();
    expect(buildClosureDocRef('/etc/passwd')).toBeUndefined();
    expect(buildClosureDocRef('../escape.md')).toBeUndefined();
    expect(buildClosureDocRef('research/../escape.md')).toBeUndefined();
    expect(buildClosureDocRef('.closure/sessions/a.jsonl')).toBeUndefined();
    expect(buildClosureDocRef('.orison/history/project.yaml')).toBeUndefined();
    expect(buildClosureDocRef('sub/.git/config')).toBeUndefined();
    expect(buildClosureDocRef('.CLOSURE./secret.md')).toBeUndefined();

    expect(stripTrailingCardIdSuffix('军事地缘与硬核种田编辑（card-ef8aea-1）')).toBe(
      '军事地缘与硬核种田编辑',
    );
    expect(stripTrailingCardIdSuffix('轻小说基调与真百群像编辑 (card-ef8aea-2)')).toBe(
      '轻小说基调与真百群像编辑',
    );
    expect(
      extractMarkdownH1Title(
        '---\ntitle: raw\n---\n\n# 保护伞二创与跨卷引擎编辑（card-ef8aea-3）\n\n正文内容',
      ),
    ).toBe('保护伞二创与跨卷引擎编辑');
  });

  it('resolves displayTitle, reportKind, inquiryRunId, inquiryCardId and closureRef from readonly inquiry.sqlite across read/list/search', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w14-mat-db-'));
    tmpDirs.push(projectDir);
    writeFileSync(path.join(projectDir, 'project.yaml'), makeProjectYaml('烈焰升腾'), 'utf8');

    const runDirRel = 'research/20261129-political-route-ef8aea';
    mkdirSync(path.join(projectDir, runDirRel, 'cards'), { recursive: true });
    writeFileSync(
      path.join(projectDir, runDirRel, 'REPORT.md'),
      '# 故事圣经报告正文\n\n详细推演内容。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, runDirRel, 'AUDIT_REPORT.md'),
      '# 严谨考据体\n\n红队复核结论。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, runDirRel, 'LANDING_REPORT.md'),
      '# 落盘报告\n\n已同步。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, runDirRel, 'cards', 'card-ef8aea-1.md'),
      '# 军事地缘与硬核种田编辑（card-ef8aea-1）\n\n地缘战略与产能分析。',
      'utf8',
    );

    const store = getDeepInquiryStore(projectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId: 'board-ef8aea81-17c',
        projectPath: projectDir,
        slug: 'political-route',
        mode: 'card_board',
        title: '主角政治路线与阵营归属三视角推演',
        rootQuestion: '主角应选择哪条阵营路线？',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 1200,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: runDirRel,
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 2,
        sisterParallel: 3,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    store.upsertCard(
      {
        cardId: 'card-ef8aea-1',
        runId: 'board-ef8aea81-17c',
        nodeId: 'node-1',
        sisterId: 'sister-1',
        sisterPersona: '军事地缘与硬核种田编辑（card-ef8aea-1）',
        question: '军事地缘如何影响主角路线？',
        status: 'completed',
        deliveryRelPath: `${runDirRel}/cards/card-ef8aea-1.md`,
        updatedAtMs: now,
      },
      0,
    );
    // Close active handle so handler exercises pure readonly SQLite open path
    closeDeepInquiryStoreForProject(projectDir);

    const baseCtx = { projectDir, sessionId: 's-w14-1', abort: new AbortController().signal };

    // 1. REPORT.md
    const reportRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: `${runDirRel}/REPORT.md` },
    });
    expect(reportRes.metadata?.ok).toBe(true);
    expect(reportRes.metadata?.materialPath).toBe(`${runDirRel}/REPORT.md`);
    expect(reportRes.metadata?.displayTitle).toBe(
      '《主角政治路线与阵营归属三视角推演》· 深度推演报告',
    );
    expect(reportRes.metadata?.reportKind).toBe('report');
    expect(reportRes.metadata?.inquiryRunId).toBe('board-ef8aea81-17c');
    expect(reportRes.metadata?.closureRef).toBe(
      'closure-ref://inquiry/board-ef8aea81-17c?tab=report',
    );
    expect(reportRes.output).toContain('closure-ref://inquiry/board-ef8aea81-17c?tab=report');

    // 2. AUDIT_REPORT.md
    const auditRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: `${runDirRel}/AUDIT_REPORT.md` },
    });
    expect(auditRes.metadata?.displayTitle).toBe(
      '《主角政治路线与阵营归属三视角推演》· 红队复核报告',
    );
    expect(auditRes.metadata?.reportKind).toBe('audit');
    expect(auditRes.metadata?.inquiryRunId).toBe('board-ef8aea81-17c');
    expect(auditRes.metadata?.closureRef).toBe(
      'closure-ref://inquiry/board-ef8aea81-17c?tab=report',
    );

    // 3. LANDING_REPORT.md
    const landingRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: `${runDirRel}/LANDING_REPORT.md` },
    });
    expect(landingRes.metadata?.displayTitle).toBe(
      '《主角政治路线与阵营归属三视角推演》· 已审定落盘 · 执行报告',
    );
    expect(landingRes.metadata?.reportKind).toBe('landing');
    expect(landingRes.metadata?.closureRef).toBe(
      'closure-ref://inquiry/board-ef8aea81-17c?tab=report',
    );

    // 4. cards/card-ef8aea-1.md
    const cardRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: `${runDirRel}/cards/card-ef8aea-1.md` },
    });
    expect(cardRes.metadata?.materialPath).toBe(`${runDirRel}/cards/card-ef8aea-1.md`);
    expect(cardRes.metadata?.displayTitle).toBe('军事地缘与硬核种田编辑');
    expect(cardRes.metadata?.reportKind).toBe('card');
    expect(cardRes.metadata?.inquiryRunId).toBe('board-ef8aea81-17c');
    expect(cardRes.metadata?.inquiryCardId).toBe('card-ef8aea-1');
    expect(cardRes.metadata?.closureRef).toBe(
      'closure-ref://inquiry/board-ef8aea81-17c?tab=cards&card=card-ef8aea-1',
    );
    expect(cardRes.output).toContain('军事地缘与硬核种田编辑');
    expect(cardRes.output).toContain(
      'closure-ref://inquiry/board-ef8aea81-17c?tab=cards&card=card-ef8aea-1',
    );

    // 5. list & search show readable titles + closure-ref:// while preserving materialPath
    const listRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'list' },
    });
    expect(listRes.output).toContain('《主角政治路线与阵营归属三视角推演》· 深度推演报告');
    expect(listRes.output).toContain('closure-ref://inquiry/board-ef8aea81-17c?tab=report');
    expect(listRes.output).toContain(`${runDirRel}/REPORT.md`);

    const searchRes = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'search', query: '红队复核结论' },
    });
    expect(searchRes.output).toContain('《主角政治路线与阵营归属三视角推演》· 红队复核报告');
    expect(searchRes.output).toContain('closure-ref://inquiry/board-ef8aea81-17c?tab=report');
  });

  it('never lazily creates inquiry.sqlite on clean projects and falls back to H1 (stripping card ID) + closure-ref://doc/', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w14-clean-'));
    tmpDirs.push(projectDir);
    writeFileSync(path.join(projectDir, 'project.yaml'), makeProjectYaml('无库新书'), 'utf8');

    mkdirSync(path.join(projectDir, 'research', 'manual-run', 'cards'), { recursive: true });
    mkdirSync(path.join(projectDir, 'references'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'research', 'manual-run', 'cards', 'card-ff0011-2.md'),
      '# 轻小说基调与真百群像编辑（card-ff0011-2）\n\n节奏分析。',
      'utf8',
    );
    writeFileSync(
      path.join(projectDir, 'references', '历史 考据.md'),
      '# 1930年代欧洲军工体系\n\n史料摘录。',
      'utf8',
    );

    const baseCtx = { projectDir, sessionId: 's-w14-clean', abort: new AbortController().signal };

    const cardRead = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: 'research/manual-run/cards/card-ff0011-2.md' },
    });
    expect(cardRead.metadata?.ok).toBe(true);
    expect(cardRead.metadata?.displayTitle).toBe('轻小说基调与真百群像编辑');
    expect(cardRead.metadata?.reportKind).toBe('card');
    expect(cardRead.metadata?.inquiryRunId).toBeUndefined();
    expect(cardRead.metadata?.closureRef).toBe(
      'closure-ref://doc/research/manual-run/cards/card-ff0011-2.md',
    );

    const refRead = await materialLibraryReadHandler({
      ...baseCtx,
      params: { action: 'read', materialPath: 'references/历史 考据.md' },
    });
    expect(refRead.metadata?.displayTitle).toBe('1930年代欧洲军工体系');
    expect(refRead.metadata?.closureRef).toBe(
      'closure-ref://doc/references/%E5%8E%86%E5%8F%B2%20%E8%80%83%E6%8D%AE.md',
    );

    // Zero lazy DB creation invariant
    const inquiryDbPath = path.join(projectDir, '.closure', 'deep-inquiry', 'inquiry.sqlite');
    expect(existsSync(inquiryDbPath)).toBe(false);
  });

  it('respects dual-track (!allowAdult) isolation by hiding adult-restricted inquiry.sqlite run metadata', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w14-dual-'));
    tmpDirs.push(projectDir);
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      makeProjectYaml('全龄公开书', 'public_serialized'),
      'utf8',
    );

    const runDirRel = 'research/20261129-secret-run-999';
    mkdirSync(path.join(projectDir, runDirRel), { recursive: true });
    writeFileSync(
      path.join(projectDir, runDirRel, 'REPORT.md'),
      '# 公开可读摘要\n\n普通内容。',
      'utf8',
    );

    const store = getDeepInquiryStore(projectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId: 'inq-adult-999',
        projectPath: projectDir,
        slug: 'secret-run',
        mode: 'research',
        title: '成人受限暗线 [ADULT_ONLY] 秘密标题',
        rootQuestion: 'adult_only secret',
        genrePreset: 'auto',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 100,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: runDirRel,
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    closeDeepInquiryStoreForProject(projectDir);

    const res = await materialLibraryReadHandler({
      projectDir,
      sessionId: 's-w14-dual',
      abort: new AbortController().signal,
      params: { action: 'read', materialPath: `${runDirRel}/REPORT.md` },
    });
    expect(res.metadata?.ok).toBe(true);
    expect(res.metadata?.inquiryRunId).toBeUndefined();
    expect(String(res.metadata?.displayTitle ?? '')).not.toContain('秘密标题');
    expect(res.metadata?.closureRef).toBe(`closure-ref://doc/${runDirRel}/REPORT.md`);
  });

  it('attaches readable title, closure-ref://inquiry/<runId>, and citation guidance in deep_inquiry_read', async () => {
    const projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-w14-diread-'));
    tmpDirs.push(projectDir);
    writeFileSync(path.join(projectDir, 'project.yaml'), makeProjectYaml('推演阅读测试'), 'utf8');

    const store = getDeepInquiryStore(projectDir);
    const now = Date.now();
    store.insertRun({
      summary: {
        runId: 'inq-1dd00584-968',
        projectPath: projectDir,
        slug: 'lore-recon',
        mode: 'research',
        title: '全量原典摸排 × 政治路线红队推演',
        rootQuestion: '梳理原典设定边界',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 500,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/20261129-lore-recon-1dd005',
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 2,
        sisterParallel: 3,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    closeDeepInquiryStoreForProject(projectDir);

    const readRes = await deepInquiryReadHandler({
      projectDir,
      sessionId: 's-w14-di',
      abort: new AbortController().signal,
      params: { runId: 'inq-1dd00584-968' },
    });
    expect(readRes.metadata?.ok).toBe(true);
    expect(readRes.title).toBe('deep_inquiry_read: inq-1dd00584-968');
    expect(readRes.metadata?.displayTitle).toBe('全量原典摸排 × 政治路线红队推演');
    expect(readRes.metadata?.reportKind).toBe('report');
    expect(readRes.metadata?.inquiryRunId).toBe('inq-1dd00584-968');
    expect(readRes.metadata?.closureRef).toBe('closure-ref://inquiry/inq-1dd00584-968');
    expect(readRes.output).toContain('# 深度推演结果（紧凑总览）：全量原典摸排 × 政治路线红队推演');
    expect(readRes.output).toContain(
      '[全量原典摸排 × 政治路线红队推演](closure-ref://inquiry/inq-1dd00584-968)',
    );
    expect(readRes.output).toContain('仅用于后续工具调用');
  });
});
