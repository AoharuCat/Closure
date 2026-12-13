import { useEffect, useMemo, useState } from 'react';
import type { BookDistributionProfile, VisualContentRail } from '@closure/shared-contracts';
import { Badge, FluentIcon, Select } from '../../../../shared/components/fluent';
import { SegmentedControl } from '../../../../shared/components/SegmentedControl';
import type { TranslateVars } from '../../../../shared/i18n/useI18n';
import { normalizeProjectPathForCompare } from '../../../../shared/store/projectRunBusy';
import { resolveProjectAllowedRail } from './visualStudioWave6Helpers';

export function resolveActiveStudioRail(input: {
  writingRulesByPath:
    | Readonly<Record<string, { bookDistributionProfile?: BookDistributionProfile }>>
    | undefined;
  projectPath: string | null | undefined;
  isSandboxShowcase?: boolean;
  authoritativeAllowAdult?: boolean;
  selectedDualTrackRail?: VisualContentRail;
  selectedChapterIsUnlocked?: boolean;
}): VisualContentRail {
  if (input.isSandboxShowcase) return 'general';
  const key = input.projectPath ? normalizeProjectPathForCompare(input.projectPath) : '';
  const profile = key ? input.writingRulesByPath?.[key]?.bookDistributionProfile : undefined;
  if (profile === 'dual_track_hybrid') {
    if (input.selectedChapterIsUnlocked) return 'adult_only';
    return input.selectedDualTrackRail === 'adult_only' ? 'adult_only' : 'general';
  }
  return resolveProjectAllowedRail(
    input.writingRulesByPath,
    input.projectPath,
    input.authoritativeAllowAdult,
  );
}

export interface StudioTrackChapterOption {
  readonly id: string;
  readonly title: string;
  readonly displayNumber?: string;
  readonly chapterKind?: string;
  readonly distributionMode?: string;
}

export interface VisualStudioTrackScopeBarProps {
  visible: boolean;
  activeRail: VisualContentRail;
  selectedChapterId: string;
  chapters: readonly StudioTrackChapterOption[];
  onRailChange: (rail: VisualContentRail) => void;
  onChapterChange: (chapterId: string, inferredRail?: VisualContentRail) => void;
  t: (key: string, vars?: TranslateVars) => string;
}

export function isUnlockedStudioChapter(
  chapter: Pick<StudioTrackChapterOption, 'chapterKind' | 'distributionMode'> | undefined,
): boolean {
  return (
    chapter?.distributionMode === 'internal_unlocked' || chapter?.chapterKind === 'interlude_bonus'
  );
}

export function useVisualStudioDualTrackScope(input: {
  projectPath: string | null | undefined;
  isSandboxShowcase: boolean;
  writingRulesByPath:
    | Readonly<Record<string, { bookDistributionProfile?: BookDistributionProfile }>>
    | undefined;
  authoritativeAllowAdult?: boolean;
  chapters: readonly StudioTrackChapterOption[];
}) {
  const [selectedRail, setSelectedRail] = useState<VisualContentRail>('general');
  const [selectedChapterId, setSelectedChapterId] = useState('');
  useEffect(() => {
    setSelectedRail('general');
    setSelectedChapterId('');
  }, [input.projectPath]);
  const isDualTrackHybrid =
    !input.isSandboxShowcase &&
    Boolean(input.projectPath) &&
    input.writingRulesByPath?.[normalizeProjectPathForCompare(input.projectPath!)]
      ?.bookDistributionProfile === 'dual_track_hybrid';
  const selectedChapter = input.chapters.find((ch) => ch.id === selectedChapterId);
  const allowedRail = useMemo(
    () =>
      resolveActiveStudioRail({
        writingRulesByPath: input.writingRulesByPath,
        projectPath: input.projectPath,
        isSandboxShowcase: input.isSandboxShowcase,
        authoritativeAllowAdult: input.authoritativeAllowAdult,
        selectedDualTrackRail: selectedRail,
        selectedChapterIsUnlocked: isUnlockedStudioChapter(selectedChapter),
      }),
    [
      input.writingRulesByPath,
      input.projectPath,
      input.isSandboxShowcase,
      input.authoritativeAllowAdult,
      selectedRail,
      selectedChapter,
    ],
  );
  const handleChapterChange = (chId: string, inferredRail?: VisualContentRail) => {
    setSelectedChapterId(chId);
    if (inferredRail) setSelectedRail(inferredRail);
  };
  return {
    isDualTrackHybrid,
    allowedRail,
    selectedChapterId,
    setSelectedRail,
    handleChapterChange,
  };
}

/** Compact dual-track scope & chapter selector for Visual Studio (IMG-4). */
export function VisualStudioTrackScopeBar({
  visible,
  activeRail,
  selectedChapterId,
  chapters,
  onRailChange,
  onChapterChange,
  t,
}: VisualStudioTrackScopeBarProps) {
  if (!visible) return null;

  return (
    <div
      className="vs-row-between vs-dual-track-scope-bar"
      data-testid="vs-dual-track-scope-bar"
      style={{ padding: '6px 12px', gap: 12, flexWrap: 'wrap' }}
    >
      <div className="vs-row" style={{ gap: 8, alignItems: 'center' }}>
        <FluentIcon name="shield" width={14} height={14} />
        <span className="vs-muted">{t('imageStudio.dualTrackScope.label')}</span>
        <SegmentedControl<VisualContentRail>
          size="sm"
          variant="compact"
          aria-label={t('imageStudio.dualTrackScope.label')}
          data-testid="vs-dual-track-rail-selector"
          value={activeRail}
          onChange={onRailChange}
          options={[
            {
              value: 'general',
              label: t('imageStudio.dualTrackScope.publicOption'),
              testId: 'vs-dual-track-rail-general',
            },
            {
              value: 'adult_only',
              label: t('imageStudio.dualTrackScope.adultOption'),
              testId: 'vs-dual-track-rail-adult',
            },
          ]}
        />
        <Badge
          appearance="tint"
          color={activeRail === 'adult_only' ? 'warning' : 'brand'}
          size="small"
          data-testid="vs-dual-track-active-rail-badge"
        >
          {activeRail === 'adult_only'
            ? t('imageStudio.dualTrackScope.adultOption')
            : t('imageStudio.dualTrackScope.publicOption')}
        </Badge>
      </div>

      {chapters.length > 0 && (
        <div className="vs-row" style={{ gap: 6, alignItems: 'center' }}>
          <label className="vs-muted" htmlFor="vs-dual-track-chapter-select">
            {t('imageStudio.dualTrackScope.chapterLabel')}
          </label>
          <Select
            id="vs-dual-track-chapter-select"
            size="small"
            aria-label={t('imageStudio.dualTrackScope.chapterLabel')}
            data-testid="vs-dual-track-chapter-select"
            value={selectedChapterId}
            onChange={(e) => {
              const nextId = e.target.value;
              if (!nextId) {
                onChapterChange('');
                return;
              }
              const target = chapters.find((ch) => ch.id === nextId);
              onChapterChange(nextId, isUnlockedStudioChapter(target) ? 'adult_only' : 'general');
            }}
          >
            <option value="">{t('imageStudio.dualTrackScope.chapterNone')}</option>
            {chapters.map((ch) => {
              const prefix = ch.displayNumber ? `${ch.displayNumber} ` : '';
              const unlockedSuffix = isUnlockedStudioChapter(ch)
                ? ` (${t('imageStudio.dualTrackScope.adultOption')})`
                : '';
              return (
                <option key={ch.id} value={ch.id}>
                  {`${prefix}${ch.title}${unlockedSuffix}`}
                </option>
              );
            })}
          </Select>
        </div>
      )}
    </div>
  );
}
