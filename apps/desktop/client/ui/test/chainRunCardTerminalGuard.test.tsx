import { cleanup, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  resumeChapterChain: vi.fn(async () => ({ status: 'paused', errors: [] })),
  streamAgentMessage: vi.fn(async () => ({ status: 'completed' as const })),
}));
vi.mock('../src/shared/api/agent', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/shared/api/agent')>();
  return { ...original, ...apiMocks };
});

import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import {
  __clearChainStreamState,
  applyChainDelta,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';
import { useToastStore } from '../src/shared/store/toastStore';

function baseRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-a',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: Date.now(),
    ...over,
  };
}

const resetReviewStore = () =>
  useChapterReviewStore.setState({
    pausedReviewBySession: {},
    reviewResumingBySession: {},
    reviewResumeErrorBySession: {},
  });

beforeEach(() => {
  apiMocks.resumeChapterChain.mockClear();
  apiMocks.streamAgentMessage.mockClear();
  useToastStore.setState({ toasts: [] });
  resetReviewStore();
  useAppStore.setState({ currentProject: { path: '/proj-a' } } as any);
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    agentSessionId: 'sess-a',
    agentMessages: [],
    activeSessionRunning: false,
    agentViewReadonly: false,
    sessionSwitching: false,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
  } as any);
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
  resetReviewStore();
  useAppStore.setState({
    chainRunBySession: {},
    chainRunAnchorByProject: {},
    chainTimelineBySession: {},
    agentSessionId: null,
    activeSessionRunning: false,
    currentProject: null,
  } as any);
});

describe('ChainRunCard — 终态错误续跑守卫与续跑错误清理', () => {
  it('error 态未显式 resumable=true、授权收回或终态不可恢复码时严格隐藏继续写章按钮，合法 resumable 具稳定 aria-label', () => {
    useAppStore.setState({
      chainRunBySession: {
        'sess-err-no-resumable': baseRun({
          sessionId: 'sess-err-no-resumable',
          status: 'error',
          completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
          completedNodeCount: 2,
          streamText: '已有部分正文',
          errorMessage: 'something failed',
        }),
        'sess-err-revoked': baseRun({
          sessionId: 'sess-err-revoked',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
          errorMessage: 'workbench-legacy-resume-execution-authority-required',
        }),
        'sess-err-tl-revoked': baseRun({
          sessionId: 'sess-err-tl-revoked',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
        }),
        'sess-resumable': baseRun({
          sessionId: 'sess-resumable',
          status: 'error',
          resumable: true,
          completedNodes: ['brief-compiler-node'],
          completedNodeCount: 1,
        }),
      },
      chainTimelineBySession: {
        'sess-err-tl-revoked': {
          entries: [],
          errorMessage: 'durable native cancel-basis revoked',
        },
      },
    } as any);

    for (const sid of ['sess-err-no-resumable', 'sess-err-revoked', 'sess-err-tl-revoked']) {
      const view = render(
        <ChainRunCard sessionId={sid} run={useAppStore.getState().chainRunBySession[sid]} />,
      );
      expect(view.container.querySelector('.chain-run-card__continue-btn')).toBeNull();
      view.unmount();
    }

    const resumableView = render(
      <ChainRunCard
        sessionId="sess-resumable"
        run={useAppStore.getState().chainRunBySession['sess-resumable']}
      />,
    );
    const btn = resumableView.container.querySelector(
      '.chain-run-card__continue-btn',
    ) as HTMLButtonElement;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('aria-label')).toBe('继续写章（从第 2 步续跑）');
    resumableView.unmount();

    const terminalCodes = [
      'native-enhanced-chapter-original-mismatch',
      'native-one-shot-original-live-record-corrupt',
      'native-chapter-checkpoint-corrupt',
      'read-context-checkpoint-scope-changed',
      'admission-authority(policy-denied)',
      'chapter_chain_terminal_error: snapshot invalidated',
    ];
    for (const [idx, code] of terminalCodes.entries()) {
      const sid = `sess-err-terminal-${idx}`;
      const run = baseRun({
        sessionId: sid,
        status: 'error',
        resumable: true,
        completedNodes: ['brief-compiler-node'],
        completedNodeCount: 1,
        errorMessage: code,
      });
      const view = render(<ChainRunCard sessionId={sid} run={run} />);
      expect(view.container.querySelector('.chain-run-card__continue-btn')).toBeNull();
      view.unmount();
    }
  });

  it('点击 onRetry 或新 run 启动时同步清除 useChapterReviewStore.reviewResumeErrorBySession[sid]', async () => {
    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-a': { code: 'error', message: '旧的续跑失败提示' },
      },
    });
    useAppStore.setState({
      chainRunBySession: {
        'sess-a': baseRun({
          runId: 'run-u4-retry',
          status: 'error',
          resumable: false,
          errorNodeId: 'brief-reviewer-node',
        }),
      },
    } as any);

    const { container } = render(
      <AgentMessages
        messages={[{ id: 'u1', role: 'user', content: '继续写第3章', createdAt: 1 } as any]}
        loading={false}
        error={null}
      />,
    );
    const retryBtn = container.querySelector(
      '.chain-run-card-actions .agent-message-error-retry',
    ) as HTMLButtonElement;
    expect(retryBtn).not.toBeNull();
    await userEvent.click(retryBtn);
    expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-a']).toBeUndefined();

    useChapterReviewStore.setState({
      reviewResumeErrorBySession: {
        'sess-a': { code: 'error', message: '旧的续跑失败提示' },
      },
    });
    useAppStore.setState({
      chainRunBySession: {
        'sess-a': baseRun({ runId: 'run-u4-old', status: 'error' }),
      },
    } as any);
    applyChainDelta(useAppStore, 'sess-a', {
      runId: 'run-u4-new',
      nodeId: 'brief-compiler-node',
      role: 'director',
      messageId: 'm-new',
      delta: 'hello',
      seq: 1,
    });
    expect(useChapterReviewStore.getState().reviewResumeErrorBySession['sess-a']).toBeUndefined();
  });
});
