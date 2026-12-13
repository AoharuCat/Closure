/**
 * Wave 10 Batch 10.2 · 写作方法论（内置 Skills）列表视图（面向作家的创作技法与参考指南）。
 */
import { useMemo, useState } from 'react';
import type { CraftKbSkillSummary } from '@closure/shared-contracts';
import type { ExpertProfileCatalogItem } from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  FluentIcon,
  Input,
  Tooltip,
  makeStyles,
} from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { PanelBody, PanelEmpty, PanelError, PanelLoading } from '../../shared/components/panel';
import { StaggerGroup } from '../../shared/components/motion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';

export interface CraftSkillsViewProps {
  skills: CraftKbSkillSummary[];
  loading: boolean;
  error: string | null;
  selectedSkillId: string | null;
  onSelectSkill: (skillId: string) => void;
  onRetry: () => void;
  expertProfiles?: ExpertProfileCatalogItem[];
  expertsLoading?: boolean;
  expertsError?: string | null;
  onRetryExperts?: () => void;
  onOpenLearnDialog?: () => void;
}

const useCraftSkillsExtraStyles = makeStyles({
  expertsSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-xs)',
    marginTop: 'var(--space-md)',
    minWidth: 0,
  },
  expertsHeader: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 'var(--space-xs)',
    padding: '0 var(--space-xs)',
    minWidth: 0,
  },
  expertsTitle: {
    margin: 0,
    fontSize: 'var(--fontSizeBase300)',
    fontWeight: 600,
    color: 'var(--on-surface)',
  },
  expertsMeta: {
    fontSize: 'var(--fontSizeBase200)',
    color: 'var(--on-surface-variant)',
  },
  expertRowStatic: {
    cursor: 'default',
  },
  expertRowBlocked: {
    cursor: 'default',
    opacity: 0.72,
  },
  expertPath: {
    fontFamily: 'var(--font-mono)',
    fontSize: 'var(--fontSizeBase200)',
    color: 'var(--on-surface-variant)',
    overflowWrap: 'anywhere',
  },
  securityNote: {
    marginTop: 'var(--space-3xs)',
  },
});

const INTERNAL_SKILL_PREFIXES = ['search-boost-', 'internal-', 'debug-'];

export function isAuthorFacingCraftSkill(skill: Pick<CraftKbSkillSummary, 'skillId'>): boolean {
  const id = skill.skillId.trim().toLowerCase();
  return !INTERNAL_SKILL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

type CraftT = (key: string) => string;

export type CraftSkillCategoryId =
  | 'screenwriting'
  | 'methodology'
  | 'craft_overlay'
  | 'cold_start'
  | 'custom';

export const CRAFT_SKILL_CATEGORY_ORDER: readonly CraftSkillCategoryId[] = [
  'screenwriting',
  'methodology',
  'craft_overlay',
  'cold_start',
  'custom',
];

const SKILL_CATEGORY_BY_ID: Record<string, CraftSkillCategoryId> = {
  'screenwriting-craft': 'screenwriting',
  'opening-three-chapters-optimizer': 'screenwriting',
  'writers-room-revision-coach': 'screenwriting',
  'six-step-method': 'methodology',
  'four-causes-method': 'methodology',
  'desire-emotion-method': 'methodology',
  'information-gap-method': 'methodology',
  'character-architect': 'methodology',
  'world-system-architect': 'methodology',
  'anti-collapse-guardrails-method': 'methodology',
  'pacing-rhythm-method': 'methodology',
  'scene-drama-method': 'methodology',
  'story-premise-method': 'methodology',
  'world-building-method': 'methodology',
  'character-naming': 'craft_overlay',
  'narrative-depth-architect': 'craft_overlay',
  'scene-storycraft-director': 'craft_overlay',
  'character-craft-architect': 'craft_overlay',
  'cold-start-thorough': 'cold_start',
  'cold-start-backbone': 'cold_start',
  'cold-start-lightweight': 'cold_start',
};

const SKILL_CATEGORY_LABEL_KEYS: Record<CraftSkillCategoryId, string> = {
  screenwriting: 'craft.hub.skills.categories.screenwriting',
  methodology: 'craft.hub.skills.categories.methodology',
  craft_overlay: 'craft.hub.skills.categories.craftOverlay',
  cold_start: 'craft.hub.skills.categories.coldStart',
  custom: 'craft.hub.skills.categories.custom',
};

export function resolveCraftSkillCategory(
  skill: Pick<CraftKbSkillSummary, 'skillId' | 'kind'>,
): CraftSkillCategoryId {
  const id = skill.skillId.trim().toLowerCase();
  if (id in SKILL_CATEGORY_BY_ID) return SKILL_CATEGORY_BY_ID[id];
  if (id.startsWith('cold-start-')) return 'cold_start';
  if (skill.kind === 'methodology') return 'methodology';
  return 'custom';
}

export function groupCraftSkillsByCategory(
  skills: readonly CraftKbSkillSummary[],
): Array<{ category: CraftSkillCategoryId; skills: CraftKbSkillSummary[] }> {
  const buckets = new Map<CraftSkillCategoryId, CraftKbSkillSummary[]>();
  for (const category of CRAFT_SKILL_CATEGORY_ORDER) buckets.set(category, []);
  for (const skill of skills) {
    const category = resolveCraftSkillCategory(skill);
    buckets.get(category)!.push(skill);
  }
  return CRAFT_SKILL_CATEGORY_ORDER.map((category) => ({
    category,
    skills: buckets.get(category)!,
  })).filter((group) => group.skills.length > 0);
}

const SKILL_DISPLAY_NAME_KEYS: Record<string, string> = {
  'screenwriting-craft': 'craft.hub.skills.displayNames.screenwritingCraft',
  'opening-three-chapters-optimizer': 'craft.hub.skills.displayNames.openingThreeChaptersOptimizer',
  'writers-room-revision-coach': 'craft.hub.skills.displayNames.writersRoomRevisionCoach',
  'anti-collapse-guardrails-method': 'craft.hub.skills.displayNames.antiCollapseGuardrailsMethod',
  'character-architect': 'craft.hub.skills.displayNames.characterArchitect',
  'desire-emotion-method': 'craft.hub.skills.displayNames.desireEmotionMethod',
  'four-causes-method': 'craft.hub.skills.displayNames.fourCausesMethod',
  'information-gap-method': 'craft.hub.skills.displayNames.informationGapMethod',
  'pacing-rhythm-method': 'craft.hub.skills.displayNames.pacingRhythmMethod',
  'scene-drama-method': 'craft.hub.skills.displayNames.sceneDramaMethod',
  'six-step-method': 'craft.hub.skills.displayNames.sixStepMethod',
  'story-premise-method': 'craft.hub.skills.displayNames.storyPremiseMethod',
  'world-building-method': 'craft.hub.skills.displayNames.worldBuildingMethod',
  'world-system-architect': 'craft.hub.skills.displayNames.worldSystemArchitect',
  'character-naming': 'craft.hub.skills.displayNames.characterNaming',
  'narrative-depth-architect': 'craft.hub.skills.displayNames.narrativeDepthArchitect',
  'scene-storycraft-director': 'craft.hub.skills.displayNames.sceneStorycraftDirector',
  'character-craft-architect': 'craft.hub.skills.displayNames.characterCraftArchitect',
  'cold-start-thorough': 'craft.hub.skills.displayNames.coldStartThorough',
  'cold-start-backbone': 'craft.hub.skills.displayNames.coldStartBackbone',
  'cold-start-lightweight': 'craft.hub.skills.displayNames.coldStartLightweight',
};

const SKILL_DESCRIPTION_KEYS: Record<string, string> = {
  'screenwriting-craft': 'craft.hub.skills.descriptions.screenwritingCraft',
  'opening-three-chapters-optimizer': 'craft.hub.skills.descriptions.openingThreeChaptersOptimizer',
  'writers-room-revision-coach': 'craft.hub.skills.descriptions.writersRoomRevisionCoach',
  'anti-collapse-guardrails-method': 'craft.hub.skills.descriptions.antiCollapseGuardrailsMethod',
  'character-architect': 'craft.hub.skills.descriptions.characterArchitect',
  'desire-emotion-method': 'craft.hub.skills.descriptions.desireEmotionMethod',
  'four-causes-method': 'craft.hub.skills.descriptions.fourCausesMethod',
  'information-gap-method': 'craft.hub.skills.descriptions.informationGapMethod',
  'six-step-method': 'craft.hub.skills.descriptions.sixStepMethod',
  'world-system-architect': 'craft.hub.skills.descriptions.worldSystemArchitect',
  'character-naming': 'craft.hub.skills.descriptions.characterNaming',
  'narrative-depth-architect': 'craft.hub.skills.descriptions.narrativeDepthArchitect',
  'scene-storycraft-director': 'craft.hub.skills.descriptions.sceneStorycraftDirector',
  'character-craft-architect': 'craft.hub.skills.descriptions.characterCraftArchitect',
  'cold-start-thorough': 'craft.hub.skills.descriptions.coldStartThorough',
  'cold-start-backbone': 'craft.hub.skills.descriptions.coldStartBackbone',
  'cold-start-lightweight': 'craft.hub.skills.descriptions.coldStartLightweight',
};

export function formatSkillDescription(
  skill: Pick<CraftKbSkillSummary, 'skillId' | 'description'>,
  t: CraftT,
): string {
  const key = SKILL_DESCRIPTION_KEYS[skill.skillId];
  if (key) {
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  return sanitizeSkillProse(skill.description, t);
}

const PRODUCES_LABEL_KEYS: Record<string, string> = {
  'world-guardrails': 'craft.hub.skills.producesLabels.worldGuardrails',
  'character-ensemble': 'craft.hub.skills.producesLabels.characterEnsemble',
  'character-design': 'craft.hub.skills.producesLabels.characterDesign',
  'story-premise': 'craft.hub.skills.producesLabels.storyPremise',
  'information-gap': 'craft.hub.skills.producesLabels.informationGap',
  'pacing-rhythm': 'craft.hub.skills.producesLabels.pacingRhythm',
  'scene-drama': 'craft.hub.skills.producesLabels.sceneDrama',
  'outline-architecture': 'craft.hub.skills.producesLabels.outlineArchitecture',
  'writing-rules': 'craft.hub.skills.producesLabels.writingRules',
};

function isSlugLike(text: string): boolean {
  return /^[a-z0-9]+(?:[-_][a-z0-9]+)+$/i.test(text.trim());
}

export function formatSkillDisplayTitle(
  skill: Pick<CraftKbSkillSummary, 'skillId' | 'name' | 'description'>,
  t: CraftT,
): string {
  const key = SKILL_DISPLAY_NAME_KEYS[skill.skillId];
  if (key) {
    const translated = t(key);
    if (translated && translated !== key) return translated;
  }
  const rawName = skill.name.trim();
  if (rawName && !isSlugLike(rawName)) return rawName;
  if (skill.description) {
    const lead = skill.description.split(/[———:：，。]/)[0]?.trim();
    if (lead && lead.length >= 2 && lead.length <= 20 && /[\u4e00-\u9fff]/.test(lead)) {
      return lead;
    }
  }
  return skill.skillId.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatSkillProducesLabel(produces: string | undefined, t: CraftT): string | null {
  if (!produces) return null;
  const key = produces.trim().toLowerCase();
  if (!key) return null;
  const labelKey = PRODUCES_LABEL_KEYS[key];
  if (labelKey) {
    const translated = t(labelKey);
    if (translated && translated !== labelKey) return translated;
  }
  return key.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function sanitizeSkillProse(text: string | undefined, t: CraftT): string {
  if (!text) return '';
  const resolveTerm = (key: string, fallback: string): string => {
    const value = t(key);
    return value && value !== key ? value : fallback;
  };
  const preWrite = resolveTerm('craft.hub.terms.preWriteReadiness', 'pre-write readiness check');
  const cognition = resolveTerm('craft.hub.terms.cognitionGraph', 'character cognition');
  const agenda = resolveTerm('craft.hub.terms.independentAgenda', 'independent agenda');
  const syncFiles = resolveTerm('craft.hub.terms.syncIntoStoryFiles', 'and syncs into story files');
  const storyUnits = resolveTerm('craft.hub.terms.storyUnits', 'story units');
  const settingArchive = resolveTerm('craft.hub.terms.settingArchive', 'story setting archive');
  const out = text
    .replace(/\bPreWriteReadinessValve\b/g, preWrite)
    .replace(/\bCognitionGraph\b/g, cognition)
    .replace(/\bindependentAgenda\b/g, agenda)
    .replace(
      /(?:配合|并调用|自动落盘|同步落盘|落盘)\s*[a-z]+_[a-z_]+(?:[、,，与和\s]+[a-z]+_[a-z_]+)*(?:一体化落盘|落盘)?/gi,
      syncFiles,
    )
    .replace(
      /\b(?:card_schema_read|asset_cards_update|growth_curve_update|relationship_graph_update|scene_graph_update|creative_brief_update|story_units)\b/gi,
      (m) => {
        if (m.toLowerCase() === 'story_units') return storyUnits;
        return settingArchive;
      },
    )
    .replace(/\s{2,}/g, ' ')
    .replace(/[，、]{2,}/g, '，')
    .trim();
  return out;
}

export function CraftSkillsView({
  skills,
  loading,
  error,
  selectedSkillId,
  onSelectSkill,
  onRetry,
  expertProfiles = [],
  expertsLoading = false,
  expertsError = null,
  onRetryExperts,
  onOpenLearnDialog,
}: CraftSkillsViewProps) {
  const extraStyles = useCraftSkillsExtraStyles();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [query, setQuery] = useState('');

  const authorSkills = useMemo(() => skills.filter(isAuthorFacingCraftSkill), [skills]);

  const filteredSkills = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return authorSkills;
    return authorSkills.filter((skill) => {
      const displayTitle = formatSkillDisplayTitle(skill, t);
      const producesLabel = formatSkillProducesLabel(skill.produces, t) ?? '';
      const localizedDesc = formatSkillDescription(skill, t);
      const cleanDesc = sanitizeSkillProse(skill.description, t);
      const categoryLabel = t(SKILL_CATEGORY_LABEL_KEYS[resolveCraftSkillCategory(skill)]);
      const hay = [
        displayTitle,
        skill.skillId,
        skill.name,
        localizedDesc,
        cleanDesc,
        producesLabel,
        categoryLabel,
        skill.kind ?? '',
        skill.appliesTo.join(' '),
        skill.referenceFiles.join(' '),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [authorSkills, query, t]);

  const groupedSkills = useMemo(() => groupCraftSkillsByCategory(filteredSkills), [filteredSkills]);

  const filteredExperts = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = [...expertProfiles].sort((a, b) => {
      if (a.source !== b.source) {
        return a.source === 'builtin' ? 1 : -1;
      }
      return a.name.localeCompare(b.name);
    });
    if (!q) return sorted;
    return sorted.filter((profile) => {
      const hay = [
        profile.id,
        profile.name,
        profile.focusDimension,
        profile.describe,
        profile.domainTags.join(' '),
        profile.filePath ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [expertProfiles, query]);

  const builtinExpertsCount = useMemo(
    () => expertProfiles.filter((p) => p.source === 'builtin').length,
    [expertProfiles],
  );
  const projectExpertsCount = useMemo(
    () => expertProfiles.filter((p) => p.source !== 'builtin').length,
    [expertProfiles],
  );
  const showExpertsSection = expertsLoading || expertsError !== null || expertProfiles.length > 0;

  return (
    <div className="craft-hub-section" data-craft-hub-view="skills">
      <div className="craft-hub-filterbar">
        <Input
          size="small"
          className="craft-hub-search"
          contentBefore={<FluentIcon name="search" />}
          placeholder={t('craft.hub.skills.searchPlaceholder')}
          value={query}
          onChange={(_e, data) => setQuery(data.value)}
          data-craft-skills-search="true"
        />
        <span className="craft-hub-count" data-craft-skills-count={filteredSkills.length}>
          {t('craft.hub.skills.summaryCount', { count: filteredSkills.length })}
        </span>
        {onOpenLearnDialog && (
          <Button
            type="button"
            size="small"
            appearance="primary"
            icon={<FluentIcon name="sparkle" />}
            data-testid="craft-learn-skill-btn"
            data-craft-action="learn-skill"
            onClick={onOpenLearnDialog}
          >
            {t('craft.hub.learn.openBtn')}
          </Button>
        )}
      </div>

      <PanelBody
        flush
        fadeEdges={false}
        className="materials-listwrap"
        stateKey={
          error !== null
            ? 'error'
            : loading && authorSkills.length === 0 && !showExpertsSection
              ? 'loading'
              : filteredSkills.length === 0 &&
                  filteredExperts.length === 0 &&
                  !expertsLoading &&
                  expertsError === null
                ? 'empty'
                : 'ready'
        }
      >
        {error !== null && (
          <PanelError
            className="materials-state"
            title={t('craft.list.error', { message: error })}
            onRetry={onRetry}
            retryLabel={t('craft.action.refresh')}
          />
        )}
        {loading && authorSkills.length === 0 && (
          <PanelLoading
            className="materials-state"
            rows={4}
            twoLine
            label={t('craft.list.loading')}
          />
        )}
        {!loading &&
          error === null &&
          filteredSkills.length === 0 &&
          filteredExperts.length === 0 &&
          !expertsLoading &&
          expertsError === null && (
            <PanelEmpty
              className="materials-state"
              data-craft-empty="skills"
              iconName="sparkle"
              decorated={false}
              title={
                authorSkills.length === 0
                  ? t('craft.hub.skills.empty')
                  : t('craft.hub.skills.filterEmpty')
              }
            />
          )}
        {groupedSkills.length > 0 && (
          <div className="craft-skill-groups">
            {groupedSkills.map((group) => (
              <section
                key={group.category}
                className="craft-skill-group"
                data-craft-skill-group={group.category}
                aria-label={t(SKILL_CATEGORY_LABEL_KEYS[group.category])}
              >
                <div className="craft-grouphead">
                  <span className="craft-grouphead-name">
                    {t(SKILL_CATEGORY_LABEL_KEYS[group.category])}
                  </span>
                  <Badge size="small" appearance="tint" color="subtle">
                    {group.skills.length}
                  </Badge>
                </div>
                <div className="materials-list craft-hub-list craft-grouplist" role="list">
                  <StaggerGroup distance={4}>
                    {group.skills.map((skill) => {
                      const isSelected = selectedSkillId === skill.skillId;
                      const displayTitle = formatSkillDisplayTitle(skill, t);
                      const producesLabel = formatSkillProducesLabel(skill.produces, t);
                      const cleanDesc = formatSkillDescription(skill, t);
                      const cleanApplies = skill.appliesTo
                        .map((item) => sanitizeSkillProse(item, t))
                        .filter((item) => item.length > 0 && !isSlugLike(item))
                        .slice(0, 4);
                      return (
                        <div
                          key={skill.skillId}
                          role="listitem"
                          className={`craft-hub-row${isSelected ? ' is-selected' : ''}`}
                          data-craft-skill-id={skill.skillId}
                          tabIndex={0}
                          onClick={() => onSelectSkill(skill.skillId)}
                          onKeyDown={(e) => {
                            if (
                              (e.key === 'Enter' || e.key === ' ') &&
                              e.target === e.currentTarget
                            ) {
                              e.preventDefault();
                              onSelectSkill(skill.skillId);
                            }
                          }}
                        >
                          <div className="craft-hub-row-main">
                            <div className="craft-hub-row-head">
                              <span className="craft-hub-row-title">{displayTitle}</span>
                              {producesLabel && (
                                <Badge size="small" appearance="tint" color="informative">
                                  {producesLabel}
                                </Badge>
                              )}
                              {skill.referenceFiles.length > 0 && (
                                <Badge size="small" appearance="tint" color="brand">
                                  {t('craft.hub.skills.refsCount', {
                                    count: skill.referenceFiles.length,
                                  })}
                                </Badge>
                              )}
                            </div>
                            {cleanDesc && <p className="craft-hub-row-summary">{cleanDesc}</p>}
                            {cleanApplies.length > 0 && (
                              <div className="craft-hub-row-tags">
                                {cleanApplies.map((item) => (
                                  <span key={item} className="materials-chip">
                                    {item}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </StaggerGroup>
                </div>
              </section>
            ))}
          </div>
        )}

        {showExpertsSection && (
          <section
            className={extraStyles.expertsSection}
            aria-label={t('craft.hub.experts.sectionTitle')}
            data-testid="craft-expert-profiles-section"
          >
            <div className={extraStyles.expertsHeader}>
              <h3 className={extraStyles.expertsTitle}>{t('craft.hub.experts.sectionTitle')}</h3>
              <span className={extraStyles.expertsMeta} data-testid="craft-expert-profiles-summary">
                {t('craft.hub.experts.countSummary', {
                  builtin: builtinExpertsCount,
                  project: projectExpertsCount,
                })}
              </span>
            </div>

            {expertsError !== null && (
              <PanelError
                className="materials-state"
                title={t('craft.hub.experts.loadError', { message: expertsError })}
                onRetry={onRetryExperts}
                retryLabel={t('craft.action.refresh')}
              />
            )}

            {expertsLoading && expertProfiles.length === 0 && (
              <PanelLoading
                className="materials-state"
                rows={2}
                twoLine
                label={t('craft.list.loading')}
              />
            )}

            {filteredExperts.length > 0 && (
              <div
                className="materials-list craft-hub-list"
                role="list"
                data-testid="craft-expert-profiles-list"
              >
                {filteredExperts.map((profile) => {
                  const isProjectCustom = profile.source !== 'builtin';
                  const isWarn = profile.securityVerdict === 'warn';
                  const isBlocked = profile.securityVerdict === 'blocked';
                  const securityTooltip = isBlocked
                    ? profile.blockedReasons.join('\n') ||
                      t('craft.hub.experts.securityBlockedHint')
                    : isWarn
                      ? profile.warnings.join('\n') || t('craft.hub.experts.securityWarnHint')
                      : '';
                  return (
                    <div
                      key={`${profile.source}:${profile.id}`}
                      role="listitem"
                      className={`craft-hub-row ${isBlocked ? extraStyles.expertRowBlocked : extraStyles.expertRowStatic}`}
                      data-craft-expert-id={profile.id}
                      data-craft-expert-source={profile.source}
                      data-craft-expert-verdict={profile.securityVerdict}
                    >
                      <div className="craft-hub-row-main">
                        <div className="craft-hub-row-head">
                          <span className="craft-hub-row-title">{profile.name}</span>
                          <Badge
                            size="small"
                            appearance={isProjectCustom ? 'tint' : 'outline'}
                            color={isProjectCustom ? 'brand' : 'informative'}
                            data-expert-layer={isProjectCustom ? 'project' : 'builtin'}
                          >
                            {isProjectCustom
                              ? t('craft.hub.experts.layerProject')
                              : t('craft.hub.experts.layerBuiltin')}
                          </Badge>
                          {profile.focusDimension && (
                            <Badge size="small" appearance="tint" color="informative">
                              {profile.focusDimension}
                            </Badge>
                          )}
                          {isWarn && (
                            <Tooltip label={securityTooltip} multiline>
                              <Badge
                                size="small"
                                appearance="tint"
                                color="warning"
                                data-testid={`expert-security-badge-${profile.id}`}
                                data-expert-security="warn"
                              >
                                {t('craft.hub.experts.securityWarn')}
                              </Badge>
                            </Tooltip>
                          )}
                          {isBlocked && (
                            <Tooltip label={securityTooltip} multiline>
                              <Badge
                                size="small"
                                appearance="tint"
                                color="danger"
                                data-testid={`expert-security-badge-${profile.id}`}
                                data-expert-security="blocked"
                              >
                                {t('craft.hub.experts.securityBlocked')}
                              </Badge>
                            </Tooltip>
                          )}
                        </div>
                        {profile.describe && (
                          <p className="craft-hub-row-summary">{profile.describe}</p>
                        )}
                        {isProjectCustom && profile.filePath && (
                          <span className={extraStyles.expertPath}>{profile.filePath}</span>
                        )}
                        {isBlocked && profile.blockedReasons.length > 0 && (
                          <div className={extraStyles.securityNote}>
                            <InlineNotice intent="warning" compact>
                              {profile.blockedReasons.join(' · ')}
                            </InlineNotice>
                          </div>
                        )}
                        {isWarn && profile.warnings.length > 0 && (
                          <div className={extraStyles.securityNote}>
                            <InlineNotice intent="warning" compact>
                              {profile.warnings.join(' · ')}
                            </InlineNotice>
                          </div>
                        )}
                        {profile.domainTags.length > 0 && (
                          <div className="craft-hub-row-tags">
                            {profile.domainTags.slice(0, 4).map((tag) => (
                              <span key={tag} className="materials-chip">
                                {tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </PanelBody>
    </div>
  );
}
