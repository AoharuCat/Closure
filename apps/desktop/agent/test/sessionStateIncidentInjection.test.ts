import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RUNTIME_INCIDENT_SUMMARY_MAX_BYTES } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb } from '../src/agent/persistence';
import { createSession, getSession } from '../src/agent/session';
import { getBgTaskRegistry } from '../src/runtime/bgTasks';
import {
  appendSessionStateNote,
  buildSessionStateSnapshot,
} from '../src/runtime/workflow/sessionStateNote';
import {
  clearInjectedRuntimeIncidentIds,
  peekInjectedRuntimeIncidentIds,
  registerRuntimeIncidentAgentHooks,
  registerRuntimeIncidentsProvider,
} from '../src/runtime/workflow/sessionStateProvidersAndRadar';
import { buildSkillCatalog } from '../src/skill/catalog';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { rmBestEffort } from './rmBestEffort';

describe('Wave 2: <session_state> runtime incident injection & dialogue/bg hooks', () => {
  const tempDirs: string[] = [];

  function createTempProject(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-w2-agent-inc-'));
    tempDirs.push(dir);
    writeFileSync(
      path.join(dir, 'project.yaml'),
      'meta:\n  title: Test Novel\n  version: 1\nnovel:\n  chapters: []\n',
      'utf8',
    );
    return dir;
  }

  beforeEach(() => {
    registerRuntimeIncidentsProvider(null);
    registerRuntimeIncidentAgentHooks(null);
    clearInjectedRuntimeIncidentIds();
  });

  afterEach(() => {
    registerRuntimeIncidentsProvider(null);
    registerRuntimeIncidentAgentHooks(null);
    clearInjectedRuntimeIncidentIds();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        closeDb(dir);
      } catch {
        /* best effort */
      }
      rmBestEffort(dir);
    }
  });

  it('injects zero incident markup when no pending incidents exist (preserves prefix cache parity)', async () => {
    const projectPath = createTempProject();
    const session = createSession({
      id: `sess-zero-${Date.now()}`,
      agentName: 'closure',
      projectPath,
      mode: 'execution',
    });
    const catalog = await buildSkillCatalog(projectPath, []);
    const noopGenerate = vi.fn(async () => ({ content: '', usage: undefined })) as never;

    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
    });
    const firstHash = session.contextState?.lastSessionStateNoteHash;
    registerRuntimeIncidentsProvider(() => null);
    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
    });

    const notes = session.messages.filter((m) => m.kind === 'session_state_note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.content ?? '').not.toContain('【运行时异常简报（Incident Inbox）】');
    expect(session.contextState?.lastSessionStateNoteHash).toBe(firstHash);
    expect(peekInjectedRuntimeIncidentIds(session.id)).toEqual([]);
  });

  it('injects <= 1.5 KB bounded incident summary and tracks injected incidentIds for ack', async () => {
    const projectPath = createTempProject();
    const session = createSession({
      id: `sess-cap-${Date.now()}`,
      agentName: 'closure',
      projectPath,
      mode: 'execution',
    });
    const catalog = await buildSkillCatalog(projectPath, []);
    const noopGenerate = vi.fn(async () => ({ content: '', usage: undefined })) as never;
    const oversized = `【运行时异常简报（Incident Inbox）】\n${'- [C|vector-index] 索引连续失败导致降级，请排查本地向量模型状态。\n'.repeat(40)}`;

    registerRuntimeIncidentsProvider(() => ({
      incidentIds: ['inc-1', 'inc-2'],
      markdown: oversized,
    }));

    await appendSessionStateNote(session, catalog, noopGenerate, undefined, false, {
      signal: new AbortController().signal,
    });

    const note = session.messages.find((m) => m.kind === 'session_state_note')?.content ?? '';
    const idx = note.indexOf('【运行时异常简报（Incident Inbox）】');
    expect(idx).toBeGreaterThan(-1);
    const radarIdx = note.indexOf('\n\n<live_story_radar', idx);
    const endIdx = radarIdx >= 0 ? radarIdx : note.indexOf('\n</session_state>', idx);
    const incidentSection = note.slice(idx, endIdx);
    expect(Buffer.byteLength(incidentSection, 'utf8')).toBeLessThanOrEqual(
      RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
    );
    expect(peekInjectedRuntimeIncidentIds(session.id)).toEqual(['inc-1', 'inc-2']);
  });

  it('buildSessionStateSnapshot clamps oversized incident block and omits empty block', () => {
    const projectPath = createTempProject();
    const session = createSession({
      id: `sess-snap-${Date.now()}`,
      agentName: 'closure',
      projectPath,
      mode: 'execution',
    });
    const withoutInc = buildSessionStateSnapshot({ session, runtimeIncidentsBlock: '' });
    expect(withoutInc).not.toContain('【运行时异常简报（Incident Inbox）】');

    const withInc = buildSessionStateSnapshot({
      session,
      runtimeIncidentsBlock: `- [C|backup] ${'自动备份写入失败 '.repeat(200)}`,
    });
    const idx = withInc.indexOf('【运行时异常简报（Incident Inbox）】');
    expect(idx).toBeGreaterThan(-1);
    expect(Buffer.byteLength(withInc.slice(idx), 'utf8')).toBeLessThanOrEqual(
      RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
    );
  });

  it('acknowledges injected incidents ONLY when dialogue stream completes (not on error or abort)', async () => {
    const projectPath = createTempProject();
    const markIncidentsReported = vi.fn();
    const onDialogueStreamError = vi.fn();
    let shouldFail = true;

    registerRuntimeIncidentsProvider(() => ({
      incidentIds: ['inc-ack-1'],
      markdown: '【运行时异常简报（Incident Inbox）】\n- [C|reranker] 重排失败已回退 RRF',
    }));
    registerRuntimeIncidentAgentHooks({
      markIncidentsReported,
      onDialogueStreamError,
    });

    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => {
        if (shouldFail) throw new Error('HTTP 401 unauthorized API key');
        return { content: '已了解当前状态。', usage: undefined };
      }) as never,
    });
    const session = runtime.createSession({
      agentName: 'closure',
      projectPath,
      mode: 'execution',
    });

    // Turn 1 fails -> must NOT mark reported, MUST clear tracked IDs (no leak) & invoke onDialogueStreamError (Tier D)
    await expect(
      runtime.streamMessage({
        sessionId: session.id,
        content: '检查一下系统状态',
        abortSignal: new AbortController().signal,
        sendEvent: () => undefined,
      }),
    ).rejects.toThrow(/401/);

    expect(markIncidentsReported).not.toHaveBeenCalled();
    expect(peekInjectedRuntimeIncidentIds(session.id)).toEqual([]);
    expect(onDialogueStreamError).toHaveBeenCalledTimes(1);
    expect(onDialogueStreamError).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath,
        sessionId: session.id,
        errorMessage: expect.stringContaining('401'),
      }),
    );

    // Turn 1b aborts -> must NOT mark reported, must NOT emit Tier D, MUST clear tracked IDs
    const abortCtrl = new AbortController();
    const abortedRuntime = createWorkflowRuntime({
      generate: vi.fn(async () => {
        abortCtrl.abort();
        const abortErr = new Error('aborted by user');
        abortErr.name = 'AbortError';
        throw abortErr;
      }) as never,
    });
    const abortedSession = abortedRuntime.createSession({
      agentName: 'closure',
      projectPath,
      mode: 'execution',
    });
    await expect(
      abortedRuntime.streamMessage({
        sessionId: abortedSession.id,
        content: '中止测试',
        abortSignal: abortCtrl.signal,
        sendEvent: () => undefined,
      }),
    ).rejects.toThrow();
    expect(markIncidentsReported).not.toHaveBeenCalled();
    expect(onDialogueStreamError).toHaveBeenCalledTimes(1);
    expect(peekInjectedRuntimeIncidentIds(abortedSession.id)).toEqual([]);

    // Turn 2 succeeds (even with duplicate session_state hash) -> MUST mark reported now
    shouldFail = false;
    await runtime.streamMessage({
      sessionId: session.id,
      content: '重试检查',
      abortSignal: new AbortController().signal,
      sendEvent: () => undefined,
    });

    expect(markIncidentsReported).toHaveBeenCalledTimes(1);
    expect(markIncidentsReported).toHaveBeenCalledWith(projectPath, ['inc-ack-1']);
    expect(peekInjectedRuntimeIncidentIds(session.id)).toEqual([]);
    expect(getSession(session.id)?.status).toBe('completed');
  });

  it('enforces <= 1 cap for system autoResume on bg-agent and reports failures via onBgTaskFailed', async () => {
    const projectPath = createTempProject();
    const onBgTaskFailed = vi.fn(() => true);
    registerRuntimeIncidentAgentHooks({ onBgTaskFailed });

    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => {
        throw new Error('simulated bg network timeout');
      }) as never,
    });
    const parent = runtime.createSession({
      agentName: 'closure',
      projectPath,
      mode: 'auto',
    });

    const handle = runtime.runSubagentBackground(parent.id, 'researcher', '检索北境驿道', {
      notify: 'toast',
    });

    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('failed');
    });
    expect(onBgTaskFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        parentSessionId: parent.id,
        taskId: handle.taskId,
        role: 'researcher',
        autoResumeCount: 0,
      }),
    );

    // System auto-resume attempt #1 succeeds in launching (increments autoResumeCount to 1)
    const resumeFn = runtime.resumeBgTask as (
      id: string,
      opts?: { projectPath?: string; initiatedBy?: 'leader' | 'author'; autoResume?: boolean },
    ) => Promise<{ ok: boolean; code?: string }>;
    const firstAuto = await resumeFn.call(runtime, handle.taskId, {
      projectPath,
      initiatedBy: 'leader',
      autoResume: true,
    });
    expect(firstAuto.ok).toBe(true);
    await vi.waitFor(() => {
      expect(getBgTaskRegistry().get(handle.taskId)?.status).toBe('failed');
    });
    expect(getBgTaskRegistry().get(handle.taskId)?.autoResumeCount).toBe(1);

    // System auto-resume attempt #2 MUST be circuit-broken at hard cap <= 1
    const secondAuto = await resumeFn.call(runtime, handle.taskId, {
      projectPath,
      initiatedBy: 'leader',
      autoResume: true,
    });
    expect(secondAuto).toMatchObject({
      ok: false,
      code: 'auto-resume-limit',
    });
  });
});
