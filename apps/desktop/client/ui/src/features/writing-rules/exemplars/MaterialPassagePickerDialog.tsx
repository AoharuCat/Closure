import { useEffect, useMemo, useState } from 'react';
import {
  STYLE_EXEMPLAR_SCENE_TYPES,
  type StyleExemplarMaterialChapterSummary,
  type StyleExemplarMaterialParagraph,
  type StyleExemplarSceneType,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input, Select } from '../../../shared/components/fluent';
import { AppDialog, EmptyState, LoadingState } from '../../../shared/components/shells';
import { InlineNotice } from '../../../shared/components/feedback';
import { VirtualList } from '../../../shared/components/VirtualList';
import { loadStyleExemplars, mutateStyleExemplars } from '../../../shared/api/styleExemplarsApi';
import './styleExemplars.css';

const PICKER_ERROR_KEY_MAP: Readonly<Record<string, string>> = {
  'material-not-found': 'writingRulesStudio.exemplars.errors.materialNotFound',
  'derived-text-unreadable': 'writingRulesStudio.exemplars.errors.derivedTextUnreadable',
  'cross-project-material-forbidden': 'writingRulesStudio.exemplars.errors.crossProjectForbidden',
  'material-project-deleted': 'writingRulesStudio.exemplars.errors.materialProjectDeleted',
  'invalid-material-ref': 'writingRulesStudio.exemplars.errors.invalidMaterialRef',
  'material-ref-required': 'writingRulesStudio.exemplars.errors.invalidMaterialRef',
  'style-exemplars-bridge-unavailable': 'writingRulesStudio.exemplars.errors.bridgeUnavailable',
  'exemplar-passage-too-short': 'writingRulesStudio.exemplars.errors.passageTooShort',
  'exemplar-passage-too-long': 'writingRulesStudio.exemplars.errors.passageTooLong',
  'chapter-not-found': 'writingRulesStudio.exemplars.errors.chapterNotFound',
  'invalid-paragraph-range': 'writingRulesStudio.exemplars.errors.rangeInvalid',
};

const RAW_TECH_ERROR_RE = /^[a-z0-9][a-z0-9_.:/-]{1,80}$/i;

function resolvePassagePickerError(
  raw: string | undefined,
  fallbackKey: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const trimmed = raw?.trim();
  if (!trimmed) return t(fallbackKey);
  const mappedKey = PICKER_ERROR_KEY_MAP[trimmed];
  if (mappedKey) return t(mappedKey);
  if (RAW_TECH_ERROR_RE.test(trimmed)) return t(fallbackKey);
  return trimmed;
}

export interface MaterialPassagePickerDialogProps {
  open: boolean;
  onClose: () => void;
  target: 'project' | 'decon_job';
  projectPath?: string;
  jobId?: string;
  materialRef: string;
  replaceExemplarId?: string;
  defaultSceneType?: StyleExemplarSceneType;
  defaultTitle?: string;
  onPicked: () => void | Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function MaterialPassagePickerDialog({
  open,
  onClose,
  target,
  projectPath,
  jobId,
  materialRef,
  replaceExemplarId,
  defaultSceneType = 'daily_dialogue',
  defaultTitle,
  onPicked,
  t,
}: MaterialPassagePickerDialogProps) {
  const [search, setSearch] = useState('');
  const [chapters, setChapters] = useState<readonly StyleExemplarMaterialChapterSummary[]>([]);
  const [chaptersLoading, setChaptersLoading] = useState(false);
  const [chaptersError, setChaptersError] = useState<string | null>(null);
  const [hiddenByTrack, setHiddenByTrack] = useState(false);

  const [selectedChapter, setSelectedChapter] = useState<number | null>(null);
  const [paragraphs, setParagraphs] = useState<readonly StyleExemplarMaterialParagraph[]>([]);
  const [paragraphsLoading, setParagraphsLoading] = useState(false);
  const [paraStart, setParaStart] = useState<number | null>(null);
  const [paraEnd, setParaEnd] = useState<number | null>(null);

  const [sceneType, setSceneType] = useState<StyleExemplarSceneType>(defaultSceneType);
  const [titleInput, setTitleInput] = useState(defaultTitle ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSceneType(defaultSceneType);
    setTitleInput(defaultTitle ?? '');
    setSubmitError(null);
    setParaStart(null);
    setParaEnd(null);
    setHiddenByTrack(false);
  }, [defaultSceneType, defaultTitle, open, replaceExemplarId]);

  useEffect(() => {
    if (!open || !materialRef) return;
    let cancelled = false;
    setChaptersLoading(true);
    setChaptersError(null);
    void loadStyleExemplars({
      mode: 'material_chapters',
      materialRef,
      ...(projectPath ? { projectPath } : {}),
    }).then((res) => {
      if (cancelled) return;
      setChaptersLoading(false);
      if (res.hiddenByTrack) {
        setHiddenByTrack(true);
        setChapters([]);
        setSelectedChapter(null);
        return;
      }
      if (!res.ok) {
        setChaptersError(
          resolvePassagePickerError(res.error, 'writingRulesStudio.exemplars.loadFailed', t),
        );
        setChapters([]);
        return;
      }
      const list = res.chapters ?? [];
      setChapters(list);
      setSelectedChapter((prev) =>
        prev !== null && list.some((c) => c.chapterIndex === prev)
          ? prev
          : (list[0]?.chapterIndex ?? null),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [materialRef, open, projectPath, t]);

  useEffect(() => {
    if (!open || !materialRef || selectedChapter === null || hiddenByTrack) {
      setParagraphs([]);
      return;
    }
    let cancelled = false;
    setParagraphsLoading(true);
    setParaStart(null);
    setParaEnd(null);
    void loadStyleExemplars({
      mode: 'material_chapter_paragraphs',
      materialRef,
      chapterIndex: selectedChapter,
      ...(projectPath ? { projectPath } : {}),
    }).then((res) => {
      if (cancelled) return;
      setParagraphsLoading(false);
      if (res.hiddenByTrack) {
        setHiddenByTrack(true);
        setParagraphs([]);
        return;
      }
      setParagraphs(res.ok ? (res.paragraphs ?? []) : []);
    });
    return () => {
      cancelled = true;
    };
  }, [hiddenByTrack, materialRef, open, projectPath, selectedChapter]);

  const filteredChapters = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return chapters;
    return chapters.filter(
      (c) => c.title.toLowerCase().includes(q) || String(c.chapterIndex).includes(q),
    );
  }, [chapters, search]);

  const selectedRange = useMemo(() => {
    if (paraStart === null) return null;
    const end = paraEnd ?? paraStart;
    return {
      start: Math.min(paraStart, end),
      end: Math.max(paraStart, end),
    };
  }, [paraEnd, paraStart]);

  const selectedCharCount = useMemo(() => {
    if (!selectedRange) return 0;
    return paragraphs
      .filter((p) => p.paraIndex >= selectedRange.start && p.paraIndex <= selectedRange.end)
      .reduce((sum, p) => sum + p.text.length, 0);
  }, [paragraphs, selectedRange]);

  const handleParagraphClick = (paraIndex: number) => {
    setSubmitError(null);
    if (paraStart === null || (paraStart !== null && paraEnd !== null)) {
      setParaStart(paraIndex);
      setParaEnd(null);
      return;
    }
    if (paraIndex === paraStart) {
      setParaEnd(paraIndex);
      return;
    }
    setParaEnd(paraIndex);
  };

  const canConfirm =
    !hiddenByTrack &&
    !submitting &&
    selectedChapter !== null &&
    selectedRange !== null &&
    selectedCharCount >= 100 &&
    selectedCharCount <= 3200;

  const handleConfirm = async () => {
    if (!canConfirm || selectedChapter === null || !selectedRange) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const res = await mutateStyleExemplars({
        action: 'pick_material_passage',
        target,
        ...(projectPath ? { projectPath } : {}),
        ...(jobId ? { jobId } : {}),
        materialRef,
        chapterIndex: selectedChapter,
        paraStart: selectedRange.start,
        paraEnd: selectedRange.end,
        sceneType,
        ...(replaceExemplarId ? { replaceExemplarId } : {}),
        ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
      });
      if (!res.ok) {
        setSubmitError(
          resolvePassagePickerError(res.error, 'writingRulesStudio.exemplars.pickFailed', t),
        );
        return;
      }
      await onPicked();
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const inRecommendedRange = selectedCharCount >= 1000 && selectedCharCount <= 2000;

  return (
    <AppDialog
      modalId="style-exemplar-material-picker"
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      size="wide"
      iconName="book"
      title={t(
        replaceExemplarId
          ? 'writingRulesStudio.exemplars.pickerReplaceTitle'
          : 'writingRulesStudio.exemplars.pickerTitle',
      )}
      subtitle={t('writingRulesStudio.exemplars.pickerSubtitle')}
      data-testid="material-passage-picker-dialog"
      footer={
        <div className="se-picker-footer">
          <div className="se-picker-controls">
            <Select
              size="small"
              aria-label={t('writingRulesStudio.exemplars.pickerSceneLabel')}
              value={sceneType}
              data-testid="picker-scene-select"
              onChange={(_, data) => setSceneType(data.value as StyleExemplarSceneType)}
            >
              {STYLE_EXEMPLAR_SCENE_TYPES.map((st) => (
                <option key={st} value={st}>
                  {t(`writingRulesStudio.exemplars.scene.${st}`)}
                </option>
              ))}
            </Select>
            <Input
              size="small"
              placeholder={t('writingRulesStudio.exemplars.pickerTitlePlaceholder')}
              aria-label={t('writingRulesStudio.exemplars.pickerTitlePlaceholder')}
              value={titleInput}
              onChange={(_, data) => setTitleInput(data.value)}
            />
            <span className="se-picker-count" data-testid="picker-char-count">
              {t('writingRulesStudio.exemplars.pickerSelectedCount', {
                chars: selectedCharCount,
              })}
            </span>
            {selectedCharCount > 0 && (
              <Badge
                size="small"
                shape="rounded"
                appearance="tint"
                color={inRecommendedRange ? 'success' : 'warning'}
              >
                {t(
                  inRecommendedRange
                    ? 'writingRulesStudio.exemplars.pickerRangeIdeal'
                    : 'writingRulesStudio.exemplars.pickerRangeHint',
                )}
              </Badge>
            )}
          </div>
          <div className="se-picker-controls">
            <Button appearance="secondary" disabled={submitting} onClick={onClose}>
              {t('writingRulesStudio.exemplars.pickerCancel')}
            </Button>
            <Button
              appearance="primary"
              className="se-picker-confirm-btn"
              disabled={!canConfirm}
              data-testid="picker-confirm-btn"
              onClick={() => {
                void handleConfirm();
              }}
            >
              {t('writingRulesStudio.exemplars.pickerConfirm')}
            </Button>
          </div>
        </div>
      }
    >
      <div className="se-root">
        {hiddenByTrack ? (
          <InlineNotice intent="warning" data-testid="picker-hidden-by-track">
            {t('writingRulesStudio.exemplars.hiddenByTrackDesc')}
          </InlineNotice>
        ) : (
          <>
            {chaptersError && <InlineNotice intent="warning">{chaptersError}</InlineNotice>}
            {submitError && <InlineNotice intent="warning">{submitError}</InlineNotice>}
            <div className="se-picker-grid">
              <div className="se-picker-col">
                <Input
                  size="small"
                  contentBefore={<FluentIcon name="search" />}
                  placeholder={t('writingRulesStudio.exemplars.pickerSearchPlaceholder')}
                  aria-label={t('writingRulesStudio.exemplars.pickerSearchPlaceholder')}
                  value={search}
                  onChange={(_, data) => setSearch(data.value)}
                />
                {chaptersLoading ? (
                  <div className="se-picker-scroll">
                    <LoadingState
                      variant="skeleton"
                      rows={5}
                      label={t('writingRulesStudio.exemplars.loading')}
                    />
                  </div>
                ) : filteredChapters.length === 0 ? (
                  <div className="se-picker-scroll">
                    <EmptyState
                      iconName="book"
                      decorated={false}
                      title={t('writingRulesStudio.exemplars.pickerNoChapters')}
                    />
                  </div>
                ) : (
                  <VirtualList
                    className="se-picker-scroll"
                    items={filteredChapters}
                    getItemKey={(ch) => ch.chapterIndex}
                    estimateSize={32}
                    enableKeyboardNav
                    scrollMode="self"
                    renderItem={(ch) => (
                      <Button
                        key={ch.chapterIndex}
                        size="small"
                        appearance={selectedChapter === ch.chapterIndex ? 'secondary' : 'subtle'}
                        className="se-picker-chapter-btn"
                        data-testid={`picker-chapter-${ch.chapterIndex}`}
                        onClick={() => setSelectedChapter(ch.chapterIndex)}
                      >
                        {ch.title}
                      </Button>
                    )}
                  />
                )}
              </div>

              <div className="se-picker-col">
                {paragraphsLoading ? (
                  <div className="se-picker-scroll" role="listbox" aria-multiselectable="true">
                    <LoadingState
                      variant="skeleton"
                      rows={6}
                      label={t('writingRulesStudio.exemplars.loading')}
                    />
                  </div>
                ) : paragraphs.length === 0 ? (
                  <div className="se-picker-scroll" role="listbox" aria-multiselectable="true">
                    <EmptyState
                      iconName="documentText"
                      decorated={false}
                      title={t('writingRulesStudio.exemplars.pickerNoParagraphs')}
                    />
                  </div>
                ) : (
                  <VirtualList
                    className="se-picker-scroll"
                    role="listbox"
                    aria-multiselectable="true"
                    items={paragraphs}
                    getItemKey={(p) => p.paraIndex}
                    measureDynamic
                    wrapItems={false}
                    estimateSize={72}
                    scrollMode="self"
                    renderItem={(p, _index, { measureRef }) => {
                      const selected =
                        selectedRange !== null &&
                        p.paraIndex >= selectedRange.start &&
                        p.paraIndex <= selectedRange.end;
                      return (
                        <button
                          key={p.paraIndex}
                          ref={measureRef}
                          type="button"
                          role="option"
                          aria-selected={selected}
                          className={`se-picker-para${selected ? ' is-selected' : ''}`}
                          data-testid={`picker-para-${p.paraIndex}`}
                          onClick={() => handleParagraphClick(p.paraIndex)}
                        >
                          <span className="se-picker-para-meta">
                            #{p.paraIndex + 1} · {p.text.length}
                          </span>
                          <span>{p.text}</span>
                        </button>
                      );
                    }}
                  />
                )}
              </div>
            </div>
          </>
        )}
      </div>
    </AppDialog>
  );
}
