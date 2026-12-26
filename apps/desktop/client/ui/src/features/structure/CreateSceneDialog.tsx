import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { z } from 'zod';
import {
  episodeOutlineSchema,
  sceneGraphSchema,
  type SceneGraph,
  type SceneGraphAction,
} from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  Select,
  Textarea,
  controlSize,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  buildAddLineAction,
  buildAddSceneAction,
  nextStoryTime,
  resolveDefaultLineId,
} from './sceneGraphEditModel';
import { PENDING_CHAPTER_SENTINEL } from './stream/sceneGraphGuards';
import { useSceneGraphEdit } from './useSceneGraphEdit';
import { AlertBanner } from '../../shared/components/feedback';

type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;

const AUTO_MAIN_LINE_VALUE = '__auto_main_line__';
const PENDING_EPISODE_VALUE = '__pending__';

const EMPTY_GRAPH: SceneGraph = sceneGraphSchema.parse({
  version: 2,
  nodes: [],
  lines: [],
  edges: [],
});

export type CreateSceneDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sceneGraph: SceneGraph | undefined;
  episodes: readonly EpisodeOutline[] | undefined;
  defaultChapter?: number;
  focusedLineId: string | null;
  onCreated?: (sceneId: string) => void;
};

export function CreateSceneDialog({
  open,
  onOpenChange,
  sceneGraph,
  episodes,
  defaultChapter,
  focusedLineId,
  onCreated,
}: CreateSceneDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const { applyActions } = useSceneGraphEdit();
  const titleId = useId();
  const motion = useDialogMotion(open);
  const wasOpenRef = useRef(false);

  const sortedEpisodes = useMemo(
    () => (Array.isArray(episodes) ? [...episodes].sort((a, b) => a.index - b.index) : []),
    [episodes],
  );
  const lines = sceneGraph?.lines ?? [];

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [episodeId, setEpisodeId] = useState<string>(PENDING_EPISODE_VALUE);
  const [lineId, setLineId] = useState<string>(AUTO_MAIN_LINE_VALUE);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useModalStackRegistration('structure-create-scene-dialog', open, 'dialog', () => {
    if (!saving) onOpenChange(false);
  });

  // 仅在 closed -> open 跃迁时初始化表单，防止打开期间后台 sceneGraph/episodes 刷新清空用户输入。
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setTitle('');
    setSummary('');
    setSaveError(null);
    const matchedEp =
      defaultChapter !== undefined
        ? sortedEpisodes.find((ep) => ep.index === defaultChapter)
        : undefined;
    setEpisodeId(matchedEp?.id ?? sortedEpisodes[0]?.id ?? PENDING_EPISODE_VALUE);
    const defaultLine = sceneGraph ? resolveDefaultLineId(sceneGraph, focusedLineId) : undefined;
    setLineId(defaultLine ?? AUTO_MAIN_LINE_VALUE);
  }, [open, defaultChapter, focusedLineId, sceneGraph, sortedEpisodes]);

  const trimmedTitle = title.trim();
  const canSubmit = trimmedTitle.length > 0 && !saving;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    const state = useAppStore.getState();
    if (isSandboxShowcaseMeta(state.currentProject)) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }

    setSaving(true);
    setSaveError(null);
    try {
      const baseGraph = sceneGraph ?? EMPTY_GRAPH;
      const actions: SceneGraphAction[] = [];
      let targetLineTags: string[] = [];

      if (lineId === AUTO_MAIN_LINE_VALUE) {
        const isFirstLine = baseGraph.lines.length === 0;
        const addLine = buildAddLineAction(
          baseGraph,
          isFirstLine
            ? t('structure.createSceneDialog.defaultMainLineName')
            : t('structure.line.defaultName'),
          { isMainThread: isFirstLine },
        );
        actions.push(addLine);
        if (addLine.op === 'add_line') {
          targetLineTags = [addLine.line.id];
        }
      } else if (lineId && baseGraph.lines.some((l) => l.id === lineId)) {
        targetLineTags = [lineId];
      }

      const selectedEpisode =
        episodeId !== PENDING_EPISODE_VALUE
          ? sortedEpisodes.find((ep) => ep.id === episodeId)
          : undefined;

      const chapterIndex = selectedEpisode ? selectedEpisode.index : PENDING_CHAPTER_SENTINEL;
      const existingInChapter = baseGraph.nodes.filter(
        (n) =>
          (n.episodeId && selectedEpisode && n.episodeId === selectedEpisode.id) ||
          n.presentationOrder?.chapter === chapterIndex,
      );
      const nextPos =
        existingInChapter.reduce((max, n) => Math.max(max, n.presentationOrder?.pos ?? -1), -1) + 1;

      const addScene = buildAddSceneAction(baseGraph, {
        title: trimmedTitle,
        summary: summary.trim() || undefined,
        storyTime: nextStoryTime(baseGraph),
        lineTags: targetLineTags,
        presentationOrder: { chapter: chapterIndex, pos: nextPos },
        ...(selectedEpisode ? { episodeId: selectedEpisode.id } : {}),
        episodes: sortedEpisodes,
      });
      actions.push(addScene);

      const saved = await applyActions(actions);
      if (saved) {
        onOpenChange(false);
        if (addScene.op === 'add_scene') {
          onCreated?.(addScene.scene.id);
        }
      } else {
        setSaveError(t('structure.save.retained'));
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!saving) onOpenChange(data.open);
      }}
      {...motion.dialog}
    >
      <DialogSurface
        aria-labelledby={titleId}
        className="closure-global-dialog structure-line-family-dialog"
        data-dialog="structure-create-scene"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>{t('structure.createSceneDialog.title')}</DialogTitle>
          <DialogContent className="structure-line-family-dialog__content">
            {saveError ? (
              <AlertBanner intent="error" role="alert" data-testid="create-scene-save-error">
                {saveError}
              </AlertBanner>
            ) : null}
            <Field label={t('structure.createSceneDialog.sceneTitleLabel')} required>
              <Input
                size="small"
                data-field="create-scene-title"
                value={title}
                placeholder={t('structure.createSceneDialog.sceneTitlePlaceholder')}
                autoFocus
                onChange={(_, data) => setTitle(data.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    e.keyCode !== 229 &&
                    canSubmit
                  ) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
            </Field>

            <div className="structure-line-family-dialog__row">
              <Field label={t('structure.createSceneDialog.episodeLabel')}>
                <Select
                  size="small"
                  data-field="create-scene-episode"
                  value={episodeId}
                  onChange={(_, data) => setEpisodeId(data.value)}
                >
                  {sortedEpisodes.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {t('structure.createSceneDialog.episodeOption', {
                        n: ep.index + 1,
                        title: ep.title,
                      })}
                    </option>
                  ))}
                  <option value={PENDING_EPISODE_VALUE}>
                    {t('structure.createSceneDialog.episodePending')}
                  </option>
                </Select>
              </Field>

              <Field label={t('structure.createSceneDialog.lineLabel')}>
                <Select
                  size="small"
                  data-field="create-scene-line"
                  value={lineId}
                  onChange={(_, data) => setLineId(data.value)}
                >
                  {lines.map((line) => (
                    <option key={line.id} value={line.id}>
                      {line.name}
                    </option>
                  ))}
                  <option value={AUTO_MAIN_LINE_VALUE}>
                    {lines.length === 0
                      ? t('structure.createSceneDialog.autoMainLine')
                      : t('structure.createSceneDialog.newLineOption')}
                  </option>
                </Select>
              </Field>
            </div>

            <Field label={t('structure.createSceneDialog.summaryLabel')}>
              <Textarea
                size="small"
                rows={3}
                data-field="create-scene-summary"
                value={summary}
                placeholder={t('structure.createSceneDialog.summaryPlaceholder')}
                onChange={(_, data) => setSummary(data.value)}
              />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button
              size={controlSize.compact}
              appearance="secondary"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size={controlSize.compact}
              appearance="primary"
              data-action="create-scene-submit"
              disabled={!canSubmit}
              onClick={() => {
                void handleSubmit();
              }}
            >
              {t('structure.createSceneDialog.confirm')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
