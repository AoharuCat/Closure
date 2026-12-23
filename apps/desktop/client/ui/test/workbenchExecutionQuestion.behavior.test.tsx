import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkbenchExecutionQuestion as Question } from '@closure/shared-contracts';
import { WorkbenchExecutionQuestion } from '../src/features/agent-panel/WorkbenchExecutionQuestion';

const question: Question = {
  id: 'question-1',
  entryId: '11',
  text: '是否按这个范围开始？',
  proposedScope: {
    taskId: 'request-1',
    goal: '仅修订第一章结尾',
    targets: [{ domain: 'chapter', id: '第一章' }],
    toolIds: ['rewrite_passage'],
    termination: { kind: 'task', taskId: 'request-1' },
  },
};

describe('dedicated execution question', () => {
  afterEach(cleanup);
  it.each([false, true])(
    'discloses the host read scope before an explicit answer (pending=%s)',
    (pending) => {
      const answer = vi.fn();
      const readContextQuestion: NonNullable<Question['readContextQuestion']> = {
        ref: {
          projectPath: 'project',
          sessionId: 'session',
          conversationId: '1',
          entryId: '11',
          questionId: 'read-1',
          sha256: 'a'.repeat(64),
        },
        question: '是否按以下阅读范围开始？<em>仅此范围</em>',
        candidates: [
          {
            headline: '本章阅读范围',
            detail: '目标章节：第一章；视角：角色「小雨」；H：1；T：黎明 <script>扩大范围</script>',
          },
        ],
        choices: [
          {
            episodeId: 'episode-1',
            selection: {
              version: 1,
              hBoundary: 'target-chapter',
              pov: 'character',
              characterSubjectId: 'character-1',
              storyTime: 1,
            },
          },
        ],
      };
      const { container, rerender } = render(
        <WorkbenchExecutionQuestion
          locale="zh-CN"
          question={{ ...question, readContextQuestion }}
          pending={pending}
          onAnswer={answer}
        />,
      );
      const disclosure = screen.getByText(readContextQuestion.question);
      const detail = screen.getByText(readContextQuestion.candidates[0]!.detail);
      const allow = screen.getByRole('button', { name: '允许开始' });
      expect(disclosure).toBeVisible();
      expect(detail).toBeVisible();
      expect(detail.closest('details')).toBeNull();
      expect(
        disclosure.compareDocumentPosition(detail) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(detail.compareDocumentPosition(allow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(container.querySelector('em, script')).toBeNull();
      const actionButtons = Array.from(
        container.querySelectorAll('.agent-question-card-actions button'),
      );
      expect(actionButtons).toHaveLength(3);
      expect(screen.getByRole('button', { name: /许可范围/ })).toHaveAttribute(
        'aria-expanded',
        'false',
      );
      expect(answer).not.toHaveBeenCalled();
      fireEvent.click(allow);
      if (pending) {
        expect(answer).not.toHaveBeenCalled();
        rerender(
          <WorkbenchExecutionQuestion
            locale="zh-CN"
            question={{ ...question, readContextQuestion }}
            pending={false}
            onAnswer={answer}
          />,
        );
        fireEvent.click(screen.getByRole('button', { name: '继续讨论' }));
        expect(answer.mock.calls).toEqual([[false, '先不要动手，继续讨论。']]);
      } else {
        expect(answer.mock.calls).toEqual([[true, '同意，按照这个范围开始：仅修订第一章结尾']]);
      }
    },
  );

  it('shows the real scope and waits for a genuine explicit author action', () => {
    const answer = vi.fn();
    render(
      <WorkbenchExecutionQuestion
        locale="zh-CN"
        question={question}
        pending={false}
        onAnswer={answer}
      />,
    );
    expect(screen.getByText(question.text)).toBeTruthy();
    expect(screen.getByText(question.proposedScope.goal)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /许可范围/ }));
    expect(screen.getByText('章节 · 第一章')).toBeTruthy();
    expect(screen.getByText('改写选段')).toBeTruthy();
    expect(answer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '允许开始' }));
    expect(answer).toHaveBeenCalledWith(true, '同意，按照这个范围开始：仅修订第一章结尾');
  });

  it('supports one-click allow-for-session execution persistence', () => {
    const answer = vi.fn();
    render(
      <WorkbenchExecutionQuestion
        locale="zh-CN"
        question={question}
        pending={false}
        onAnswer={answer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '本会话都允许' }));
    expect(answer).toHaveBeenCalledExactlyOnceWith(
      true,
      '同意，并在本会话切换为执行模式：仅修订第一章结尾',
      { persistSessionExecution: true },
    );
  });

  it('has an explicit discussion choice and blocks duplicate actions while pending', () => {
    const answer = vi.fn();
    const { rerender } = render(
      <WorkbenchExecutionQuestion
        locale="zh-CN"
        question={question}
        pending={false}
        onAnswer={answer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '继续讨论' }));
    expect(answer).toHaveBeenCalledWith(false, '先不要动手，继续讨论。');
    rerender(
      <WorkbenchExecutionQuestion
        locale="zh-CN"
        question={question}
        pending={true}
        onAnswer={answer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '允许开始' }));
    fireEvent.click(screen.getByRole('button', { name: '本会话都允许' }));
    fireEvent.click(screen.getByRole('button', { name: '继续讨论' }));
    expect(answer).toHaveBeenCalledOnce();
  });
});
