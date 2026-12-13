import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchDiscussionPlanRef } from '@closure/shared-contracts';
import { CandidateQuestionCard } from '../src/features/agent-panel/CandidateQuestionCard';
import { useAppStore } from '../src/shared/store/appStore';
import {
  __clearAgentEventTracks,
  handleAgentStreamEvent,
  rememberSessionProject,
} from '../src/shared/store/agentEvents';

const plan: WorkbenchDiscussionPlanRef = {
  projectPath: '/fixture',
  sessionId: 'main',
  conversationId: '11',
  id: 'plan-1',
  entryId: '12',
  sha256: 'a'.repeat(64),
};
const question = {
  questionId: 'workbench-discussion:plan-1',
  question: 'Two selected models will discuss this outline for one round.',
  candidates: [{ headline: 'Start this plan' }, { headline: 'Keep discussing' }],
  discussionPlan: plan,
  createdAt: 100,
};
const submit = vi.fn();
beforeEach(() => {
  __clearAgentEventTracks();
  submit.mockReset();
  useAppStore.setState({
    currentProject: { path: '/fixture', projectId: '00001', name: 'Fixture', type: 'novel' },
  });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    agentSessionId: 'main',
    activeSessionRunning: false,
    pendingQuestionsBySession: { main: [question] },
    submittingQuestionIds: {},
    submitQuestionAnswer: submit,
  });
});
afterEach(cleanup);

describe('one exact discussion plan in the existing question card', () => {
  it('has no default answer or editable approval text and submits only the chosen original candidate', () => {
    render(<CandidateQuestionCard />);
    const radios = screen.getAllByRole('radio');
    expect(radios.every((radio) => !(radio as HTMLInputElement).checked)).toBe(true);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: 'Start this plan' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(submit).toHaveBeenCalledExactlyOnceWith('main', question.questionId, {
      kind: 'candidate',
      index: 0,
    });
  });
  it('keeps decline an explicit original candidate', () => {
    render(<CandidateQuestionCard />);
    fireEvent.click(screen.getByRole('radio', { name: 'Keep discussing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submit answer' }));
    expect(submit).toHaveBeenCalledExactlyOnceWith('main', question.questionId, {
      kind: 'candidate',
      index: 1,
    });
  });
  it.each(['other-project', 'other-session', 'missing-reference'] as const)(
    'does not offer an actionable %s plan',
    (reason) => {
      const invalid =
        reason === 'missing-reference'
          ? undefined
          : {
              ...plan,
              ...(reason === 'other-project'
                ? { projectPath: '/another' }
                : { sessionId: 'another' }),
            };
      useAppStore.setState({
        pendingQuestionsBySession: { main: [{ ...question, discussionPlan: invalid }] },
      });
      render(<CandidateQuestionCard />);
      expect(screen.getByRole('alert')).toHaveTextContent(
        'This discussion plan cannot be verified.',
      );
      fireEvent.click(screen.getByRole('radio', { name: 'Start this plan' }));
      expect(screen.getByRole('button', { name: 'Submit answer' })).toBeDisabled();
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it('preserves the exact native plan reference when the real event dispatcher populates the view', () => {
    useAppStore.setState({ pendingQuestionsBySession: {} });
    rememberSessionProject('main', '/fixture');
    handleAgentStreamEvent(useAppStore, {
      type: 'question_pending',
      sessionId: 'main',
      projectPath: '/fixture',
      data: {
        questionId: question.questionId,
        question: question.question,
        candidates: question.candidates,
        projectPath: '/fixture',
        discussionPlan: plan,
      },
    });
    expect(useAppStore.getState().pendingQuestionsBySession.main?.[0].discussionPlan).toEqual(plan);
    expect(submit).not.toHaveBeenCalled();
  });
});
