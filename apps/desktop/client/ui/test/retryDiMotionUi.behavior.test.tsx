// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryDesktopApi,
  DeepInquiryDetailResult,
  DeepInquiryProposalPayload,
  DeepInquiryRunSummary,
  ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import {
  formatModelErrorShortReason,
  formatModelRetryStatusMessage,
  formatModelTerminalError,
  tryFormatModelTerminalError,
  useRetryCountdownSeconds,
} from '../src/shared/utils/modelRetryDisplay';
import { SUPPORTED_LOCALES } from '../src/shared/i18n/locales';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import {
  formatCardPersonaName,
  formatInquiryToolTraceLabel,
  humanizeInquiryNodeText,
} from '../src/features/deep-creative/v2/inquiryStatusFormat';
import {
  DeepInquiryWorkbench,
  deriveRunStatusLamp,
} from '../src/features/deep-creative/v2/DeepInquiryWorkbench';
import { AgentMessages } from '../src/features/agent-panel/AgentMessages';
import { DeepInquiryProposalCard } from '../src/features/agent-panel/DeepInquiryProposalCard';
import { WorkbenchTaskCapsule } from '../src/features/agent-panel/WorkbenchTaskCapsule';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { handleAgentStreamEvent } from '../src/shared/store/agentEvents';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { DI_PROPOSAL_STATES_STORAGE_KEY } from '../src/shared/store/deepInquirySlice';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
if (typeof window !== 'undefined' && typeof window.ResizeObserver !== 'function') {
  Object.defineProperty(window, 'ResizeObserver', {
    value: ResizeObserverStub,
    configurable: true,
    writable: true,
  });
}

const PROJECT_PATH = '/proj/retry-di-motion';
const initialAppState = useAppStore.getState();

function makeT(locale: 'zh-CN' | 'en-US' = 'zh-CN') {
  return (key: string, vars?: Record<string, string | number>) => translate(locale, key, vars);
}

function makeRetryEvent(overrides: Partial<ModelRetryStatusEvent> = {}): ModelRetryStatusEvent {
  return {
    attempt: 2,
    maxRetries: 7,
    delayMs: 5000,
    nextRetryAt: Date.now() + 5000,
    reasonCode: 'acp-empty-turn',
    scope: 'chat',
    ...overrides,
  };
}

function makeRunSummary(overrides: Partial<DeepInquiryRunSummary> = {}): DeepInquiryRunSummary {
  return {
    runId: 'inq-retry-1',
    projectPath: PROJECT_PATH,
    slug: '20261128-retry-test',
    mode: 'research',
    title: '深层设定交叉推演',
    rootQuestion: '如何保持各方势力博弈逻辑自洽？',
    genrePreset: 'worldbuilding-progressive',
    scalePreset: 'standard',
    status: 'running',
    currentPhase: 'cards',
    dualLoopRound: 1,
    activeSistersCount: 2,
    failedCardsCount: 0,
    retryingCardsCount: 0,
    unreadResults: 0,
    pendingAuthorDecisionCount: 0,
    tokensSettled: 42_000,
    unlimitedCeiling: true,
    leaseHealth: 'healthy',
    artifactDirRelPath: 'research/20261128-retry-test',
    sourceSessionId: 'sess-proposal-1',
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_010_000,
    ...overrides,
  };
}

function makeMockBridge(
  detail: DeepInquiryDetailResult,
  runs: DeepInquiryRunSummary[],
): DeepInquiryDesktopApi {
  return {
    createRun: vi.fn().mockResolvedValue({ ok: true, run: runs[0] }),
    listRuns: vi.fn().mockResolvedValue({ ok: true, runs }),
    getRunDetail: vi.fn().mockResolvedValue(detail),
    controlRun: vi.fn().mockResolvedValue({ ok: true, run: runs[0] }),
    sendSteerMessage: vi.fn().mockResolvedValue({ ok: true }),
    markSeen: vi.fn().mockResolvedValue({ ok: true }),
    submitDecision: vi.fn().mockResolvedValue({ ok: true, detail }),
    consultCard: vi.fn().mockResolvedValue({ ok: true }),
    promoteConsultation: vi.fn().mockResolvedValue(detail),
    stageApplyPlan: vi.fn().mockResolvedValue({ ok: true, stagedCount: 0 }),
    startReading: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    runReadingAction: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    listReadingSessions: vi.fn().mockResolvedValue({ ok: true, sessions: [] }),
    getReadingDetail: vi.fn().mockResolvedValue({ ok: true, turns: [] }),
    promoteNoteToInquiry: vi.fn().mockResolvedValue({ ok: true }),
    dispatchCardBoard: vi.fn().mockResolvedValue({
      ok: true,
      runId: 'cb-1',
      boardTitle: 'B',
      status: 'running',
      cards: [],
    }),
    onEvent: vi.fn().mockReturnValue(() => {}),
  };
}

function CountdownProbe({ nextRetryAt }: { nextRetryAt?: number | null }) {
  const secs = useRetryCountdownSeconds(nextRetryAt);
  return <span data-testid="countdown-probe">{secs}</span>;
}

describe('Unified retry UX, Deep Inquiry honesty & jargon sweep, and workbench motion', () => {
  beforeEach(() => {
    cleanup();
    window.localStorage.removeItem(DI_PROPOSAL_STATES_STORAGE_KEY);
    useAppStore.setState({ ...initialAppState, diProposalsById: {} }, true);
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { path: PROJECT_PATH, name: 'TestProj' } as never,
    });
    // Set agentSessionId after currentProject so projectSubscription's runProjectResets does not clear it.
    useAppStore.setState({ agentSessionId: 'sess-1' });
  });

  afterEach(() => {
    vi.useRealTimers();
    delete document.documentElement.dataset.motion;
    cleanup();
    vi.restoreAllMocks();
  });

  describe('1. Friendly model retry & error mapping (zero raw internal codes)', () => {
    it('translates raw ACP / HTTP / stream errors into friendly localized text', () => {
      const tZh = makeT('zh-CN');
      const tEn = makeT('en-US');
      const rawErrors = [
        'pi one-shot: cli-acp-empty-degenerated-turn',
        'cli-acp-network-issue: socket closed',
        'cli-acp-server-overloaded',
        'HTTP 429 Too Many Requests',
        '503 Service Unavailable',
        'UND_ERR_HEADERS_TIMEOUT network timeout',
        'SilentStreamDropError: silent-stream-drop',
      ];
      for (const raw of rawErrors) {
        const zh = formatModelTerminalError(raw, tZh);
        const en = formatModelTerminalError(raw, tEn);
        expect(zh).not.toMatch(/pi one-shot|cli-acp-|UND_ERR_|SilentStreamDropError/i);
        expect(en).not.toMatch(/pi one-shot|cli-acp-|UND_ERR_|SilentStreamDropError/i);
        expect(zh.length).toBeGreaterThan(6);
        expect(en.length).toBeGreaterThan(10);
      }
    });

    it('formats immediate vs countdown retry status and ticks down cleanly without leaked timers', () => {
      const tZh = makeT('zh-CN');
      const nowRetry = formatModelRetryStatusMessage(
        makeRetryEvent({ attempt: 1, maxRetries: 7, delayMs: 0, reasonCode: 'http-429' }),
        0,
        tZh,
      );
      expect(nowRetry).toContain('第 1/7 次');
      expect(nowRetry).toContain('立即重试中');

      const delayedRetry = formatModelRetryStatusMessage(
        makeRetryEvent({ attempt: 3, maxRetries: 7, delayMs: 5000, reasonCode: 'acp-empty-turn' }),
        4,
        tZh,
      );
      expect(delayedRetry).toContain('第 3/7 次');
      expect(delayedRetry).toContain('4s');

      vi.useFakeTimers();
      const setIntervalSpy = vi.spyOn(window, 'setInterval');
      const { rerender } = render(<CountdownProbe nextRetryAt={null} />);
      expect(screen.getByTestId('countdown-probe').textContent).toBe('0');
      expect(setIntervalSpy).not.toHaveBeenCalled();

      const target = Date.now() + 3000;
      rerender(<CountdownProbe nextRetryAt={target} />);
      expect(screen.getByTestId('countdown-probe').textContent).toBe('3');
      act(() => {
        vi.advanceTimersByTime(1100);
      });
      expect(screen.getByTestId('countdown-probe').textContent).toBe('2');
      act(() => {
        vi.advanceTimersByTime(2200);
      });
      expect(screen.getByTestId('countdown-probe').textContent).toBe('0');
    });

    it('renders chat retry bar on model_retry event without Retry Now button, clears on delta, and humanizes terminal error', () => {
      const retry = makeRetryEvent({
        attempt: 2,
        maxRetries: 7,
        delayMs: 5000,
        reasonCode: 'acp-overloaded',
      });
      handleAgentStreamEvent(useAppStore, {
        type: 'model_retry',
        sessionId: 'sess-1',
        projectPath: PROJECT_PATH,
        data: retry,
      });

      const { rerender } = render(<AgentMessages messages={[]} loading={true} error={null} />);
      const bar = screen.getByTestId('agent-model-retry-bar');
      expect(bar.textContent).toContain('第 2/7 次');
      expect(bar.textContent).toContain('服务端繁忙');
      expect(bar.querySelector('button')).toBeNull();

      // Normal streaming delta clears retry state automatically
      handleAgentStreamEvent(useAppStore, {
        type: 'delta',
        sessionId: 'sess-1',
        projectPath: PROJECT_PATH,
        data: { messageId: 'm-live', channel: 'text', delta: '恢复输出' },
      });
      rerender(
        <AgentMessages
          messages={useAppStore.getState().agentMessages}
          loading={true}
          error={null}
        />,
      );
      expect(screen.queryByTestId('agent-model-retry-bar')).toBeNull();

      // Raw ACP terminal error renders friendly copy in error strip
      rerender(
        <AgentMessages
          messages={[]}
          loading={false}
          error="pi one-shot: cli-acp-empty-degenerated-turn"
        />,
      );
      expect(document.body.textContent).toContain('模型多次返回空内容');
      expect(document.body.textContent).not.toContain('cli-acp-empty-degenerated-turn');
    });

    it('maps acp-spike-terminal-with-pending-tool honestly without false retry claims across all 10 locales', () => {
      const tZh = makeT('zh-CN');
      const tEn = makeT('en-US');

      for (const err of [
        'acp-spike-terminal-with-pending-tool',
        new Error('acp-spike-terminal-with-pending-tool'),
        'pi one-shot: acp-spike-terminal-with-pending-tool',
      ]) {
        const zh = formatModelTerminalError(err, tZh);
        const en = formatModelTerminalError(err, tEn);
        expect(tryFormatModelTerminalError(err, tZh)).toBe(zh);
        expect(formatModelErrorShortReason(err, tZh)).toBe(zh);

        expect(zh).toContain('未触发自动重试');
        expect(zh).not.toContain('自动重试后仍未成功');
        expect(zh).not.toContain('acp-spike-terminal-with-pending-tool');

        expect(en).toContain('no automatic retry');
        expect(en).not.toContain('after automatic retries');
        expect(en).not.toContain('acp-spike-terminal-with-pending-tool');
      }

      render(
        <AgentMessages
          messages={[]}
          loading={false}
          error="acp-spike-terminal-with-pending-tool"
        />,
      );
      expect(document.body.textContent).toContain('未触发自动重试');
      expect(document.body.textContent).not.toContain('自动重试后仍未成功');
      expect(document.body.textContent).not.toContain('acp-spike-terminal-with-pending-tool');

      // Verify all 10 locales carry the 3 new Bug C keys with non-empty localized copy
      const i18nRoot = resolve(__dirname, '../src/shared/i18n');
      for (const locale of SUPPORTED_LOCALES) {
        const doc = loadYamlDocument(
          readFileSync(resolve(i18nRoot, locale, 'agent.yaml'), 'utf8'),
        ) as {
          agent?: {
            errorAskAuthorAborted?: unknown;
            errorToolAborted?: unknown;
            modelRetry?: Record<string, unknown>;
          };
        };
        expect(typeof doc.agent?.errorAskAuthorAborted, `${locale} errorAskAuthorAborted`).toBe(
          'string',
        );
        expect(String(doc.agent?.errorAskAuthorAborted).trim().length).toBeGreaterThan(0);
        expect(typeof doc.agent?.errorToolAborted, `${locale} errorToolAborted`).toBe('string');
        expect(String(doc.agent?.errorToolAborted).trim().length).toBeGreaterThan(0);
        const pendingToolCopy = doc.agent?.modelRetry?.terminal_acpPendingToolInterrupted;
        expect(typeof pendingToolCopy, `${locale} terminal_acpPendingToolInterrupted`).toBe(
          'string',
        );
        expect(String(pendingToolCopy).trim().length).toBeGreaterThan(10);
        expect(String(pendingToolCopy)).not.toContain('acp-spike-terminal-with-pending-tool');
      }
    });
  });

  describe('2. Deep Inquiry honest status lamps, DAG sync, card lockout & jargon cleanup', () => {
    it('grades run status lamps honestly for partial error, retrying, and unhealthy lease', () => {
      const tZh = makeT('zh-CN');
      const partialLamp = deriveRunStatusLamp(
        makeRunSummary({ status: 'running', activeSistersCount: 2, failedCardsCount: 1 }),
        tZh,
      );
      expect(partialLamp.tier).toBe('p0');
      expect(partialLamp.lampClass).toContain('di-status-lamp--partial-error');
      expect(partialLamp.label).toBe('推进中 · 1/3 路异常');
      expect(partialLamp.label).not.toContain('专家协同推进中');

      const retryLamp = deriveRunStatusLamp(
        makeRunSummary({ status: 'running', retryingCardsCount: 1 }),
        tZh,
        {
          cards: [
            {
              cardId: 'c-r',
              runId: 'inq-retry-1',
              nodeId: 'n-1',
              sisterId: 's-1',
              sisterPersona: '考据官',
              question: 'Q',
              status: 'retrying',
              retryState: makeRetryEvent({ attempt: 3, maxRetries: 7, delayMs: 5000 }),
              updatedAtMs: Date.now(),
            },
          ],
          remainingSeconds: 4,
        },
      );
      expect(retryLamp.lampClass).toContain('di-status-lamp--retrying');
      expect(retryLamp.label).toContain('3/7');
      expect(retryLamp.label).toContain('4s');

      const interruptedLamp = deriveRunStatusLamp(makeRunSummary({ status: 'interrupted' }), tZh);
      expect(interruptedLamp.tier).toBe('p0');
      expect(interruptedLamp.label).toContain('连接已中断');

      const staleLeaseLamp = deriveRunStatusLamp(
        makeRunSummary({ status: 'running', leaseHealth: 'stale' as never }),
        tZh,
      );
      expect(staleLeaseLamp.tier).toBe('p0');
      expect(staleLeaseLamp.label).toContain('连接已中断');
    });

    it('cleans tool traces, persona IDs, DAG node jargon, and legacy YAML terms', () => {
      const tZh = makeT('zh-CN');
      const tEn = makeT('en-US');

      expect(formatInquiryToolTraceLabel('novel_context: 1 items (H-gate filtered 0)', tZh)).toBe(
        '故事上下文 · 1 项',
      );
      expect(formatInquiryToolTraceLabel('search_craft: 3 items (H-gate=0, adult=0)', tZh)).toBe(
        '手艺库参考 · 3 项',
      );
      expect(formatInquiryToolTraceLabel('web_search(auto): 4 hits', tZh)).toBe('联网检索 · 4 条');
      expect(formatInquiryToolTraceLabel('wiki_search(moegirl): 2 hits', tZh)).toBe(
        '百科考据 · 2 条',
      );
      expect(formatInquiryToolTraceLabel('novel_context: 2 items (H-gate filtered 1)', tEn)).toBe(
        'Story context · 2',
      );

      expect(formatCardPersonaName('原典考据与页码核验官 (lore-canon-verifier)')).toBe(
        '原典考据与页码核验官',
      );

      const joinNode = humanizeInquiryNodeText(
        { title: '平行卡片汇流 (Join)', question: '合并各路发现' },
        tZh,
      );
      expect(joinNode.title).toBe('专家结论汇流');

      const auditNode = humanizeInquiryNodeText(
        {
          title: '回答森林 covered_by 对账',
          question: '核查所有子问题是否具备经 SHA-256 校验的卡片交付支撑',
        },
        tZh,
      );
      expect(auditNode.title).toBe('依据完整性核对');
      expect(auditNode.question).toBe('核查各子问题是否均有完整可靠的专家依据');

      expect(tZh('deepCreative.v2.modeRead')).toBe('深度共读');
      expect(tEn('deepCreative.v2.modeRead')).toBe('Deep Read');
      expect(tZh('deepCreative.v2.sisters.steerLabel')).toBe('运行中随时插话纠偏');
      expect(tZh('deepCreative.v2.sisters.receiptInjected')).toBe('专家已读入上下文');
      expect(tEn('deepCreative.v2.sisters.receiptInjected')).toBe('Expert read into context');
      expect(tZh('deepCreative.v2.sisters.steerPlaceholder')).not.toContain('安全工具步');
      expect(tZh('deepCreative.v2.sisters.receiptQueued')).toBe('已排队（将在下一步纳入）');
      expect(tZh('deepCreative.v2.dag.phasePlan')).toBe('① 规划');
      expect(tZh('deepCreative.v2.dag.phaseCards')).toBe('② 并行分析');
      expect(tZh('deepCreative.v2.dag.phaseConclusion')).toBe('③ 综合核对');
      expect(tZh('deepCreative.v2.dag.phaseRedTeam')).toBe('④ 独立复核');
    });

    it('shows partial-error alert, DAG error/retry badges, friendly card error, blocks steer on failed card, and marks queued receipt undelivered', async () => {
      const run = makeRunSummary({
        status: 'running',
        activeSistersCount: 1,
        failedCardsCount: 1,
        retryingCardsCount: 1,
      });
      const detail: DeepInquiryDetailResult = {
        ok: true,
        run,
        nodes: [
          {
            nodeId: 'n-err',
            runId: run.runId,
            kind: 'card_pack',
            depth: 1,
            status: 'running',
            title: '平行卡片汇流 (Join)',
            question: '核查所有子问题是否具备经 SHA-256 校验的卡片交付支撑',
            coveredByCardIds: ['c-err'],
            updatedAtMs: Date.now(),
          },
          {
            nodeId: 'n-retry',
            runId: run.runId,
            kind: 'red_team',
            depth: 2,
            status: 'retrying',
            title: '回答森林 covered_by 对账',
            question: '独立复核',
            coveredByCardIds: ['c-retry'],
            retryState: makeRetryEvent({ attempt: 4, maxRetries: 7, delayMs: 5000 }),
            updatedAtMs: Date.now(),
          },
        ],
        edges: [{ fromNodeId: 'n-err', toNodeId: 'n-retry', edgeKind: 'depends_on' }],
        cards: [
          {
            cardId: 'c-err',
            runId: run.runId,
            nodeId: 'n-err',
            sisterId: 'lore-canon-verifier',
            sisterPersona: '原典考据与页码核验官 (lore-canon-verifier)',
            question: '核查页码',
            status: 'error',
            errorReason: 'pi one-shot: cli-acp-empty-degenerated-turn',
            toolTraceSummary: [
              'novel_context: 1 items (H-gate filtered 0)',
              'search_craft: 3 items (H-gate=0, adult=0)',
            ],
            updatedAtMs: Date.now(),
          },
          {
            cardId: 'c-retry',
            runId: run.runId,
            nodeId: 'n-retry',
            sisterId: 'sister-02',
            sisterPersona: '剧情张力审查官',
            question: '核查冲突',
            status: 'retrying',
            retryState: makeRetryEvent({ attempt: 4, maxRetries: 7, delayMs: 5000 }),
            updatedAtMs: Date.now(),
          },
        ],
        contradictions: [],
        divergenceOptions: [],
        consultations: [],
        steerReceipts: [
          {
            steerId: 'st-stale',
            runId: run.runId,
            targetCardId: 'c-err',
            intent: 'follow_up',
            message: '请补查第三章细节',
            status: 'queued',
            createdAtMs: Date.now(),
            updatedAtMs: Date.now(),
          },
        ],
        sources: [],
      };

      const bridge = makeMockBridge(detail, [run]);
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        deepInquiry: bridge,
      };
      useAppStore.setState({
        diCurrentRunId: run.runId,
        diCurrentDetail: detail,
        diRuns: [run],
      });

      render(<DeepInquiryWorkbench onSwitchLegacy={vi.fn()} />);

      // Top partial-error alert banner & honest lease badge (running MUST NOT show resume button)
      const alertBanner = await screen.findByTestId('di-partial-error-banner');
      expect(alertBanner.textContent).toContain('1/2 路专家异常');
      expect(alertBanner.textContent).toContain('模型多次返回空内容');
      expect(alertBanner.textContent).not.toContain('cli-acp-empty-degenerated-turn');
      expect(screen.queryByTestId('di-partial-resume-btn')).toBeNull();
      expect(screen.getByTestId('di-lease-health-badge').textContent).toBe('推进中 · 1/2 路异常');

      // Default DAG view shows error & retry badges directly + cleaned node titles/questions
      expect(screen.getByTestId('di-dag-node-error-badge')).toBeTruthy();
      expect(screen.getByTestId('di-dag-node-retry-badge').textContent).toContain('4/7');
      expect(document.body.textContent).toContain('专家结论汇流');
      expect(document.body.textContent).toContain('依据完整性核对');
      expect(document.body.textContent).not.toContain('covered_by');

      // Click jump-to-error-card button -> opens failed expert card directly
      fireEvent.click(screen.getByTestId('di-jump-first-error-card'));

      const errorBox = await screen.findByTestId('di-card-error-box');
      expect(errorBox.textContent).toContain('模型多次返回空内容');
      expect(errorBox.textContent).not.toContain('cli-acp-empty-degenerated-turn');

      // Persona stripped of internal ID & sisterId badge hidden; tool traces formatted cleanly
      expect(document.body.textContent).toContain('原典考据与页码核验官');
      expect(document.body.textContent).not.toContain('lore-canon-verifier');
      expect(document.body.textContent).toContain('故事上下文 · 1 项');
      expect(document.body.textContent).toContain('手艺库参考 · 3 项');
      expect(document.body.textContent).not.toContain('H-gate');
      expect(document.body.textContent).not.toContain('adult=0');

      // Steer box hidden on terminal error card, replaced by clear disabled notice,
      // and historical queued receipt honestly shows undelivered stopped status
      expect(screen.queryByTestId('di-sister-steer-box')).toBeNull();
      expect(screen.getByTestId('di-sister-steer-disabled').textContent).toContain(
        '该专家已停止运行，无法继续插话',
      );
      expect(screen.getByTestId('di-steer-receipts').textContent).toContain('专家已停止，未送达');
      expect(screen.getByTestId('di-steer-receipts').textContent).not.toContain('安全步点');

      // Live card-retrying stream event updates card immediately and displays retry banner
      act(() => {
        useAppStore.getState().diApplyStreamEvent({
          projectPath: PROJECT_PATH,
          runId: run.runId,
          kind: 'card-retrying',
          cardId: 'c-retry',
          nodeId: 'n-retry',
          retryState: makeRetryEvent({
            attempt: 6,
            maxRetries: 7,
            delayMs: 0,
            reasonCode: 'http-429',
          }),
          timestampMs: Date.now(),
        });
      });
      expect(
        useAppStore.getState().diCurrentDetail?.cards.find((c) => c.cardId === 'c-retry')
          ?.retryState?.attempt,
      ).toBe(6);

      // Race protection (#431): sending steer to a card that terminated server-side returns
      // errorCode === 'card-already-terminated' -> surfaces friendly disabled notice and refreshes detail.
      (bridge.sendSteerMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: false,
        errorCode: 'card-already-terminated',
        error: 'Card already terminated',
      });
      fireEvent.click(screen.getByRole('tab', { name: '剧情张力审查官' }));
      const steerInput = await screen.findByPlaceholderText(/将在下一步自动纳入/);
      fireEvent.change(steerInput, { target: { value: '请改为分析反派动机' } });
      fireEvent.keyDown(steerInput, { key: 'Enter' });
      const rejected = await screen.findByTestId('di-sister-steer-rejected');
      expect(rejected.textContent).toContain('该专家已停止运行，无法继续插话');
      expect(bridge.getRunDetail).toHaveBeenCalled();
    });

    it('auto-detects existing Deep Inquiry run for idle legacy proposal cards', () => {
      const existingRun = makeRunSummary({
        runId: 'inq-existing-99',
        sourceSessionId: 'sess-legacy',
        title: '宗门暗杀动机推演',
        rootQuestion: '三方刺客如何互相利用？',
      });
      useAppStore.setState({
        agentSessionId: 'sess-legacy',
        diRuns: [existingRun],
        diProposalsById: {},
      });

      const proposal: DeepInquiryProposalPayload = {
        proposalId: 'prop-old-1',
        title: '宗门暗杀动机推演',
        reasonSummary: '涉及多方动机交叉',
        rootQuestion: '三方刺客如何互相利用？',
        genrePreset: 'mystery-asymmetry',
        estimatedMinutes: 4,
        suggestedSisters: 3,
      };

      render(<DeepInquiryProposalCard proposal={proposal} messageId="msg-old-1" />);
      expect(document.querySelector('[data-proposal-confirm="prop-old-1"]')).toBeNull();
      const openBtn = document.querySelector('[data-proposal-open-run="inq-existing-99"]');
      expect(openBtn).toBeTruthy();
    });

    it('renders clickable di-partial-resume-btn and ActivityLeaseBar resume when settled partial (including shadow-branch pause with all DAG nodes completed)', async () => {
      const partialRun = makeRunSummary({
        runId: 'inq-partial-shadow-1',
        status: 'partial',
        failedCardsCount: 0,
        activeSistersCount: 0,
      });
      const detail: DeepInquiryDetailResult = {
        ok: true,
        run: partialRun,
        nodes: [
          {
            nodeId: 'n-done',
            runId: partialRun.runId,
            kind: 'explore',
            depth: 1,
            status: 'completed',
            title: '已完成节点',
            question: '核心核查',
            coveredByCardIds: ['c-done'],
            updatedAtMs: Date.now(),
          },
        ],
        edges: [],
        cards: [
          {
            cardId: 'c-done',
            runId: partialRun.runId,
            nodeId: 'n-done',
            sisterId: 'sister-01',
            sisterPersona: '剧情审校官',
            question: '核查主线',
            status: 'completed',
            updatedAtMs: Date.now(),
          },
        ],
        contradictions: [],
        divergenceOptions: [],
        consultations: [],
        steerReceipts: [],
        sources: [],
      };

      const bridge = makeMockBridge(detail, [partialRun]);
      (window as unknown as { closureDesktop: Record<string, unknown> }).closureDesktop = {
        deepInquiry: bridge,
      };
      useAppStore.setState({
        diCurrentRunId: partialRun.runId,
        diCurrentDetail: detail,
        diRuns: [partialRun],
      });

      render(<DeepInquiryWorkbench onSwitchLegacy={vi.fn()} />);

      expect(await screen.findByTestId('di-partial-error-banner')).toBeTruthy();
      const resumeBtn = screen.getByTestId('di-partial-resume-btn');
      expect(resumeBtn).toBeTruthy();

      // Top ActivityLeaseBar also exposes resume action in partial state
      const leaseBar = screen.getByTestId('di-activity-lease-bar');
      expect(leaseBar.textContent).toContain('继续推进');

      fireEvent.click(resumeBtn);
      await waitFor(() => {
        expect(bridge.controlRun).toHaveBeenCalledWith({
          projectPath: PROJECT_PATH,
          runId: 'inq-partial-shadow-1',
          action: 'resume',
        });
      });
    });
  });

  describe('3. Top background activity capsule honesty', () => {
    it('surfaces partial error and retry attempt in WorkbenchTaskCapsule summary', () => {
      useAppStore.setState({
        diRuns: [makeRunSummary({ status: 'running', failedCardsCount: 1, activeSistersCount: 2 })],
        modelRetryBySession: {},
        activeSessionRunning: false,
      });

      const { rerender } = render(
        <WorkbenchTaskCapsule
          locale="zh-CN"
          onInspectChild={vi.fn()}
          onOpenDeepCreative={vi.fn()}
          onShowAll={vi.fn()}
        />,
      );
      expect(document.querySelector('.wb-task-capsule')?.textContent).toContain('部分异常');

      act(() => {
        useAppStore.setState({
          diRuns: [],
          activeSessionRunning: true,
          modelRetryBySession: {
            'sess-1': makeRetryEvent({ attempt: 5, maxRetries: 7 }),
          },
        });
      });
      rerender(
        <WorkbenchTaskCapsule
          locale="zh-CN"
          onInspectChild={vi.fn()}
          onOpenDeepCreative={vi.fn()}
          onShowAll={vi.fn()}
        />,
      );
      expect(document.querySelector('.wb-task-capsule')?.textContent).toContain('重试中 5/7');
    });
  });

  describe('4. Workbench expand/collapse symmetric motion CSS & layout wiring', () => {
    it('defines symmetric close & unexpand keyframes and covers both in reduced motion CSS', () => {
      const workspaceCss = readFileSync(
        resolve(__dirname, '../src/shared/styles/layout/workspace.css'),
        'utf8',
      );
      const motionCss = readFileSync(resolve(__dirname, '../src/shared/styles/motion.css'), 'utf8');

      expect(workspaceCss).toContain('@keyframes closure-workspace-sidebar-open');
      expect(workspaceCss).toContain('@keyframes closure-workspace-sidebar-close');
      expect(workspaceCss).toContain('@keyframes closure-workspace-agent-close');
      expect(workspaceCss).toMatch(
        /\.workspace-agent-pane--closing\s*\{[^}]*closure-workspace-agent-close[^}]*forwards/,
      );
      expect(workspaceCss).toContain('@keyframes closure-workspace-workbench-unexpand');
      expect(workspaceCss).toMatch(
        /\.workspace-agent-pane--unexpanding\s*\{[^}]*closure-workspace-workbench-unexpand/,
      );

      // M2 zero per-frame layout reflow: no grid-template-columns / padding-left / width / margin-left / border-width animations
      expect(workspaceCss).not.toMatch(/transition:\s*[^;]*grid-template-columns/);
      expect(workspaceCss).not.toMatch(/\.workspace-body--sidebar-motion\s*>\s*\.workspace-row/);
      expect(workspaceCss).not.toMatch(
        /\.workspace-agent-pane--motion\s*\{[^}]*(?:\bwidth\b|\bborder-width\b)/,
      );
      for (const kfName of [
        'closure-workspace-sidebar-open',
        'closure-workspace-sidebar-close',
        'closure-workspace-agent-open',
        'closure-workspace-agent-close',
        'closure-workspace-workbench-expand',
        'closure-workspace-workbench-unexpand',
      ]) {
        const match = workspaceCss.match(
          new RegExp(`@keyframes\\s+${kfName}\\s*\\{[\\s\\S]*?\\n\\}`),
        );
        expect(match?.[0], `missing @keyframes ${kfName}`).toBeTruthy();
        expect(match![0]).not.toMatch(/\b(?:width|margin-left|padding-left|border-width)\s*:/);
        expect(match![0]).toMatch(/\btransform\s*:/);
      }

      expect(motionCss).toContain('.workspace-sidebar--closing');
      expect(motionCss).toContain('.icon-rail--motion');
      expect(motionCss).toContain('.workspace-agent-pane--closing');
      expect(motionCss).toContain('.workspace-agent-pane--unexpanding');
    });

    it('keeps pane width stable during closing animation and applies unexpanding class when leaving fullscreen', () => {
      vi.useFakeTimers();
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };
      Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true });
      useAppStore.setState({
        activePage: 'overview',
        currentProject: null,
        agentPanelOpen: true,
        agentPanelWidth: 380,
        agentExpanded: false,
        projectTreeOpen: false,
        mainView: 'page',
        openFiles: [],
        activeFilePath: null,
        splitDirection: 'none',
        splitFilePath: null,
        bottomPanelOpen: false,
      } as never);

      render(<WorkspaceLayout />);
      const pane = () => document.querySelector('.workspace-agent-pane') as HTMLElement;

      // Closing docked workbench keeps non-zero width while closing animation runs
      act(() => {
        useAppStore.setState({ agentPanelOpen: false } as never);
      });
      expect(pane()).toHaveClass('workspace-agent-pane--closing');
      expect(pane().style.width).not.toBe('0px');

      act(() => {
        vi.advanceTimersByTime(320);
      });
      expect(pane()).toHaveClass('workspace-agent-pane--collapsed');
      expect(pane().style.width).toBe('0px');

      // Open -> expand -> unexpand applies workspace-agent-pane--unexpanding symmetrically
      act(() => {
        useAppStore.setState({ agentPanelOpen: true } as never);
      });
      act(() => {
        vi.advanceTimersByTime(320);
      });
      act(() => {
        useAppStore.setState({ agentExpanded: true } as never);
      });
      expect(pane()).toHaveClass('workspace-agent-pane--expanding');
      act(() => {
        vi.advanceTimersByTime(320);
      });

      act(() => {
        useAppStore.setState({ agentExpanded: false } as never);
      });
      expect(pane()).toHaveClass('workspace-agent-pane--unexpanding');
      act(() => {
        vi.advanceTimersByTime(320);
      });
      expect(pane()).not.toHaveClass('workspace-agent-pane--unexpanding');
    });
  });
});
