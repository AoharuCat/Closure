import { useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { parseChineseLiteraryTimeLabel } from '@closure/shared-contracts';
import { Button, Checkbox, FluentIcon, Input } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import type { useAppStore } from '../../shared/store/appStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import { SceneVisualDirectorSection } from './SceneVisualDirectorSection';
import { setSceneDetailPaneTab } from './sceneDetailPaneState';
import { UndercurrentOverrideMenu } from './stream/AnalysisLensBadges';
import type { SceneUndercurrentMatch } from './stream/analysisLensModel';
import type { SceneNode, Translate } from './sceneDetailHelpers';

type Locale = ReturnType<typeof useAppStore.getState>['resolvedLocale'];

export function SceneDetailLiteraryTimeField({
  node,
  isSandboxShowcase,
  resolvedLocale,
  swallowEscape,
  onWriteScenePatch,
  fieldId,
  t,
}: {
  node: SceneNode;
  isSandboxShowcase: boolean;
  resolvedLocale: Locale;
  swallowEscape: (e: ReactKeyboardEvent) => void;
  onWriteScenePatch: (patch: Record<string, unknown>) => void;
  fieldId: (name: string) => string;
  t: Translate;
}) {
  const [litDraft, setLitDraft] = useState<string | null>(null);
  const currentLitLabel = node.literaryTime?.rawLabel ?? node.storyTimeLabel ?? '';
  const currentLitLocked = Boolean(node.literaryTime?.lockedByAuthor);

  const commitLiteraryTime = (nextRaw: string, nextLocked: boolean, onlyLockToggle = false) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const trimmed = nextRaw.trim();
    if (onlyLockToggle && node.literaryTime) {
      onWriteScenePatch({
        literaryTime: {
          ...node.literaryTime,
          lockedByAuthor: nextLocked || undefined,
        },
      });
      return;
    }
    const parsed = parseChineseLiteraryTimeLabel(trimmed, {
      fallbackOrder: typeof node.storyTime === 'number' ? node.storyTime * 100 : 0,
    });
    onWriteScenePatch({
      storyTimeLabel: trimmed || undefined,
      literaryTime: {
        ...parsed,
        rawLabel: trimmed,
        lockedByAuthor: nextLocked || undefined,
      },
    });
  };

  return (
    <div className="scene-detail-pane__field" data-testid="scene-detail-literary-time">
      <label className="scene-detail-pane__label" htmlFor={fieldId('literaryTime')}>
        {t('sceneDetail.storyTimeLabel')}
      </label>
      <Input
        id={fieldId('literaryTime')}
        size="small"
        data-field="literaryTime"
        value={litDraft ?? currentLitLabel}
        readOnly={isSandboxShowcase}
        placeholder={
          t('structure.v3.timeTextPlaceholder') === 'structure.v3.timeTextPlaceholder'
            ? ''
            : t('structure.v3.timeTextPlaceholder')
        }
        onChange={(e) => setLitDraft(e.target.value)}
        onBlur={() => {
          if (litDraft !== null) {
            const nextVal = litDraft;
            setLitDraft(null);
            if (nextVal !== currentLitLabel) commitLiteraryTime(nextVal, currentLitLocked);
          }
        }}
        onKeyDown={(e) => {
          swallowEscape(e);
          if (e.key === 'Enter' && litDraft !== null) {
            const nextVal = litDraft;
            setLitDraft(null);
            commitLiteraryTime(nextVal, currentLitLocked);
          }
        }}
      />
      <div className="scene-detail-pane__pair">
        <Checkbox
          size="medium"
          label={
            t('structure.v3.lockLiteraryTime') === 'structure.v3.lockLiteraryTime'
              ? '锁定文学时序'
              : t('structure.v3.lockLiteraryTime')
          }
          checked={currentLitLocked}
          disabled={isSandboxShowcase}
          data-field="literaryTime-locked"
          onChange={(_, data) => commitLiteraryTime(currentLitLabel, Boolean(data.checked), true)}
        />
        <Button
          size="small"
          appearance="secondary"
          className="scene-detail-pane__time-plan-btn"
          icon={<FluentIcon name="history" width={12} height={12} />}
          data-action="open-time-plan"
          onClick={() => setSceneDetailPaneTab('time')}
        >
          {t('sceneDetail.tabs.time')}
        </Button>
      </div>
    </div>
  );
}

export function SceneDetailVisualDirectorFold({
  nodeId,
  episodeId,
  sceneTitle,
  projectPath,
  projectId,
  t,
}: {
  nodeId: string;
  episodeId?: string;
  sceneTitle?: string;
  projectPath: string | undefined;
  projectId: string | undefined;
  t: Translate;
}) {
  const [visualOpen, setVisualOpen] = useState(false);
  return (
    <div className="scene-craft-group" data-testid="scene-detail-visual-fold">
      <Button
        appearance="subtle"
        size="small"
        className="scene-craft-group__trigger"
        aria-expanded={visualOpen}
        data-testid="scene-detail-visual-toggle"
        icon={
          <FluentIcon
            name="chevronDown"
            className={`scene-craft-group__chevron${visualOpen ? ' is-open' : ''}`}
          />
        }
        iconPosition="after"
        onClick={() => setVisualOpen((v) => !v)}
      >
        <span className="scene-craft-group__title">
          {t('sceneDetail.visualDirector.sectionTitle')}
        </span>
      </Button>
      <SpringCollapse open={visualOpen}>
        <SceneVisualDirectorSection
          nodeId={nodeId}
          episodeId={episodeId}
          sceneTitle={sceneTitle}
          projectPath={projectPath}
          projectId={projectId}
        />
      </SpringCollapse>
    </div>
  );
}

export function SceneDetailUndercurrentSection({
  matches,
  isSandboxShowcase,
  onOpenUndercurrentClock,
  t,
}: {
  matches: readonly SceneUndercurrentMatch[];
  isSandboxShowcase: boolean;
  onOpenUndercurrentClock: () => void;
  t: Translate;
}) {
  if (matches.length === 0) return null;
  return (
    <div className="scene-detail-pane__undercurrent" data-scene-detail-undercurrent="true">
      <div className="scene-detail-pane__undercurrent-head">
        <h4 className="scene-detail-pane__undercurrent-title">
          {t('structure.undercurrent.detailSectionTitle')}
        </h4>
        <Button size="small" appearance="subtle" onClick={onOpenUndercurrentClock}>
          {t('structure.undercurrent.openClockBtn')}
        </Button>
      </div>
      <ul className="scene-detail-pane__undercurrent-list">
        {matches.map((item) => (
          <li
            key={`${item.itemKind}:${item.itemId}`}
            className="scene-detail-pane__undercurrent-item"
            data-scene-detail-undercurrent-item={item.itemId}
          >
            <span className="structure-undercurrent-popover__item-title">{item.title}</span>
            <p className="structure-undercurrent-popover__item-summary">{item.summary}</p>
            {item.etaChapter !== undefined && (
              <span className="scene-detail-pane__undercurrent-meta">
                {t('structure.undercurrent.etaChapter', { chapter: item.etaChapter })}
              </span>
            )}
            <div className="structure-undercurrent-popover__item-actions">
              <UndercurrentOverrideMenu item={item} readOnly={isSandboxShowcase} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
