/** Cold history must restore the exact chain's requested route, never rename it from current Settings or a child run. */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { create, type StoreApi } from 'zustand';
import type { ModelConfig, ProjectFieldPatch } from '@closure/shared-contracts';

vi.hoisted(() => {
  (window as any).closureDesktop = { agent: {}, chapter: {} };
});

import type { AgentMessage } from '../src/shared/api/agent';
import {
  createAgentSessionSlice,
  type AgentSessionSlice,
} from '../src/shared/store/agentSessionSlice';
import {
  createChapterReviewSlice,
  type ChapterReviewSlice,
} from '../src/shared/store/chapterReviewSlice';
import { __clearAgentEventTracks } from '../src/shared/store/agentEvents';
import {
  __clearChainStreamState,
  hydrateChainModelHistory,
  hydrateChainModelProjection,
  type ChainModelSelectedData,
} from '../src/shared/store/chainStreamBuffer';
import { modelChipView } from '../src/features/writing/chainTimelineView';
import { translate } from '../src/shared/i18n/useI18n';

const projectPath = 'C:/fixture/project-a';
const config: ModelConfig = {
  keys: [
    {
      id: 'claude',
      name: 'Claude CLI',
      protocol: 'claude-code-cli',
      models: [{ id: 'haiku', alias: 'Haiku', enabled: true }],
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      protocol: 'codex-cli',
      models: [{ id: 'sol', alias: 'Sol', enabled: true }],
    },
  ],
  taskModels: { 'writer-draft': { keyId: 'codex', modelId: 'sol' } },
} as ModelConfig;
const haiku: ChainModelSelectedData = {
  runId: 'run-1',
  nodeId: 'draft-writer-agent',
  role: 'writer-draft',
  phase: 'writing',
  modelRef: { keyId: 'claude', modelId: 'haiku' },
  source: 'native-frozen-selection',
};
function message(
  selections: unknown[] = [haiku],
  extra: Record<string, unknown> = {},
): AgentMessage {
  return {
    id: 'committed-tool',
    nativeEntryId: 'exact-native-tool',
    role: 'tool',
    content: '',
    createdAt: 100,
    toolResults: [
      {
        toolName: 'write_chapter',
        output: 'status: completed',
        metadata: {
          summary: { runId: 'run-1', status: 'completed' },
          chainRunId: 'run-1',
          chainModelSelections: selections,
          ...extra,
        },
      },
    ],
  };
}
type TestState = AgentSessionSlice &
  ChapterReviewSlice & {
    currentProject: { path?: string } | null;
    activeChapterId: string | null;
    resolvedLocale: string;
    modelConfig: ModelConfig;
    clearSessionPending: (sessionId: string) => void;
    clearPendingPatchFor: (sessionId: string) => void;
    setPendingPatch: (sessionId: string, patch: ProjectFieldPatch | null) => void;
    restoreNativeAuthorProposals: ReturnType<typeof vi.fn>;
  };
let store: StoreApi<TestState>;
let fetchedMessages: AgentMessage[];
beforeEach(() => {
  __clearAgentEventTracks();
  __clearChainStreamState();
  fetchedMessages = [message()];
  const bridge = (window as any).closureDesktop;
  bridge.agent.getAgentSession = vi.fn(async (id: string) => ({
    id,
    projectPath,
    status: 'idle',
    sessionRole: 'primary',
    messages: fetchedMessages,
  }));
  store = create<TestState>()((...args) => ({
    currentProject: { path: projectPath },
    activeChapterId: null,
    resolvedLocale: 'en-US',
    modelConfig: config,
    clearSessionPending: vi.fn(),
    clearPendingPatchFor: vi.fn(),
    setPendingPatch: vi.fn(),
    restoreNativeAuthorProposals: vi.fn(async () => true),
    ...createAgentSessionSlice(...args),
    ...createChapterReviewSlice(...args),
  }));
});
afterEach(__clearChainStreamState);

describe('normal session selection consumes committed chain metadata', () => {
  it('restores a historical chain on cold automatic selection with current roles pointing at Sol', async () => {
    const originalMessages = JSON.stringify(fetchedMessages);
    await store.getState().switchAgentSession('historical', { autoResume: true });
    const run = store.getState().chainRunBySession.historical;
    expect(run.status).toBe('completed');
    expect(run.updatedAt).toBe(100);
    expect(modelChipView(run)).toEqual({ name: 'Haiku', fallbackFrom: null, reason: null });
    expect(store.getState().chainRunAnchorByProject[projectPath.toLowerCase()]).toBe('historical');
    expect(window.closureDesktop.agent.getAgentSession).toHaveBeenCalledExactlyOnceWith(
      'historical',
      projectPath,
    );
    expect(JSON.stringify(fetchedMessages)).toBe(originalMessages);
    expect(store.getState().agentMessages[0]?.nativeEntryId).toBe('exact-native-tool');
    expect(store.getState().restoreNativeAuthorProposals).not.toHaveBeenCalled();
    expect(store.getState().pausedReviewBySession).toEqual({});
    expect(store.getState().setPendingPatch).not.toHaveBeenCalled();
  });

  it('restores a scoped fallback and keeps the exact label across subsequent history switches', async () => {
    const sol = { ...haiku, modelRef: { keyId: 'codex', modelId: 'sol' } };
    fetchedMessages = [
      message([haiku, sol], {
        chainModelFallbacks: [
          {
            runId: 'run-1',
            nodeId: haiku.nodeId,
            role: haiku.role,
            phase: haiku.phase,
            from: haiku.modelRef,
            to: sol.modelRef,
            reason: 'quota: limit',
            attempt: 1,
          },
          {
            runId: 'run-1',
            nodeId: haiku.nodeId,
            role: 'writer-selfcheck',
            phase: 'verification',
            from: sol.modelRef,
            to: haiku.modelRef,
            reason: 'unrelated reviewer',
            attempt: 1,
          },
        ],
      }),
    ];
    await store.getState().switchAgentSession('historical');
    const chip = { name: 'Sol', fallbackFrom: 'Haiku', reason: 'quota: limit' };
    expect(modelChipView(store.getState().chainRunBySession.historical)).toEqual(chip);
    store.setState({ modelConfig: { keys: [] } as any });
    await store.getState().switchAgentSession('historical');
    expect(modelChipView(store.getState().chainRunBySession.historical)).toEqual(chip);
  });

  it('uses the latest committed run and does not reuse an older writer selection after an early failure', async () => {
    fetchedMessages = [
      message(),
      {
        ...message([], { chainRunId: 'run-2', summary: { runId: 'run-2', status: 'error' } }),
        id: 'later-tool',
        createdAt: 200,
      },
    ];
    await store.getState().switchAgentSession('historical');
    expect(store.getState().chainRunBySession.historical.runId).toBe('run-2');
    expect(modelChipView(store.getState().chainRunBySession.historical)?.name).toBeNull();
  });

  it.each([
    'legacy',
    'different-run',
    'unknown-source',
    'selfcheck',
    'other-tool',
    'child-message',
    'bad-shape',
  ])('does not invent writer identity from %s history', async (reason) => {
    const m = message();
    const metadata = m.toolResults![0].metadata as any;
    if (reason === 'legacy') {
      delete metadata.chainRunId;
      delete metadata.chainModelSelections;
    }
    if (reason === 'different-run')
      metadata.chainModelSelections = [{ ...haiku, runId: 'other-run' }];
    if (reason === 'unknown-source')
      metadata.chainModelSelections = [{ ...haiku, source: 'current-settings' }];
    if (reason === 'selfcheck')
      metadata.chainModelSelections = [
        { ...haiku, role: 'writer-selfcheck', phase: 'verification' },
      ];
    if (reason === 'other-tool') m.toolResults![0].toolName = 'research';
    if (reason === 'child-message')
      m.childSource = {
        parentSessionId: 'historical',
        childSessionId: 'child',
        role: 'writer',
        depth: 1,
      };
    if (reason === 'bad-shape')
      metadata.chainModelSelections = [{ ...haiku, modelRef: null }, null];
    fetchedMessages = [m];
    await store.getState().switchAgentSession('historical');
    expect(modelChipView(store.getState().chainRunBySession.historical)?.name ?? null).toBeNull();
  });

  it('does not consume a child-session history as the project writing header', async () => {
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'child',
      status: 'idle',
      sessionRole: 'child',
      messages: fetchedMessages,
    });
    await store.getState().switchAgentSession('child');
    expect(store.getState().chainRunBySession.child).toBeUndefined();
  });

  it('drops a stale history read after the user changes projects', async () => {
    let resolve!: (value: unknown) => void;
    (window.closureDesktop.agent.getAgentSession as any).mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = store.getState().switchAgentSession('historical');
    store.setState({ currentProject: { path: 'C:/fixture/project-b' } });
    resolve({ id: 'historical', status: 'idle', messages: fetchedMessages });
    await pending;
    expect(store.getState().chainRunBySession.historical).toBeUndefined();
    expect(store.getState().chainRunAnchorByProject).toEqual({});
  });

  it('does not roll back a newer active run from an old committed tool result', () => {
    hydrateChainModelHistory(store, 'historical', fetchedMessages, config);
    const old = store.getState().chainRunBySession.historical;
    const active = {
      ...old,
      runId: 'run-2',
      status: 'running' as const,
      modelSelections: [],
      updatedAt: 200,
    };
    store.setState({ chainRunBySession: { historical: active } });
    expect(hydrateChainModelHistory(store, 'historical', fetchedMessages, config)).toBe(false);
    expect(store.getState().chainRunBySession.historical).toBe(active);
  });

  it('fills a missing same-run identity from committed facts without advancing the terminal clock', () => {
    hydrateChainModelHistory(store, 'historical', fetchedMessages, config);
    const prior = store.getState().chainRunBySession.historical;
    store.setState({
      chainRunBySession: { historical: { ...prior, modelSelections: [], updatedAt: 200 } },
    });
    expect(hydrateChainModelHistory(store, 'historical', fetchedMessages, config)).toBe(true);
    const restored = store.getState().chainRunBySession.historical;
    expect(modelChipView(restored)?.name).toBe('Haiku');
    expect(restored.updatedAt).toBe(200);
    expect(restored.status).toBe('completed');
  });

  it('keeps newer live selected/fallback facts when an earlier same-run checkpoint is reread', () => {
    const old = message([haiku], {
      chainModelFallbacks: [
        {
          runId: haiku.runId,
          nodeId: haiku.nodeId,
          role: haiku.role,
          phase: haiku.phase,
          from: { keyId: 'codex', modelId: 'sol' },
          to: haiku.modelRef,
          reason: 'old reason',
          attempt: 1,
        },
      ],
    });
    hydrateChainModelHistory(store, 'historical', [old], config);
    const run = store.getState().chainRunBySession.historical;
    const current = {
      ...run,
      updatedAt: 200,
      modelSelections: run.modelSelections!.map((selection) => ({
        ...selection,
        fallback: {
          from: { keyId: 'codex', modelId: 'sol' },
          name: 'Sol',
          reason: 'latest native reason',
        },
      })),
    };
    store.setState({ chainRunBySession: { historical: current } });
    hydrateChainModelHistory(store, 'historical', [old], { keys: [] } as any);
    expect(modelChipView(store.getState().chainRunBySession.historical)).toEqual({
      name: 'Haiku',
      fallbackFrom: 'Sol',
      reason: 'latest native reason',
    });
  });

  it('cold reads the later resumed run after the original paused tool result remains immutable', async () => {
    const initial = message([haiku], { summary: { runId: 'run-1', status: 'paused' } });
    const original = JSON.stringify(initial);
    const resumed = { ...haiku, runId: 'run-2', modelRef: { keyId: 'codex', modelId: 'sol' } };
    (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
      id: 'historical',
      projectPath,
      status: 'idle',
      messages: [initial],
      chainModelHistory: [
        {
          projectPath,
          sessionId: 'historical',
          runId: 'run-2',
          status: 'completed',
          updatedAt: 200,
          modelSelections: [resumed],
          modelFallbacks: [
            {
              runId: 'run-2',
              nodeId: haiku.nodeId,
              role: haiku.role,
              phase: haiku.phase,
              from: haiku.modelRef,
              to: resumed.modelRef,
              reason: 'network: recovered',
              attempt: 1,
            },
          ],
        },
      ],
    });
    await store.getState().switchAgentSession('historical', { autoResume: true });
    const run = store.getState().chainRunBySession.historical;
    expect(run.runId).toBe('run-2');
    expect(run.updatedAt).toBe(200);
    expect(modelChipView(run)).toEqual({
      name: 'Sol',
      fallbackFrom: 'Haiku',
      reason: 'network: recovered',
    });
    expect(JSON.stringify(initial)).toBe(original);
  });

  it.each(['completed', 'aborted', 'error'] as const)(
    'does not resurrect a tied %s native outcome when the original paused tool is read later',
    (status) => {
      const terminal = {
        projectPath,
        sessionId: 'historical',
        runId: haiku.runId,
        status,
        updatedAt: 100,
        modelSelections: [haiku],
        modelFallbacks: [
          {
            runId: haiku.runId,
            nodeId: haiku.nodeId,
            role: haiku.role,
            phase: haiku.phase,
            from: { keyId: 'codex', modelId: 'sol' },
            to: haiku.modelRef,
            reason: 'recorded terminal fallback',
            attempt: 1,
          },
        ],
      };
      const paused = message([{ ...haiku, modelRef: { keyId: 'codex', modelId: 'sol' } }], {
        summary: { runId: haiku.runId, status: 'paused' },
        chainModelFallbacks: [
          {
            runId: haiku.runId,
            nodeId: haiku.nodeId,
            role: haiku.role,
            phase: haiku.phase,
            from: haiku.modelRef,
            to: { keyId: 'codex', modelId: 'sol' },
            reason: 'obsolete paused fallback',
            attempt: 1,
          },
        ],
      });
      const raw = structuredClone({ terminal, paused });
      expect(
        hydrateChainModelProjection(store, 'historical', projectPath, [terminal], config),
      ).toBe(true);
      expect(hydrateChainModelHistory(store, 'historical', [paused], config)).toBe(true);
      const run = store.getState().chainRunBySession.historical;
      expect(run.status).toBe(status);
      expect(run.updatedAt).toBe(100);
      expect(run.streaming).toBe(false);
      expect(modelChipView(run)).toEqual({
        name: 'Haiku',
        fallbackFrom: 'Sol',
        reason: 'recorded terminal fallback',
      });
      expect({ terminal, paused }).toEqual(raw);
    },
  );

  it.each(['completed', 'aborted', 'error'] as const)(
    'promotes a tied pause to %s while preserving the existing model and fallback facts',
    (status) => {
      const paused = message([haiku], {
        summary: { runId: haiku.runId, status: 'paused' },
        chainModelFallbacks: [
          {
            runId: haiku.runId,
            nodeId: haiku.nodeId,
            role: haiku.role,
            phase: haiku.phase,
            from: { keyId: 'codex', modelId: 'sol' },
            to: haiku.modelRef,
            reason: 'existing native fallback',
            attempt: 1,
          },
        ],
      });
      expect(hydrateChainModelHistory(store, 'historical', [paused], config)).toBe(true);
      const recordedSelections = store.getState().chainRunBySession.historical.modelSelections;
      const terminal = {
        projectPath,
        sessionId: 'historical',
        runId: haiku.runId,
        status,
        updatedAt: 100,
        modelSelections: [{ ...haiku, modelRef: { keyId: 'codex', modelId: 'sol' } }],
        modelFallbacks: [
          {
            runId: haiku.runId,
            nodeId: haiku.nodeId,
            role: haiku.role,
            phase: haiku.phase,
            from: haiku.modelRef,
            to: { keyId: 'codex', modelId: 'sol' },
            reason: 'conflicting tied fallback',
            attempt: 1,
          },
        ],
      };
      expect(
        hydrateChainModelProjection(store, 'historical', projectPath, [terminal], config),
      ).toBe(true);
      const run = store.getState().chainRunBySession.historical;
      expect(run.status).toBe(status);
      expect(run.updatedAt).toBe(100);
      expect(run.streaming).toBe(false);
      expect(run.modelSelections).toBe(recordedSelections);
      expect(modelChipView(run)).toEqual({
        name: 'Haiku',
        fallbackFrom: 'Sol',
        reason: 'existing native fallback',
      });
    },
  );

  it.each(['completed', 'aborted', 'error'] as const)(
    'keeps a newer pause when an older same-run %s history row arrives',
    (status) => {
      const paused = message([haiku], { summary: { runId: haiku.runId, status: 'paused' } });
      expect(hydrateChainModelHistory(store, 'historical', [paused], config)).toBe(true);
      const terminal = {
        projectPath,
        sessionId: 'historical',
        runId: haiku.runId,
        status,
        updatedAt: 99,
        modelSelections: [{ ...haiku, modelRef: { keyId: 'codex', modelId: 'sol' } }],
        modelFallbacks: [],
      };
      expect(
        hydrateChainModelProjection(store, 'historical', projectPath, [terminal], config),
      ).toBe(true);
      const run = store.getState().chainRunBySession.historical;
      expect(run.status).toBe('paused');
      expect(run.updatedAt).toBe(100);
      expect(modelChipView(run)?.name).toBe('Haiku');
    },
  );

  it.each(['run-1', 'different-run'] as const)(
    'protects the active running record against a tied terminal read from %s',
    (runId) => {
      hydrateChainModelHistory(store, 'historical', fetchedMessages, config);
      const active = {
        ...store.getState().chainRunBySession.historical,
        status: 'running' as const,
        streaming: true,
        streamText: 'current native generation',
        updatedAt: 100,
      };
      store.setState({ chainRunBySession: { historical: active } });
      const terminal = {
        projectPath,
        sessionId: 'historical',
        runId,
        status: 'completed',
        updatedAt: 100,
        modelSelections: [{ ...haiku, runId, modelRef: { keyId: 'codex', modelId: 'sol' } }],
        modelFallbacks: [],
      };
      expect(
        hydrateChainModelProjection(store, 'historical', projectPath, [terminal], config),
      ).toBe(false);
      expect(store.getState().chainRunBySession.historical).toBe(active);
    },
  );

  it.each([
    ['completed', 'aborted'],
    ['completed', 'error'],
    ['aborted', 'completed'],
    ['aborted', 'error'],
    ['error', 'completed'],
    ['error', 'aborted'],
  ] as const)(
    'keeps the first recorded %s outcome when tied %s history supplies no ordering witness',
    (first, later) => {
      const row = {
        projectPath,
        sessionId: 'historical',
        runId: haiku.runId,
        status: first,
        updatedAt: 100,
        modelSelections: [haiku],
        modelFallbacks: [],
      };
      expect(hydrateChainModelProjection(store, 'historical', projectPath, [row], config)).toBe(
        true,
      );
      expect(
        hydrateChainModelProjection(
          store,
          'historical',
          projectPath,
          [
            {
              ...row,
              status: later,
              modelSelections: [{ ...haiku, modelRef: { keyId: 'codex', modelId: 'sol' } }],
            },
          ],
          config,
        ),
      ).toBe(true);
      const run = store.getState().chainRunBySession.historical;
      expect(run.status).toBe(first);
      expect(run.updatedAt).toBe(100);
      expect(modelChipView(run)?.name).toBe('Haiku');
    },
  );

  it.each(['completed', 'aborted', 'error'] as const)(
    'does not replace a newer different-run pause with a tied %s outcome',
    (status) => {
      hydrateChainModelHistory(
        store,
        'historical',
        [message([haiku], { summary: { runId: haiku.runId, status: 'paused' } })],
        config,
      );
      const current = store.getState().chainRunBySession.historical;
      const terminal = {
        projectPath,
        sessionId: 'historical',
        runId: 'unrelated-run',
        status,
        updatedAt: 100,
        modelSelections: [{ ...haiku, runId: 'unrelated-run' }],
        modelFallbacks: [],
      };
      expect(
        hydrateChainModelProjection(store, 'historical', projectPath, [terminal], config),
      ).toBe(false);
      expect(store.getState().chainRunBySession.historical).toBe(current);
    },
  );

  it.each(['project', 'session', 'run', 'missing-time', 'running'] as const)(
    'rejects a %s-invalid cold resume projection',
    async (reason) => {
      const row: any = {
        projectPath,
        sessionId: 'historical',
        runId: 'run-2',
        status: 'completed',
        updatedAt: 200,
        modelSelections: [
          { ...haiku, runId: 'run-2', modelRef: { keyId: 'codex', modelId: 'sol' } },
        ],
        modelFallbacks: [],
      };
      if (reason === 'project') row.projectPath = 'C:/fixture/project-b';
      if (reason === 'session') row.sessionId = 'parent-of-fork';
      if (reason === 'run') row.modelSelections[0].runId = 'wrong-run';
      if (reason === 'missing-time') delete row.updatedAt;
      if (reason === 'running') row.status = 'running';
      (window.closureDesktop.agent.getAgentSession as any).mockResolvedValue({
        id: 'historical',
        projectPath,
        status: 'idle',
        messages: fetchedMessages,
        chainModelHistory: [row],
      });
      await store.getState().switchAgentSession('historical');
      expect(modelChipView(store.getState().chainRunBySession.historical)?.name).toBe('Haiku');
      expect(store.getState().chainRunBySession.historical.updatedAt).toBe(100);
    },
  );

  it('consumes the actual resume IPC summary even when live boundary/selection frames were lost', async () => {
    hydrateChainModelHistory(store, 'historical', fetchedMessages, config);
    const prior = store.getState().chainRunBySession.historical;
    store.setState({
      agentSessionId: 'historical',
      chainRunBySession: {
        historical: {
          ...prior,
          status: 'running',
          runId: 'run-2',
          modelSelections: [],
          updatedAt: 101,
        },
      },
    });
    store.getState().setPausedReview('historical', {
      type: 'chapter_review',
      stage: 'draft',
      resumeOptions: ['continue', 'redo', 'abort'],
    });
    (window.closureDesktop as any).chapter.resumeChapterChain = vi.fn(async () => ({
      status: 'completed',
      runId: 'run-2',
      errors: [],
      modelSelections: [{ ...haiku, runId: 'run-2', modelRef: { keyId: 'codex', modelId: 'sol' } }],
      modelFallbacks: [],
    }));
    await store.getState().reviewContinue('historical');
    const run = store.getState().chainRunBySession.historical;
    expect(run.status).toBe('completed');
    expect(run.updatedAt).toBeGreaterThan(101);
    expect(modelChipView(run)?.name).toBe('Sol');
    expect(
      (window.closureDesktop as any).chapter.resumeChapterChain,
    ).toHaveBeenCalledExactlyOnceWith({ projectPath, sessionId: 'historical', action: 'continue' });
  });

  it('translates known and unknown model labels in both supported locales', () => {
    for (const locale of ['en-US', 'zh-CN'])
      for (const key of ['writing.run.modelUnknown', 'writing.run.requestedModel']) {
        expect(translate(locale, key)).not.toBe(key);
      }
  });
});
