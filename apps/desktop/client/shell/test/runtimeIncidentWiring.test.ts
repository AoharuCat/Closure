import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { appendSessionStateNote, clearInjectedRuntimeIncidentIds } from '@closure/desktop-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rerankCandidates } from '../main/db/closureRerank';
import { DerivedIndexBus } from '../main/db/derivedIndexBus';
import {
  cleanupIncidentStateForDeletedSessions,
  installAgentIncidentBridge,
  type ControlInquiryRunFn,
  type InstalledAgentIncidentBridge,
} from '../main/ipc/agentIncidentBridge';
import { createWebSearchHandler } from '../main/ipc/toolHandlers/searchHandlers';
import { createWikiReadHandler } from '../main/ipc/toolHandlers/wikiHandlers';
import { EngineGate } from '@closure/shell-core/research/netGuard';
import { WIKI_SITE_PRESETS } from '@closure/media-research/research/wikiSites';
import {
  clearRuntimeIncidentListenersForTests,
  emitRuntimeIncident,
  registerRuntimeIncidentListener,
} from '@closure/shell-core/observability/incidentSink';
import { createRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';
import { TavernSandboxManager } from '@closure/creative-domains/runtime/tavernCompat/sandbox/sandboxManager';

const NORMAL_PROJECT = path.resolve('/tmp/closure-w2-incident-normal');
const SANDBOX_PROJECT = path.resolve('/tmp/showcase-sandbox/00000-demo');

vi.mock('@closure/shell-core/core/showcaseExecutionPolicy', () => ({
  isShowcaseSandboxTarget: (input: { projectPath?: string } | string) => {
    const p = typeof input === 'string' ? input : (input?.projectPath ?? '');
    return p.includes('00000') || p.includes('showcase-sandbox');
  },
  resolveProjectEffectiveRatingTrack: () => ({
    track: 'general',
    allowAdult: false,
  }),
  buildProjectChapterTrackMap: () => new Map(),
}));

describe('Wave 2: Shell <-> Agent RuntimeIncidentBridge & subsystem emitters', () => {
  let installed: InstalledAgentIncidentBridge | undefined;
  let streamEvents: Array<Record<string, unknown>>;
  let notifyLeaderEvent: ReturnType<typeof vi.fn>;
  let resumeBgTask: ReturnType<typeof vi.fn>;
  let controlInquiryRun: ReturnType<typeof vi.fn<ControlInquiryRunFn>>;
  let leaderBusy: boolean;
  let sessionMode: 'execution' | 'discussion' | 'readonly';
  const tempDirs: string[] = [];

  function makeMockRuntime(projectPath = NORMAL_PROJECT): WorkflowRuntime {
    const session = {
      id: 'sess-leader-1',
      projectPath,
      title: 'Leader',
      agentName: 'closure',
      status: 'idle',
      permissionMode: sessionMode,
      behaviorMode: sessionMode === 'discussion' ? 'discuss' : 'write',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    return {
      getSession: vi.fn((sid: string) => (sid === session.id ? session : undefined)),
      listSessions: vi.fn(() => ({ sessions: [session] })),
      notifyLeaderEvent,
      resumeBgTask,
    } as unknown as WorkflowRuntime;
  }

  beforeEach(() => {
    clearRuntimeIncidentListenersForTests();
    clearInjectedRuntimeIncidentIds();
    streamEvents = [];
    leaderBusy = false;
    sessionMode = 'execution';
    notifyLeaderEvent = vi.fn(async () => true);
    resumeBgTask = vi.fn(async () => ({ ok: true }));
    controlInquiryRun = vi.fn<ControlInquiryRunFn>(async () => ({ ok: true }));
  });

  afterEach(() => {
    installed?.dispose();
    installed = undefined;
    clearRuntimeIncidentListenersForTests();
    clearInjectedRuntimeIncidentIds();
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('queues Tier C silently into <session_state> without waking Leader, and clears after ack', async () => {
    const inbox = createRuntimeIncidentInbox();
    const runtime = makeMockRuntime();
    installed = installAgentIncidentBridge({
      getRuntime: () => runtime,
      isProjectLeaderRunActive: () => leaderBusy,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
      controlInquiryRun,
    });

    const res = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      subsystem: 'backup',
      category: 'degraded',
      tier: 'C',
      title: '定时自动备份失败',
      summary: 'git lock busy',
    });

    expect(res.actionTaken).toBe('queued-for-session-state');
    expect(notifyLeaderEvent).not.toHaveBeenCalled();
    expect(streamEvents).toHaveLength(0);

    const summary = inbox.getPendingSummaryForSession(NORMAL_PROJECT);
    expect(summary.incidentIds).toHaveLength(1);
    expect(summary.markdown).toContain('【运行时异常简报（Incident Inbox）】');
    expect(summary.markdown).toContain('定时自动备份失败');

    inbox.markIncidentsReported(NORMAL_PROJECT, summary.incidentIds);
    expect(inbox.getPendingSummaryForSession(NORMAL_PROJECT).incidentIds).toEqual([]);
    expect(typeof appendSessionStateNote).toBe('function');
  });

  it('wakes idle Leader for Tier B (never auto-retries image-studio) and queues when Leader is busy', async () => {
    const inbox = createRuntimeIncidentInbox();
    const runtime = makeMockRuntime();
    installed = installAgentIncidentBridge({
      getRuntime: () => runtime,
      isProjectLeaderRunActive: () => leaderBusy,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
      controlInquiryRun,
    });

    // Busy Leader -> queued for <session_state>, no wake
    leaderBusy = true;
    const busyRes = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      subsystem: 'decon',
      category: 'task_failed',
      runId: 'decon-1',
      title: '拆书流水线失败',
      summary: 'p2 parse error',
    });
    expect(busyRes.actionTaken).toBe('queued-for-session-state');
    expect(notifyLeaderEvent).not.toHaveBeenCalled();

    // Idle Leader -> wakes Leader via notifyLeaderEvent, marks reported
    leaderBusy = false;
    const idleRes = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      subsystem: 'image-studio',
      category: 'unknown_billing',
      runId: 'img-op-1',
      title: '生图远端结果未知（可能已扣费）',
      summary: 'socket hang up after dispatch',
    });
    expect(idleRes.actionTaken).toBe('woke-leader');
    expect(notifyLeaderEvent).toHaveBeenCalledTimes(1);
    expect(notifyLeaderEvent.mock.calls[0]?.[1]?.userContent).toContain('严禁自动重试');
    expect(controlInquiryRun).not.toHaveBeenCalled();
  });

  it('auto-resumes Deep Inquiry at most once (Tier A -> autoResume: true) then circuit-breaks', async () => {
    const inbox = createRuntimeIncidentInbox();
    const runtime = makeMockRuntime();
    installed = installAgentIncidentBridge({
      getRuntime: () => runtime,
      isProjectLeaderRunActive: () => false,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
      controlInquiryRun,
    });

    const first = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      subsystem: 'deep-inquiry',
      category: 'timeout',
      runId: 'run-di-1',
      title: '深度推演节点超时',
      summary: 'transient timeout',
      autoResumeCount: 0,
    });
    expect(first.actionTaken).toBe('auto-resumed');
    expect(controlInquiryRun).toHaveBeenCalledTimes(1);
    expect(controlInquiryRun).toHaveBeenCalledWith({
      projectPath: NORMAL_PROJECT,
      runId: 'run-di-1',
      action: 'resume',
      autoResume: true,
    });

    // Second failure on same run -> hard circuit break, NO second controlInquiryRun call
    const second = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      subsystem: 'deep-inquiry',
      category: 'timeout',
      runId: 'run-di-1',
      title: '深度推演节点再次超时',
      summary: 'second timeout',
      autoResumeCount: 1,
    });
    expect(second.actionTaken).toBe('woke-leader');
    expect(second.record?.autoResumeState).toBe('exhausted');
    expect(controlInquiryRun).toHaveBeenCalledTimes(1);
  });

  it('pushes locked W3 wire format { type: "runtime_incident_card", card } on Tier D and blocks 00000/readonly auto-resume', async () => {
    const inbox = createRuntimeIncidentInbox();
    const sandboxRuntime = makeMockRuntime(SANDBOX_PROJECT);
    installed = installAgentIncidentBridge({
      getRuntime: () => sandboxRuntime,
      isProjectLeaderRunActive: () => false,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
      controlInquiryRun,
    });

    // 00000 sandbox MUST forbid Tier A auto-resume & billing wake -> local card only
    const sandboxRes = await installed.coordinator.handleIncident({
      projectPath: SANDBOX_PROJECT,
      sessionId: 'sess-leader-1',
      subsystem: 'deep-inquiry',
      category: 'timeout',
      runId: 'run-sandbox-1',
      title: '沙盒推演超时',
      summary: 'secret api_key=sk-1234567890abcdef123456',
    });
    expect(sandboxRes.actionTaken).toBe('surfaced-local-card');
    expect(controlInquiryRun).not.toHaveBeenCalled();
    expect(notifyLeaderEvent).not.toHaveBeenCalled();
    expect(streamEvents).toHaveLength(1);
    expect(streamEvents[0]).toMatchObject({
      type: 'runtime_incident_card',
      sessionId: 'sess-leader-1',
      projectPath: SANDBOX_PROJECT,
      card: {
        subsystem: 'deep-inquiry',
        tier: 'D',
        autoResumeState: 'forbidden',
      },
    });
    expect(JSON.stringify(streamEvents[0])).not.toContain('sk-1234567890abcdef123456');

    // readonly/discussion mode on normal project MUST also forbid auto-resume & billing wake
    installed.dispose();
    streamEvents = [];
    sessionMode = 'discussion';
    const normalRuntime = makeMockRuntime(NORMAL_PROJECT);
    installed = installAgentIncidentBridge({
      getRuntime: () => normalRuntime,
      isProjectLeaderRunActive: () => false,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox: createRuntimeIncidentInbox(),
      useIsolatedCoordinator: true,
      controlInquiryRun,
    });
    const discussRes = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      sessionId: 'sess-leader-1',
      subsystem: 'bg-agent',
      category: 'task_failed',
      taskId: 'bg-1',
      title: '后台任务失败',
      summary: 'timeout',
    });
    expect(discussRes.actionTaken).toBe('surfaced-local-card');
    expect(resumeBgTask).not.toHaveBeenCalled();
    expect(notifyLeaderEvent).not.toHaveBeenCalled();
    expect(streamEvents[0]).toMatchObject({
      type: 'runtime_incident_card',
      card: { subsystem: 'bg-agent', tier: 'D', autoResumeState: 'forbidden' },
    });

    // Cleanup helper smoke check
    cleanupIncidentStateForDeletedSessions(['sess-leader-1']);
  });

  it('routes 401/429/ECONNREFUSED straight to Tier D and opens circuit (bg-agent never auto-resumes; network card includes open_network_settings)', async () => {
    const inbox = createRuntimeIncidentInbox();
    const runtime = makeMockRuntime(NORMAL_PROJECT);
    installed = installAgentIncidentBridge({
      getRuntime: () => runtime,
      isProjectLeaderRunActive: () => false,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
      controlInquiryRun: vi.fn<ControlInquiryRunFn>(async () => ({
        ok: false,
        error: 'HTTP 401 unauthorized invalid api key',
      })),
    });

    // 1. bg-agent 401/429/ECONNREFUSED -> direct Tier D card + circuit open, NEVER calls resumeBgTask
    const agentHooks = installed.agentHooks;
    expect(agentHooks.onBgTaskFailed).toBeTypeOf('function');

    agentHooks?.onBgTaskFailed?.({
      projectPath: NORMAL_PROJECT,
      parentSessionId: 'sess-leader-1',
      taskId: 'bg-net-1',
      role: 'researcher',
      error: 'fetch failed: connect ECONNREFUSED 127.0.0.1:443',
      notify: 'toast',
      autoResumeCount: 0,
    });
    await vi.waitFor(() => {
      expect(streamEvents.length).toBeGreaterThanOrEqual(1);
    });
    expect(resumeBgTask).not.toHaveBeenCalled();
    expect(notifyLeaderEvent).not.toHaveBeenCalled();
    expect(inbox.isProviderCircuitOpen()).toBe(true);
    expect(streamEvents[0]).toMatchObject({
      type: 'runtime_incident_card',
      card: {
        subsystem: 'bg-agent',
        tier: 'D',
        category: 'network',
        actions: expect.arrayContaining(['open_network_settings']),
      },
    });

    // 2. onDialogueStreamError with local admission denial -> neither opens circuit nor pushes card;
    //    real 429 rate limit -> opens circuit WITHOUT pushing duplicate dialogue Tier D card.
    inbox.resetProviderCircuit();
    streamEvents = [];
    agentHooks?.onDialogueStreamError?.({
      projectPath: NORMAL_PROJECT,
      sessionId: 'sess-leader-1',
      errorMessage: 'model-admission-denied:tool-refresh-offered-definition-mismatch',
    });
    expect(inbox.isProviderCircuitOpen()).toBe(false);
    expect(streamEvents).toHaveLength(0);

    agentHooks?.onDialogueStreamError?.({
      projectPath: NORMAL_PROJECT,
      sessionId: 'sess-leader-1',
      errorMessage: 'HTTP 429 rate limit exceeded',
    });
    expect(inbox.isProviderCircuitOpen()).toBe(true);
    expect(streamEvents).toHaveLength(0);

    // 3. wakeLeader throwing 401 -> opens circuit + degrades to Tier D card
    inbox.resetProviderCircuit();
    streamEvents = [];
    notifyLeaderEvent.mockRejectedValueOnce(new Error('401 unauthorized invalid_api_key'));
    const wakeFailRes = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      sessionId: 'sess-leader-1',
      subsystem: 'decon',
      category: 'task_failed',
      runId: 'decon-wake-fail',
      title: '拆书失败',
      summary: 'p1 failed',
    });
    expect(wakeFailRes.actionTaken).toBe('surfaced-local-card');
    expect(inbox.isProviderCircuitOpen()).toBe(true);
    expect(streamEvents[0]).toMatchObject({
      type: 'runtime_incident_card',
      card: { subsystem: 'decon', tier: 'D' },
    });

    // 4. deep-inquiry auto-resume failing with 401 -> surfaces Tier D directly (no wakeLeader)
    inbox.resetProviderCircuit();
    streamEvents = [];
    notifyLeaderEvent.mockClear();
    const diRes = await installed.coordinator.handleIncident({
      projectPath: NORMAL_PROJECT,
      sessionId: 'sess-leader-1',
      subsystem: 'deep-inquiry',
      category: 'timeout',
      runId: 'run-di-auth-fail',
      title: '深度推演超时',
      summary: 'timeout',
    });
    expect(diRes.actionTaken).toBe('surfaced-local-card');
    expect(notifyLeaderEvent).not.toHaveBeenCalled();
    expect(streamEvents[0]).toMatchObject({
      type: 'runtime_incident_card',
      card: { subsystem: 'deep-inquiry', tier: 'D' },
    });
  });

  it('verifies thin Shell subsystem emitters (DerivedIndexBus, closureRerank, sandboxManager, searchHandlers, wikiHandlers)', async () => {
    const captured: Array<{ subsystem: string; category: string; tier?: string }> = [];
    const unsub = registerRuntimeIncidentListener((input) => {
      captured.push({ subsystem: input.subsystem, category: input.category, tier: input.tier });
    });

    try {
      // 1. closureRerank model-resolution-failed -> reranker Tier C
      await rerankCandidates(
        '测试查询',
        [
          { id: '1', bodyText: '第一段正文', score: 0.9 },
          { id: '2', bodyText: '第二段正文', score: 0.8 },
        ],
        2,
        {
          resolveModel: () => {
            throw new Error('rerank-model-missing');
          },
        },
      );

      // 2. TavernSandboxManager.tripLaneCircuit -> tavern-sandbox Tier C
      const mgr = new TavernSandboxManager();
      const fakeProjects = (mgr as unknown as { projects: Map<string, unknown> }).projects;
      fakeProjects.set('proj-1', {
        projectId: 'proj-1',
        laneOrder: ['shared'],
        lanes: new Map([
          [
            'shared',
            {
              laneId: 'shared',
              health: 'healthy',
              failureCount: 0,
              isIsolatedLane: false,
              loadedScriptHashes: new Map([['script-a', 'hash']]),
              pendingRpcs: new Map(),
              activeUpstreamCancels: new Map(),
              activeDispatches: new Map(),
              view: { webContents: { isDestroyed: () => false } },
            },
          ],
        ]),
      });
      expect(mgr.tripLaneCircuit('proj-1', 'shared', 'script-loop-timeout')).toBe(true);

      // 3. webSearchHandler all engines failed -> web-search Tier C
      const searchHandler = createWebSearchHandler({
        loadConfig: () =>
          ({
            engineOrder: ['baidu'],
            disabledFreeEngines: [],
            enabledApiEngines: [],
          }) as never,
        probe: async () => false,
        fetcher: async () => ({ ok: false, status: 503, error: 'network unreachable' }) as never,
        innerFetch: async () => {
          throw new Error('network unreachable');
        },
      });
      await searchHandler({
        params: { query: 'closure test query' },
        abort: new AbortController().signal,
      } as never);

      // 4. wikiReadHandler all sources failed -> web-search Tier C
      const wikiHandler = createWikiReadHandler({
        sites: [WIKI_SITE_PRESETS[0]!],
        gate: new EngineGate(0),
        fetchJson: async () => ({ ok: false, status: 503, error: 'service unavailable' }) as never,
        guard: async () => undefined,
      });
      await wikiHandler({
        params: { title: '测试词条' },
        abort: new AbortController().signal,
      } as never);

      // 5. DerivedIndexBus entering graph degraded -> vector-index Tier C
      const projDir = mkdtempSync(path.join(tmpdir(), 'closure-w2-bus-'));
      tempDirs.push(projDir);
      const bus = new DerivedIndexBus({
        maxGraphRebuildFailures: 1,
        graphRetryBaseDelayMs: 1,
        rebuildGraph: async () => {
          throw new Error('graph-rebuild-crash');
        },
        openDb: () => ({ open: true }) as never,
      });
      const fakeState = {
        projectKey: projDir,
        projectDir: projDir,
        cancelled: false,
        generation: 1,
        pending: null,
        timer: null,
        running: null,
        graphRunning: null,
        graphRetryTimer: null,
        graphConsecutiveFailures: 0,
        graphDegraded: false,
        activeAbort: null,
        graphAbort: null,
        dirtyUnitsSinceGraph: 1,
        latestGenerationId: 1,
        latestProjectId: 'p1',
        latestTotalUnits: 1,
        latestDb: { open: true },
        tornRetryCounts: new Map(),
        snapshot: null,
        publishedEvents: 0,
        coalescedEvents: 0,
        executedBatches: 0,
        dedupedTargetTriggers: 0,
        idleWaiters: [],
        graphIdleWaiters: [],
      };
      (
        bus as unknown as { scheduleAsyncGraphRebuild: (...args: unknown[]) => void }
      ).scheduleAsyncGraphRebuild(fakeState, { open: true }, 1, 'p1', 1);
      await vi.waitFor(() => {
        expect(fakeState.graphDegraded).toBe(true);
      });
      await bus.dispose();

      // Verify all 5 emitted clean Tier C incidents
      expect(captured).toEqual(
        expect.arrayContaining([
          { subsystem: 'reranker', category: 'degraded', tier: 'C' },
          { subsystem: 'tavern-sandbox', category: 'degraded', tier: 'C' },
          { subsystem: 'web-search', category: 'degraded', tier: 'C' },
          { subsystem: 'vector-index', category: 'degraded', tier: 'C' },
        ]),
      );
      expect(captured.filter((c) => c.subsystem === 'web-search').length).toBeGreaterThanOrEqual(2);
    } finally {
      unsub();
    }

    // Smoke test direct emit when listener removed returns false
    expect(
      emitRuntimeIncident({
        subsystem: 'backup',
        category: 'degraded',
        title: 'noop',
        summary: 'noop',
      }),
    ).toBe(false);
  });
});
