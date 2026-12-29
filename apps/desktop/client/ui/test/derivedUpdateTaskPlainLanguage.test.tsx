import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  SourceUpdateCatalogRow,
  SourceUpdateDesktopApi,
  SourceUpdateReadView,
} from '@closure/shared-contracts';
import { SourceUpdatesWorkspace } from '../src/features/source-updates/SourceUpdatesWorkspace';
import {
  buildMergedStageDetails,
  formatCompactRequestId,
  formatSourceUpdateStageDetail,
  isRequestIdCompacted,
} from '../src/features/source-updates/sourceUpdateDisplay';
import { useAppStore } from '../src/shared/store/appStore';
import { useSourceUpdatesStore } from '../src/shared/store/sourceUpdatesStore';
import {
  enhancedRuntimeRefKey,
  enhancedRuntimeScopeKey,
  useEnhancedGenerationRuntimeStore,
} from '../src/shared/store/enhancedGenerationRuntimeStore';
import { translate } from '../src/shared/i18n/useI18n';

const LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'de-DE',
  'fr-FR',
  'es-ES',
  'pt-BR',
  'ru-RU',
] as const;

const DETAIL_CODE_KEYS = [
  'sourceDrift',
  'axisOutcomesIncomplete',
  'noPublishedGeneration',
  'stalePublishedGeneration',
  'materialBytesChanged',
  'materialStale',
  'materialUnavailable',
  'temperatureUnsupported',
  'runtimeBusy',
  'providerUnavailable',
  'capabilityUnsupported',
  'runtimeError',
  'hostPortUnavailable',
  'checkpointMismatch',
  'stageCheckFailed',
  'timeout',
  'aborted',
  'genericCode',
] as const;

const SHA_64 = '5bfff84d5775b435907a10842b6fd45f1a66d55cc5284578bf5087f7c327bf40';
const RAW_OPERATION_ID = `source-update:${SHA_64}:original`;
const RAW_RECEIPT_UUID = '34c4760c-9d09-4a15-8da2-f14451b2d5f';
const project = { projectId: '00001', path: '/work', name: 'Novel', type: 'novel' as const };
const work = { namespace: 'project' as const, registryId: '00001', workId: 'work-a' };
const hash = 'a'.repeat(64);

const chapter = {
  id: 'chapter-1',
  title: '第一章',
  sortOrder: 0,
  status: 'draft' as const,
  sections: [{ id: 'section-1', sortOrder: 0, contentFile: 'chapters/chapter-1.md' }],
};

const catalogRow: SourceUpdateCatalogRow = {
  chapterId: 'chapter-1',
  episodeId: 'episode-1',
  episodeIndex: 0,
  source: {
    work,
    domain: 'chapter-file',
    sourceId: 'chapter-1',
    clock: 'chapter-file-sha',
    revision: hash,
  },
  sourceState: { status: 'current' },
  world: { status: 'current' },
  summary: { status: 'current' },
  index: { status: 'partial' },
};

const api = {
  inspectSourceUpdates: vi.fn(),
  prepareNativeSourceUpdate: vi.fn(),
  readNativeSourceUpdate: vi.fn(),
  findNativeSourceUpdates: vi.fn(),
  startNativeSourceUpdate: vi.fn(),
  cancelNativeSourceUpdate: vi.fn(),
  reconcileNativeSourceUpdate: vi.fn(),
} satisfies SourceUpdateDesktopApi;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.resetAllMocks();
  api.inspectSourceUpdates.mockResolvedValue({
    projectPath: project.path,
    work,
    checkedAtMs: 1,
    items: [catalogRow],
  });
  api.findNativeSourceUpdates.mockResolvedValue({ items: [] });
  useAppStore.setState({ currentProject: project, resolvedLocale: 'zh-CN' });
  useAppStore.setState({ novelChapters: [chapter], openFiles: [] });
  useSourceUpdatesStore.setState({
    sourceUpdatesStages: ['index'],
    sourceUpdatesRows: { 'chapter-1': catalogRow },
    sourceUpdatesWork: work,
    sourceUpdatesPending: null,
    sourceUpdatesResume: null,
    sourceUpdatesError: null,
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: { system: { ...api } },
  });
});

afterEach(() => {
  cleanup();
  useAppStore.setState({ currentProject: null });
  useEnhancedGenerationRuntimeStore.setState({ snapshots: {}, entries: {} });
  Reflect.deleteProperty(window, 'closureDesktop');
  vi.unstubAllGlobals();
});

describe('derived update task plain-language formatting', () => {
  it('compacts long SHA source-update IDs and UUIDs while preserving short readable tokens', () => {
    expect(formatCompactRequestId(RAW_OPERATION_ID)).toBe('#5bfff84d');
    expect(formatCompactRequestId(`source-update:${SHA_64}`)).toBe('#5bfff84d');
    expect(isRequestIdCompacted(RAW_OPERATION_ID)).toBe(true);
    expect(formatCompactRequestId(RAW_RECEIPT_UUID)).toBe('#34c4760c');
    expect(isRequestIdCompacted(RAW_RECEIPT_UUID)).toBe(true);
    expect(formatCompactRequestId('b'.repeat(40))).toBe('#bbbbbbbb');
    expect(formatCompactRequestId('original')).toBe('original');
    expect(isRequestIdCompacted('original')).toBe(false);
    expect(formatCompactRequestId('other-history')).toBe('other-history');
  });

  it('maps structured backend codes to plain localized copy and keeps prose untouched', () => {
    const t = (key: string, params?: Record<string, string | number>) =>
      translate('zh-CN', key, params);

    const cases: Array<[string, string]> = [
      ['native-source-update-source-drift', 'sourceDrift'],
      ['native-source-update-chapter-drift', 'sourceDrift'],
      ['native-source-update-source-qualification-changed', 'sourceDrift'],
      ['native-source-project-document-drift', 'sourceDrift'],
      ['native-chapter-source-project-drift', 'sourceDrift'],
      ['native-chapter-source-style-drift', 'sourceDrift'],
      ['native-setting-source-drift', 'sourceDrift'],
      ['native-profile-source-drift', 'sourceDrift'],
      ['native-chapter-source-world-drift', 'sourceDrift'],
      ['native-chapter-source-prior-chapter-drift', 'sourceDrift'],
      ['native-chapter-source-prior-file-identity-drift', 'sourceDrift'],
      ['source-annotation-source-changed', 'sourceDrift'],
      ['source-annotation-registration-source-changed', 'sourceDrift'],
      ['axis-outcomes-incomplete', 'axisOutcomesIncomplete'],
      [
        'latest attempt 2 is failed and no published generation exists for episode ep-1',
        'noPublishedGeneration',
      ],
      [
        'latest attempt 6 is failed; current derived fact remains published generation 3 (auditable but stale, membership unchanged)',
        'stalePublishedGeneration',
      ],
      ['native-enhanced-chapter:material-bytes-changed', 'materialBytesChanged'],
      ['material-bytes-changed', 'materialBytesChanged'],
      ['native-enhanced-material-bytes-changed', 'materialBytesChanged'],
      ['material-stale', 'materialStale'],
      ['source-changed', 'materialStale'],
      ['cli-native-temperature-unsupported', 'temperatureUnsupported'],
      ['cli-native-conversation-busy', 'runtimeBusy'],
      ['cli-native-provider-unavailable', 'providerUnavailable'],
      ['cli-native-thinking-unsupported', 'capabilityUnsupported'],
      ['cli-native-original-alias-invalid', 'runtimeError'],
      ['core-port-unregistered:pi', 'hostPortUnavailable'],
      ['native-enhanced-chapter:checkpoint-mismatch', 'checkpointMismatch'],
      ['native-enhanced-chapter:unknown-check', 'stageCheckFailed'],
      ['timeout', 'timeout'],
      ['aborted', 'aborted'],
      ['custom-backend:unexpected-slug', 'genericCode'],
    ];

    for (const [raw, key] of cases) {
      const formatted = formatSourceUpdateStageDetail(raw, t);
      expect(formatted.summary).toBe(translate('zh-CN', `sourceUpdates.detailCodes.${key}`));
      expect(formatted.technicalCode).toBe(raw);
    }

    for (const nonDrift of [
      'work-drift',
      'native-source-update-work-drift',
      'config-changed',
      'native-source-update-reconcile-config-changed',
      'native-source-update-model-config-changed',
      'native-source-update-history-work-mismatch',
    ]) {
      expect(formatSourceUpdateStageDetail(nonDrift, t).summary).not.toBe(
        translate('zh-CN', 'sourceUpdates.detailCodes.sourceDrift'),
      );
    }

    const prose = formatSourceUpdateStageDetail('FTS rebuilt; embedding was not admitted', t);
    expect(prose.summary).toBe('FTS rebuilt; embedding was not admitted');
    expect(prose.technicalCode).toBeUndefined();

    const merged = buildMergedStageDetails(
      ['native-enhanced-chapter:material-bytes-changed', 'material-bytes-changed'],
      t,
    );
    expect(merged.summaries).toHaveLength(1);
    expect(merged.technicalCodes).toHaveLength(2);
  });

  it('provides all new plain-language keys across all 10 locales', () => {
    for (const locale of LOCALES) {
      for (const suffix of [
        'actionIdentity',
        'receiptIdentity',
        'technicalDetails',
        'rawReference',
        'workbenchDraftFallbackNotice',
        'capsuleAriaWithRecentFailures',
        ...DETAIL_CODE_KEYS.map((k) => `detailCodes.${k}`),
      ]) {
        const key = `sourceUpdates.${suffix}`;
        expect(translate(locale, key, { id: '#abc', base: 'tasks', count: 1 })).not.toBe(key);
      }
    }
  });

  const makeView = (
    state: SourceUpdateReadView['state'],
    opts: {
      actionId?: string;
      stage?: 'world' | 'index';
      axisUsage?: SourceUpdateReadView['axisUsage'];
      lastResult?: SourceUpdateReadView['lastResult'];
    } = {},
  ): SourceUpdateReadView => {
    const actionId = opts.actionId ?? RAW_OPERATION_ID;
    const stage = opts.stage ?? 'world';
    return {
      operation: {
        projectPath: project.path,
        sessionId: actionId,
        originalRequestId: actionId === RAW_OPERATION_ID ? actionId : `${actionId}#1`,
      },
      conversationId: '1',
      submissionId: '1',
      inputEntryId: '1',
      packetHash: hash,
      state,
      facts: [],
      ...(opts.axisUsage ? { axisUsage: opts.axisUsage } : {}),
      ...(opts.lastResult ? { lastResult: opts.lastResult } : {}),
      packet: {
        version: 1,
        purpose: 'source-update',
        actionId,
        projectPath: project.path,
        work,
        selections: [
          {
            chapterId: 'chapter-1',
            episodeId: 'episode-1',
            episodeIndex: 0,
            rawChapterSha256: hash,
            draftSha256: hash,
            sourceRefs: [catalogRow.source!],
          },
        ],
        stages: [stage],
        recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
        steps: [],
        models: [],
        budget: null,
        sourceBasisSha256: hash,
        capturedAtMs: 1,
        unavailableStages: [],
      },
    };
  };

  it('hides raw SHA, UUID, and error slugs from primary drawer UI while keeping actions and optional technical details', async () => {
    const blockedView = makeView('blocked', {
      stage: 'index',
      lastResult: {
        actionId: RAW_RECEIPT_UUID,
        entryId: '7',
        kind: 'initial',
        state: 'blocked',
        stages: [
          {
            chapterId: 'chapter-1',
            stage: 'index',
            outcome: 'failed',
            detail: 'native-enhanced-chapter:material-bytes-changed',
          },
        ],
      },
    });

    useSourceUpdatesStore.setState({ sourceUpdatesView: blockedView });
    useSourceUpdatesStore.getState().showSourceUpdates('batch', 'chapter-1');
    render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));

    // Primary drawer copy shows compact references instead of raw 90-char SHA / UUID.
    expect(screen.getByText('任务编号：#5bfff84d')).toBeInTheDocument();
    expect(screen.getByText('回执所属请求：#34c4760c')).toBeInTheDocument();
    expect(screen.queryByText(new RegExp(RAW_OPERATION_ID))).not.toBeInTheDocument();
    expect(screen.queryByText(new RegExp(RAW_RECEIPT_UUID))).not.toBeInTheDocument();

    // Key action buttons remain intact.
    expect(screen.getAllByRole('button', { name: '刷新' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '核实结果' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '续接未完成的环节' })).toBeInTheDocument();

    // Expanding stage details shows plain Chinese guidance, NOT the bare raw code.
    const receipt = within(screen.getByRole('region', { name: '上次环节回执' }));
    fireEvent.click(receipt.getByRole('button', { name: '查看环节说明' }));
    expect(
      receipt.getByText('更新期间项目源文件发生了变化，请点击「续接未完成的环节」重新同步。'),
    ).toBeInTheDocument();
    expect(
      receipt.queryByText('native-enhanced-chapter:material-bytes-changed'),
    ).not.toBeInTheDocument();

    // Expanding technical details reveals the raw code on demand.
    const stageItem = within(receipt.getByRole('listitem'));
    fireEvent.click(stageItem.getByRole('button', { name: '技术详情' }));
    expect(
      stageItem.getByText('native-enhanced-chapter:material-bytes-changed'),
    ).toBeInTheDocument();
  });

  it('clears sourceUpdatesPending and maps backend source drift codes to sourceChanged so actions unlock', async () => {
    const saveProject = vi.fn(async () => ({ ok: true }));
    const originalSaveProject = useAppStore.getState().saveProject;
    useAppStore.setState({ saveProject, chaptersMetaPending: false });
    const mockPrepared = () => {
      api.prepareNativeSourceUpdate.mockImplementationOnce(async (input) =>
        makeView('prepared', { actionId: input.actionId, stage: 'index' }),
      );
    };
    const driftCodes = [
      'native-source-update-source-drift',
      'native-source-update-chapter-drift',
      'native-source-update-source-qualification-changed',
      'native-source-project-document-drift',
      'native-chapter-source-project-drift',
      'native-chapter-source-style-drift',
      'native-setting-source-drift',
      'native-profile-source-drift',
      'native-chapter-source-world-drift',
      'native-chapter-source-prior-chapter-drift',
      'native-chapter-source-prior-file-identity-drift',
      'source-annotation-source-changed',
      'source-annotation-registration-source-changed',
    ];
    try {
      for (const driftCode of driftCodes) {
        useSourceUpdatesStore.setState({ sourceUpdatesPending: null, sourceUpdatesError: null });
        mockPrepared();
        api.startNativeSourceUpdate.mockRejectedValueOnce(new Error(driftCode));
        await useSourceUpdatesStore.getState().beginSourceUpdate(['chapter-1']);
        expect(useSourceUpdatesStore.getState().sourceUpdatesPending).toBeNull();
        expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBe('sourceChanged');
        expect(useSourceUpdatesStore.getState().sourceUpdatesBusy).toBe(false);
      }
      expect(api.prepareNativeSourceUpdate).toHaveBeenCalledTimes(driftCodes.length);
      expect(api.startNativeSourceUpdate).toHaveBeenCalledTimes(driftCodes.length);
      await waitFor(() =>
        expect(api.inspectSourceUpdates).toHaveBeenCalledWith({
          projectPath: project.path,
          chapterIds: ['chapter-1'],
        }),
      );
      // Confirm non-source-drift errors are NOT treated as source drift (pending kept).
      for (const errMsg of [
        'work-drift',
        'native-source-update-work-drift',
        'config-changed',
        'native-source-update-reconcile-config-changed',
        'native-source-update-model-config-changed',
        'native-source-update-history-work-mismatch',
      ]) {
        useSourceUpdatesStore.setState({ sourceUpdatesPending: null, sourceUpdatesError: null });
        mockPrepared();
        api.startNativeSourceUpdate.mockRejectedValueOnce(new Error(errMsg));
        await useSourceUpdatesStore.getState().beginSourceUpdate(['chapter-1']);
        expect(useSourceUpdatesStore.getState().sourceUpdatesPending).not.toBeNull();
        expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBe('unknown');
      }
      // Confirm reconcile failure does NOT clobber error banner by triggering refresh(false).
      useSourceUpdatesStore.setState({ sourceUpdatesPending: null, sourceUpdatesError: null });
      const callsBeforeReconcile = api.inspectSourceUpdates.mock.calls.length;
      api.reconcileNativeSourceUpdate.mockRejectedValueOnce(new Error('reconcile-failed'));
      await useSourceUpdatesStore.getState().reconcileSourceUpdate();
      expect(useSourceUpdatesStore.getState().sourceUpdatesError).toBe('unknown');
      expect(api.inspectSourceUpdates.mock.calls.length).toBe(callsBeforeReconcile);
    } finally {
      useAppStore.setState({ saveProject: originalSaveProject });
    }
  });

  it('BUG-P2-17: shows running badge while an enhanced goal is active and hides verify controls on settled stopped tasks', () => {
    const baseView = makeView('recovery');
    const goalRef = { operation: baseView.operation, goalKey: 'world:chapter-1' };
    const refKey = enhancedRuntimeRefKey(goalRef);
    const scopeKey = enhancedRuntimeScopeKey({ kind: 'operation', operation: baseView.operation });
    useEnhancedGenerationRuntimeStore.setState({
      snapshots: { [scopeKey]: { status: 'available', refs: [refKey] } },
      entries: {
        [refKey]: {
          busy: null,
          goal: {
            ref: goalRef,
            family: 'world-extraction',
            stage: 'running',
            running: true,
            canContinue: false,
            updatedAtMs: 1,
          } as unknown as ReturnType<
            typeof useEnhancedGenerationRuntimeStore.getState
          >['entries'][string]['goal'],
        },
      },
    });
    useSourceUpdatesStore.setState({
      sourceUpdatesView: baseView,
      sourceUpdatesPending: null,
      sourceUpdatesResume: null,
    });
    useSourceUpdatesStore.getState().showSourceUpdates('batch', 'chapter-1');
    const { rerender } = render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));

    // Active enhanced goal upgrades top badge from "结果待核实" to "更新中".
    expect(screen.getByText('更新中')).toBeInTheDocument();
    expect(screen.queryByText('结果待核实')).not.toBeInTheDocument();

    // Terminal stopped task with no pending/resume/running goal hides "核实结果" and actualStatus hint.
    useEnhancedGenerationRuntimeStore.setState({ snapshots: {}, entries: {} });
    useSourceUpdatesStore.setState({ sourceUpdatesView: { ...baseView, state: 'stopped' } });
    rerender(<SourceUpdatesWorkspace />);
    expect(screen.getByText('已停止后续更新')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '核实结果' })).not.toBeInTheDocument();
    expect(
      screen.queryByText('仅展示宿主已记录的状态。停止后，正在进行的结果仍需核对。'),
    ).not.toBeInTheDocument();

    // Stopped task WITH unresolved pending keeps "核实结果" accessible.
    useSourceUpdatesStore.setState({
      sourceUpdatesPending: {
        actionId: RAW_OPERATION_ID,
        packetHash: hash,
        projectPath: project.path,
        chapterIds: ['chapter-1'],
        stages: ['world'],
      },
    });
    rerender(<SourceUpdatesWorkspace />);
    expect(screen.getAllByRole('button', { name: '核实结果' }).length).toBeGreaterThan(0);
  });

  it('P2-4: suppresses scary recovery banners and diagnostic gaps while actively running, preserving Fail-Closed recovery once idle', () => {
    const recoveryView = makeView('recovery', {
      axisUsage: {
        operation: {
          projectPath: project.path,
          sessionId: RAW_OPERATION_ID,
          originalRequestId: RAW_OPERATION_ID,
        },
        chapterId: 'chapter-1',
        coverage: 'incomplete',
        sourceQualifications: [],
        rows: [
          {
            stepId: 'step-world',
            axis: 'events',
            qualification: 'unverified',
            accounting: 'unknown',
            gaps: ['operation-not-completed'],
          },
        ],
        gaps: ['operation-not-completed'],
        unattributedCallKeys: [],
      } as unknown as NonNullable<SourceUpdateReadView['axisUsage']>,
    });
    const pendingInput = {
      input: {
        projectPath: project.path,
        actionId: RAW_OPERATION_ID,
        chapterIds: ['chapter-1'],
        stages: ['world'] as const,
      },
      operation: recoveryView.operation,
      packetHash: hash,
    };

    // Actively running (busy: true): calm running state, no scary recovery banner/gaps/verify button.
    useSourceUpdatesStore.setState({
      sourceUpdatesView: recoveryView,
      sourceUpdatesPending: pendingInput as unknown as ReturnType<
        typeof useSourceUpdatesStore.getState
      >['sourceUpdatesPending'],
      sourceUpdatesResume: null,
      sourceUpdatesBusy: true,
      sourceUpdatesError: null,
    });
    useSourceUpdatesStore.getState().showSourceUpdates('batch', 'chapter-1');
    const { rerender } = render(<SourceUpdatesWorkspace />);
    fireEvent.click(screen.getByRole('tab', { name: '更新任务' }));

    expect(screen.getByText('更新中')).toBeInTheDocument();
    expect(screen.queryByText('结果待核实')).not.toBeInTheDocument();
    expect(screen.queryByText(/诊断缺口/)).not.toBeInTheDocument();
    expect(screen.queryByText(/本次请求尚未完全核实/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '核实结果' })).not.toBeInTheDocument();
    expect(screen.queryByText(/执行结果待核实/)).not.toBeInTheDocument();

    // Idle with pending (busy: false, no running goal): full Fail-Closed recovery UI returns.
    useSourceUpdatesStore.setState({ sourceUpdatesBusy: false, sourceUpdatesError: null });
    rerender(<SourceUpdatesWorkspace />);

    expect(screen.getByText('结果待核实')).toBeInTheDocument();
    expect(screen.getByText(/原操作尚未完成/)).toBeInTheDocument();
    expect(screen.getByText(/本次请求尚未完全核实/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '核实结果' }).length).toBeGreaterThan(0);
    expect(screen.getByText(/执行结果待核实/)).toBeInTheDocument();

    // reconcileInProgress also counts as actively running.
    useSourceUpdatesStore.setState({
      sourceUpdatesBusy: false,
      sourceUpdatesError: 'reconcileInProgress',
    });
    rerender(<SourceUpdatesWorkspace />);
    expect(screen.getByText('更新中')).toBeInTheDocument();
    expect(screen.queryByText(/诊断缺口/)).not.toBeInTheDocument();
    expect(screen.queryByText(/本次请求尚未完全核实/)).not.toBeInTheDocument();
  });
});
