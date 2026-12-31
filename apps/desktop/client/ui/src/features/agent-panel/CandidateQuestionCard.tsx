import './agent-chain-review.css';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useShallow } from 'zustand/react/shallow';
import { useI18n } from '../../shared/i18n/useI18n';
import { Button, FluentIcon, Textarea } from '../../shared/components/fluent';
import { FieldError, InlineNotice } from '../../shared/components/feedback';
import { SpringCollapse } from '../../shared/components/motion';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import {
  formatShortcut,
  formatShortcutTokens,
  isPrimaryMod,
} from '../../shared/platform/macosShortcuts';
import {
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  WORKBENCH_DISCUSSION_QUESTION_PREFIX,
  READ_CONTEXT_QUESTION_PREFIX,
  sameReadOrdinalDomain,
  workbenchDiscussionPlanRefSchema,
  type ResolveQuestionAnswer,
} from '@closure/shared-contracts';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import type { PendingQuestionView } from '../../shared/store/agentDiffSlice';
import { CardFluentIcon } from './fluentCardIcons';
import { renderAgentMessageMarkdown } from './markdown';
import {
  cleanCandidateHeadlineForAuthor,
  sanitizeCandidateAxisTag,
  sanitizeCandidateDetailForAuthor,
  stripParentheticalInternalEpisodeIds,
} from './questionDisplayFormat';

function normalizeQuestionMarkdown(raw = ''): string {
  return stripParentheticalInternalEpisodeIds(raw.replace(/\\n/g, '\n'));
}

/**
 * 9.3 强制选择互动（task 09-22-e9-3 W3 / design §4）：方法论提问卡——候选单选 + 自写 +
 * 提交的必答卡（不能空过：无跳过路径，提交必须来自用户动作）。
 *
 * mirror AgentConfirmCard 纪律（r8）：只渲染**当前视图会话**（agentSessionId）的提问——
 * 后台会话的提问卡不漏进前台（数据源 pendingQuestionsBySession 键控槽）；提交按卡所属
 * 会话发（sessionId 显式传参）。乐观翻转 + 失败回滚在 agentDiffSlice.submitQuestionAnswer。
 *
 * 交互状态机（D5 / D11 + CR-12 批 B）：
 * - 无预选默认（R2：默认选中即结构退回「AI 一路生成」）——radio 初始全不选中，提交禁用；
 * - 选候选 → 自写框预填该候选 headline（预填态视觉区分）→ 不编辑直接提交 = 按候选计
 *   `{kind:'candidate', index}`；编辑成不同文本后提交 = 按自写计 `{kind:'write', text}`；
 * - 清空自写框 = 回到候选可提交态（选中候选 + 空 text → 候选提交钮可用）——「改写意图」
 *   以「text 非空且与预填不同」为准（CR-12：清空不再造成两提交全禁的死局）；
 * - 自写与候选同级一等入口（R2：不藏次级菜单）；
 * - 阐述默认收起（D11：headline 承载方向，不设 LLM 展开标记），逐条手动展开；
 * - 开放必答态（D9 两态）：candidates 省略 → 问题 + 自写 + 提交（同门同必选，无假选项）；
 * - abort/过期：question_resolved 事件（answered=false）→ dispatcher 移卡如实收起，本组件
 *   无残留态。
 * - 原生阅读范围提问（read-context:）：无自写框、只按原生候选 index 提交；每个候选的实际认知时间 /
 *   旧版记录顺序 / 未绑定 / 未提供状态在选择前常显，候选说明默认展开且可手动收起/展开；
 *   选择态随原生 ref（含 sha256）变化重置。
 */

type QuestionCardProps = {
  sessionId: string;
  projectPath?: string;
  question: PendingQuestionView;
  submitting: boolean;
  submitAnswer: (sessionId: string, questionId: string, answer: ResolveQuestionAnswer) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
};

function resolveChapterContentCardLabelKey(question: {
  questionId: string;
  question: string;
}): string {
  if (
    question.questionId.startsWith('chapter-content:plan:') ||
    /plan[-_]?escalat/i.test(question.questionId)
  ) {
    return 'agent.planEscalateCardLabel';
  }
  if (question.questionId.startsWith('chapter-content:research:')) {
    return 'agent.researchSuspendCardLabel';
  }
  if (question.questionId.startsWith('chapter-content:review:')) {
    return 'agent.draftReviewCardLabel';
  }
  const text = question.question ?? '';
  if (/写前规划审核|规划冲突|规划审核发现|writing plan/i.test(text)) {
    return 'agent.planEscalateCardLabel';
  }
  if (
    /写前核查|写前资料核查|写前自查核对|写前自查|出发核查|核查挂起|动笔前自查|research_contradiction|verify_exhausted|pre-?write research/i.test(
      text,
    )
  ) {
    return 'agent.researchSuspendCardLabel';
  }
  return 'agent.draftReviewCardLabel';
}

function QuestionCardItem({
  sessionId,
  projectPath,
  question,
  submitting,
  submitAnswer,
  t,
}: QuestionCardProps) {
  const candidates = question.candidates ?? [];
  const hasCandidates = candidates.length > 0;
  const isDiscussion =
    question.discussionPlan !== undefined ||
    question.questionId.startsWith(WORKBENCH_DISCUSSION_QUESTION_PREFIX);
  // 原生阅读范围提问：答案只能是原生候选 index——自写不能确立阅读范围；作者选择、时效与权威
  // 核验全在原生侧，本卡只如实呈现原生下发的候选 / 选择 / 登记元数据。
  const isReadContext =
    question.readContextQuestion !== undefined ||
    question.questionId.startsWith(READ_CONTEXT_QUESTION_PREFIX);
  const isChapterContent = question.questionId.startsWith('chapter-content:');
  const writable = !isDiscussion && !isReadContext;
  const cardLabel = t(
    isDiscussion
      ? 'workbench.discussionPlanTitle'
      : isReadContext
        ? 'agent.readContext.choiceLabel'
        : isChapterContent
          ? resolveChapterContentCardLabelKey(question)
          : 'agent.questionCardLabel',
  );
  const ordinalOptions =
    question.ordinalDomains?.status === 'available' ? question.ordinalDomains.options : [];
  // 全局登记状态只取原生元数据 reason；元数据缺省 = 未提供，绝不推断为「无登记域」。
  const ordinalNotice =
    question.ordinalDomains?.status === 'unbound'
      ? t(
          question.ordinalDomains.reason === 'no-registered-ordinal-domain'
            ? 'agent.readContext.noRegisteredDomain'
            : 'agent.readContext.registrationUnavailable',
        )
      : undefined;
  const plan = workbenchDiscussionPlanRefSchema.safeParse(question.discussionPlan);
  const discussionReady =
    plan.success &&
    plan.data.sessionId === sessionId &&
    sameProjectPath(plan.data.projectPath, projectPath) &&
    candidates.length === 2;
  // 单选态（index）+ 自写框文本。null = 未选任何候选（无预选默认）。
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [text, setText] = useState('');
  const writeTextareaRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  // D11：常规卡阐述默认收起，逐条手动展开（不设数据侧展开标记）；阅读范围卡默认展开以便作者直看范围说明，仍可手动收起/展开。
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const detailIdPrefix = useId();

  const syncTextareaHeight = useCallback(() => {
    const el = writeTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    if (el.scrollHeight > 0) {
      const clamped = Math.min(Math.max(el.scrollHeight, 68), 180);
      el.style.height = `${clamped}px`;
    } else {
      el.style.height = '';
    }
  }, []);

  useLayoutEffect(() => {
    if (!writable) return;
    syncTextareaHeight();
  }, [writable, text, syncTextareaHeight]);

  useEffect(() => {
    if (!writable) return;
    const el = writeTextareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== lastWidth) {
        lastWidth = el.clientWidth;
        syncTextareaHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [writable, syncTextareaHeight]);

  // CR-12（批 B）：改写判据从 text 派生（不再持独立 dirty 布尔）=「text 非空且与预填不同」
  // ——选候选后清空 textarea（或只剩空白）= 放弃改写、回到候选可提交态，不再有「两提交
  // 全禁」的死局；改回预填原文同理按候选计。
  const trimmedText = text.trim();
  const selectedHeadline =
    selectedIndex !== null
      ? cleanCandidateHeadlineForAuthor(candidates[selectedIndex]?.headline ?? '')
      : '';
  const editedFromPrefill = trimmedText.length > 0 && trimmedText !== selectedHeadline.trim();
  const prefilled = hasCandidates && selectedIndex !== null && !editedFromPrefill;
  const candidateSubmit = prefilled; // 预填未改（或已清空/改回原文）= 纯选候选
  const writeSubmit = writable && trimmedText.length > 0;
  const canSubmit =
    !submitting && (!isDiscussion || discussionReady) && (candidateSubmit || writeSubmit);

  const handleSelect = (index: number) => {
    setSelectedIndex(index);
    setText(cleanCandidateHeadlineForAuthor(candidates[index]?.headline ?? ''));
  };

  const handleTextChange = (value: string) => {
    setText(value);
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    const answer: ResolveQuestionAnswer = candidateSubmit
      ? { kind: 'candidate', index: selectedIndex! }
      : { kind: 'write', text: text.trim() };
    submitAnswer(sessionId, question.questionId, answer);
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const isImeComposing =
      composingRef.current ||
      e.nativeEvent.isComposing ||
      e.keyCode === 229 ||
      e.nativeEvent.keyCode === 229;
    if (isImeComposing) return;
    if (e.key === 'Enter' && isPrimaryMod(e) && !e.altKey && !e.shiftKey && !e.repeat) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const submitShortcutTokens = writable
    ? formatShortcutTokens({ mod: true, key: 'Enter' })
    : undefined;
  const submitShortcutLabel = writable ? formatShortcut({ mod: true, key: 'Enter' }) : undefined;

  return (
    <div className="agent-card agent-question-card">
      <div className="agent-question-card-header">
        <CardFluentIcon name="call_split" />
        <span className="agent-question-card-label">{cardLabel}</span>
      </div>
      <div
        className="agent-question-card-question agent-msg-md"
        dangerouslySetInnerHTML={{
          __html: renderAgentMessageMarkdown(normalizeQuestionMarkdown(question.question)),
        }}
      />
      {isDiscussion &&
        (discussionReady ? (
          <p>{t('workbench.discussionPlanChoice')}</p>
        ) : (
          <FieldError>{t('workbench.discussionPlanUnavailable')}</FieldError>
        ))}
      {!hasCandidates && (
        <div className="agent-question-card-open-hint">{t('agent.questionOpenHint')}</div>
      )}
      {isReadContext && (
        <div className="agent-question-card-open-hint">{t('agent.readContext.choiceHint')}</div>
      )}
      {ordinalNotice && (
        <InlineNotice
          intent="neutral"
          compact
          animated={false}
          className="agent-question-card-open-hint"
          role="status"
        >
          {ordinalNotice}
        </InlineNotice>
      )}
      {hasCandidates && (
        <SegmentedControl
          variant="unstyled"
          orientation="vertical"
          className="agent-question-card-candidates"
          aria-label={cardLabel}
          disabled={submitting}
          value={selectedIndex !== null ? String(selectedIndex) : undefined}
          onChange={(val) => handleSelect(Number(val))}
          options={candidates.map((candidate, index) => ({
            value: String(index),
            label: cleanCandidateHeadlineForAuthor(candidate.headline),
          }))}
          renderOption={({ option, index, selected, buttonProps }) => {
            const candidate = candidates[index]!;
            const detailOpen = isReadContext ? expanded[index] !== false : expanded[index] === true;
            // 时点是规范有符号整数字符串：原样插值（不转 Number、不分组、不本地化、不换算历法）；无匹配登记元数据时只用
            // 真实 domainId/revision，不编造 label/unit；原生提问缺选择数据时如实标「未提供」（不等于未绑定或无登记域）。
            const selection = question.readContextChoices?.[index]?.selection;
            const ordinalRef = selection?.ordinalDomainRef;
            const ordinalOption = ordinalRef
              ? ordinalOptions.find((opt) => sameReadOrdinalDomain(opt.ref, ordinalRef))
              : undefined;
            const clock = !selection
              ? isReadContext
                ? t('agent.readContext.timeNotProvided')
                : undefined
              : ordinalRef && selection.ordinalPoint !== undefined
                ? ordinalOption
                  ? t('agent.readContext.ordinalBound', {
                      label: ordinalOption.label,
                      point: selection.ordinalPoint,
                      unit: ordinalOption.unit,
                      revision: ordinalRef.revision,
                    })
                  : t('agent.readContext.ordinalBoundUnlabeled', {
                      domainId: ordinalRef.domainId,
                      point: selection.ordinalPoint,
                      revision: ordinalRef.revision,
                    })
                : selection.storyTime !== undefined
                  ? t('agent.readContext.legacyCeiling', { ceiling: selection.storyTime })
                  : selection.hBoundary === 'target-chapter'
                    ? t('agent.readContext.upToCurrentChapter')
                    : t('agent.readContext.unbound');
            const visibleHeadline = cleanCandidateHeadlineForAuthor(candidate.headline);
            const visibleAxisTag = sanitizeCandidateAxisTag(candidate.axisTag);
            const visibleDetail = sanitizeCandidateDetailForAuthor(candidate.detail, {
              isReadContext,
              fallbackEpisodeLabel: t('workbench.targets.chapter'),
            });
            const detailId = `${detailIdPrefix}-detail-${index}`;
            return (
              <div
                key={option.value}
                className={`agent-question-candidate${selected ? ' is-selected' : ''}`}
              >
                <div className="agent-question-candidate-row">
                  <Button
                    appearance="transparent"
                    size="small"
                    {...buttonProps}
                    className="agent-question-candidate-label closure-segmented__candidate-radio"
                  >
                    <span className="closure-segmented__radio-dot" aria-hidden="true" />
                    <span className="agent-question-candidate-headline">{visibleHeadline}</span>
                  </Button>
                  {visibleAxisTag && (
                    <span className="agent-question-candidate-axis" title={visibleAxisTag}>
                      {visibleAxisTag}
                    </span>
                  )}
                  {visibleDetail && (
                    <button
                      type="button"
                      className="agent-question-candidate-detail-toggle"
                      onClick={() => setExpanded((prev) => ({ ...prev, [index]: !detailOpen }))}
                      title={
                        detailOpen
                          ? t('agent.questionDetailCollapse')
                          : t('agent.questionDetailExpand')
                      }
                      aria-expanded={detailOpen}
                      aria-controls={detailOpen ? detailId : undefined}
                    >
                      <FluentIcon
                        name="chevronDown"
                        className={`agent-collapse-chevron${detailOpen ? ' is-open' : ''}`}
                      />
                    </button>
                  )}
                </div>
                {clock && <div className="agent-question-candidate-detail">{clock}</div>}
                {visibleDetail && (
                  <SpringCollapse open={detailOpen} id={detailId}>
                    <div
                      className="agent-question-candidate-detail agent-msg-md"
                      dangerouslySetInnerHTML={{
                        __html: renderAgentMessageMarkdown(
                          normalizeQuestionMarkdown(visibleDetail),
                        ),
                      }}
                    />
                  </SpringCollapse>
                )}
              </div>
            );
          }}
        />
      )}
      {writable && (
        <div className={`agent-question-card-write${prefilled ? ' is-prefilled' : ''}`}>
          {prefilled && (
            <div className="agent-question-card-prefill-note">
              {t('agent.questionPrefilledNote')}
            </div>
          )}
          <Textarea
            ref={writeTextareaRef}
            appearance="outline"
            resize="none"
            className="agent-question-card-textarea-field"
            textarea={{ className: 'agent-question-card-textarea' }}
            placeholder={t('agent.questionWritePlaceholder')}
            aria-label={t('agent.questionWritePlaceholder')}
            aria-keyshortcuts="Control+Enter Meta+Enter"
            value={text}
            disabled={submitting}
            onChange={(_e, data) => handleTextChange(data.value)}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onBlur={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleTextareaKeyDown}
            rows={3}
          />
        </div>
      )}
      <div className="agent-question-card-actions">
        {submitShortcutTokens && (
          <span className="agent-question-card-shortcut-hint" aria-hidden="true">
            {submitShortcutTokens.map((token, idx) => (
              <kbd key={`${token}-${idx}`} className="agent-question-card-kbd">
                {token}
              </kbd>
            ))}
            <span className="agent-question-card-shortcut-label">{t('agent.questionSubmit')}</span>
          </span>
        )}
        <Button
          type="button"
          appearance="primary"
          size="small"
          className="agent-question-card-submit"
          title={
            submitShortcutLabel
              ? `${t('agent.questionSubmit')} (${submitShortcutLabel})`
              : undefined
          }
          onClick={handleSubmit}
          disabled={!canSubmit}
        >
          {submitting ? t('agent.questionSubmitBusy') : t('agent.questionSubmit')}
        </Button>
      </div>
    </div>
  );
}

/**
 * 提问卡组：渲染当前视图会话的全部待答提问（multi-slot 数组；空 = 不渲染）。
 * agentDiffSlice 的 `submittingQuestionIds` 提供提交在途防抖态。
 */
export function CandidateQuestionCard() {
  const { sessionId, projectPath, questions, submittingQuestionIds, submitAnswer, resolvedLocale } =
    useAppStore(
      useShallow((s) => ({
        sessionId: s.agentSessionId,
        projectPath: s.currentProject?.path,
        questions: s.agentSessionId ? s.pendingQuestionsBySession[s.agentSessionId] : undefined,
        submittingQuestionIds: s.submittingQuestionIds,
        submitAnswer: s.submitQuestionAnswer,
        resolvedLocale: s.resolvedLocale,
      })),
    );
  const { t } = useI18n(resolvedLocale);

  const visibleQuestions = questions?.filter(
    (question) => !question.questionId.startsWith(WORKBENCH_EXECUTION_QUESTION_PREFIX),
  );
  if (!sessionId || !visibleQuestions || visibleQuestions.length === 0) return null;

  // 会话 / 提问 / 原生 ref（含 sha256）任一变化即重挂卡：选择态随之重置，不跨问题残留。
  return (
    <div className="agent-question-card-stack">
      {visibleQuestions.map((question) => (
        <QuestionCardItem
          key={JSON.stringify([
            sessionId,
            question.questionId,
            question.readContextQuestion ?? null,
          ])}
          sessionId={sessionId}
          projectPath={projectPath}
          question={question}
          submitting={submittingQuestionIds[question.questionId] === true}
          submitAnswer={submitAnswer}
          t={t}
        />
      ))}
    </div>
  );
}
