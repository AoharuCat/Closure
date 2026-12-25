import type { ChapterReviewMetadata, RunChapterChainSummary } from '@closure/shared-contracts';
import { translate } from '../i18n/useI18n';
import { useAppStore } from './appStore';
import { chapterCandidateEnvelope } from './chapterReviewTypes';
import { useToastStore } from './toastStore';

export function notifyResumeOutcomeToasts(
  action: 'continue' | 'redo' | 'abort' | 'accept',
  sessionId: string,
  summary: RunChapterChainSummary,
  meta: ChapterReviewMetadata | undefined,
  locale: string,
): void {
  const accept = summary.chapter_accept;
  const app = useAppStore.getState();
  if (action === 'accept' && (accept !== undefined || summary.chapterPersisted)) {
    const title =
      summary.draftTitle ??
      accept?.chapterId ??
      meta?.chapterId ??
      translate(locale, 'agent.reviewFinalFallback');
    if (accept && !summary.chapterPersisted) {
      app.setPendingPatch(sessionId, chapterCandidateEnvelope(sessionId, accept));
      useToastStore
        .getState()
        .showToast(translate(locale, 'agent.reviewFinalAcceptedReview', { title }), 'info', 6000);
    } else {
      useToastStore
        .getState()
        .showToast(translate(locale, 'agent.reviewFinalAccepted', { title }), 'success', 6000);
    }
  } else if (accept && !summary.chapterPersisted) {
    app.setPendingPatch(sessionId, chapterCandidateEnvelope(sessionId, accept));
    const titlePart = summary.draftTitle
      ? translate(locale, 'agent.reviewCompletedTitle', { title: summary.draftTitle })
      : translate(locale, 'agent.reviewChapterReference', { id: accept.chapterId });
    const wordPart =
      summary.draftWordCount !== undefined
        ? translate(locale, 'agent.reviewCompletedWordCount', { count: summary.draftWordCount })
        : '';
    useToastStore.getState().showToast(
      summary.routeDecision?.decision === 'escalate_user'
        ? translate(locale, 'agent.reviewCompletedEscalated', {
            title: titlePart,
            wordCount: wordPart,
          })
        : translate(locale, 'agent.reviewCompletedPending', {
            title: titlePart,
            wordCount: wordPart,
          }),
      'info',
    );
  } else if (summary.chapterPersisted) {
    const titlePart = summary.draftTitle
      ? translate(locale, 'agent.reviewCompletedTitle', { title: summary.draftTitle })
      : translate(locale, 'agent.reviewChapterReference', { id: accept?.chapterId ?? '' });
    const wordPart =
      summary.draftWordCount !== undefined
        ? translate(locale, 'agent.reviewCompletedWordCount', { count: summary.draftWordCount })
        : '';
    useToastStore.getState().showToast(
      translate(locale, 'agent.reviewCompletedPersisted', {
        title: titlePart,
        wordCount: wordPart,
      }),
      'success',
    );
  } else if (
    summary.status === 'completed' &&
    (summary.routeDecision?.decision === 'accept_as_truth' ||
      summary.routeDecision?.decision === 'escalate_user')
  ) {
    useToastStore.getState().showToast(
      translate(locale, 'agent.reviewCompletedNoCandidate', {
        errors: summary.errors.join('; '),
      }),
      'error',
    );
  } else if (action === 'accept') {
    useToastStore
      .getState()
      .showToast(translate(locale, 'agent.reviewAcceptNoOutcome'), 'warning', 7000);
  }

  if (summary.storySyncReview && summary.storySyncReview.patches.length > 0) {
    app.setPendingPatch(sessionId, {
      runId: sessionId,
      createdAt: new Date().toISOString(),
      patches: summary.storySyncReview.patches,
    });
    useToastStore.getState().showToast(
      translate(locale, 'agent.reviewStorySyncPending', {
        note: summary.storySyncReview.note,
        count: summary.storySyncReview.patches.length,
      }),
      'info',
    );
  } else if (summary.storySyncLanded && summary.storySyncLanded.fields.length > 0) {
    useToastStore.getState().showToast(
      translate(locale, 'agent.reviewStorySyncLanded', {
        note: summary.storySyncLanded.note,
        fields: summary.storySyncLanded.fields.join(
          translate(locale, 'agent.reviewStorySyncFieldSeparator'),
        ),
      }),
      'success',
    );
  }
  if (summary.status === 'error' && summary.errors.length > 0) {
    useToastStore
      .getState()
      .showToast(
        translate(locale, 'agent.reviewResumeFailed', { error: summary.errors.join('; ') }),
        'error',
      );
  }
}
