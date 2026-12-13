import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// 9.3 强制选择互动（task 09-22-e9-3 W2 / D10）：pendingQuestion session meta 持久化往返。
// 覆盖：注册（persistSession 中途写点）→ meta 落盘 / resolveQuestion → meta 清写 +
// resolved 事件 / abortRun belt → 全清 + answered:false / 重载（缓存逐出模拟重启）→
// getSession 读 meta 重发 question_pending（重显卡）/ 重载后 resolveQuestion 走 meta
// 兜底（promise 已亡——run 不跨进程）/ listPendingQuestions 通道空回落 meta 镜像。
// ─────────────────────────────────────────────────────────────────────────────

function metaPathFor(projectPath: string, sessionId: string): string {
  return path.join(projectPath, WORKSPACE_DIRECTORY_NAME, 'sessions', `${sessionId}.meta.json`);
}

function readMeta(
  projectPath: string,
  sessionId: string,
): { pendingQuestions?: Array<{ questionId: string }> } {
  const raw = JSON.parse(readFileSync(metaPathFor(projectPath, sessionId), 'utf-8')) as {
    pendingQuestions?: Array<{ questionId: string }>;
  };
  return raw;
}

describe('pendingQuestion session meta 持久化（D10 三写点 + 重载重发）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-question-meta-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-question-meta-home-'));
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => homePath,
        },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('注册 → meta 落盘（中途写点）；resolveQuestion → meta 清写 + resolved 事件 answered:true', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) =>
        events.push({ type: event.type, data: (event as { data?: unknown }).data }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });

    const state = runtime.registerPendingQuestion(session.id, {
      question: '困境选哪条？',
      candidates: [
        { headline: '人为谋略阻碍' },
        { headline: '内心自身阻碍', axisTag: '阻碍·内心自身' },
      ],
    });

    // 写点 1：注册即落盘（turn 中段——现有 persistSession 触发点全在 turn 边界，此处显式清写）。
    const meta = readMeta(projectPath, session.id);
    expect(meta.pendingQuestions).toHaveLength(1);
    expect(meta.pendingQuestions?.[0]?.questionId).toBe(state.questionId);

    // 事件面：question_pending 经 onRuntimeEvent 泵广播（载荷带 projectPath）。
    const pendingEvent = events.find((e) => e.type === 'question_pending');
    expect(pendingEvent).toBeDefined();
    expect((pendingEvent?.data as { projectPath?: string }).projectPath).toBe(projectPath);
    expect((pendingEvent?.data as { candidates?: unknown[] }).candidates).toHaveLength(2);

    const answer = runtime.resolveQuestion(session.id, state.questionId, {
      kind: 'write',
      text: '两难合并',
    });
    // 通道正常解挂路径：返回原样（无 fallback 标记——fallback 只标 meta 兜底路径）。
    expect(answer).toEqual({ kind: 'write', text: '两难合并' });

    // 写点 2：解除清写（meta 镜像无残留——重载不再重发已答提问）。
    const metaAfter = readMeta(projectPath, session.id);
    expect(metaAfter.pendingQuestions).toBeUndefined();
    const resolvedEvent = events.find((e) => e.type === 'question_resolved');
    expect((resolvedEvent?.data as { answered?: boolean }).answered).toBe(true);

    // 正常路径不合成答案消息（答案随工具 result 进历史——合成消息是 meta 兜底路径专属）。
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const messages = loadMessagesFromFile(projectPath, session.id);
    expect(messages.some((m) => m.role === 'user' && m.content.includes('作者对提问的回答'))).toBe(
      false,
    );
  });

  it('abortRun belt：pending 全清 + resolved 事件 answered:false + meta 清写', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) =>
        events.push({ type: event.type, data: (event as { data?: unknown }).data }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const q1 = runtime.registerPendingQuestion(session.id, { question: 'q1' });
    const q2 = runtime.registerPendingQuestion(session.id, { question: 'q2' });

    runtime.abortRun(session.id); // 无活跃 run → false 返回，但 belt 清挂照执行
    const meta = readMeta(projectPath, session.id);
    expect(meta.pendingQuestions).toBeUndefined();
    const resolvedEvents = events.filter((e) => e.type === 'question_resolved');
    expect(resolvedEvents).toHaveLength(2);
    expect(resolvedEvents.every((e) => (e.data as { answered?: boolean }).answered === false)).toBe(
      true,
    );
    void q1;
    void q2;
  });

  it('deleteSession 级联清理：pending 解挂 + meta 文件随会话删除（无泄漏）', async () => {
    const events: Array<{ type: string }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) => events.push({ type: event.type }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    runtime.registerPendingQuestion(session.id, { question: 'q' });
    expect(runtime.listPendingQuestions(session.id)).toHaveLength(1);

    runtime.deleteSession(session.id);
    expect(runtime.listPendingQuestions(session.id, projectPath)).toEqual([]);
    expect(events.filter((e) => e.type === 'question_resolved')).toHaveLength(1);
    expect(existsSync(metaPathFor(projectPath, session.id))).toBe(false);
  });

  it('重载重发（模拟重启）：缓存逐出 → getSession 读 meta → question_pending 重发（重显卡）', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) =>
        events.push({ type: event.type, data: (event as { data?: unknown }).data }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const state = runtime.registerPendingQuestion(session.id, {
      question: '终章前最后一问',
      candidates: [{ headline: 'A 方向' }, { headline: 'B 方向' }],
    });

    // 模拟重启：逐出进程内缓存（LRU/Map），meta 留盘。
    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);

    // 重开：cache miss → loadSession 恢复镜像 → 重发 question_pending。
    const restored = runtime.getSession(session.id, projectPath);
    expect(restored).toBeDefined();
    const reEmitted = events.filter((e) => e.type === 'question_pending');
    // 首发一次（注册时）+ 重发一次（重载）。
    expect(reEmitted).toHaveLength(2);
    expect((reEmitted[1].data as { questionId?: string }).questionId).toBe(state.questionId);
    expect((reEmitted[1].data as { question?: string }).question).toBe('终章前最后一问');

    // listPendingQuestions：通道空（重启后 promise 亡）→ 回落 meta 镜像。
    expect(runtime.listPendingQuestions(session.id)).toHaveLength(1);
  });

  it('重载后 resolveQuestion 走 meta 兜底（promise 已亡）：清写 + resolved 事件照发', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) =>
        events.push({ type: event.type, data: (event as { data?: unknown }).data }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const state = runtime.registerPendingQuestion(session.id, { question: 'q' });

    // 真重启模拟：新 runtime 实例（通道空——promise 不跨进程）+ 旧实例缓存逐出。
    const evictedEvents: Array<{ type: string }> = [];
    const runtime2 = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) => evictedEvents.push({ type: event.type }),
    });
    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);

    // 新实例 resolveQuestion：通道 resolve 抛 not found → meta 兜底清写。
    // CR-1（D15）：meta 兜底路径返回带 fallback:true 标记（shell/UI 据此不翻 running）。
    const answer = runtime2.resolveQuestion(
      session.id,
      state.questionId,
      { kind: 'aborted' },
      projectPath,
    );
    expect(answer).toEqual({ kind: 'aborted', fallback: true });
    const meta = readMeta(projectPath, session.id);
    expect(meta.pendingQuestions).toBeUndefined();
    const resolvedEvents = evictedEvents.filter((e) => e.type === 'question_resolved');
    expect(resolvedEvents).toHaveLength(1);
    // aborted 无答案可记——不合成答案消息（放弃语义，缺口保留）。
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    expect(
      loadMessagesFromFile(projectPath, session.id).some((m) =>
        m.content.includes('作者对提问的回答'),
      ),
    ).toBe(false);
    // 事件载荷经 runtime2 泵发——events（旧实例）零串扰。
    expect(events.filter((e) => e.type === 'question_resolved')).toHaveLength(0);
  });

  it('CR-1（D15 运行时半件）：meta 兜底 resolve(candidate/write) → 答案消息落会话历史（下次 run 消费）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const state = runtime.registerPendingQuestion(session.id, {
      question: '困境选哪条？',
      candidates: [{ headline: '人为谋略阻碍' }, { headline: '内心自身阻碍' }],
    });
    const state2 = runtime.registerPendingQuestion(session.id, {
      question: '开放问：主角叫什么？',
    });

    // 真重启模拟：新 runtime 实例 + 缓存逐出（通道 promise 亡，只剩 meta 镜像）。
    const runtime2 = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
    });
    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);

    // candidate 兜底：答案消息落历史 + fallback 标记。
    const answer = runtime2.resolveQuestion(
      session.id,
      state.questionId,
      { kind: 'candidate', index: 1, text: '内心自身阻碍' },
      projectPath,
    );
    expect(answer).toEqual({ kind: 'candidate', index: 1, text: '内心自身阻碍', fallback: true });

    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const messages = loadMessagesFromFile(projectPath, session.id);
    const answerMessage = messages.find(
      (m) => m.role === 'user' && m.content.includes('作者对提问的回答'),
    );
    expect(answerMessage).toBeDefined();
    expect(answerMessage?.content).toContain('困境选哪条？'); // question 摘要在场
    expect(answerMessage?.content).toContain('候选 1'); // 候选位次
    expect(answerMessage?.content).toContain('内心自身阻碍'); // 答案文本

    // write 兜底同形态（text 原样入消息）——两问都在重启前登记，走的全是 meta 兜底路径。
    const answer2 = runtime2.resolveQuestion(
      session.id,
      state2.questionId,
      { kind: 'write', text: '林昭' },
      projectPath,
    );
    expect(answer2).toEqual({ kind: 'write', text: '林昭', fallback: true });
    const messages2 = loadMessagesFromFile(projectPath, session.id);
    const writeMessage = messages2.filter(
      (m) => m.role === 'user' && m.content.includes('作者对提问的回答'),
    );
    expect(writeMessage).toHaveLength(2);
    expect(writeMessage[1]?.content).toContain('开放问：主角叫什么？');
    expect(writeMessage[1]?.content).toContain('林昭');
  });

  it('CR-09-25-…-8：孤儿清扫 × 作者提交竞态兜底——abortPendingQuestions 清扫后 resolve 落历史（不静默丢）', async () => {
    const events: Array<{ type: string; data?: unknown }> = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) =>
        events.push({ type: event.type, data: (event as { data?: unknown }).data }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const state = runtime.registerPendingQuestion(session.id, {
      question: '信息差从哪揭？',
      candidates: [{ headline: '开局' }, { headline: '三章后' }],
    });

    // 桥 turn 终局孤儿清扫（agyBridgeIpc turn finally 语义）：通道解挂 + meta 清写。
    runtime.abortPendingQuestions(session.id);
    expect(readMeta(projectPath, session.id).pendingQuestions).toBeUndefined();
    expect(runtime.listPendingQuestions(session.id)).toHaveLength(0);

    // 作者恰好同一瞬间提交（sweep 先 settle 的竞态形态）：通道/meta 双空 → 清扫快照兜底
    // → 答案落会话历史 + fallback 标记（不静默丢、也不误响亮抛）。
    const answer = runtime.resolveQuestion(
      session.id,
      state.questionId,
      { kind: 'write', text: '第二章末揭' },
      projectPath,
    );
    expect(answer).toEqual({ kind: 'write', text: '第二章末揭', fallback: true });
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const answerMessage = loadMessagesFromFile(projectPath, session.id).find(
      (m) => m.role === 'user' && m.content.includes('作者对提问的回答'),
    );
    expect(answerMessage?.content).toContain('信息差从哪揭？');
    expect(answerMessage?.content).toContain('第二章末揭');
    // resolved 事件序列：清扫自身 answered:false（卡收口）+ 兜底 landing answered:true。
    const resolvedEvents = events.filter((e) => e.type === 'question_resolved');
    expect(resolvedEvents.map((e) => (e.data as { answered?: boolean }).answered)).toEqual([
      false,
      true,
    ]);

    // 快照一次性：同 id 二次 resolve = 真 not found（消费即摘，不伪造可重答）。
    expect(() =>
      runtime.resolveQuestion(session.id, state.questionId, { kind: 'aborted' }),
    ).toThrow(/not found/);
    // 垃圾 id 照旧响亮抛（快照不收留 unknown——响应亮语义不回退）。
    expect(() => runtime.resolveQuestion(session.id, 'nope', { kind: 'aborted' })).toThrow(
      /not found/,
    );
  });

  it('CR-9：坏 candidates 形态 meta → loadSession 丢弃该条目（不直通 UI）', async () => {
    const { writeFileSync } = await import('node:fs');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const state = runtime.registerPendingQuestion(session.id, {
      question: '方向问',
      candidates: [{ headline: 'A' }, { headline: 'B' }],
    });

    // 模拟重启 + 手工写坏 meta（candidates 非数组——坏直通会崩提问卡渲染）。
    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);
    const metaPath = metaPathFor(projectPath, session.id);
    const raw = JSON.parse(readFileSync(metaPath, 'utf-8')) as { pendingQuestions?: unknown[] };
    expect(raw.pendingQuestions).toHaveLength(1);
    (raw.pendingQuestions as Array<Record<string, unknown>>)[0]!.candidates = 'not-an-array';
    writeFileSync(metaPath, JSON.stringify(raw), 'utf-8');

    // 重载：坏条目整体丢弃 → pendingQuestions undefined → 不重发事件。
    const events: Array<{ type: string }> = [];
    const runtime2 = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
      onRuntimeEvent: (_sessionId, event) => events.push({ type: event.type }),
    });
    const restored = runtime.getSession(session.id, projectPath);
    expect(restored?.pendingQuestions).toBeUndefined();
    // meta 路径对账须走通道空的实例（旧实例通道还挂着活 pending——listPendingQuestions 通道优先）。
    expect(runtime2.listPendingQuestions(session.id, projectPath)).toEqual([]);
    expect(events.filter((e) => e.type === 'question_pending')).toHaveLength(0);
    void state;
  });

  it('CR-9：candidates 元素缺 headline / 空数组 → 同样丢弃该条目；合法形态照常保留', async () => {
    const { writeFileSync } = await import('node:fs');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const bad = runtime.registerPendingQuestion(session.id, {
      question: '坏形态问',
      candidates: [{ headline: 'x' }],
    });
    const good = runtime.registerPendingQuestion(session.id, {
      question: '好形态问',
      candidates: [{ headline: 'A' }, { headline: 'B' }],
    });
    const open = runtime.registerPendingQuestion(session.id, {
      question: '开放问（无 candidates 字段——合法）',
    });

    const { evictSession } = await import('../src/agent/session');
    evictSession(session.id);
    const metaPath = metaPathFor(projectPath, session.id);
    const raw = JSON.parse(readFileSync(metaPath, 'utf-8')) as {
      pendingQuestions?: Array<Record<string, unknown>>;
    };
    const badEntry = raw.pendingQuestions?.find((q) => q.questionId === bad.questionId);
    const goodEntry = raw.pendingQuestions?.find((q) => q.questionId === good.questionId);
    const openEntry = raw.pendingQuestions?.find((q) => q.questionId === open.questionId);
    expect(badEntry && goodEntry && openEntry).toBeTruthy();
    badEntry!.candidates = [{ nope: true }]; // 元素缺 string headline
    goodEntry!.candidates = []; // 空数组（方向问候选不会是零条）
    writeFileSync(metaPath, JSON.stringify(raw), 'utf-8');

    const restored = runtime.getSession(session.id, projectPath);
    const ids = restored?.pendingQuestions?.map((q) => q.questionId) ?? [];
    expect(ids).not.toContain(bad.questionId);
    expect(ids).not.toContain(good.questionId);
    expect(ids).toContain(open.questionId); // 无 candidates 字段 = 开放问，合法保留
  });

  it('resolveQuestion 两处皆无 → 响亮抛错（mirror permission.resolvePending）', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => ({ content: 'ok', finishReason: 'stop' as const })),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    expect(() => runtime.resolveQuestion(session.id, 'nope', { kind: 'aborted' })).toThrow(
      /not found/,
    );
  });
});

// Existing session persistence/reload is a transport path, not a registration grant.
describe('ordinal transport pending reload', () => {
  it('preserves the metadata and question ref through disk reload and rebroadcast', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'ordinal-transport-reload-'));
    const events: import('../src/types').RuntimeEventPayload[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession } = await import('../src/agent/session');
    const { closeDb } = await import('../src/agent/persistence');
    const runtime = createWorkflowRuntime({ onRuntimeEvent: (_sid, event) => events.push(event) });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const ordinalDomainRef = {
      workId: 'work-transport',
      domainId: 'sequence',
      revision: '1',
      registrationSource: {
        work: { namespace: 'project' as const, workId: 'work-transport', registryId: '10001' },
        domain: 'project-document' as const,
        sourceId: 'project.yaml',
        clock: 'project-document-version' as const,
        revision: '7',
        contentHash: 'a'.repeat(64),
      },
    };
    const ordinalDomains = {
      status: 'available' as const,
      options: [{ label: 'Sequence', unit: 'step', ref: ordinalDomainRef }],
    };
    const readContextChoices = [
      {
        episodeId: 'chapter-1',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
          ordinalDomainRef,
          ordinalPoint: '9007199254740993',
        },
      },
    ];
    const ref = {
      projectPath,
      sessionId: session.id,
      questionId: 'read-context:reload',
      conversationId: '1',
      entryId: '2',
      sha256: 'c'.repeat(64),
    };
    const pending = runtime.questionChannel.register(session.id, {
      questionId: ref.questionId,
      question: 'Reload',
      candidates: [{ headline: 'Native option' }],
      projectPath,
      createdAt: 1,
      ordinalDomains,
      readContextChoices,
      readContextQuestion: ref,
    });
    try {
      const disk = JSON.parse(readFileSync(metaPathFor(projectPath, session.id), 'utf8'));
      expect(disk.pendingQuestions[0]).toMatchObject({
        ordinalDomains,
        readContextChoices,
        readContextQuestion: ref,
      });
      evictSession(session.id);
      const restoredRuntime = createWorkflowRuntime({
        onRuntimeEvent: (_sid, event) => events.push(event),
      });
      const restored = restoredRuntime.getSession(session.id, projectPath);
      expect(restored?.pendingQuestions?.[0]).toMatchObject({
        ordinalDomains,
        readContextChoices,
        readContextQuestion: ref,
      });
      expect(restoredRuntime.listPendingQuestions(session.id, projectPath)[0]).toMatchObject({
        ordinalDomains,
        readContextChoices,
        readContextQuestion: ref,
      });
      expect(restored?.pendingQuestions?.[0].readContextChoices?.[0].selection.ordinalPoint).toBe(
        '9007199254740993',
      );
      const rebroadcast = events.filter((event) => event.type === 'question_pending');
      expect(rebroadcast).toHaveLength(2);
      expect(rebroadcast[1].data).toMatchObject({
        ordinalDomains,
        readContextChoices,
        readContextQuestion: ref,
        candidates: [{ headline: 'Native option' }],
      });
    } finally {
      runtime.abortPendingQuestions(session.id);
      await pending;
      evictSession(session.id);
      closeDb(projectPath);
      rmBestEffort(projectPath);
    }
  });
});
