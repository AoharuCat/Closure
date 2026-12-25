import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
  type RuntimeIncidentCardPayload,
  type RuntimeIncidentInput,
} from '@closure/shared-contracts';
import { observeStorageFailure } from '../main/observability/events';
import {
  classifyProviderFailureCategory,
  clearRuntimeIncidentListenersForTests,
  emitRuntimeIncident,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import {
  createRuntimeIncidentCoordinator,
  type RuntimeIncidentPermissionMode,
  type RuntimeIncidentWakeLeaderRequest,
} from '../main/observability/runtimeIncidentCoordinator';
import {
  createRuntimeIncidentInbox,
  getRuntimeIncidentInbox,
} from '../main/observability/runtimeIncidentInbox';
import { notifyProviderUsageOutcome } from '../main/ipc/usageIpc';

const PROJECT_A = 'C:\\projects\\novel-alpha';
const SHOWCASE_PROJECT = 'C:\\projects\\00000';

beforeEach(() => {
  clearRuntimeIncidentListenersForTests();
  getRuntimeIncidentInbox().resetForTests();
});

afterEach(() => {
  clearRuntimeIncidentListenersForTests();
  getRuntimeIncidentInbox().resetForTests();
});

describe('RuntimeIncidentInbox & RuntimeIncidentCoordinator (A/B/C/D routing + safety)', () => {
  it('routes Tier A recoverable DeepInquiry with max 1 auto-resume, then hard-fuses to Tier B on second failure', async () => {
    let nowMs = 1_000_000;
    const inbox = createRuntimeIncidentInbox({ now: () => nowMs });
    const autoResume = vi.fn().mockResolvedValue({ ok: true, stillRunning: true });
    const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });
    const emitLocalCard = vi.fn();

    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      now: () => nowMs,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      emitLocalIncidentCard: emitLocalCard,
      autoResumeHandlers: { 'deep-inquiry': autoResume },
    });

    const baseInput: RuntimeIncidentInput = {
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'deep-inquiry',
      category: 'task_failed',
      title: '深度推演异常中断',
      summary: '上游节点超时',
      runId: 'inq-run-001',
      artifactProgress: '已封存 2/5 张卡片',
      recoverable: true,
    };

    const first = await coordinator.handleIncident(baseInput);
    expect(first.actionTaken).toBe('auto-resumed');
    expect(first.effectiveTier).toBe('A');
    expect(autoResume).toHaveBeenCalledTimes(1);
    expect(wakeLeader).toHaveBeenCalledTimes(1);
    expect((wakeLeader.mock.calls[0]![0] as RuntimeIncidentWakeLeaderRequest).reason).toBe(
      'auto-resume-started',
    );
    expect(emitLocalCard).not.toHaveBeenCalled();

    nowMs += 5_000;
    const second = await coordinator.handleIncident({
      ...baseInput,
      summary: '二次执行仍失败',
      autoResumeCount: 1,
    });
    expect(second.actionTaken).toBe('woke-leader');
    expect(second.effectiveTier).toBe('B');
    expect(second.record?.autoResumeState).toBe('exhausted');
    expect(second.record?.occurrences).toBe(2);
    expect(autoResume).toHaveBeenCalledTimes(1);
    expect(wakeLeader).toHaveBeenCalledTimes(2);
    expect((wakeLeader.mock.calls[1]![0] as RuntimeIncidentWakeLeaderRequest).reason).toBe(
      'incident-report',
    );
  });

  it('enforces Tier B never auto-retries image-studio (maxAttempts:1/stopAnlas) or persisted chapter-chain', async () => {
    const inbox = createRuntimeIncidentInbox();
    const imageAutoResume = vi.fn().mockResolvedValue({ ok: true });
    const chapterAutoResume = vi.fn().mockResolvedValue({ ok: true });
    const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });

    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      autoResumeHandlers: {
        'image-studio': imageAutoResume,
        'chapter-chain': chapterAutoResume,
      },
    });

    const imgRes = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'image-studio',
      category: 'unknown_billing',
      tier: 'A',
      title: '生图状态未知',
      summary: 'NovelAI 响应中断，可能已扣 Anlas',
      recoverable: true,
    });
    expect(imgRes.effectiveTier).toBe('B');
    expect(imgRes.actionTaken).toBe('woke-leader');
    expect(imageAutoResume).not.toHaveBeenCalled();
    expect(wakeLeader).toHaveBeenCalledTimes(1);

    const chRes = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'chapter-chain',
      category: 'task_failed',
      title: '写章链收尾失败',
      summary: '正文已落盘，派生索引刷新失败',
      recoverable: true,
      persistedOutput: true,
    });
    expect(chRes.effectiveTier).toBe('B');
    expect(chRes.actionTaken).toBe('woke-leader');
    expect(chapterAutoResume).not.toHaveBeenCalled();
  });

  it('keeps Tier C degraded incidents strictly inside Inbox without waking Leader or auto-resuming', async () => {
    let nowMs = 2_000_000;
    const inbox = createRuntimeIncidentInbox({ now: () => nowMs });
    const autoResume = vi.fn();
    const wakeLeader = vi.fn();
    const emitLocalCard = vi.fn();

    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      now: () => nowMs,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      emitLocalIncidentCard: emitLocalCard,
      autoResumeHandlers: { 'vector-index': autoResume },
    });

    const first = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      subsystem: 'vector-index',
      category: 'degraded',
      title: '向量索引已降级',
      summary: '本地 Embedding 服务超时，已切换关键词回退',
      errorCode: 'endpoint-failed',
    });
    nowMs += 3 * 60_000;
    const second = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      subsystem: 'vector-index',
      category: 'degraded',
      title: '向量索引已降级',
      summary: '本地 Embedding 服务超时，已切换关键词回退',
      errorCode: 'endpoint-failed',
    });

    expect(first.effectiveTier).toBe('C');
    expect(first.actionTaken).toBe('queued-for-session-state');
    expect(second.deduplicated).toBe(true);
    expect(second.record?.occurrences).toBe(2);
    expect(autoResume).not.toHaveBeenCalled();
    expect(wakeLeader).not.toHaveBeenCalled();
    expect(emitLocalCard).not.toHaveBeenCalled();

    const summary = inbox.getPendingSummaryForSession(PROJECT_A, 'sess-1');
    expect(summary.markdown).toContain('×2');
    expect(summary.markdown).toContain('vector-index');
  });

  it('forbids auto-resume and billing wake in 00000 showcase sandbox and readonly/discussion modes', async () => {
    const modes: Array<{
      label: string;
      sandbox: boolean;
      mode: RuntimeIncidentPermissionMode;
      projectPath: string;
    }> = [
      { label: '00000 sandbox', sandbox: true, mode: 'execution', projectPath: SHOWCASE_PROJECT },
      { label: 'readonly mode', sandbox: false, mode: 'readonly', projectPath: PROJECT_A },
      { label: 'discussion mode', sandbox: false, mode: 'discussion', projectPath: PROJECT_A },
    ];

    for (const tc of modes) {
      const inbox = createRuntimeIncidentInbox();
      const autoResume = vi.fn().mockResolvedValue({ ok: true });
      const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });
      const cards: RuntimeIncidentCardPayload[] = [];

      const coordinator = createRuntimeIncidentCoordinator({
        inbox,
        isShowcaseSandbox: () => tc.sandbox,
        resolveAllowAdult: () => false,
        resolveSessionPermissionMode: () => tc.mode,
        wakeLeader,
        emitLocalIncidentCard: (card) => cards.push(card),
        autoResumeHandlers: { 'deep-inquiry': autoResume },
      });

      const res = await coordinator.handleIncident({
        projectPath: tc.projectPath,
        sessionId: 'sess-guard',
        subsystem: 'deep-inquiry',
        category: 'task_failed',
        title: `受限环境异常 (${tc.label})`,
        summary: '瞬态失败',
        runId: `inq-${tc.label}`,
        recoverable: true,
      });

      expect(res.actionTaken).toBe('surfaced-local-card');
      expect(res.effectiveTier).toBe('D');
      expect(res.record?.autoResumeState).toBe('forbidden');
      expect(autoResume).not.toHaveBeenCalled();
      expect(wakeLeader).not.toHaveBeenCalled();
      expect(cards).toHaveLength(1);
    }
  });

  it('surfaces Tier D zero-model card directly on auth/quota/network/dialogue errors and downgrades failed wakes', async () => {
    const nowMs = 3_000_000;
    const inbox = createRuntimeIncidentInbox({ now: () => nowMs });
    const wakeLeader = vi.fn().mockRejectedValue(new Error('401 unauthorized invalid api key'));
    const cards: RuntimeIncidentCardPayload[] = [];

    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      now: () => nowMs,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      emitLocalIncidentCard: (card) => cards.push(card),
    });

    // Direct D-tier dialogue stream failure -> 0 wakeLeader calls
    const diag = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'dialogue',
      category: 'credits-exhausted',
      title: '主对话模型额度耗尽',
      summary: 'cli-acp-credits-exhausted',
      errorCode: 'cli-acp-credits-exhausted',
    });
    expect(diag.effectiveTier).toBe('D');
    expect(diag.actionTaken).toBe('surfaced-local-card');
    expect(wakeLeader).not.toHaveBeenCalled();
    expect(inbox.isProviderCircuitOpen(nowMs)).toBe(true);
    expect(cards[0]?.actions).toContain('open_model_settings');

    // Subsequent Tier B incident while circuit open -> skips wakeLeader and emits local card
    const duringCircuit = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'decon',
      category: 'task_failed',
      title: '拆书失败',
      summary: '模型超时',
    });
    expect(duringCircuit.actionTaken).toBe('surfaced-local-card');
    expect(wakeLeader).not.toHaveBeenCalled();

    // After circuit recovers, if wakeLeader itself throws -> auto-downgrade to Tier D local card
    inbox.recordProviderOutcome({ success: true, timestampMs: nowMs + 1_000 });
    expect(inbox.isProviderCircuitOpen(nowMs + 1_000)).toBe(false);
    const wakeFail = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'document-parse',
      category: 'task_failed',
      title: 'MinerU 文档解析失败',
      summary: 'PDF 第 12 页解析失败',
    });
    expect(wakeLeader).toHaveBeenCalledTimes(1);
    expect(wakeFail.actionTaken).toBe('surfaced-local-card');
    expect(wakeFail.effectiveTier).toBe('D');
    expect(cards).toHaveLength(3);
  });

  it('suppresses ACP internal overflow compaction handoff and user aborts across inbox and usageIpc', async () => {
    const inbox = createRuntimeIncidentInbox();
    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
    });

    const handoff = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      subsystem: 'provider',
      category: 'provider',
      title: 'ACP 交接',
      summary: 'cli-acp-native-compaction-required',
      errorMessage: 'cli-acp-native-compaction-required',
    });
    expect(handoff.suppressed).toBe(true);
    expect(handoff.actionTaken).toBe('suppressed');

    const aborted = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      subsystem: 'deep-inquiry',
      category: 'task_failed',
      title: '用户取消',
      summary: 'abort',
      errorCode: 'abort',
    });
    expect(aborted.suppressed).toBe(true);

    const emitted: RuntimeIncidentInput[] = [];
    const off = registerRuntimeIncidentListener((inc) => emitted.push(inc));
    try {
      notifyProviderUsageOutcome({
        ts: Date.now(),
        protocol: 'anthropic-compatible',
        keyId: 'k1',
        modelId: 'm1',
        stream: true,
        success: false,
        errorKind: 'other',
        errorMessage: 'cli-acp-input-transfer-unqualified',
        latencyMs: 50,
      });
      notifyProviderUsageOutcome({
        ts: Date.now(),
        protocol: 'anthropic-compatible',
        keyId: 'k1',
        modelId: 'm1',
        stream: true,
        success: false,
        errorKind: 'abort',
        errorMessage: 'AbortError',
        latencyMs: 12,
      });
      expect(emitted).toHaveLength(0);
      expect(getRuntimeIncidentInbox().isProviderCircuitOpen()).toBe(false);

      // Real auth failure MUST trip circuit and emit D-tier incident
      notifyProviderUsageOutcome({
        ts: Date.now(),
        protocol: 'openai-compatible',
        keyId: 'k2',
        modelId: 'gpt-x',
        stream: false,
        success: false,
        errorKind: 'auth',
        errorMessage: '401 invalid key sk-proj-SECRETVALUE1234567890',
        latencyMs: 80,
      });
      expect(emitted).toHaveLength(1);
      expect(emitted[0]?.category).toBe('auth');
      expect(emitted[0]?.tier).toBe('D');
      expect(getRuntimeIncidentInbox().isProviderCircuitOpen()).toBe(true);

      // observeStorageFailure side-taps into incidentSink
      observeStorageFailure({ projectPath: PROJECT_A, detail: 'EBUSY lock' });
      expect(emitted).toHaveLength(2);
      expect(emitted[1]?.subsystem).toBe('storage');
      expect(emitted[1]?.errorCode).toBe('storage_failed');
    } finally {
      off();
    }
  });

  it('enforces dual-track isolation (zero existence oracle), secret redaction, <= 1.5 KB summary, and reported dismissal', async () => {
    const inbox = createRuntimeIncidentInbox();
    const cards: RuntimeIncidentCardPayload[] = [];
    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      emitLocalIncidentCard: (c) => cards.push(c),
    });

    // Adult-restricted incident must be invisible on all_ages track
    const adultRes = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'dialogue',
      category: 'quota',
      title: '成人分支配额不足',
      summary: 'adult_only secret run failed',
      adultRestricted: true,
    });
    expect(adultRes.suppressed).toBe(true);
    expect(cards).toHaveLength(0);
    expect(inbox.listIncidents(PROJECT_A, { allowAdult: false })).toHaveLength(0);
    expect(inbox.listIncidents(PROJECT_A, { allowAdult: true })).toHaveLength(1);

    // Mixed-text adult block + secrets must be stripped/redacted
    const leakRes = await coordinator.handleIncident({
      projectPath: PROJECT_A,
      sessionId: 'sess-1',
      subsystem: 'provider',
      category: 'auth',
      title: '鉴权失败 Bearer superSecretToken123456',
      summary:
        '代理 http://alice:topSecretPass@proxy.local:8080 报错 sk-proj-AbCdEf12345678901234 csv1:YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4 <!-- ADULT_ONLY -->隐藏成人内容<!-- /ADULT_ONLY --> 正常结尾',
    });
    expect(leakRes.localCard).toBeDefined();
    const serialized = JSON.stringify(leakRes.localCard);
    expect(serialized).not.toContain('superSecretToken123456');
    expect(serialized).not.toContain('topSecretPass');
    expect(serialized).not.toContain('sk-proj-AbCdEf');
    expect(serialized).not.toContain('csv1:YWJjZGVm');
    expect(serialized).not.toContain('隐藏成人内容');
    expect(serialized).toContain('正常结尾');

    // Fill 10 long Chinese incidents -> summary must stay strictly <= 1500 bytes and clear on markIncidentsReported
    for (let i = 0; i < 10; i += 1) {
      inbox.recordIncident(
        {
          projectPath: PROJECT_A,
          sessionId: 'sess-1',
          subsystem: 'web-search',
          category: 'degraded',
          title: `联网搜索节点故障编号${i}`,
          summary: '这是一段很长的中文报错摘要用于测试字节预算上限截断逻辑'.repeat(8),
          dedupeKey: `web-search:degraded:${i}`,
        },
        'C',
      );
    }
    const snap = inbox.getPendingSummaryForSession(PROJECT_A, 'sess-1', { allowAdult: false });
    expect(snap.byteLength).toBeGreaterThan(0);
    expect(snap.byteLength).toBeLessThanOrEqual(RUNTIME_INCIDENT_SUMMARY_MAX_BYTES);
    expect(Buffer.byteLength(snap.markdown, 'utf8')).toBeLessThanOrEqual(
      RUNTIME_INCIDENT_SUMMARY_MAX_BYTES,
    );
    expect(snap.omittedCount).toBeGreaterThan(0);
    expect(snap.markdown).toContain('已省略');

    // Marking all pending incidents reported clears future <session_state> injection
    const allPendingIds = inbox
      .listIncidents(PROJECT_A, { allowAdult: false })
      .map((r) => r.incidentId);
    expect(inbox.markIncidentsReported(PROJECT_A, allPendingIds)).toBe(allPendingIds.length);
    const afterReport = inbox.getPendingSummaryForSession(PROJECT_A, 'sess-1', {
      allowAdult: false,
    });
    expect(afterReport.markdown).toBe('');
    expect(afterReport.incidentIds).toHaveLength(0);

    // clearProjectIncidents wipes project bucket cleanly
    inbox.clearProjectIncidents(PROJECT_A);
    expect(inbox.listIncidents(PROJECT_A, { allowAdult: true, includeClosed: true })).toHaveLength(
      0,
    );
  });

  it('wires emitRuntimeIncident -> Coordinator.start() end-to-end', async () => {
    const inbox = createRuntimeIncidentInbox();
    const cards: RuntimeIncidentCardPayload[] = [];
    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      emitLocalIncidentCard: (c) => cards.push(c),
    });
    const stop = coordinator.start();
    try {
      const ok = emitRuntimeIncident({
        projectPath: PROJECT_A,
        subsystem: 'sandbox',
        category: 'sandbox',
        title: '00000 示范书只读拦截',
        summary: '示范书不可写盘',
      });
      expect(ok).toBe(true);
      await new Promise((r) => setTimeout(r, 10));
      expect(cards).toHaveLength(1);
      expect(cards[0]?.category).toBe('sandbox');
    } finally {
      stop();
    }
  });

  it('classifies 401/429/ECONNREFUSED/ETIMEDOUT messages without errorKind and opens circuit to Tier D immediately', async () => {
    // Message-only classification (errorKind === undefined)
    expect(
      classifyProviderFailureCategory(undefined, 'HTTP 401 Unauthorized: invalid_api_key'),
    ).toBe('auth');
    expect(classifyProviderFailureCategory(undefined, '403 authentication failed')).toBe('auth');
    expect(
      classifyProviderFailureCategory(undefined, 'HTTP 429 Too Many Requests: rate limit'),
    ).toBe('quota');
    expect(
      classifyProviderFailureCategory(undefined, 'insufficient_quota billing hard limit'),
    ).toBe('quota');
    expect(classifyProviderFailureCategory(undefined, 'connect ECONNREFUSED 127.0.0.1:443')).toBe(
      'network',
    );
    expect(classifyProviderFailureCategory(undefined, 'fetch failed: socket hang up')).toBe(
      'network',
    );
    expect(classifyProviderFailureCategory(undefined, 'connect ETIMEDOUT after 30s')).toBe(
      'timeout',
    );

    // Higher-priority ACP fatal categories beat quota/auth; abort & compaction handoff stay null
    expect(classifyProviderFailureCategory(undefined, 'cli-acp-credits-exhausted HTTP 429')).toBe(
      'credits-exhausted',
    );
    expect(classifyProviderFailureCategory(undefined, 'cli-acp-account-disabled HTTP 403')).toBe(
      'account-disabled',
    );
    expect(classifyProviderFailureCategory(undefined, 'cli-acp-verification-required 403')).toBe(
      'verification-required',
    );
    expect(classifyProviderFailureCategory('abort', '401 Unauthorized')).toBeNull();
    expect(
      classifyProviderFailureCategory(undefined, 'cli-acp-native-compaction-required'),
    ).toBeNull();

    // End-to-end: message-only 401/429/ECONNREFUSED immediately trips circuit & routes to Tier D local card
    for (const [msg, expectedCategory] of [
      ['HTTP 401 Unauthorized', 'auth'],
      ['HTTP 429 rate_limit exceeded', 'quota'],
      ['connect ECONNREFUSED 10.0.0.1:443', 'network'],
    ] as const) {
      const inbox = createRuntimeIncidentInbox();
      const autoResume = vi.fn();
      const wakeLeader = vi.fn();
      const cards: RuntimeIncidentCardPayload[] = [];
      const coordinator = createRuntimeIncidentCoordinator({
        inbox,
        isShowcaseSandbox: () => false,
        resolveAllowAdult: () => false,
        resolveSessionPermissionMode: () => 'execution',
        wakeLeader,
        emitLocalIncidentCard: (c) => cards.push(c),
        autoResumeHandlers: { 'bg-agent': autoResume },
      });

      const cat = classifyProviderFailureCategory(undefined, msg)!;
      expect(cat).toBe(expectedCategory);
      const res = await coordinator.handleIncident({
        projectPath: PROJECT_A,
        sessionId: 'sess-msg-cat',
        subsystem: 'bg-agent',
        category: cat,
        title: '后台子代理失败',
        summary: msg,
        errorMessage: msg,
        taskId: `bg-${expectedCategory}`,
        recoverable: true,
      });
      expect(res.effectiveTier).toBe('D');
      expect(res.actionTaken).toBe('surfaced-local-card');
      expect(inbox.isProviderCircuitOpen()).toBe(true);
      expect(autoResume).not.toHaveBeenCalled();
      expect(wakeLeader).not.toHaveBeenCalled();
      expect(cards).toHaveLength(1);
      expect(cards[0]?.category).toBe(expectedCategory);
    }
  });

  it('resetAutoResumeCount clears both Coordinator attempts and Inbox record count so next failure regains 1 auto-resume', async () => {
    const inbox = createRuntimeIncidentInbox();
    const autoResume = vi.fn().mockResolvedValue({ ok: true, stillRunning: true });
    const wakeLeader = vi.fn().mockResolvedValue({ delivered: true });
    const coordinator = createRuntimeIncidentCoordinator({
      inbox,
      isShowcaseSandbox: () => false,
      resolveAllowAdult: () => false,
      resolveSessionPermissionMode: () => 'execution',
      wakeLeader,
      autoResumeHandlers: { 'deep-inquiry': autoResume },
    });

    const incident: RuntimeIncidentInput = {
      projectPath: PROJECT_A,
      sessionId: 'sess-reset',
      subsystem: 'deep-inquiry',
      category: 'task_failed',
      title: '推演中断',
      summary: '瞬态失败',
      runId: 'inq-reset-1',
      recoverable: true,
    };

    const first = await coordinator.handleIncident(incident);
    expect(first.actionTaken).toBe('auto-resumed');
    expect(autoResume).toHaveBeenCalledTimes(1);

    const second = await coordinator.handleIncident({ ...incident, autoResumeCount: 1 });
    expect(second.actionTaken).toBe('woke-leader');
    expect(second.record?.autoResumeState).toBe('exhausted');
    expect(autoResume).toHaveBeenCalledTimes(1);

    // Manual resume resets Coordinator + Inbox counts
    coordinator.resetAutoResumeCount(PROJECT_A, 'deep-inquiry', 'inq-reset-1');
    expect(inbox.listIncidents(PROJECT_A, { includeClosed: false })).toHaveLength(0);

    // Next failure regains fresh 1x auto-resume quota
    const third = await coordinator.handleIncident({ ...incident, autoResumeCount: 0 });
    expect(third.actionTaken).toBe('auto-resumed');
    expect(third.effectiveTier).toBe('A');
    expect(autoResume).toHaveBeenCalledTimes(2);
  });
});
