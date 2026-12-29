import type { ModelConfig, RuntimeIncidentCardPayload } from '@closure/shared-contracts';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { AgentAttentionRail } from '../src/features/agent-panel/AgentAttentionRail';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { formatChainStepModelLabel } from '../src/features/agent-panel/chainRunCardDisplay';
import { ArtifactCard } from '../src/features/writing/ChainArtifactCard';
import { formatChainToolInputSummary } from '../src/features/writing/chainToolSummary';
import enAgentRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import enWritingRaw from '../src/shared/i18n/en-US/writing.yaml?raw';
import { _seedI18nMessagesForTest, translate } from '../src/shared/i18n/useI18n';
import zhAgentRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';
import zhWritingRaw from '../src/shared/i18n/zh-CN/writing.yaml?raw';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __clearChainStreamState,
  applyChainDelta,
  applyChainNodeDone,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainBufferState,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import {
  __clearChainTimelineState,
  applyTimelineNodeDone,
  type ChainTimelineStateFace,
} from '../src/shared/store/chainTimeline';
import { renderAgentErrorMessage } from '../src/shared/utils/agentErrorDisplay';
import { loadYamlDocument } from '../src/shared/utils/yaml';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

beforeAll(() => {
  _seedI18nMessagesForTest('zh-CN', {
    ...(loadYamlDocument(zhAgentRaw) as Record<string, unknown>),
    ...(loadYamlDocument(zhWritingRaw) as Record<string, unknown>),
  });
  _seedI18nMessagesForTest('en-US', {
    ...(loadYamlDocument(enAgentRaw) as Record<string, unknown>),
    ...(loadYamlDocument(enWritingRaw) as Record<string, unknown>),
  });
});

beforeEach(() => {
  __clearChainStreamState();
  __clearChainTimelineState();
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    currentProject: { projectId: 'p-1', name: 'Test', path: '/proj-1', type: 'novel' },
    agentSessionId: 'sess-1',
    chainRunBySession: {},
    chainTimelineBySession: {},
    runtimeIncidentCards: [],
  } as never);
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
  __clearChainTimelineState();
  vi.useRealTimers();
});

function makeRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-1',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: 100,
    ...over,
  };
}

function makeChainIncident(
  over: Partial<RuntimeIncidentCardPayload> = {},
): RuntimeIncidentCardPayload {
  return {
    incidentId: 'inc-chain-1',
    tier: 'B',
    subsystem: 'chapter-chain-resume',
    category: 'task_failed',
    severity: 'error',
    title: 'Chapter chain failed',
    summary:
      'node "draft-writer-agent" error: 阶段一缺失必查维度有效工具回执（atlas），已达到最大重试次数并硬拦截停止（missing_required_tools）',
    projectPath: '/proj-1',
    sessionId: 'sess-1',
    runId: 'run-ch8',
    autoResumeState: 'none',
    occurrences: 1,
    actions: ['resume_chapter_chain', 'dismiss'],
    createdAt: 100,
    updatedAt: 100,
    ...over,
  };
}

describe('BUG-P1-42 plain-language chain errors and rail deduplication', () => {
  it('translates missing_required_tools, atlas-read-budget, readonly_tool_failure, and phase1_parse_failed without leaking node prefixes', () => {
    const missingAtlas =
      'node "draft-writer-agent" error: 阶段一缺失必查维度有效工具回执（atlas, promise），已达到最大重试次数并硬拦截停止（missing_required_tools）';
    const zhMissing = renderAgentErrorMessage(missingAtlas, tZh);
    expect(zhMissing).toContain('世界图册与空间位置');
    expect(zhMissing).toContain('伏笔账本');
    expect(zhMissing).not.toContain('draft-writer-agent');
    expect(zhMissing).not.toContain('missing_required_tools');
    expect(zhMissing).not.toContain('node "');

    const enMissing = renderAgentErrorMessage(missingAtlas, tEn);
    expect(enMissing).toContain('world atlas & locations');
    expect(enMissing).toContain('foreshadowing ledger');
    expect(enMissing).not.toContain('missing_required_tools');

    const cognitionOnly =
      'node "draft-writer-agent" error: 阶段一缺失必查维度有效工具回执（cognition）（missing_required_tools）';
    const zhCogOnly = renderAgentErrorMessage(cognitionOnly, tZh);
    expect(zhCogOnly).toContain('角色认知与信息差');
    expect(zhCogOnly).not.toContain('cognition');
    expect(renderAgentErrorMessage(cognitionOnly, tEn)).toContain(
      'character knowledge & information gaps',
    );

    const atlasAndCognition =
      'node "draft-writer-agent" error: missing_required_tools (atlas, cognition)';
    const zhPair = renderAgentErrorMessage(atlasAndCognition, tZh);
    expect(zhPair).toContain('世界图册与空间位置');
    expect(zhPair).toContain('角色认知与信息差');
    expect(zhPair).not.toContain('missing_required_tools');

    const atlasBudget = 'node "draft-writer-agent" error: atlas-read-budget exceeded';
    const zhBudget = renderAgentErrorMessage(atlasBudget, tZh);
    expect(zhBudget).toContain('世界图册校验超时');
    expect(zhBudget).not.toContain('atlas-read-budget');
    expect(zhBudget).not.toContain('draft-writer-agent');

    const readonlyFail = 'node "draft-writer-agent" error: readonly_tool_failure';
    expect(renderAgentErrorMessage(readonlyFail, tZh)).not.toContain('readonly_tool_failure');

    const phase1Fail = 'node "draft-writer-agent" error: phase1_parse_failed: bad JSON';
    expect(renderAgentErrorMessage(phase1Fail, tZh)).not.toContain('phase1_parse_failed');

    const generic = renderAgentErrorMessage('node "draft-writer-agent" error: 临时网络波动', tZh);
    expect(generic).toBe('临时网络波动');
  });

  it('suppresses duplicate chapter-chain incident card and matching tail error while keeping distinct/background/post-restart cards', () => {
    const sameErr =
      'node "draft-writer-agent" error: 阶段一缺失必查维度有效工具回执（atlas）（missing_required_tools）';
    const baseProps = {
      resolvedLocale: 'zh-CN',
      projectPath: '/proj-1',
      sessionId: 'sess-1',
      enhancedStatus: 'ready',
      enhancedGoals: [],
      onRetryEnhanced: vi.fn(),
      hasLiveChatEnhancedGoal: false,
      isDialoguePendingError: false,
      showNativeResponseUnavailable: false,
      showTurnStoppedLine: false,
      hasSessionTailError: true,
      error: sameErr,
      generating: false,
      retryScope: { sessionId: 'sess-1', projectPath: '/proj-1', disabled: false },
      retryMessage: null,
      hasTurnCheckpoint: false,
      onRetryMessage: vi.fn(),
      onResumeContinue: vi.fn(),
      onResumeRerun: vi.fn(),
      onClearAgentError: vi.fn(),
      t: tZh,
    };

    useAppStore.setState({
      runtimeIncidentCards: [
        makeChainIncident({ incidentId: 'dup-same-run', runId: 'run-ch8', summary: sameErr }),
        makeChainIncident({ incidentId: 'bg-other-sess', sessionId: 'sess-bg', runId: 'run-bg' }),
        makeChainIncident({
          incidentId: 'distinct-run',
          runId: 'run-other',
          summary: 'other error',
        }),
      ],
    } as never);

    const { rerender } = render(
      <AgentAttentionRail
        {...baseProps}
        inlineChainRun={{
          sessionId: 'sess-1',
          runId: 'run-ch8',
          status: 'error',
          errorMessage: sameErr,
        }}
      />,
    );
    expect(document.querySelector('[data-incident-id="dup-same-run"]')).toBeNull();
    expect(document.querySelector('.agent-message-error')).toBeNull();
    expect(document.querySelector('[data-incident-id="distinct-run"]')).not.toBeNull();

    // Without an inline failed ChainRunCard (e.g. post-restart), the incident card remains visible.
    rerender(<AgentAttentionRail {...baseProps} inlineChainRun={null} />);
    expect(document.querySelector('.agent-message-error')).not.toBeNull();
  });
});

describe('BUG-P1-43 writer sub-phase preservation, auto-scroll, and friendly model labels', () => {
  it('preserves writer sub-phase preparingLabel across sentinel updates and same-node deltas, then clears on next node finish', () => {
    vi.useFakeTimers();
    const store = create<ChainBufferState & ChainTimelineStateFace>()(() => ({
      chainRunBySession: {},
      chainTimelineBySession: {},
    }));

    applyChainNodeDone(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: 'brief-reviewer-node',
      status: 'done',
    });
    applyTimelineNodeDone(store, 'sess-1', { nodeId: 'brief-reviewer-node', status: 'done' });

    // Writer phase 1 sentinel sets currentNodeId to draft-writer-agent and keeps timeline entries intact.
    applyChainNodeDone(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'writer-phase1-research',
    });
    applyTimelineNodeDone(store, 'sess-1', {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'writer-phase1-research',
    });
    expect(store.getState().chainRunBySession['sess-1']).toMatchObject({
      currentNodeId: 'draft-writer-agent',
      preparingLabel: 'writer-phase1-research',
    });
    expect(store.getState().chainTimelineBySession?.['sess-1']?.entries).toHaveLength(1);

    // Same-node reasoning & text deltas do not clear writer sub-phase.
    applyChainDelta(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: 'draft-writer-agent',
      role: 'draft-writer-agent',
      channel: 'reasoning',
      messageId: 'm1',
      delta: 'checking atlas',
      seq: 0,
    });
    expect(store.getState().chainRunBySession['sess-1']?.preparingLabel).toBe(
      'writer-phase1-research',
    );
    // Advancing past the flush frame runs flushChainReasoning and must preserve the writer sub-phase.
    vi.advanceTimersByTime(100);
    expect(store.getState().chainRunBySession['sess-1']).toMatchObject({
      currentNodeId: 'draft-writer-agent',
      preparingLabel: 'writer-phase1-research',
      reasoningPreview: 'checking atlas',
    });

    // Sentinel updates sub-phase cleanly while staying in draft-writer-agent.
    applyChainNodeDone(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'running',
      phaseLabel: 'writer-phase2-drafting',
    });
    expect(store.getState().chainRunBySession['sess-1']).toMatchObject({
      currentNodeId: 'draft-writer-agent',
      preparingLabel: 'writer-phase2-drafting',
    });

    applyChainDelta(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: 'draft-writer-agent',
      role: 'draft-writer-agent',
      channel: 'text',
      messageId: 'm2',
      delta: '正文',
      seq: 1,
    });
    expect(store.getState().chainRunBySession['sess-1']?.preparingLabel).toBe(
      'writer-phase2-drafting',
    );

    // Real DAG node completion clears preparingLabel.
    applyChainNodeDone(store, 'sess-1', {
      runId: 'run-w26',
      nodeId: 'draft-writer-agent',
      status: 'done',
    });
    expect(store.getState().chainRunBySession['sess-1']?.preparingLabel).toBeUndefined();
  });

  it('renders writer sub-phase in header, scrolls active step on expand, and cleans CLI model slugs', () => {
    const modelConfig: ModelConfig = {
      keys: [
        {
          id: 'antigravity-cli',
          name: 'Antigravity CLI',
          protocol: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:1/v1',
          apiKey: '',
          models: [{ id: 'gemini-4-neon-high', alias: '', capability: 'text', enabled: true }],
        },
        {
          id: 'key_local',
          name: 'Local llama',
          protocol: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:11434/v1',
          apiKey: '',
          models: [{ id: 'qwen', alias: 'Qwen Local', capability: 'text', enabled: true }],
        },
      ],
    };
    useAppStore.setState({ modelConfig, resolvedLocale: 'zh-CN' } as never);

    expect(
      formatChainStepModelLabel(modelConfig, {
        keyId: 'antigravity-cli',
        modelId: 'gemini-4-neon-high',
      }),
    ).toBe('Gemini 4 Neon High');
    expect(formatChainStepModelLabel(modelConfig, { keyId: 'key_local', modelId: 'qwen' })).toBe(
      'Local llama / qwen',
    );

    const scrollSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: scrollSpy,
    });

    const { container } = render(
      <ChainRunCard
        run={makeRun({
          status: 'running',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          currentNodeId: 'draft-writer-agent',
          preparingLabel: 'writer-phase1-research',
          modelSelections: [
            {
              runId: 'run-w26',
              nodeId: 'draft-writer-agent',
              role: 'writer',
              modelRef: { keyId: 'antigravity-cli', modelId: 'gemini-4-neon-high' },
              source: 'native-frozen-selection',
            },
          ],
        })}
      />,
    );

    expect(container.querySelector('.chain-run-card-summary')?.textContent).toContain(
      '写手 · 写前核查',
    );
    expect(screen.getByText('正在进行：写手 · 写前核查')).toBeTruthy();

    const stepModel = document.querySelector('[data-chain-step-model="draft-writer-agent"]');
    expect(stepModel?.textContent).toContain('Gemini 4 Neon High');
    expect(stepModel?.textContent).not.toContain('Antigravity CLI /');
    expect(stepModel?.getAttribute('title')).toBe('Antigravity CLI / gemini-4-neon-high');

    const toggle = container.querySelector('.chain-run-card-toggle') as HTMLButtonElement;
    fireEvent.click(toggle);
    expect(scrollSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  it('translates turn-assignment-conflict, strips resume prefix, localizes brief-card & route-decision, and summarizes Wave 6 tools', () => {
    const t = (key: string) => translate('zh-CN', key);
    const rendered = renderAgentErrorMessage(
      '链段续跑失败：turn-assignment-conflict (sig mismatch)',
      t,
    );
    expect(rendered).toBe(t('agent.errorTurnAssignmentConflict'));
    expect(rendered).not.toContain('turn-assignment-conflict');
    expect(rendered).not.toContain('链段续跑失败');

    const { container } = render(
      <>
        <ArtifactCard
          summary={{
            kind: 'brief-card',
            brief: {
              goal: '推动冲突',
              pov: '林默',
              doNotWrite: '不剧透结局',
              hintOnly: true,
              opening: '雨夜破窗',
              ending: '警笛骤响',
              nextHook: '旧怀表停摆',
              promiseTasks: ['回收信物'],
              readiness: 'ready',
              truncated: true,
              originalCharCount: 4200,
              constructor: 'safe-ignored',
            },
          }}
        />
        <ArtifactCard
          summary={{
            kind: 'route-decision',
            decision: 'accept_as_truth',
            reason: '无冲突',
          }}
        />
      </>,
    );
    expect(container.textContent).toContain('本章目标');
    expect(container.textContent).toContain('叙事视角');
    expect(container.textContent).toContain('禁写边界');
    expect(container.textContent).toContain('仅作提示');
    expect(container.textContent).toContain('开篇切入');
    expect(container.textContent).toContain('章末落点');
    expect(container.textContent).toContain('下章钩子');
    expect(container.textContent).toContain('伏笔任务');
    expect(container.textContent).toContain('就绪状态');
    expect(container.textContent).toContain('原文字数');
    expect(container.textContent).toContain('原文共 4,200 字');
    expect(container.textContent).toContain('摘要已精简展示');
    expect(container.textContent).not.toMatch(
      /\b(goal|pov|doNotWrite|truncated|hintOnly|opening|ending|nextHook|promiseTasks|readiness|originalCharCount)\b/,
    );
    expect(container.textContent).toContain('采纳为正史');
    expect(container.textContent).not.toContain('accept_as_truth');

    expect(
      formatChainToolInputSummary(
        'inspect_world',
        JSON.stringify({ mode: 'cognition_graph', subjectId: 'char-lin' }),
        t,
      ),
    ).toBe('全角色认知图 · char-lin');
    expect(
      formatChainToolInputSummary(
        'search_craft',
        JSON.stringify({ mode: 'canon', query: '雨夜节奏' }),
        t,
      ),
    ).toBe('同人正史拆解 · 雨夜节奏');
    expect(
      formatChainToolInputSummary(
        'inspect_plot',
        JSON.stringify({ mode: 'scene_graph', episodeId: 'ep-07' }),
        t,
      ),
    ).toBe('多线场景图 · ep-07');
  });
});
