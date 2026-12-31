import { useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { GlidingTextareaOverlay } from '../../shared/components/motion';
import { Collapsible } from '../../shared/components/Collapsible';
import type { EscalateFindingsEntry } from '../../shared/store/chainTimeline';
import { findingToneOf, severityLabel } from './chainTimelineView';
import { isInternalJsonPathQuote } from './ChainArtifactCard';
import { sanitizeEscalateTextForAuthor } from '../agent-panel/questionDisplayFormat';
import { synthesizeEscalateFeedback, synthesizePlanEscalateFeedback } from './reviewPhase';
import { Button } from '../../shared/components/fluent';

/**
 * 09-13 子3 W5（design §4.2 / D-d）：escalate 灰区裁决卡——写作页审阅相位的 escalate 形态。
 *
 * **数据源 = `escalateFindingsBySession[sid]`**（F5 定谳：escalate-pause 非 stage pause、不产
 * pausedReview——勿读 chapter_review metadata）。写入方两路：dispatcher metadata.findings 松散
 * 通道（write-chapter.ts 裁决载荷）+ resume IPC summary fallback（chapterReviewSlice）。
 *
 * 逐条三态勾选（接受为真相 / 修订 / 忽略）+ 补充说明框（可选）：
 * - **勾选即意见**：合成结构化 feedback（「#N [quote 摘] 接受为真相；#M …修订」——synthesizeEscalateFeedback
 *   单源，中文固定串：LLM 载荷非 UI 铬件）。
 * - **路由**：含修订 → reviewRedo(合成 feedback)；全接受 → reviewAcceptFinal（resume action='accept'
 *   ——escalate-pause 下 shell 侧 isFinalAccept 直落 + StoryDecision 自动登记 escalate_accepted〔deviation
 *   =true 时，buildAcceptStoryDecisions 单源——实测核实，UI 零登记代码〕）；全部未勾或全忽略 →
 *   提交禁用（不给 AI 任何处置信息 = 无效裁决）。
 * - plan-review 使用任务卡原字段；接受只 continue，修改只 redo，不批准正文。
 * - **无「信任自决」钮**（D-h 拍板：handleEscalateAutoTrust 是 auto 档链内自动逻辑，无 UI 通道——
 *   defer 记档）。另有放弃（abort）。
 */
type EscalatePick = 'accept' | 'revise' | 'ignore';

export function EscalateAdjudicationCard({ sessionId }: { sessionId: string }) {
  const { entry, chainRun, resolvedLocale } = useAppStore(
    useShallow((s) => ({
      entry: s.escalateFindingsBySession[sessionId] as EscalateFindingsEntry | undefined,
      chainRun: s.chainRunBySession?.[sessionId],
      resolvedLocale: s.resolvedLocale,
    })),
  );
  const { reviewResuming, reviewAcceptFinal, reviewContinue, reviewRedo, reviewAbort } =
    useChapterReviewStore(
      useShallow((s) => ({
        reviewResuming: s.reviewResumingBySession[sessionId] === true,
        reviewAcceptFinal: s.reviewAcceptFinal,
        reviewContinue: s.reviewContinue,
        reviewRedo: s.reviewRedo,
        reviewAbort: s.reviewAbort,
      })),
    );
  const { t, tOr } = useI18n(resolvedLocale);
  const [picks, setPicks] = useState<Record<number, EscalatePick | undefined>>({});
  const [supplement, setSupplement] = useState('');
  const supplementRef = useRef<HTMLTextAreaElement>(null);

  if (!entry || entry.items.length === 0) return null;
  const isStaleCompleted =
    chainRun?.status === 'completed' ||
    chainRun?.status === 'aborted' ||
    (Boolean(chainRun?.runId) && Boolean(entry.runId) && chainRun?.runId !== entry.runId);
  if (isStaleCompleted) return null;

  const items = entry.items;
  const isPlan = entry.source === 'plan-review';
  const keyBase = isPlan ? 'writing.review.planEscalate' : 'writing.review.escalate';
  const acceptCount = items.filter((_, i) => picks[i] === 'accept').length;
  const reviseCount = items.filter((_, i) => picks[i] === 'revise').length;
  const decided = acceptCount + reviseCount;
  const inFlight = reviewResuming;
  const localizedRoute = entry.route
    ? tOr(`writing.review.escalate.routeValues.${entry.route}`, entry.route)
    : '';
  const localizedDimension = (dim: string) =>
    tOr(`writing.review.planEscalate.dimensions.${dim}`, dim);

  const pick = (idx: number, choice: EscalatePick) => {
    setPicks((prev) => {
      const next = { ...prev };
      // 再点同钮 = 取消勾选（三态互斥 + 可回退未勾）。
      if (next[idx] === choice) delete next[idx];
      else next[idx] = choice;
      return next;
    });
  };

  const handleSubmit = () => {
    if (decided === 0 || inFlight) return;
    if (entry.source === 'plan-review') {
      // Supplement is a change request: preserve it through redo, never silently discard it on continue.
      if (reviseCount > 0 || supplement.trim()) {
        void reviewRedo(
          synthesizePlanEscalateFeedback(
            entry.items,
            items.map((_, i) => picks[i]),
            supplement,
          ),
          sessionId,
          entry,
        );
      } else {
        void reviewContinue(sessionId, entry);
      }
      return;
    }
    const feedback = synthesizeEscalateFeedback(
      entry.items,
      items.map((_, i) => picks[i]),
      supplement,
    );
    if (reviseCount > 0) void reviewRedo(feedback, sessionId, entry);
    else void reviewAcceptFinal(undefined, sessionId, feedback || undefined, entry);
  };

  return (
    <section
      className="writing-escalate"
      role="region"
      aria-label={t(`${keyBase}.title`)}
      data-escalate-review
    >
      <header className="writing-escalate-head">
        <span className="writing-escalate-tag">{t(`${keyBase}.badge`)}</span>
        <strong className="writing-escalate-title">{t(`${keyBase}.title`)}</strong>
        {inFlight ? (
          <span className="writing-escalate-resuming">{t('agent.reviewResuming')}</span>
        ) : null}
      </header>
      <p className="writing-escalate-hint">{t(`${keyBase}.hint`)}</p>
      {localizedRoute ? (
        <p className="writing-escalate-route">
          {t('writing.review.escalate.route', { route: localizedRoute })}
        </p>
      ) : null}

      <div className="writing-escalate-items closure-card">
        <div className="writing-escalate-items-title">
          {t(`${keyBase}.itemsTitle`)}
          <span className="writing-escalate-count">
            {t('writing.review.escalate.itemsCount', { n: items.length })}
          </span>
        </div>
        <ul className="writing-escalate-list">
          {items.map((item, idx) => {
            const tone = findingToneOf(item.severity);
            const current = picks[idx];
            const plan = 'grounding' in item ? item : undefined;
            const reader = 'quote' in item ? item : undefined;
            const planNote = plan ? sanitizeEscalateTextForAuthor(plan.note) : '';
            const rawGrounding = plan?.grounding?.trim() ?? '';
            const planGrounding =
              rawGrounding && !isInternalJsonPathQuote(rawGrounding)
                ? sanitizeEscalateTextForAuthor(rawGrounding)
                : '';
            const readerExplanation = reader
              ? sanitizeEscalateTextForAuthor(reader.explanation)
              : '';
            const readerLocation = reader?.location
              ? sanitizeEscalateTextForAuthor(reader.location)
              : '';
            return (
              <li key={idx} className="writing-escalate-pick" data-pick={current ?? 'none'}>
                <div className="writing-escalate-fx">
                  <span className={`writing-finding-sev writing-finding-sev--${tone}`}>
                    {severityLabel(item.severity, t)}
                  </span>
                  <span className="writing-escalate-note">
                    {plan ? (
                      <>
                        <b>{localizedDimension(plan.dimension)}</b>
                        {' —— '}
                        {planNote || plan.note}
                        {plan.grounding ? (
                          <Collapsible
                            className="writing-escalate-grounding"
                            headerClassName="writing-escalate-grounding-summary"
                            header={t('writing.review.planEscalate.groundingToggle')}
                          >
                            <span className="writing-escalate-loc">
                              {planGrounding
                                ? t('writing.review.planEscalate.grounding', {
                                    grounding: planGrounding,
                                  })
                                : t('writing.review.planEscalate.itemsTitle')}
                            </span>
                          </Collapsible>
                        ) : null}
                      </>
                    ) : reader ? (
                      <>
                        {reader.subClass ? <b>{reader.subClass}</b> : null}
                        {reader.subClass && readerExplanation ? ' —— ' : ''}
                        {readerExplanation}
                        <span className="writing-finding-quote">「{reader.quote}」</span>
                        {readerLocation ? (
                          <span className="writing-escalate-loc">{readerLocation}</span>
                        ) : null}
                      </>
                    ) : null}
                  </span>
                </div>
                <div className="writing-escalate-pc" role="group" aria-label={`#${idx + 1}`}>
                  {(['accept', 'revise', 'ignore'] as const).map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      className={`writing-escalate-pc-btn writing-escalate-pc-btn--${choice}${current === choice ? ' is-on' : ''}`}
                      onClick={() => pick(idx, choice)}
                      disabled={inFlight}
                      aria-pressed={current === choice}
                    >
                      {t(`${keyBase}.pick.${choice}`)}
                    </button>
                  ))}
                </div>
              </li>
            );
          })}
        </ul>
      </div>

      <textarea
        ref={supplementRef}
        className="writing-escalate-supplement"
        value={supplement}
        onChange={(e) => setSupplement(e.target.value)}
        placeholder={t(`${keyBase}.supplementPlaceholder`)}
        disabled={inFlight}
        rows={2}
      />
      <GlidingTextareaOverlay textareaRef={supplementRef} value={supplement} disabled={inFlight} />

      <footer className="writing-escalate-actions">
        {decided === 0 ? (
          <span className="writing-escalate-hint-note">
            {t('writing.review.escalate.submitDisabledHint')}
          </span>
        ) : null}
        <span className="writing-final-grow" />
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="writing-final-btn writing-final-btn--danger"
          onClick={() => void reviewAbort(sessionId, entry)}
          disabled={inFlight}
        >
          {t('writing.review.escalate.abort')}
        </Button>
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="writing-final-btn writing-final-btn--primary"
          onClick={handleSubmit}
          disabled={inFlight || decided === 0}
        >
          {isPlan
            ? t(
                `writing.review.planEscalate.${reviseCount > 0 || supplement.trim() ? 'revise' : 'continue'}`,
              )
            : t('writing.review.escalate.submit')}
          {t('writing.review.escalate.submitCounts', { accept: acceptCount, revise: reviseCount })}
        </Button>
      </footer>
    </section>
  );
}
