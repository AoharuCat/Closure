import { useMemo, useState } from 'react';
import {
  PATTERN_SEEDS,
  resolveGenrePresetBundle,
  type PatternSeed,
  type StructurePattern,
} from '@closure/shared-contracts';
import {
  Badge,
  Button,
  FluentIcon,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  controlSize,
} from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';

export interface PatternSeedsQuickPickerProps {
  disabled?: boolean;
}

export function PatternSeedsQuickPicker({ disabled = false }: PatternSeedsQuickPickerProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const creativeBrief = useAppStore((s) => s.creativeFields.creative_brief) as
    | {
        genre_tags?: unknown;
        structure_pattern?: StructurePattern;
        [key: string]: unknown;
      }
    | undefined;
  const projectWritingRulesByPath = useAppStore((s) => s.projectWritingRulesByPath);
  const updateField = useAppStore((s) => s.updateField);
  const presetDraft = useAppStore((s) => s.presetDraft);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const showToast = useToastStore((s) => s.showToast);
  const { t } = useI18n(resolvedLocale);

  const [open, setOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const isSandboxShowcase = isSandboxShowcaseMeta(currentProject);
  const genreTags = useMemo(
    () =>
      Array.isArray(creativeBrief?.genre_tags)
        ? creativeBrief.genre_tags.filter(
            (tag): tag is string => typeof tag === 'string' && tag.trim().length > 0,
          )
        : [],
    [creativeBrief?.genre_tags],
  );
  const effectiveProfile = useMemo(() => {
    const key = currentProject?.path ? normalizeProjectPathForCompare(currentProject.path) : '';
    return key ? projectWritingRulesByPath?.[key]?.bookDistributionProfile : undefined;
  }, [currentProject?.path, projectWritingRulesByPath]);

  const { orderedSeeds, recommendedSet } = useMemo(() => {
    const bundle = resolveGenrePresetBundle(genreTags, effectiveProfile);
    const recIds = new Set<string>(
      genreTags.length > 0 && !bundle.isFallback ? bundle.recommendedPatternIds : [],
    );
    const allSeeds = Object.values(PATTERN_SEEDS);
    const sorted = [...allSeeds].sort((a, b) => {
      const aRec = recIds.has(a.id) ? 0 : 1;
      const bRec = recIds.has(b.id) ? 0 : 1;
      return aRec - bRec;
    });
    return { orderedSeeds: sorted, recommendedSet: recIds };
  }, [genreTags, effectiveProfile]);

  const currentPattern: StructurePattern | undefined = creativeBrief?.structure_pattern;

  const handleApplyPattern = (seed: PatternSeed) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    updateField('creative_brief', {
      rawRequirement: '',
      taboos: [],
      userConstraints: [],
      genre_tags: [],
      commitments: [],
      shuangdian_preferences: [],
      ...(creativeBrief ?? {}),
      structure_pattern: seed.id,
    });
    showToast(t('structure.patternSeeds.appliedToast', { label: seed.name }), 'success');
  };

  const handleSendToOutlineAi = (seed: PatternSeed) => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    const linesDesc = seed.skeleton.lines.map((l) => l.name).join(' / ');
    const prompt = t('structure.patternSeeds.outlinePromptTemplate', {
      label: seed.name,
      pattern: seed.id,
      lines: linesDesc,
      growthRule: seed.growthRule,
    });
    presetDraft?.(prompt);
    setAgentPanelOpen(true);
    setOpen(false);
    showToast(t('structure.patternSeeds.sentToAiToast', { label: seed.name }), 'info');
  };

  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning="below-start"
      trapFocus
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          size={controlSize.compact}
          appearance="subtle"
          icon={<FluentIcon name="branch" />}
          disabled={disabled}
          className="structure-pattern-seeds-trigger"
          data-testid="pattern-seeds-picker-trigger"
          style={{ minHeight: 28 }}
        >
          {t('structure.patternSeeds.triggerBtn')}
        </Button>
      </PopoverTrigger>
      <PopoverSurface
        className="structure-pattern-seeds-popover"
        data-testid="pattern-seeds-picker-popover"
      >
        <div className="structure-pattern-seeds-head">
          <strong>{t('structure.patternSeeds.title')}</strong>
          <p className="structure-pattern-seeds-desc">{t('structure.patternSeeds.subtitle')}</p>
        </div>

        <div className="structure-pattern-seeds-list" role="list">
          {orderedSeeds.map((seed) => {
            const isRec = recommendedSet.has(seed.id);
            const isActive = currentPattern === seed.id;
            const isExpanded = expandedId === seed.id;
            const isWebnovel = seed.id.startsWith('webnovel-');
            return (
              <div
                key={seed.id}
                role="listitem"
                className={`structure-pattern-seed-card${isActive ? ' is-active' : ''}${isRec ? ' is-recommended' : ''}`}
                data-pattern-seed={seed.id}
                data-pattern-recommended={isRec ? 'true' : undefined}
              >
                <div className="structure-pattern-seed-top">
                  <span className="structure-pattern-seed-title">{seed.name}</span>
                  <div className="structure-pattern-seed-badges">
                    {isRec && (
                      <Badge size="small" appearance="tint" color="brand">
                        {t('structure.patternSeeds.recommendedBadge')}
                      </Badge>
                    )}
                    <Badge
                      size="small"
                      appearance="tint"
                      color={isWebnovel ? 'informative' : 'subtle'}
                    >
                      {isWebnovel
                        ? t('structure.patternSeeds.webnovelTag')
                        : t('structure.patternSeeds.classicTag')}
                    </Badge>
                    {isActive && (
                      <Badge size="small" appearance="tint" color="success">
                        {t('structure.patternSeeds.activeBadge')}
                      </Badge>
                    )}
                  </div>
                </div>
                <p className="structure-pattern-seed-summary">{seed.description}</p>
                <SpringCollapse open={isExpanded}>
                  <div className="structure-pattern-seed-detail" data-pattern-seed-detail={seed.id}>
                    <div className="structure-pattern-seed-meta">
                      <strong>{t('structure.patternSeeds.linesLabel')}</strong>
                      <span>{seed.skeleton.lines.map((l) => l.name).join(' · ')}</span>
                    </div>
                    <div className="structure-pattern-seed-meta">
                      <strong>{t('structure.patternSeeds.whenToUseLabel')}</strong>
                      <span>{seed.description}</span>
                    </div>
                    <div className="structure-pattern-seed-meta">
                      <strong>{t('structure.patternSeeds.growthRuleLabel')}</strong>
                      <span>{seed.growthRule}</span>
                    </div>
                  </div>
                </SpringCollapse>
                <div className="structure-pattern-seed-actions">
                  <Button
                    size="small"
                    appearance="subtle"
                    aria-expanded={isExpanded}
                    data-preview-pattern-seed={seed.id}
                    onClick={() => setExpandedId((prev) => (prev === seed.id ? null : seed.id))}
                  >
                    {isExpanded
                      ? t('structure.patternSeeds.hidePreviewBtn')
                      : t('structure.patternSeeds.previewBtn')}
                  </Button>
                  <Button
                    size="small"
                    appearance="subtle"
                    disabled={isSandboxShowcase}
                    data-ai-outline-pattern-seed={seed.id}
                    onClick={() => handleSendToOutlineAi(seed)}
                  >
                    {t('structure.patternSeeds.fillOutlineRefBtn')}
                  </Button>
                  <Button
                    size="small"
                    appearance={isActive ? 'secondary' : 'primary'}
                    disabled={isSandboxShowcase}
                    data-apply-pattern-seed={seed.id}
                    onClick={() => handleApplyPattern(seed)}
                  >
                    {isActive
                      ? t('structure.patternSeeds.activeBadge')
                      : t('structure.patternSeeds.applyBtn')}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </PopoverSurface>
    </Popover>
  );
}
