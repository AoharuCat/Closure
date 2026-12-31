import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEEP_READING_CHANNELS,
  WORKSPACE_DIRECTORY_NAME,
  type DeepReadingListDocsResult,
  type DeepReadingSyncToChatResult,
} from '@closure/shared-contracts';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const testState = vi.hoisted(() => ({
  notifyCalls: [] as Array<{ sessionId: string; payload: Record<string, unknown> }>,
  liveSessions: new Map<
    string,
    { projectPath?: string; sessionRole?: string; parentId?: string }
  >(),
  ipcHandlers: new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
  >(),
  removedChannels: [] as string[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: {
    handle: (
      ch: string,
      fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>,
    ) => {
      testState.ipcHandlers.set(ch, fn);
    },
    removeHandler: (ch: string) => {
      testState.ipcHandlers.delete(ch);
      testState.removedChannels.push(ch);
    },
    on: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: () => null,
  listProjects: () => [],
}));

vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => ({
    getSession: (sid: string) => testState.liveSessions.get(sid),
    notifyLeaderEvent: async (sessionId: string, payload: Record<string, unknown>) => {
      testState.notifyCalls.push({ sessionId, payload });
      return true;
    },
  }),
}));

import { registerDeepInquiryIpc, unregisterDeepInquiryIpc } from '../../main/ipc/deepInquiryIpc';
import {
  deepReadingReadHandler,
  deepReadingStartHandler,
} from '../../main/ipc/toolHandlers/deepReadingHandlers';
import {
  listDeepReadingDocs,
  resolveProjectDocument,
} from '../../main/runtime/deepInquiry/pageIndexTools';
import {
  isInboxFileAdultRestricted,
  matchInboxDocumentQuery,
  walkFilesRecursive,
} from '../../main/runtime/deepInquiry/readingInboxScanner';
import {
  getDeepReadingDetail,
  listDeepReadingSessions,
  runDeepReadingAction,
  startDeepReadingSession,
  syncReadingTurnToChat,
} from '../../main/runtime/deepInquiry/readingEngine';

const tempDirs: string[] = [];

function makeTempProject(opts?: {
  profile?: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18';
  sandbox?: boolean;
}): string {
  const root = mkdtempSync(path.join(tmpdir(), 'closure-deep-reading-chat-'));
  const dir = opts?.sandbox
    ? path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower')
    : root;
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  allowPath(dir);
  tempDirs.push(root);
  if (opts?.sandbox) tempDirs.push(dir);
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: opts?.profile ?? 'public_serialized' }, null, 2),
    'utf8',
  );
  return dir;
}

function seedProjectChatSession(
  projectDir: string,
  sessionId: string,
  opts?: { sessionRole?: 'primary' | 'child'; trackScope?: 'public' | 'adult' },
): void {
  const sessionsDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(
    path.join(sessionsDir, `${sessionId}.meta.json`),
    JSON.stringify({
      version: 1,
      id: sessionId,
      projectPath: projectDir,
      sessionRole: opts?.sessionRole ?? 'primary',
      ...(opts?.trackScope ? { trackScope: opts.trackScope } : {}),
    }),
    'utf8',
  );
}

function installMockReadingDriver(noteBody?: string, onCall?: () => void): void {
  setDeepInquiryModelDriverForTests({
    supportsVisionForRole: () => false,
    async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
      onCall?.();
      const body =
        noteBody ??
        '【共读精析】北境驿站以火漆印鉴验放急递，任何私拆文书者按军法论处。\n\n```json\n{"citations":[{"quote":"北境驿站以火漆印鉴验放急递","claimedPage":1}]}\n```';
      return {
        text: `${body}\n（actionPromptLen=${input.userPrompt.length}）`,
        inputTokens: 120,
        outputTokens: 80,
        totalTokens: 200,
        modelLabel: 'mock:reading',
        supportsVision: false,
      };
    },
  });
}

function fakeEvent(): IpcMainInvokeEvent {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  testState.notifyCalls.length = 0;
  testState.liveSessions.clear();
  testState.ipcHandlers.clear();
  testState.removedChannels.length = 0;
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore Windows temp cleanup race */
    }
  }
});

describe('Deep Reading Chat-First + inbox/ Any-File + Auto-Return-to-Session', () => {
  it('scans inbox/ read-only, deduplicates case-insensitively, blocks subpath fallback & nested .derived, and Fail-Closed filters adult files', () => {
    const projectDir = makeTempProject({ profile: 'public_serialized' });
    const inboxDir = path.join(projectDir, 'inbox');
    const inboxDerivedDir = path.join(inboxDir, '.derived');
    const inboxSubDerived = path.join(inboxDir, 'sub', '.derived');
    const inboxAdultDir = path.join(inboxDir, 'r18');
    const matDerivedDir = path.join(projectDir, 'materials', '.derived');
    const researchDir = path.join(projectDir, 'research');
    mkdirSync(inboxDerivedDir, { recursive: true });
    mkdirSync(inboxSubDerived, { recursive: true });
    mkdirSync(inboxAdultDir, { recursive: true });
    mkdirSync(matDerivedDir, { recursive: true });
    mkdirSync(researchDir, { recursive: true });

    writeFileSync(path.join(matDerivedDir, 'empire-canon.md'), '# 帝国通典\n盐铁总则。', 'utf8');
    writeFileSync(path.join(inboxDir, 'courier-manual.pdf'), '%PDF-1.7 placeholder', 'utf8');
    writeFileSync(
      path.join(inboxDir, 'courier-manual.md'),
      '# 北境驿站手册\n[印刷 p.3]\n北境驿站以火漆印鉴验放急递。',
      'utf8',
    );
    // Case-insensitive dedup (P1-6): .derived/Report.md must beat inbox/report.md with 1 entry total
    writeFileSync(path.join(inboxDerivedDir, 'Report.md'), '# 派生精排版 Report', 'utf8');
    writeFileSync(path.join(inboxDir, 'report.md'), '# 旧版普通 report', 'utf8');
    // Nested .derived (P2-9) must NOT leak
    writeFileSync(path.join(inboxSubDerived, 'nested-secret.md'), '# 嵌套派生不应索引', 'utf8');
    // Bare note.md + subpath adult/missing tests
    writeFileSync(path.join(inboxDir, 'note.md'), '# 普通笔记\n白昼无事。', 'utf8');
    writeFileSync(path.join(inboxDir, 'ledger.csv'), 'year,tax\n290,4000\n', 'utf8');
    writeFileSync(path.join(inboxAdultDir, 'note.md'), '# 宫闱秘录\n普通段落', 'utf8');
    writeFileSync(
      path.join(inboxDir, 'sealed-appendix.md'),
      '---\nrating_scope: adult_only\n---\n# 密档附录\n仅限双轨可见内容。',
      'utf8',
    );
    writeFileSync(path.join(researchDir, 'note-a.md'), '# 研究随笔\n边贸路线。', 'utf8');

    const listedAllAges = listDeepReadingDocs(projectDir, { allowAdult: false });
    expect(listedAllAges.ok).toBe(true);
    expect(existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'inquiry.sqlite'))).toBe(
      false,
    );

    const ids = listedAllAges.docs.map((d) => d.docId);
    expect(ids).toContain('inbox:courier-manual');
    expect(ids).toContain('inbox:note');
    expect(ids).toContain('inbox:ledger');
    expect(ids.filter((id) => id.toLowerCase() === 'inbox:report')).toEqual(['inbox:Report']);
    expect(ids.some((id) => id.includes('.derived'))).toBe(false);
    expect(ids).not.toContain('inbox:r18/note');
    expect(ids).not.toContain('inbox:sealed-appendix');

    // Subpath queries MUST NOT fall back to unrelated inbox/note.md (P1-6)
    expect(matchInboxDocumentQuery(listedAllAges.docs, 'inbox/r18/note.md')).toBeUndefined();
    expect(matchInboxDocumentQuery(listedAllAges.docs, 'inbox/vol2/note.md')).toBeUndefined();
    expect(matchInboxDocumentQuery(listedAllAges.docs, 'note.md')?.docId).toBe('inbox:note');
    expect(
      resolveProjectDocument(projectDir, 'inbox/courier-manual.pdf', { allowAdult: false })?.docId,
    ).toBe('inbox:courier-manual');

    // Sort order: project_material -> inbox -> research
    const matIdx = listedAllAges.docs.findIndex((d) => d.source === 'project_material');
    const inboxIdx = listedAllAges.docs.findIndex((d) => d.source === 'inbox');
    const researchIdx = listedAllAges.docs.findIndex((d) => d.source === 'research');
    expect(matIdx).toBeGreaterThanOrEqual(0);
    expect(inboxIdx).toBeGreaterThan(matIdx);
    expect(researchIdx).toBeGreaterThan(inboxIdx);

    // Escalation attempt on public_serialized stays Fail-Closed
    expect(
      listDeepReadingDocs(projectDir, { allowAdult: true }).docs.map((d) => d.docId),
    ).not.toContain('inbox:sealed-appendix');

    // Adult-native book sees restricted inbox files
    writeFileSync(
      path.join(projectDir, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }, null, 2),
      'utf8',
    );
    const adultIds = listDeepReadingDocs(projectDir, { allowAdult: true }).docs.map((d) => d.docId);
    expect(adultIds).toContain('inbox:r18/note');
    expect(adultIds).toContain('inbox:sealed-appendix');
  });

  it('guards against symlink directory cycles, realpath adult bypass (P0-4), and public_serialized adult-frontmatter inbox precheck (P0-3)', async () => {
    const projectDir = makeTempProject({ profile: 'public_serialized' });
    const inboxDir = path.join(projectDir, 'inbox');
    const adultSettingsDir = path.join(projectDir, 'settings', 'r18');
    mkdirSync(inboxDir, { recursive: true });
    mkdirSync(adultSettingsDir, { recursive: true });

    const adultTarget = path.join(adultSettingsDir, 'secret.md');
    writeFileSync(adultTarget, '# 普通表面标题\n安全表层正文', 'utf8');
    writeFileSync(
      path.join(inboxDir, 'sealed-appendix.md'),
      '---\nrating_scope: adult_only\n---\n# 密档附录\n仅限双轨可见内容。',
      'utf8',
    );
    writeFileSync(path.join(inboxDir, 'unparsed-scan.pdf'), '%PDF-1.7 no derived md', 'utf8');

    // Directory junction cycle: inbox/loop -> inbox (terminates cleanly, zero DoS)
    const loopLink = path.join(inboxDir, 'loop');
    symlinkSync(inboxDir, loopLink, 'junction');
    // Directory junction into settings/r18: inbox/innocent-dir -> settings/r18
    const adultDirLink = path.join(inboxDir, 'innocent-dir');
    symlinkSync(adultSettingsDir, adultDirLink, 'junction');

    const walked = walkFilesRecursive(inboxDir, 200, projectDir);
    expect(walked.length).toBeGreaterThan(0);
    // Realpath adult check catches inbox/innocent-dir/secret.md via resolved settings/r18/secret.md
    const linkedSecret = path.join(adultDirLink, 'secret.md');
    expect(
      isInboxFileAdultRestricted(
        false,
        projectDir,
        'inbox/innocent-dir/secret.md',
        linkedSecret,
        '# 普通表面标题\n安全表层正文',
      ),
    ).toBe(true);
    expect(
      listDeepReadingDocs(projectDir, { allowAdult: false }).docs.map((d) => d.docId),
    ).not.toContain('inbox:innocent-dir/secret');

    // P0-3: On public_serialized book, adult-frontmatter inbox doc MUST be rejected BEFORE SQLite insert & billing!
    let modelCalls = 0;
    installMockReadingDriver('普通总结', () => {
      modelCalls += 1;
    });
    const precheckBlocked = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/sealed-appendix.md'],
    });
    expect(precheckBlocked.ok).toBe(false);
    expect(modelCalls).toBe(0);
    expect(getDeepInquiryStore(projectDir).listReadingSessions()).toHaveLength(0);

    // P2-10: Unresolved unparsed binary inbox/unparsed-scan.pdf fails fast BEFORE SQLite insert & billing
    const missingDoc = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/unparsed-scan.pdf'],
    });
    expect(missingDoc.ok).toBe(false);
    expect(modelCalls).toBe(0);
    expect(getDeepInquiryStore(projectDir).listReadingSessions()).toHaveLength(0);
  });

  it('persists sourceSessionId, rejects cross-project/child sourceSessionId (P0-2), and supports Turn-1 auto-wakeup + manual sync', async () => {
    const projectDir = makeTempProject({ profile: 'public_serialized' });
    const otherProjectDir = makeTempProject({ profile: 'public_serialized' });
    const inboxDir = path.join(projectDir, 'inbox');
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(
      path.join(inboxDir, 'courier-manual.md'),
      '# 北境驿站手册\n[印刷 p.1]\n北境驿站以火漆印鉴验放急递，任何私拆文书者按军法论处。',
      'utf8',
    );
    seedProjectChatSession(projectDir, 'leader-chat-001');
    seedProjectChatSession(projectDir, 'leader-chat-002');
    seedProjectChatSession(projectDir, 'child-subagent-01', { sessionRole: 'child' });
    testState.liveSessions.set('other-project-live-01', {
      projectPath: otherProjectDir,
      sessionRole: 'primary',
    });
    installMockReadingDriver();

    // P0-2: Cross-project & child sourceSessionId rejected on start BEFORE SQLite insert
    const crossStart = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/courier-manual.md'],
      sourceSessionId: 'other-project-live-01',
    });
    expect(crossStart.ok).toBe(false);
    expect(crossStart.error).toContain('cross-project');

    const childStart = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/courier-manual.md'],
      sourceSessionId: 'child-subagent-01',
    });
    expect(childStart.ok).toBe(false);
    expect(childStart.error).toContain('child');
    expect(testState.notifyCalls).toHaveLength(0);

    // Valid same-project UI start fires Turn-1 bg_completed_event wakeup
    const uiStarted = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/courier-manual.md'],
      initialAction: 'overview',
      sourceSessionId: 'leader-chat-001',
    });
    expect(uiStarted.ok).toBe(true);
    expect(uiStarted.session?.sourceSessionId).toBe('leader-chat-001');
    expect(listDeepReadingSessions({ projectPath: projectDir }).sessions[0]?.sourceSessionId).toBe(
      'leader-chat-001',
    );
    expect(testState.notifyCalls).toHaveLength(1);
    expect(testState.notifyCalls[0]!.sessionId).toBe('leader-chat-001');
    expect(testState.notifyCalls[0]!.payload.dedupeKey).toBe(
      `deep-read:${uiStarted.session!.sessionId}:${uiStarted.turns[0]!.turnId}`,
    );

    // Follow-up action does NOT auto-fire wakeup
    const turn2 = await runDeepReadingAction({
      projectPath: projectDir,
      sessionId: uiStarted.session!.sessionId,
      actionKind: 'reconstruct',
    });
    expect(turn2.ok).toBe(true);
    expect(testState.notifyCalls).toHaveLength(1);

    // P0-2: Cross-project & child sourceSessionId rejected on syncReadingTurnToChat
    const crossSync = await syncReadingTurnToChat({
      projectPath: projectDir,
      sessionId: uiStarted.session!.sessionId,
      sourceSessionId: 'other-project-live-01',
    });
    expect(crossSync.ok).toBe(false);
    expect(crossSync.notified).toBe(false);
    expect(testState.notifyCalls).toHaveLength(1);

    // Valid manual sync updates sourceSessionId and fires explicit manual-sync dedupeKey
    const synced = await syncReadingTurnToChat({
      projectPath: projectDir,
      sessionId: uiStarted.session!.sessionId,
      turnId: turn2.turns[1]!.turnId,
      sourceSessionId: 'leader-chat-002',
    });
    expect(synced).toEqual({ ok: true, notified: true, targetSessionId: 'leader-chat-002' });
    expect(testState.notifyCalls).toHaveLength(2);
    expect(String(testState.notifyCalls[1]!.payload.dedupeKey)).toMatch(
      new RegExp(`^deep-read-sync:${uiStarted.session!.sessionId}:${turn2.turns[1]!.turnId}:\\d+$`),
    );
    expect(
      getDeepReadingDetail({ projectPath: projectDir, sessionId: uiStarted.session!.sessionId })
        .session?.sourceSessionId,
    ).toBe('leader-chat-002');

    // Tool start with skipAutoWakeup=true avoids redundant self-wakeup
    const toolStarted = await startDeepReadingSession({
      projectPath: projectDir,
      docIds: ['inbox/courier-manual.md'],
      sourceSessionId: 'leader-chat-002',
      skipAutoWakeup: true,
    });
    expect(toolStarted.ok).toBe(true);
    expect(testState.notifyCalls).toHaveLength(2);
  });

  it('supports dual_track_hybrid adult session wakeup while suppressing public target sessions (P1-7) and denies 00000 sandbox writes', async () => {
    // 1) 00000 sandbox: list allowed (zero DB), sync denied (zero DB)
    const sandboxDir = makeTempProject({ sandbox: true });
    mkdirSync(path.join(sandboxDir, 'inbox'), { recursive: true });
    writeFileSync(path.join(sandboxDir, 'inbox', 'demo.md'), '# 样书导览\n公开段落。', 'utf8');
    expect(listDeepReadingDocs(sandboxDir).docs.some((d) => d.docId === 'inbox:demo')).toBe(true);
    const sandboxSync = await syncReadingTurnToChat({
      projectPath: sandboxDir,
      sessionId: 'read-any',
      sourceSessionId: 'leader-1',
    });
    expect(sandboxSync.ok).toBe(false);
    expect(sandboxSync.error).toContain('showcase-sandbox-readonly');
    expect(existsSync(path.join(sandboxDir, WORKSPACE_DIRECTORY_NAME, 'inquiry.sqlite'))).toBe(
      false,
    );

    // 2) dual_track_hybrid: adult reading session wakes adult chat session, suppresses public chat session
    const hybridDir = makeTempProject({ profile: 'dual_track_hybrid' });
    mkdirSync(path.join(hybridDir, 'inbox'), { recursive: true });
    writeFileSync(
      path.join(hybridDir, 'inbox', 'sealed-note.md'),
      '---\nrating_scope: adult_only\n---\n# 密档\n仅限双轨成人会话共读。',
      'utf8',
    );
    seedProjectChatSession(hybridDir, 'hybrid-adult-chat', { trackScope: 'adult' });
    seedProjectChatSession(hybridDir, 'hybrid-public-chat', { trackScope: 'public' });
    installMockReadingDriver('双轨精析摘要文本');

    const adultStarted = await startDeepReadingSession({
      projectPath: hybridDir,
      docIds: ['inbox/sealed-note.md'],
      requestedTrack: 'adult',
      sourceSessionId: 'hybrid-adult-chat',
    });
    expect(adultStarted.ok).toBe(true);
    expect(testState.notifyCalls).toHaveLength(1);
    expect(testState.notifyCalls[0]!.sessionId).toBe('hybrid-adult-chat');

    // Syncing adult session to public chat session suppresses wakeup (notified=false)
    const syncToPublic = await syncReadingTurnToChat({
      projectPath: hybridDir,
      sessionId: adultStarted.session!.sessionId,
      sourceSessionId: 'hybrid-public-chat',
      allowAdult: true,
    });
    expect(syncToPublic.ok).toBe(true);
    expect(syncToPublic.notified).toBe(false);
    expect(testState.notifyCalls).toHaveLength(1);

    // All-ages caller receives zero existence oracle on adult session
    const blockedSync = await syncReadingTurnToChat({
      projectPath: hybridDir,
      sessionId: adultStarted.session!.sessionId,
      allowAdult: false,
      sourceSessionId: 'hybrid-public-chat',
    });
    expect(blockedSync.ok).toBe(false);
    expect(blockedSync.error).toBe(`未找到共读会话：${adultStarted.session!.sessionId}`);
  });

  it('wires deepReadingStartHandler, deepReadingReadHandler (list + paginated detail), and IPC channels cleanly', async () => {
    const projectDir = makeTempProject({ profile: 'public_serialized' });
    mkdirSync(path.join(projectDir, 'inbox'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'inbox', 'treatise.md'),
      '# 边防法典\n[印刷 p.1]\n北境驿站以火漆印鉴验放急递。',
      'utf8',
    );
    seedProjectChatSession(projectDir, 'leader-tool-1');
    installMockReadingDriver(`${'边防法典条文深度解析。'.repeat(120)}\n结语。`);
    const abort = new AbortController().signal;

    const emptyList = await deepReadingReadHandler({
      params: {},
      projectDir,
      sessionId: 'leader-tool-1',
      abort,
    });
    expect(emptyList.metadata?.ok).toBe(true);
    expect(emptyList.metadata?.totalCount).toBe(0);
    expect(existsSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'inquiry.sqlite'))).toBe(
      false,
    );

    const nonAuthor = await deepReadingStartHandler({
      params: { docIds: ['inbox/treatise.md'] },
      projectDir,
      sessionId: 'leader-tool-1',
      abort,
      readContext: { pov: { kind: 'character', characterId: 'char-1' } } as never,
    });
    expect(nonAuthor.metadata?.ok).toBe(false);
    expect(nonAuthor.metadata?.error).toBe('author-plan-scope-required');

    const started = await deepReadingStartHandler({
      params: { docIds: ['inbox/treatise.md'], initialAction: 'overview' },
      projectDir,
      sessionId: 'leader-tool-1',
      abort,
    });
    expect(started.metadata?.ok).toBe(true);
    expect(started.effectEvidence?.applied).toBe(true);
    expect(testState.notifyCalls).toHaveLength(0);
    const sid = String(started.metadata?.sessionId);

    const page1 = await deepReadingReadHandler({
      params: { sessionId: sid, offsetChar: 0, maxChars: 600 },
      projectDir,
      sessionId: 'leader-tool-1',
      abort,
    });
    expect(page1.metadata?.hasMore).toBe(true);
    const page2 = await deepReadingReadHandler({
      params: {
        sessionId: sid,
        offsetChar: Number(page1.metadata?.nextOffsetChar),
        maxChars: 3200,
      },
      projectDir,
      sessionId: 'leader-tool-1',
      abort,
    });
    expect(page2.metadata?.hasMore).toBe(false);

    registerDeepInquiryIpc();
    const listHandler = testState.ipcHandlers.get(DEEP_READING_CHANNELS.listReadingDocs);
    const syncHandler = testState.ipcHandlers.get(DEEP_READING_CHANNELS.syncReadingTurnToChat);
    const ipcDocs = (await listHandler!(fakeEvent(), {
      projectPath: projectDir,
    })) as DeepReadingListDocsResult;
    expect(ipcDocs.docs.some((d) => d.docId === 'inbox:treatise')).toBe(true);

    const ipcSync = (await syncHandler!(fakeEvent(), {
      projectPath: projectDir,
      sessionId: sid,
    })) as DeepReadingSyncToChatResult;
    expect(ipcSync).toEqual({ ok: true, notified: true, targetSessionId: 'leader-tool-1' });
    expect(testState.notifyCalls).toHaveLength(1);

    const sandboxDir = makeTempProject({ sandbox: true });
    mkdirSync(path.join(sandboxDir, 'inbox'), { recursive: true });
    writeFileSync(path.join(sandboxDir, 'inbox', 'guide.md'), '# 沙盒导览\n公开说明。', 'utf8');
    expect(
      (
        (await listHandler!(fakeEvent(), { projectPath: sandboxDir })) as DeepReadingListDocsResult
      ).docs.some((d) => d.docId === 'inbox:guide'),
    ).toBe(true);
    await expect(
      syncHandler!(fakeEvent(), { projectPath: sandboxDir, sessionId: sid }),
    ).rejects.toThrow(/showcase-sandbox|sandbox/i);

    unregisterDeepInquiryIpc();
    expect(testState.removedChannels).toContain(DEEP_READING_CHANNELS.listReadingDocs);
    expect(testState.removedChannels).toContain(DEEP_READING_CHANNELS.syncReadingTurnToChat);
  });
});
