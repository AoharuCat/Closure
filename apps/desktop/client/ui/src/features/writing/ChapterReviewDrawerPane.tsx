import { countManuscriptWords } from '@closure/shared-contracts';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Button, FluentIcon, Textarea } from '../../shared/components/fluent';
import { SlideIn } from '../../shared/components/motion';
import { PanelBody, PanelShell } from '../../shared/components/panel';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { canonicalProjectPath } from '../../shared/store/canonicalProjectPath';
import { flushPendingEditorContent } from '../../shared/store/editorContentFlush';
import { STORAGE_KEYS } from '../../shared/store/storage';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { ChapterPovAuditSection } from './ChapterPovAuditSection';
import {
  getEffectiveRuleEnumChips,
  useAuxDrawerEscapeClose,
  useAuxDrawerResize,
  WritingAuxDrawerHeader,
  type WritingAuxDrawerMode,
} from './WritingAuxDrawerHeader';
import type {
  ChapterAlignedReferenceResult,
  ExtendedNovelChapterMeta,
} from './referenceDrawer/useChapterAlignedReference';

const WIDTH_DEFAULT = 360;
const WIDTH_MIN = 280;
const WIDTH_MAX = 520;

export interface ChapterReviewDrawerPaneProps {
  open: boolean;
  onClose: () => void;
  onSelectTab: (tab: WritingAuxDrawerMode) => void;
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
  onSelectTab,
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

  const { width, dragging, handleResizePointerDown, handleResizeKeyDown } = useAuxDrawerResize(
    STORAGE_KEYS.writingReferenceDrawerWidth,
    WIDTH_DEFAULT,
    WIDTH_MIN,
    WIDTH_MAX,
  );
  const [focusNote, setFocusNote] = useState('');
  const [launching, setLaunching] = useState(false);
  const retainedChapterRef = useRef<ExtendedNovelChapterMeta | null>(chapter);
  if (chapter) retainedChapterRef.current = chapter;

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

  const displayChapter = chapter ?? retainedChapterRef.current;
  const isVisible = Boolean(open && chapter);
  if (!displayChapter) return null;

  const { effectiveRulesSummary } = reference;

  return (
    <SlideIn visible={isVisible} from="right" unmountOnExit>
      <aside
        className={`closure-detail-pane writing-aux-drawer writing-ref-drawer chapter-review-drawer${dragging ? ' is-resizing' : ''}`}
        style={
          { width: `${width}px`, '--closure-detail-pane-width': `${width}px` } as CSSProperties
        }
        aria-label={t('writing.chapterReview.drawerAriaLabel')}
        data-testid="chapter-review-drawer"
        inert={!isVisible}
        aria-hidden={!isVisible || undefined}
      >
        <div
          className="writing-ref-resize-handle"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('writing.header.resizeAuxDrawer')}
          aria-valuemin={WIDTH_MIN}
          aria-valuemax={WIDTH_MAX}
          aria-valuenow={width}
          onPointerDown={handleResizePointerDown}
          onKeyDown={handleResizeKeyDown}
        />

        <PanelShell
          as="div"
          surface="layer"
          className="closure-detail-pane__shell writing-aux-drawer__shell"
        >
          <WritingAuxDrawerHeader
            activeTab="review"
            canSwitchTab
            canRescue={Boolean(chapter)}
            canReview={Boolean(chapter)}
            onSelectTab={onSelectTab}
            fallbackTitle={t('writing.header.drawerReview')}
            fallbackIcon="review"
            closeLabel={t('writing.chapterReview.closeBtn')}
            onClose={onClose}
            className="writing-ref-header"
          />

          <PanelBody className="closure-detail-pane__body chapter-review-scroll" stateKey="review">
            <p className="audit-rescue-subtitle">{t('writing.chapterReview.subtitle')}</p>

            <section className="writing-ref-card chapter-review-summary">
              <header className="writing-ref-card-head">
                <FluentIcon name="review" width={14} height={14} />
                <h4 className="writing-ref-card-title">
                  {chapterTitle || displayChapter.title || displayChapter.id}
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
          </PanelBody>
        </PanelShell>
      </aside>
    </SlideIn>
  );
}

export default ChapterReviewDrawerPane;
