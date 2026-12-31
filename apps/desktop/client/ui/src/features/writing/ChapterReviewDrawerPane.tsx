import { countManuscriptWords } from '@closure/shared-contracts';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, FluentIcon, Textarea } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { ChapterPovAuditSection } from './ChapterPovAuditSection';
import { useAuxDrawerEscapeClose } from './writingLayoutPolicy';
import { getEffectiveRuleEnumChips } from './writingRuleChipFormat';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';

export interface ChapterReviewDrawerPaneProps {
  open: boolean;
  onClose: () => void;
  chapter: ExtendedNovelChapterMeta | null;
  chapterTitle: string;
  manuscriptPath: string | null;
  reference: ChapterAlignedReferenceResult;
  hasActiveChainRun?: boolean;
  onSwitchToRunView?: () => void;
}

export function ChapterReviewDrawerPane({
  open,
  onClose,
  chapter,
  chapterTitle,
  manuscriptPath,
  reference,
  hasActiveChainRun = false,
  onSwitchToRunView,
}: ChapterReviewDrawerPaneProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const presetDraft = useAppStore((s) => s.presetDraft);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const openBottomPanelTab = useAppStore((s) => s.openBottomPanelTab);
  const manuscriptText = useAppStore((s) => {
    if (!manuscriptPath) return '';
    const norm = canonicalProjectPath(manuscriptPath);
    return s.openFiles.find((f) => canonicalProjectPath(f.path) === norm)?.content ?? '';
  });
  const { t } = useI18n(resolvedLocale);

  const [focusNote, setFocusNote] = useState('');
  const [launching, setLaunching] = useState(false);

  useAuxDrawerEscapeClose(open, onClose);
  useEffect(() => setFocusNote(''), [chapter?.id]);

  const bodyCharCount = useMemo(
    () => (manuscriptText ? countManuscriptWords(manuscriptText) : 0),
    [manuscriptText],
  );

  const buildReviewPrompt = useCallback(
    (target: ExtendedNovelChapterMeta) => {
      const base = t('writing.chapterReview.promptTemplate', {
        title: chapterTitle || target.title || target.id,
        chapterId: target.id,
      });
      const trimmedFocus = focusNote.trim();
      return trimmedFocus
        ? `${base}\n${t('writing.chapterReview.focusLabel')}: ${trimmedFocus}`
        : base;
    },
    [chapterTitle, focusNote, t],
  );

  const flushDirtyManuscript = useCallback(async () => {
    flushPendingEditorContent();
    if (!manuscriptPath) return;
    const state = useAppStore.getState();
    const norm = canonicalProjectPath(manuscriptPath);
    const openTab = state.openFiles.find((f) => canonicalProjectPath(f.path) === norm);
    if (
      openTab &&
      openTab.kind === 'text' &&
      !openTab.unloaded &&
      openTab.content !== openTab.savedContent &&
      typeof state.saveFile === 'function'
    ) {
      try {
        await state.saveFile(openTab.path);
      } catch {
        // Proceed with review handoff even if disk save is mocked or read-only
      }
    }
  }, [manuscriptPath]);

  const handleStartReview = useCallback(async () => {
    if (!chapter || launching) return;
    if (isSandboxShowcaseMeta(currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    setLaunching(true);
    try {
      await flushDirtyManuscript();
      setAgentPanelOpen(true);
      await sendAgentMessage(buildReviewPrompt(chapter));
    } finally {
      setLaunching(false);
    }
  }, [
    buildReviewPrompt,
    chapter,
    currentProject,
    flushDirtyManuscript,
    launching,
    resolvedLocale,
    sendAgentMessage,
    setAgentPanelOpen,
  ]);

  const handlePrefillReview = useCallback(() => {
    if (!chapter) return;
    presetDraft(buildReviewPrompt(chapter));
    setAgentPanelOpen(true);
  }, [buildReviewPrompt, chapter, presetDraft, setAgentPanelOpen]);

  if (!open || !chapter) return null;

  const { effectiveRulesSummary } = reference;

  return (
    <div
      className="chapter-review-drawer"
      aria-label={t('writing.chapterReview.drawerAriaLabel')}
      data-testid="chapter-review-drawer"
    >
      <div className="chapter-review-inline-head">
        <div className="writing-ref-header-main">
          <FluentIcon name="review" width={15} height={15} />
          <span className="writing-ref-header-title">{t('writing.header.drawerReview')}</span>
        </div>
        <Button
          appearance="subtle"
          size="small"
          aria-label={t('writing.chapterReview.closeBtn')}
          title={t('writing.chapterReview.closeBtn')}
          onClick={onClose}
        >
          <FluentIcon name="close" width={14} height={14} />
        </Button>
      </div>

      <div className="chapter-review-scroll">
        <p className="audit-rescue-subtitle">{t('writing.chapterReview.subtitle')}</p>

        <section className="writing-ref-card chapter-review-summary">
          <header className="writing-ref-card-head">
            <FluentIcon name="review" width={14} height={14} />
            <h4 className="writing-ref-card-title">
              {chapterTitle || chapter.title || chapter.id}
            </h4>
            <span className="writing-ref-card-count">
              {t('writing.editorStatus.words', { chars: bodyCharCount })}
            </span>
          </header>
          <div className="writing-ref-style-chips">
            {getEffectiveRuleEnumChips(effectiveRulesSummary, t, false).map((chip) => (
              <span key={chip.key} className="writing-ref-tag">
                {chip.label}
              </span>
            ))}
          </div>
        </section>

        <section className="audit-rescue-controls">
          <label className="audit-rescue-field">
            <span>{t('writing.chapterReview.focusLabel')}</span>
            <Textarea
              size="small"
              resize="vertical"
              rows={3}
              className="audit-rescue-fluent-textarea"
              value={focusNote}
              placeholder={t('writing.chapterReview.focusPlaceholder')}
              aria-label={t('writing.chapterReview.focusLabel')}
              data-testid="chapter-review-focus-input"
              onChange={(_, data) => setFocusNote(data.value)}
            />
          </label>

          <div className="chapter-review-actions">
            <Button
              appearance="primary"
              size="small"
              disabled={launching}
              icon={<FluentIcon name="review" width={14} height={14} />}
              data-testid="chapter-review-start-btn"
              onClick={() => {
                void handleStartReview();
              }}
            >
              {t('writing.chapterReview.startBtn')}
            </Button>
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="chat" width={14} height={14} />}
              data-testid="chapter-review-prefill-btn"
              onClick={handlePrefillReview}
            >
              {t('writing.chapterReview.prefillBtn')}
            </Button>
            <Button
              appearance="subtle"
              size="small"
              icon={<FluentIcon name="sparkle" width={14} height={14} />}
              data-testid="chapter-review-open-lint-btn"
              onClick={() => openBottomPanelTab('lint')}
            >
              {t('bottomPanel.lint')}
            </Button>
            {hasActiveChainRun && onSwitchToRunView ? (
              <Button
                appearance="subtle"
                size="small"
                icon={<FluentIcon name="dataUsage" width={14} height={14} />}
                data-testid="chapter-review-open-run-btn"
                onClick={onSwitchToRunView}
              >
                {t('writing.view.run')}
              </Button>
            ) : null}
          </div>
        </section>

        <ChapterPovAuditSection
          chapter={chapter}
          manuscriptText={manuscriptText}
          reference={reference}
        />
      </div>
    </div>
  );
}

export default ChapterReviewDrawerPane;
