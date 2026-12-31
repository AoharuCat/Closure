import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { renderAgentErrorMessage } from '../src/shared/utils/agentErrorDisplay';
import { useAppStore } from '../src/shared/store/appStore';
import { useChapterReviewStore } from '../src/shared/store/chapterReviewStore';
import type { AgentMessage } from '../src/shared/store/agentSlice';
import type { CouncilMemberState } from '../src/features/agent-panel/councilMemberState';

let mockCouncilStates: CouncilMemberState[] = [];

vi.mock('../src/features/agent-panel/councilMemberState', () => ({
  useCouncilMemberStates: () => mockCouncilStates,
  findCouncilMemberState: (
    states: readonly CouncilMemberState[],
    match: { childSessionId?: string; role?: string; noticeId?: string },
  ): CouncilMemberState | undefined => {
    if (match.noticeId) {
      const byNotice = states.find((s) => s.noticeId && s.noticeId === match.noticeId);
      if (byNotice) return byNotice;
    }
    if (match.childSessionId) {
      const byChild = states.find(
        (s) => s.childSessionId && s.childSessionId === match.childSessionId,
      );
      if (byChild) return byChild;
    }
    if (match.role) {
      const byRole = states.find((s) => s.role && s.role === match.role);
      if (byRole) return byRole;
    }
    return undefined;
  },
}));

import { ChildExecutionGroup } from '../src/features/agent-panel/ChildExecutionGroup';
import { CouncilStatusBanner } from '../src/features/agent-panel/CouncilStatusBanner';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';

function tZh(key: string, vars?: Record<string, string | number>): string {
  return translate('zh-CN', key, vars);
}

function tEn(key: string, vars?: Record<string, string | number>): string {
  return translate('en-US', key, vars);
}

function makeMsg(
  partial: Partial<AgentMessage> & { id: string; role: AgentMessage['role'] },
): AgentMessage {
  return {
    content: '',
    createdAt: 1700000000,
    ...partial,
  } as AgentMessage;
}

describe('Council member truthful lifecycle & informational budget UI', () => {
  beforeEach(() => {
    mockCouncilStates = [];
    window.localStorage.clear();
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: '/proj-council' },
      agentSessionId: 'sess-council',
      agentMessages: [],
      activeSessionRunning: false,
      agentCreationMode: true,
      agentRunStates: {},
      chainRunBySession: {},
      chainRunAnchorByProject: {},
      modelSelectionNotices: {},
      modelFallbackNotices: {},
      bridgeNoticesBySession: {},
      modelConfig: {
        keys: [
          {
            id: 'k1',
            name: 'Zhipu',
            baseUrl: 'https://open.bigmodel.cn',
            apiKey: 'sk-test',
            models: [{ id: 'glm-5.3', alias: 'GLM 5.3', capability: 'text', enabled: true }],
          },
        ],
      },
    } as never);
    useChapterReviewStore.setState({ pausedReviewBySession: {} });
  });

  afterEach(() => {
    cleanup();
  });

  describe('ChildExecutionGroup council terminal status & doneFlash guard (AC1, AC4)', () => {
    const councilRole = 'council-member-agent·glm-5.3·反派动机审视';

    it.each([
      {
        status: 'failed' as const,
        reason: 'Provider gateway 502',
        expectedKey: 'agent.councilStatus.failed',
        expectedClass: 'is-failed',
      },
      {
        status: 'partial' as const,
        reason: 'Stream interrupted mid-turn',
        expectedKey: 'agent.councilStatus.partial',
        expectedClass: 'is-partial',
      },
      {
        status: 'aborted' as const,
        reason: 'Cancelled by author',
        expectedKey: 'agent.councilStatus.aborted',
        expectedClass: 'is-aborted',
      },
      {
        status: 'unknown' as const,
        reason: undefined,
        expectedKey: 'agent.councilStatus.unknown',
        expectedClass: 'is-unknown',
      },
    ])(
      'transitions running -> $status without showing Spoken or flashing .agent-child-group-dot--done',
      ({ status, reason, expectedKey, expectedClass }) => {
        useAppStore.setState({ activeSessionRunning: true } as never);
        mockCouncilStates = [
          {
            key: 'seat-1',
            childSessionId: 'child-1',
            role: councilRole,
            perspective: '反派动机审视',
            modelId: 'glm-5.3',
            status: 'running',
          },
        ];

        const runningMessages = [
          makeMsg({
            id: 'm1',
            role: 'assistant',
            streaming: true,
            content: `[subagent:${councilRole}] 正在组织论点…`,
            childSource: {
              childSessionId: 'child-1',
              source: 'subagent',
              role: councilRole,
              depth: 1,
            },
          }),
        ];

        const { container, rerender } = render(
          <ChildExecutionGroup
            source="subagent"
            role={councilRole}
            depth={1}
            messages={runningMessages}
          />,
        );

        const runningBadge = container.querySelector('.agent-council-seat-status');
        expect(runningBadge?.getAttribute('data-council-status')).toBe('running');
        expect(runningBadge?.textContent).toContain(tZh('agent.councilStatus.running'));

        // Transition to non-completed terminal state
        useAppStore.setState({ activeSessionRunning: false } as never);
        mockCouncilStates = [
          {
            key: 'seat-1',
            childSessionId: 'child-1',
            role: councilRole,
            perspective: '反派动机审视',
            modelId: 'glm-5.3',
            status,
            reason,
          },
        ];

        const settledMessages = [
          makeMsg({
            id: 'm1',
            role: 'assistant',
            streaming: false,
            content: `[subagent:${councilRole}] 残段内容`,
            childSource: {
              childSessionId: 'child-1',
              source: 'subagent',
              role: councilRole,
              depth: 1,
            },
          }),
        ];

        rerender(
          <ChildExecutionGroup
            source="subagent"
            role={councilRole}
            depth={1}
            messages={settledMessages}
          />,
        );

        const badge = container.querySelector('.agent-council-seat-status');
        expect(badge).toBeTruthy();
        expect(badge?.getAttribute('data-council-status')).toBe(status);
        expect(badge?.classList.contains(expectedClass)).toBe(true);
        expect(badge?.classList.contains('is-done')).toBe(false);
        expect(badge?.textContent).toContain(tZh(expectedKey));
        expect(badge?.textContent).not.toContain(tZh('agent.councilStatus.completed'));
        if (reason) {
          const localizedReason = renderAgentErrorMessage(reason, tZh);
          expect(badge?.textContent).toContain(
            tZh('agent.councilStatusReason', { reason: localizedReason }),
          );
          expect(badge?.getAttribute('title')).toContain(localizedReason);
        }

        // Must NOT flash green completion dot on non-completed transition
        expect(container.querySelector('.agent-child-group-dot--done')).toBeNull();
      },
    );

    it('shows completed badge and flashes .agent-child-group-dot--done only on actual completed status', () => {
      useAppStore.setState({ activeSessionRunning: true } as never);
      mockCouncilStates = [
        {
          key: 'seat-ok',
          childSessionId: 'child-ok',
          role: councilRole,
          perspective: '反派动机审视',
          modelId: 'glm-5.3',
          status: 'running',
        },
      ];

      const runningMessages = [
        makeMsg({
          id: 'm-ok',
          role: 'assistant',
          streaming: true,
          content: `[subagent:${councilRole}] 发言中`,
          childSource: {
            childSessionId: 'child-ok',
            source: 'subagent',
            role: councilRole,
            depth: 1,
          },
        }),
      ];

      const { container, rerender } = render(
        <ChildExecutionGroup
          source="subagent"
          role={councilRole}
          depth={1}
          messages={runningMessages}
        />,
      );

      useAppStore.setState({ activeSessionRunning: false } as never);
      mockCouncilStates = [
        {
          key: 'seat-ok',
          childSessionId: 'child-ok',
          role: councilRole,
          perspective: '反派动机审视',
          modelId: 'glm-5.3',
          status: 'completed',
        },
      ];

      rerender(
        <ChildExecutionGroup
          source="subagent"
          role={councilRole}
          depth={1}
          messages={[
            {
              ...runningMessages[0]!,
              streaming: false,
              content: `[subagent:${councilRole}] 完整发言完毕。`,
            },
          ]}
        />,
      );

      const badge = container.querySelector('.agent-council-seat-status');
      expect(badge?.getAttribute('data-council-status')).toBe('completed');
      expect(badge?.classList.contains('is-done')).toBe(true);
      expect(badge?.textContent).toContain(tZh('agent.councilStatus.completed'));
      expect(container.querySelector('.agent-child-group-dot--done')).not.toBeNull();
    });
  });

  describe('CouncilStatusBanner current-round statuses & reasons (AC2, AC4)', () => {
    it('distinguishes queued/running/completed/partial/failed/aborted/unknown and displays reasons', () => {
      mockCouncilStates = [
        { key: 's1', perspective: '世界观考据', modelId: 'glm-5.3', status: 'queued' },
        { key: 's2', perspective: '节奏把控', modelId: 'deepseek-chat', status: 'running' },
        { key: 's3', perspective: '人物弧光', modelId: 'claude-sonnet', status: 'completed' },
        {
          key: 's4',
          perspective: '冲突张力',
          modelId: 'gpt-5',
          status: 'partial',
          reason: '输出截断',
        },
        {
          key: 's5',
          perspective: '伏笔回收',
          modelId: 'gemini-pro',
          status: 'failed',
          reason: '连接超时',
        },
        {
          key: 's6',
          perspective: '商业爽点',
          modelId: 'qwen-max',
          status: 'aborted',
          reason: '用户停止',
        },
        { key: 's7', perspective: '历史旧席', modelId: 'legacy-m', status: 'unknown' },
      ];

      const { container } = render(<CouncilStatusBanner />);
      const pill = container.querySelector('.wb-council-banner__pill--seats');
      expect(pill?.textContent).toContain(
        tZh('workbench.council.roundSummaryActive', { active: 2, count: 7 }),
      );

      const cards = Array.from(container.querySelectorAll('.wb-council-seat-card'));
      expect(cards).toHaveLength(7);
      expect(cards.map((c) => c.getAttribute('data-council-status'))).toEqual([
        'queued',
        'running',
        'completed',
        'partial',
        'failed',
        'aborted',
        'unknown',
      ]);

      expect(cards[3]?.textContent).toContain(tZh('workbench.council.status.partial'));
      expect(cards[3]?.textContent).toContain(
        tZh('workbench.council.reasonLabel', { reason: '输出截断' }),
      );
      expect(cards[4]?.textContent).toContain(tZh('workbench.council.status.failed'));
      expect(cards[4]?.textContent).toContain(
        tZh('workbench.council.reasonLabel', { reason: '连接超时' }),
      );
      expect(cards[5]?.textContent).toContain(tZh('workbench.council.status.aborted'));
      expect(cards[5]?.textContent).toContain(
        tZh('workbench.council.reasonLabel', { reason: '用户停止' }),
      );
      expect(cards[6]?.textContent).toContain(tZh('workbench.council.status.unknown'));
    });
  });

  describe('AgentMessages ModelSelectionNoticeStrip status-aware copy (AC3, AC4)', () => {
    it('uses future-tense only when queued and updates to terminal/historical wording with reason', () => {
      useAppStore.setState({
        resolvedLocale: 'en-US',
        agentSessionId: 'sess-council',
        activeSessionRunning: true,
        modelSelectionNotices: {
          'sess-council': [
            {
              id: 'n-queued',
              keyId: 'k1',
              modelId: 'glm-5.3',
              sceneTag: 'council',
              at: 1,
              scopeLabel: 'council-member-agent·glm-5.3',
              childSessionId: 'c-queued',
            },
            {
              id: 'n-failed',
              keyId: 'k1',
              modelId: 'glm-5.3',
              sceneTag: 'council',
              at: 2,
              scopeLabel: 'council-member-agent·glm-5.3',
              childSessionId: 'c-failed',
            },
            {
              id: 'n-partial',
              keyId: 'k1',
              modelId: 'glm-5.3',
              sceneTag: 'council',
              at: 3,
              scopeLabel: 'council-member-agent·glm-5.3',
              childSessionId: 'c-partial',
            },
            {
              id: 'n-unknown',
              keyId: 'k1',
              modelId: 'glm-5.3',
              sceneTag: 'council',
              at: 4,
              scopeLabel: 'council-member-agent·glm-5.3',
              childSessionId: 'c-unknown',
            },
          ],
        },
      } as never);

      mockCouncilStates = [
        {
          key: 'k-queued',
          noticeId: 'n-queued',
          childSessionId: 'c-queued',
          role: 'council-member-agent·glm-5.3',
          perspective: 'Pacing Critic',
          modelId: 'glm-5.3',
          status: 'queued',
        },
        {
          key: 'k-failed',
          noticeId: 'n-failed',
          childSessionId: 'c-failed',
          role: 'council-member-agent·glm-5.3',
          perspective: 'Lore Keeper',
          modelId: 'glm-5.3',
          status: 'failed',
          reason: 'Upstream 503',
        },
        {
          key: 'k-partial',
          noticeId: 'n-partial',
          childSessionId: 'c-partial',
          role: 'council-member-agent·glm-5.3',
          perspective: 'Dialogue Coach',
          modelId: 'glm-5.3',
          status: 'partial',
          reason: 'Cut off early',
        },
        {
          key: 'k-unknown',
          noticeId: 'n-unknown',
          childSessionId: 'c-unknown',
          role: 'council-member-agent·glm-5.3',
          status: 'unknown',
        },
      ];

      const { container } = render(<AgentMessages messages={[]} loading error={null} />);
      const disclosureTrigger = container.querySelector(
        '.closure-disclosure__trigger',
      ) as HTMLElement | null;
      expect(disclosureTrigger).not.toBeNull();
      fireEvent.click(disclosureTrigger!);

      const strips = Array.from(container.querySelectorAll('.agent-fallback-notice-host'));
      expect(strips).toHaveLength(4);
      const byStatus = (status: string) =>
        strips.find((el) => el.getAttribute('data-council-status') === status);

      // 1. Queued -> future tense
      const queuedStrip = byStatus('queued');
      expect(queuedStrip).toBeTruthy();
      expect(queuedStrip?.textContent).toContain(
        tEn('agent.modelSelectionNotice', { model: 'GLM 5.3' }),
      );
      expect(queuedStrip?.textContent).toContain('Pacing Critic');

      // 2. Failed -> failed wording + visible reason, no future tense
      const failedStrip = byStatus('failed');
      expect(failedStrip).toBeTruthy();
      expect(failedStrip?.textContent).toContain(
        tEn('agent.modelSelectionNoticeFailed', { model: 'GLM 5.3' }),
      );
      expect(failedStrip?.textContent).not.toContain(
        tEn('agent.modelSelectionNotice', { model: 'GLM 5.3' }),
      );
      expect(failedStrip?.textContent).toContain(
        tEn('agent.councilStatusReason', { reason: renderAgentErrorMessage('Upstream 503', tEn) }),
      );
      expect(failedStrip?.getAttribute('title')).toContain(
        renderAgentErrorMessage('Upstream 503', tEn),
      );

      // 3. Partial -> partial wording + visible reason
      const partialStrip = byStatus('partial');
      expect(partialStrip).toBeTruthy();
      expect(partialStrip?.textContent).toContain(
        tEn('agent.modelSelectionNoticePartial', { model: 'GLM 5.3' }),
      );
      expect(partialStrip?.textContent).toContain(
        tEn('agent.councilStatusReason', { reason: 'Cut off early' }),
      );

      // 4. Unknown -> neutral historical model-selected wording
      const unknownStrip = byStatus('unknown');
      expect(unknownStrip).toBeTruthy();
      expect(unknownStrip?.textContent).toContain(
        tEn('agent.modelSelectionNoticeHistorical', { model: 'GLM 5.3' }),
      );
      expect(unknownStrip?.textContent).not.toContain(
        tEn('agent.modelSelectionNotice', { model: 'GLM 5.3' }),
      );
    });
  });

  describe('CR-waves-acd-12: 10-locale council UI & FluentIcon (zero hardcoded en-US/zh-CN fallback or emoji)', () => {
    it('renders ja-JP localized council labels with FluentIcon SVG and zero colored emoji in ChildExecutionGroup, CouncilStatusBanner, and AgentMessageItem', async () => {
      await loadLocale('ja-JP');
      const tJa = (key: string, vars?: Record<string, string | number>) =>
        translate('ja-JP', key, vars);
      const councilRole = 'council-member-agent·glm-5.3·世界観考証';

      useAppStore.setState({
        resolvedLocale: 'ja-JP',
        agentCreationMode: true,
        activeSessionRunning: false,
      } as never);

      mockCouncilStates = [
        {
          key: 'seat-ja',
          childSessionId: 'child-ja',
          role: councilRole,
          perspective: '世界観考証',
          modelId: 'glm-5.3',
          status: 'completed',
        },
      ];

      const hostMsg = makeMsg({
        id: 'm-host-ja',
        role: 'assistant',
        content: '評議会の結論です。',
        requestedModel: { keyId: 'k1', modelId: 'glm-5.3' },
      });

      const childMsg = makeMsg({
        id: 'm-child-ja',
        role: 'assistant',
        content: `[subagent:${councilRole}] 検証結果。`,
        childSource: {
          childSessionId: 'child-ja',
          source: 'subagent',
          role: councilRole,
          depth: 1,
        },
      });

      const { container } = render(
        <>
          <CouncilStatusBanner onOpenDrafts={() => {}} />
          <ChildExecutionGroup
            source="subagent"
            role={councilRole}
            depth={1}
            messages={[childMsg]}
          />
          <AgentMessages messages={[hostMsg]} loading={false} error={null} />
        </>,
      );

      // CouncilStatusBanner uses ja-JP translations (not Chinese fallback) and FluentIcon SVGs
      expect(container.textContent).toContain(tJa('workbench.council.defaultDispatchSlot'));
      expect(container.textContent).toContain(tJa('workbench.council.hideLineup'));
      expect(container.textContent).toContain(tJa('workbench.council.viewDrafts'));
      expect(container.textContent).toContain(tJa('workbench.council.sessionSeatsTitle'));
      expect(container.querySelector('.wb-council-banner__pill--seats svg')).not.toBeNull();
      expect(container.querySelector('.wb-council-seat-card__role svg')).not.toBeNull();
      expect(container.querySelector('.wb-council-seat-card__model svg')).not.toBeNull();

      // ChildExecutionGroup uses ja-JP role/model labels and FluentIcon SVGs
      const seatRoleBadge = container.querySelector('.agent-council-seat-badge--role');
      const seatModelBadge = container.querySelector('.agent-council-seat-badge--model');
      expect(seatRoleBadge?.textContent).toContain(
        tJa('agent.councilSeatRole', { role: '世界観考証' }),
      );
      expect(seatModelBadge?.textContent).toContain(
        tJa('agent.councilSeatModel', { model: 'GLM 5.3' }),
      );
      expect(seatRoleBadge?.querySelector('svg')).not.toBeNull();
      expect(seatModelBadge?.querySelector('svg')).not.toBeNull();

      // AgentMessageItem council host badge uses ja-JP translation and FluentIcon SVGs
      const hostBadge = container.querySelector('.agent-council-host-badge');
      const hostModel = container.querySelector('.agent-council-host-model');
      expect(hostBadge?.textContent).toContain(tJa('agent.councilHostBadge'));
      expect(hostBadge?.querySelector('svg')).not.toBeNull();
      expect(hostModel?.querySelector('svg')).not.toBeNull();

      // Zero colored emoji leftovers across all rendered council surfaces
      expect(container.textContent).not.toMatch(/[🧭🎭🤖]/u);
    });
  });
});
