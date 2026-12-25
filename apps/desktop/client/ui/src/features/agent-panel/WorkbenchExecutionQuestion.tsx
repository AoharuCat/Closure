import './agent-chain-review.css';
import type { WorkbenchExecutionQuestion as ExecutionQuestion } from '@closure/shared-contracts';
import { Button } from '../../shared/components/fluent';
import { Collapsible } from '../../shared/components/Collapsible';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  formatReadScopeDetailForAuthor,
  formatWorkbenchTargetIdForAuthor,
  isRawEpisodeUuid,
} from './questionDisplayFormat';
import { toolLabel } from './toolMeta';
import './workbench.css';

interface Props {
  locale: string;
  question: ExecutionQuestion;
  pending: boolean;
  onAnswer: (allow: boolean, text: string, options?: { persistSessionExecution?: boolean }) => void;
}

function formatQuestionParagraphs(text: string): string {
  // Break inline numbered clauses ("1) ... 2) ... 3) ...") onto separate lines when LLM emits a single paragraph.
  return text.replace(/([^\n])\s+([1-9][0-9]?\)\s)/g, '$1\n$2');
}

/** This answer is an explicit author gesture for the visible host-proposed scope. */
export function WorkbenchExecutionQuestion({ locale, question, pending, onAnswer }: Props) {
  const { t } = useI18n(locale);
  const { proposedScope: scope } = question;
  const chapterFallbackLabel = t('workbench.targets.chapter');
  const rawReadScopeDetail = question.readContextQuestion?.candidates[0]?.detail;
  const readScopeDetail = rawReadScopeDetail
    ? formatReadScopeDetailForAuthor(rawReadScopeDetail, chapterFallbackLabel)
    : undefined;
  return (
    <section
      className="agent-card agent-question-card workbench-question"
      aria-label={t('workbench.executionQuestion')}
      aria-busy={pending}
    >
      <div className="agent-question-card-header">{t('workbench.executionQuestion')}</div>
      <div className="agent-question-card-question">{formatQuestionParagraphs(question.text)}</div>
      <div className="workbench-scope-goal">{scope.goal}</div>
      <Collapsible
        className="workbench-scope-details closure-disclosure"
        headerClassName="closure-disclosure__trigger"
        bodyClassName="closure-disclosure__body"
        chevron="start"
        chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
        header={t('workbench.scopeDetails', { count: scope.targets.length })}
      >
        <ul>
          {scope.targets.map((target) => {
            const domainLabel = t(`workbench.targets.${target.domain}`);
            const targetLabel = formatWorkbenchTargetIdForAuthor(target.id, domainLabel, t);
            const showCombined = !isRawEpisodeUuid(target.id) && targetLabel !== domainLabel;
            return (
              <li key={JSON.stringify([target.domain, target.id])}>
                {showCombined ? `${domainLabel} · ${targetLabel}` : targetLabel}
              </li>
            );
          })}
        </ul>
        <p>{scope.toolIds.map((id) => toolLabel(id, t)).join(' · ')}</p>
        <p>
          {scope.termination.kind === 'task'
            ? t('workbench.untilTaskDone')
            : scope.termination.condition}
        </p>
      </Collapsible>
      {question.readContextQuestion && (
        <>
          <div className="agent-question-card-question">
            {formatQuestionParagraphs(question.readContextQuestion.question)}
          </div>
          {readScopeDetail && <p className="workbench-read-scope-detail">{readScopeDetail}</p>}
        </>
      )}
      <div className="agent-question-card-actions">
        <Button
          appearance="secondary"
          size="small"
          disabled={pending}
          onClick={() => onAnswer(false, t('workbench.declineAnswer'))}
        >
          {t('workbench.decline')}
        </Button>
        <Button
          appearance="secondary"
          size="small"
          disabled={pending}
          title={t('workbench.allowSessionHint')}
          onClick={() =>
            onAnswer(true, t('workbench.allowSessionAnswer', { goal: scope.goal }), {
              persistSessionExecution: true,
            })
          }
        >
          {t('workbench.allowSession')}
        </Button>
        <Button
          appearance="primary"
          size="small"
          disabled={pending}
          onClick={() => onAnswer(true, t('workbench.allowAnswer', { goal: scope.goal }))}
        >
          {t('workbench.allow')}
        </Button>
      </div>
    </section>
  );
}
