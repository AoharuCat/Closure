import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    tArray: () => [],
    ready: true,
  }),
  translate: (_locale: string, key: string) => key,
  detectSystemLocale: () => 'zh-CN',
  availableLocales: ['zh-CN', 'en-US'],
}));

import { ChainOutcome } from '../src/features/writing/ChainOutcome';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import { __clearAgentEventTracks, rememberSessionProject } from '../src/shared/store/agentEvents';
import {
  applyChainNodeDone,
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainRunState,
} from '../src/shared/store/chainStreamBuffer';

const RUN_BASE: Omit<ChainRunState, 'status'> = {
  sessionId: 'chain-1',
  completedNodes: ['route-agent'],
  currentNodeId: 'route-agent',
  errorNodeId: null,
  streamNodeId: null,
  streamRole: null,
  streamPhase: null,
  streamText: '',
  streaming: false,
  updatedAt: 1_700_000_772_000,
};

describe('ChainOutcome terminal error sentinel metadata', () => {
  beforeEach(() => {
    __clearAgentEventTracks();
    useChapterReviewStore.setState({ pausedReviewBySession: {} });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: {
        projectId: 'p1',
        path: 'C:/proj/novel',
        name: 'Novel',
        type: 'novel',
      } as any,
      agentSessionId: 'chain-1',
      activeSessionRunning: false,
      chainRunBySession: {},
    });
    rememberSessionProject('chain-1', 'C:/proj/novel');
  });

  afterEach(() => {
    cleanup();
    __clearAgentEventTracks();
  });

  it('applies sentinel metadata.resumable immediately and waits while activeSessionRunning', () => {
    useAppStore.setState({
      chainRunBySession: { 'chain-1': { ...RUN_BASE, status: 'running' } },
      activeSessionRunning: true,
    });
    applyChainNodeDone(useAppStore, 'chain-1', {
      nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
      status: 'error',
      error: 'upstream timeout',
      metadata: {
        resumable: true,
        failedNodeId: 'draft-writer-agent',
        completedNodes: ['route-agent'],
      },
    });
    const run = useAppStore.getState().chainRunBySession['chain-1'];
    expect(run?.resumable).toBe(true);
    expect(run?.failedNodeId).toBe('draft-writer-agent');
    const { container } = render(
      <ChainOutcome sessionId="chain-1" run={run!} timeline={undefined} />,
    );
    expect(container.textContent).toContain('writing.outcome.resumableHint');
    expect(container.textContent).toContain('agent.sessionRunBusy');
    expect(container.textContent).not.toContain('writing.outcome.retryHint');
    const btns = container.querySelectorAll('.writing-outcome-actions button');
    expect((btns[0] as HTMLButtonElement).disabled).toBe(true);
    expect((btns[1] as HTMLButtonElement).disabled).toBe(true);
  });
});
