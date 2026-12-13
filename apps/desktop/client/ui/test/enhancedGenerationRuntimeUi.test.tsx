import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnhancedRuntimeSourceRating } from '@closure/shared-contracts';
import {
  EnhancedGoalStatusStrip,
  ContentRatingBadge,
  findChapterSourceRating,
  type EnhancedGoalStripEntry,
} from '../src/shared/components/enhanced';

// Controlled components need only the locale; keep unrelated app workflows and
// their native bridges out of this contract test. Fluent/i18n remain real.
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: (selector: (state: { resolvedLocale: string }) => unknown) =>
    selector({ resolvedLocale: 'en-US' }),
}));

const operation = {
  projectPath: '/synthetic-project',
  sessionId: 'native-test-session',
  originalRequestId: 'original-request',
};
const ref = { operation, goalKey: 'host-issued-test-goal' };
function entry(changes: Partial<EnhancedGoalStripEntry> = {}): EnhancedGoalStripEntry {
  return {
    goal: {
      ref,
      family: 'write',
      running: false,
      completed: false,
      stage: 'resource-paused',
      publication: 'pending',
      revision: 3,
      canContinue: true,
      reasonCode: 'yield',
    },
    busy: null,
    onContinue: vi.fn(async () => {}),
    onCancel: vi.fn(async () => {}),
    ...changes,
  };
}
function wrapper({ children }: { children: ReactNode }) {
  return <FluentProvider theme={webLightTheme}>{children}</FluentProvider>;
}
function rating(
  status: EnhancedRuntimeSourceRating['status'] = 'current',
): EnhancedRuntimeSourceRating {
  const hash = 'a'.repeat(64);
  return {
    observationId: 'source-observation',
    targetKind: 'source',
    source: {
      work: { namespace: 'project', workId: 'synthetic-work', registryId: '00001' },
      domain: 'chapter-file',
      sourceId: 'actual-chapter',
      clock: 'chapter-file-sha',
      revision: hash,
      contentHash: hash,
    },
    status,
    ...(status === 'current' ? { levels: { sex: 'S4' as const, violence: 'V1' as const } } : {}),
    complete: status === 'current',
    cache: 'hit',
    rubricVersion: 'closure-content-v1',
    observedAt: '2026-11-13T00:00:00Z',
    // A stale observation can retain historical full coverage without retaining
    // current source qualification. Unknown has no claimed covered units.
    coverage: {
      scopeId: 'whole-source',
      unit: 'characters',
      totalUnits: 20,
      ranges: status === 'unknown' ? [] : [{ start: 0, end: 20 }],
      modalities: ['text'],
      method: 'whole-source',
      complete: status !== 'unknown',
      gaps: status === 'unknown' ? ['context-limit'] : [],
    },
  };
}
afterEach(cleanup);

describe('controlled enhanced runtime author actions', () => {
  it('keeps Cancel and its confirmation available during Continue while disabling duplicate Continue', async () => {
    const user = userEvent.setup(),
      value = entry({ busy: 'continue' });
    render(<EnhancedGoalStatusStrip entry={value} locale="en-US" />, { wrapper });
    const continuing = screen.getByRole('button', { name: 'Continuing…' });
    expect(continuing).toBeDisabled();
    await user.click(continuing);
    expect(value.onContinue).not.toHaveBeenCalled();
    const cancel = screen.getByRole('button', { name: 'Cancel', exact: true });
    expect(cancel).toBeEnabled();
    await user.click(cancel);
    const confirm = screen.getByRole('button', { name: 'Confirm cancel', exact: true });
    expect(confirm).toBeEnabled();
    expect(value.onCancel).not.toHaveBeenCalled();
    await user.click(confirm);
    await waitFor(() => expect(value.onCancel).toHaveBeenCalledExactlyOnceWith());
  });

  it('immediately follows canContinue false→true on the same goal instead of permanently latching disabled', async () => {
    const user = userEvent.setup(),
      value = entry();
    const mounted = render(
      <EnhancedGoalStatusStrip
        entry={{ ...value, goal: { ...value.goal, canContinue: false } }}
        locale="en-US"
      />,
      { wrapper },
    );
    expect(screen.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
    mounted.rerender(<EnhancedGoalStatusStrip entry={value} locale="en-US" />);
    const continuing = screen.getByRole('button', { name: 'Continue', exact: true });
    expect(continuing).toBeEnabled();
    await user.click(continuing);
    await waitFor(() => expect(value.onContinue).toHaveBeenCalledExactlyOnceWith());
    expect(value.onCancel).not.toHaveBeenCalled();
  });

  it('offers no Continue or Cancel for a cancelled goal', () => {
    const value = entry();
    render(
      <EnhancedGoalStatusStrip
        entry={{
          ...value,
          goal: { ...value.goal, stage: 'cancelled', canContinue: false, reasonCode: 'cancelled' },
        }}
        locale="en-US"
      />,
      { wrapper },
    );
    expect(screen.queryByRole('button', { name: /continue|cancel/i })).toBeNull();
    expect(screen.getByTestId('enhanced-goal-status-strip')).toHaveTextContent('Cancelled');
    expect(value.onContinue).not.toHaveBeenCalled();
    expect(value.onCancel).not.toHaveBeenCalled();
  });

  it('supports Continue workflow on completed confirmed write/revise goals only when originalWorkflowPending && canContinue, while keeping Cancel forbidden even during Continue', async () => {
    const user = userEvent.setup();
    const onContinue = vi.fn(async () => {});
    const onCancel = vi.fn(async () => {});
    const completedPending = entry({
      onContinue,
      onCancel,
      goal: {
        ref,
        family: 'write',
        running: false,
        completed: true,
        stage: 'normal',
        publication: 'confirmed',
        revision: 6,
        canContinue: false,
        originalWorkflowPending: true,
      },
    });

    const mounted = render(<EnhancedGoalStatusStrip entry={completedPending} locale="en-US" />, {
      wrapper,
    });
    // Completed goal fact and notice stay accurate; Continue stays closed while canContinue is false.
    expect(screen.getByTestId('enhanced-goal-status-strip')).toHaveAttribute(
      'data-goal-completed',
      'true',
    );
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('Goal completed');
    expect(screen.getByTestId('enhanced-original-workflow-notice')).toHaveTextContent(
      'Current goal is completed and confirmed; follow-up steps in the original workflow await continuation (the completed goal will not be re-run).',
    );
    expect(screen.queryByRole('button', { name: /continue|cancel/i })).toBeNull();
    expect(screen.queryByTestId('enhanced-goal-budget')).toBeNull();

    // Dynamic false -> true on canContinue opens Continue workflow (and revise family works identically), with Cancel still absent.
    mounted.rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...completedPending,
          goal: { ...completedPending.goal, family: 'revise', canContinue: true },
        }}
        locale="en-US"
      />,
    );
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('Goal completed');
    const continueBtn = screen.getByRole('button', { name: 'Continue workflow', exact: true });
    expect(continueBtn).toBeEnabled();
    expect(screen.queryByRole('button', { name: /cancel/i })).toBeNull();
    await user.click(continueBtn);
    await waitFor(() => expect(onContinue).toHaveBeenCalledExactlyOnceWith());
    expect(onCancel).not.toHaveBeenCalled();

    // While busy === 'continue' on a completed originalWorkflowPending goal, Continue disables and Cancel remains forbidden.
    mounted.rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...completedPending,
          busy: 'continue',
          goal: { ...completedPending.goal, canContinue: true },
        }}
        locale="zh-CN"
      />,
    );
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('已完成目标');
    expect(screen.getByTestId('enhanced-original-workflow-notice')).toHaveTextContent(
      '当前目标已完成并确认落盘，原流程后续步骤待继续完成（不会重跑已完成的目标）。',
    );
    expect(screen.getByRole('button', { name: '正在继续…', exact: true })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /取消|cancel/i })).toBeNull();

    // Ordinary completed, originalWorkflowPending=false, unconfirmed publication, or unsupported families never expose Continue or Cancel.
    for (const disqualified of [
      { ...completedPending.goal, originalWorkflowPending: false, canContinue: false },
      { ...completedPending.goal, originalWorkflowPending: undefined, canContinue: false },
      {
        ...completedPending.goal,
        originalWorkflowPending: true,
        publication: 'pending' as const,
        canContinue: true,
      },
      {
        ...completedPending.goal,
        originalWorkflowPending: true,
        family: 'chat' as const,
        canContinue: true,
      },
    ]) {
      mounted.rerender(
        <EnhancedGoalStatusStrip
          entry={{ ...completedPending, goal: disqualified }}
          locale="zh-CN"
        />,
      );
      expect(screen.queryByRole('button', { name: /继续|取消|continue|cancel/i })).toBeNull();
      expect(screen.queryByTestId('enhanced-original-workflow-notice')).toBeNull();
    }
  });
});

describe('source rating and private candidate presentation', () => {
  it.each(['stale', 'unknown'] as const)(
    '%s source never displays an invented S0/V0, including opened details',
    async (status) => {
      const user = userEvent.setup();
      render(<ContentRatingBadge rating={rating(status)} density="header" locale="en-US" />, {
        wrapper,
      });
      const badge = screen.getByRole('button', { name: /Content rating:/ });
      expect(badge).not.toHaveTextContent(/S0|V0/);
      await user.click(badge);
      const details = await screen.findByTestId('content-rating-popover');
      expect(details).toHaveTextContent('Source: Chapter manuscript');
      expect(details).toHaveTextContent(
        status === 'stale' ? 'Full coverage · 20 / 20 chars' : 'Partial coverage · 0 / 20 chars',
      );
      expect(details).not.toHaveTextContent(/S0|V0/);
      expect(within(details).queryByText('Sexual content', { exact: true })).toBeNull();
      expect(within(details).queryByRole('button')).toBeNull();
    },
  );

  it('shows both real current axes and actual coverage in read-only details', async () => {
    const user = userEvent.setup();
    render(<ContentRatingBadge rating={rating()} locale="en-US" />, { wrapper });
    const badge = screen.getByRole('button', { name: /Content rating:/ });
    expect(badge).toHaveTextContent('Sex S4 · Viol V1');
    await user.click(badge);
    const details = await screen.findByTestId('content-rating-popover');
    expect(details).toHaveTextContent('S4 · Graphic');
    expect(details).toHaveTextContent('V1 · Mild conflict');
    expect(details).toHaveTextContent('Full coverage · 20 / 20 chars');
    expect(within(details).queryByRole('button')).toBeNull();
  });

  it('renders a candidate-only check as a goal summary, with no source badge or made-up source rating', () => {
    render(
      <EnhancedGoalStatusStrip
        entry={entry({
          ratings: {
            status: 'available',
            ref,
            sources: [],
            candidateSummaries: [{ status: 'current', complete: true, cache: 'hit' }],
          },
        })}
        locale="en-US"
      />,
      { wrapper },
    );
    expect(screen.getByTestId('enhanced-candidate-summary')).toHaveTextContent(
      'Candidate rule check complete (1)',
    );
    expect(screen.queryByTestId('content-rating-badge')).toBeNull();
    expect(screen.queryByText('Goal source ratings', { exact: true })).toBeNull();
    expect(screen.getByTestId('enhanced-goal-status-strip')).not.toHaveTextContent(/S0|V0/);
  });
});

describe('missing budget observations are unknown, explicit zero is a measured zero', () => {
  // These are ordinary assertions, not expected-failure tests. The current UI's
  // missing-known ?? 0 rendering is a product defect for the visible UI owner.
  it.each([
    ['tokens', 'Tokens'],
    ['billableRequests', 'Billable requests'],
    ['decisions', 'Decision questions'],
  ] as const)('does not label missing known %s as zero used', (dimension, label) => {
    const value = entry();
    render(
      <EnhancedGoalStatusStrip
        compact
        entry={{
          ...value,
          goal: {
            ...value.goal,
            reasonCode: 'budget-paused',
            budget: {
              caps: { [dimension]: 100 },
              known: {},
              held: {},
              hasUnknown: true,
              hasViolation: true,
            },
          },
        }}
        locale="en-US"
      />,
      { wrapper },
    );
    const budget = screen.getByTestId('enhanced-goal-budget');
    expect(budget).toHaveTextContent(label);
    expect(budget).toHaveTextContent('100');
    expect(budget).not.toHaveTextContent(`${label} 0 / 100`);
  });

  it('keeps unreported USD unknown while showing separately reported EUR, with no invented zero or conversion', () => {
    const value = entry();
    render(
      <EnhancedGoalStatusStrip
        compact
        entry={{
          ...value,
          goal: {
            ...value.goal,
            reasonCode: 'budget-paused',
            budget: {
              caps: { moneyMicros: { USD: 1_000_000, EUR: 2_000_000 } },
              known: { moneyMicros: { EUR: 250_000 } },
              held: {},
              hasUnknown: true,
              hasViolation: true,
            },
          },
        }}
        locale="en-US"
      />,
      { wrapper },
    );
    const budget = screen.getByTestId('enhanced-goal-budget');
    expect(budget).toHaveTextContent('Cost (EUR) 0.25 / 2.00');
    expect(budget).toHaveTextContent('Cost (USD)');
    expect(budget).toHaveTextContent('1.00');
    expect(budget).not.toHaveTextContent('Cost (USD) 0.00 / 1.00');
  });

  it('preserves explicitly reported zero counts and zero money as real zero values', () => {
    const value = entry();
    render(
      <EnhancedGoalStatusStrip
        compact
        entry={{
          ...value,
          goal: {
            ...value.goal,
            reasonCode: 'budget-paused',
            budget: {
              caps: { tokens: 100, moneyMicros: { USD: 1_000_000 } },
              known: { tokens: 0, moneyMicros: { USD: 0 } },
              held: {},
              hasUnknown: false,
              hasViolation: true,
            },
          },
        }}
        locale="en-US"
      />,
      { wrapper },
    );
    const budget = screen.getByTestId('enhanced-goal-budget');
    expect(budget).toHaveTextContent('Tokens 0 / 100');
    expect(budget).toHaveTextContent('Cost (USD) 0.00 / 1.00');
  });

  it('never infers known usage from held amounts and fabricates no budget UI when budget is absent', () => {
    const value = entry();
    const { rerender } = render(
      <EnhancedGoalStatusStrip
        compact
        entry={{
          ...value,
          goal: {
            ...value.goal,
            reasonCode: 'budget-paused',
            budget: {
              caps: {},
              known: {},
              held: { tokens: 40 },
              hasUnknown: true,
              hasViolation: true,
            },
          },
        }}
        locale="en-US"
      />,
      { wrapper },
    );
    const budget = screen.getByTestId('enhanced-goal-budget');
    expect(budget).toHaveTextContent('Tokens usage unknown');
    expect(budget).toHaveTextContent('40 held');
    expect(budget).not.toHaveTextContent('Tokens 40');
    expect(budget).not.toHaveTextContent('Tokens 0');

    rerender(
      <EnhancedGoalStatusStrip
        entry={{ ...value, goal: { ...value.goal, budget: undefined } }}
        locale="en-US"
      />,
    );
    expect(screen.queryByTestId('enhanced-goal-budget')).toBeNull();
    expect(screen.getByTestId('enhanced-goal-status-strip')).not.toHaveTextContent(
      /USD|EUR|\$|0\.00/,
    );
  });

  it('submits positive integer additionalBudget deltas and blocks zero or negative inputs', async () => {
    const user = userEvent.setup();
    const value = entry({
      goal: {
        ...entry().goal,
        reasonCode: 'budget-paused',
        budget: {
          caps: { tokens: 1000 },
          known: { tokens: 1000 },
          held: {},
          hasUnknown: false,
          hasViolation: true,
        },
      },
    });
    render(<EnhancedGoalStatusStrip entry={value} locale="en-US" />, { wrapper });

    const tokenInput = screen.getByRole('textbox', { name: 'Add Tokens' });
    await user.type(tokenInput, '0');
    expect(screen.getByRole('alert')).toHaveTextContent('Enter an integer greater than 0');
    expect(screen.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();

    await user.clear(tokenInput);
    await user.type(tokenInput, '-5');
    expect(screen.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();

    await user.clear(tokenInput);
    await user.type(tokenInput, '500');
    expect(screen.getByTestId('enhanced-goal-budget')).toHaveTextContent(
      'Original cap 1,000 + add 500 = new cap 1,500',
    );
    const addAndContinue = screen.getByRole('button', {
      name: 'Add budget & continue',
      exact: true,
    });
    expect(addAndContinue).toBeEnabled();
    await user.click(addAndContinue);
    await waitFor(() => expect(value.onContinue).toHaveBeenCalledExactlyOnceWith({ tokens: 500 }));
  });
});

describe('stage neutrality, binary verdicts, reasonCode mapping, and missing-rating silence', () => {
  it('keeps tagged stage neutral without NSFW guesses and never renders revision as TVD round count', () => {
    const taggedEntry = entry({
      goal: {
        ref,
        family: 'chat',
        running: true,
        completed: false,
        stage: 'tagged',
        publication: 'pending',
        revision: 7,
        canContinue: false,
        reasonCode: undefined,
      },
    });
    const { rerender } = render(<EnhancedGoalStatusStrip entry={taggedEntry} locale="zh-CN" />, {
      wrapper,
    });
    const strip = screen.getByTestId('enhanced-goal-status-strip');
    expect(strip).toHaveTextContent('正在使用备选通道生成');
    expect(strip).not.toHaveTextContent(/NSFW|成人|敏感|色情|暴力|7/);
    expect(screen.queryByTestId('enhanced-goal-verdict')).toBeNull();

    rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...taggedEntry,
          goal: { ...taggedEntry.goal, family: 'revise', stage: 'tvd', revision: 9 },
        }}
        locale="zh-CN"
      />,
    );
    expect(strip).toHaveTextContent('正在结构化验证（TVD）');
    expect(strip).not.toHaveTextContent(/9|#9|第\s*9/);
  });

  it('maps all 10 reason codes in zh-CN/en-US including goal-incomplete without raw keys or false fault/continue claims, and falls back safely on unknown codes', () => {
    const codes = [
      'budget-paused',
      'classification-pending',
      'enhancement-not-effective',
      'publication-uncertain',
      'evaluator-fault',
      'host-fault',
      'no-progress',
      'yield',
      'cancelled',
      'goal-incomplete',
    ] as const;
    const base = entry();
    const { rerender } = render(<EnhancedGoalStatusStrip entry={base} locale="zh-CN" />, {
      wrapper,
    });
    for (const code of codes) {
      for (const locale of ['zh-CN', 'en-US'] as const) {
        rerender(
          <EnhancedGoalStatusStrip
            entry={{ ...base, goal: { ...base.goal, reasonCode: code } }}
            locale={locale}
          />,
        );
        const text = screen.getByTestId('enhanced-goal-status-strip').textContent ?? '';
        expect(text).not.toContain('enhancedRuntime.');
        expect(text).not.toContain('配额');
        expect(text).not.toContain('quota');
      }
    }

    // Actual native host projection when confirmed effects fail the final goal without continuation:
    // { stage: 'resource-paused', completed: false, running: false, publication: 'confirmed', reasonCode: 'goal-incomplete', canContinue: false }.
    const nativeIncompleteGoal = {
      ...base.goal,
      family: 'revise' as const,
      running: false,
      completed: false,
      stage: 'resource-paused' as const,
      publication: 'confirmed' as const,
      canContinue: false,
      reasonCode: 'goal-incomplete' as const,
      budget: {
        caps: { tokens: 60_000 },
        known: {},
        held: {},
        hasUnknown: true,
        hasViolation: false,
      },
    };

    rerender(
      <EnhancedGoalStatusStrip entry={{ ...base, goal: nativeIncompleteGoal }} locale="zh-CN" />,
    );
    const zhStrip = screen.getByTestId('enhanced-goal-status-strip');
    expect(zhStrip).toHaveAttribute('data-goal-stage', 'resource-paused');
    expect(zhStrip).toHaveAttribute('data-goal-completed', 'false');
    expect(zhStrip).toHaveTextContent('未通过增强验证');
    expect(zhStrip).not.toHaveTextContent('已暂停 · 等待继续');
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('未完成目标 · 需重来');
    expect(zhStrip).toHaveTextContent('本次写入已落盘，但尚未达成原定目标');
    // Non-budget failure hides budget/Token/held ledger in card body (primary-cause-first contract)
    expect(screen.queryByTestId('enhanced-goal-budget')).toBeNull();
    expect(within(zhStrip).queryByRole('button')).toBeNull();
    expect(within(zhStrip).queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('enhanced-goal-hold-notice')).toBeNull();
    expect(zhStrip).not.toHaveTextContent('等待状态对账后可继续');
    expect(zhStrip).not.toHaveTextContent(
      /异常|故障|CAS|processingReason|original-goal-incomplete-after-effects|candidate/,
    );

    rerender(
      <EnhancedGoalStatusStrip entry={{ ...base, goal: nativeIncompleteGoal }} locale="en-US" />,
    );
    const enStrip = screen.getByTestId('enhanced-goal-status-strip');
    expect(enStrip).toHaveTextContent('Stopped before completion');
    expect(enStrip).not.toHaveTextContent('Paused · Awaiting continue');
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent(
      'Goal incomplete · Retry required',
    );
    expect(enStrip).toHaveTextContent(
      'Confirmed changes were saved, but the original goal was not yet fulfilled',
    );
    expect(screen.queryByTestId('enhanced-goal-budget')).toBeNull();
    expect(within(enStrip).queryByRole('button')).toBeNull();
    expect(within(enStrip).queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('enhanced-goal-hold-notice')).toBeNull();
    expect(enStrip).not.toHaveTextContent('Available once state reconciliation finishes');
    expect(enStrip).not.toHaveTextContent(
      /error|fault|CAS|processingReason|original-goal-incomplete-after-effects|candidate/i,
    );

    // Dynamic canContinue false -> true still restores paused controls instead of permanently latching terminal.
    rerender(
      <EnhancedGoalStatusStrip
        entry={{ ...base, goal: { ...nativeIncompleteGoal, canContinue: true } }}
        locale="en-US"
      />,
    );
    expect(screen.queryByTestId('enhanced-goal-verdict')).toBeNull();
    expect(screen.getByRole('button', { name: 'Continue', exact: true })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();

    // Ordinary resource-paused goals with canContinue=false (e.g. reconciling) remain paused, not terminal failed.
    rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...base,
          goal: {
            ...base.goal,
            stage: 'resource-paused',
            publication: 'pending',
            reasonCode: 'publication-uncertain',
            canContinue: false,
          },
        }}
        locale="en-US"
      />,
    );
    expect(screen.queryByTestId('enhanced-goal-verdict')).toBeNull();
    expect(screen.getByTestId('enhanced-goal-status-strip')).toHaveTextContent(
      'Paused · Awaiting continue',
    );
    expect(screen.getByTestId('enhanced-goal-status-strip')).toHaveTextContent(
      'Available once state reconciliation finishes',
    );
    expect(screen.getByRole('button', { name: 'Continue', exact: true })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel', exact: true })).toBeEnabled();

    rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...base,
          goal: { ...base.goal, reasonCode: 'future-unrecognized-code' as never },
        }}
        locale="zh-CN"
      />,
    );
    expect(screen.getByTestId('enhanced-goal-status-strip')).toHaveTextContent('运行状态已更新');
    expect(screen.getByTestId('enhanced-goal-status-strip')).not.toHaveTextContent(
      'future-unrecognized-code',
    );
  });

  it('renders strictly binary terminal verdicts and returns null when chapter/source rating data is absent', () => {
    const completedEntry = entry({
      goal: {
        ...entry().goal,
        completed: true,
        stage: 'normal',
        publication: 'confirmed',
        canContinue: false,
        reasonCode: undefined,
      },
    });
    const { rerender } = render(<EnhancedGoalStatusStrip entry={completedEntry} locale="zh-CN" />, {
      wrapper,
    });
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('已完成目标');
    expect(screen.queryByRole('button', { name: /继续|取消/ })).toBeNull();

    rerender(
      <EnhancedGoalStatusStrip
        entry={{
          ...completedEntry,
          goal: {
            ...completedEntry.goal,
            completed: false,
            stage: 'validating',
            running: false,
            canContinue: false,
            reasonCode: 'no-progress',
          },
        }}
        locale="zh-CN"
      />,
    );
    expect(screen.getByTestId('enhanced-goal-verdict')).toHaveTextContent('未完成目标 · 需重来');

    const { container } = render(<ContentRatingBadge rating={null} locale="zh-CN" />, { wrapper });
    expect(container.querySelector('.fui-FluentProvider')).toBeEmptyDOMElement();
    expect(screen.queryByTestId('content-rating-badge')).toBeNull();

    const availableRatings = {
      status: 'available' as const,
      ref,
      sources: [rating('current')],
      candidateSummaries: [{ status: 'current' as const, complete: true, cache: 'hit' as const }],
    };
    expect(findChapterSourceRating(availableRatings, 'actual-chapter')?.observationId).toBe(
      'source-observation',
    );
    expect(findChapterSourceRating(availableRatings, 'other-chapter')).toBeNull();
    expect(findChapterSourceRating(undefined, 'actual-chapter')).toBeNull();
  });
});
