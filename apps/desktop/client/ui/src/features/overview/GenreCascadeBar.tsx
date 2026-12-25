import { useEffect, useMemo, useState } from 'react';
import type { z } from 'zod';
import {
  BUILT_IN_STYLE_SUITES,
  BUILTIN_TITLE_PRESETS,
  GENRE_PLOT_RULER_PRESETS,
  STYLE_STAGE_SLOTS,
  applyStyleSuiteToWritingRulesConfig,
  buildRecommendedWorldGuardrails,
  createDefaultWritingRulesConfig,
  getActiveStyleSuiteId,
  getAtlasGenrePreset,
  getBuiltinCardPresetPack,
  getBuiltinCustomTablePreset,
  getWorldSimPresetPack,
  resolveGenrePresetBundle,
  type BookDistributionProfile,
  type PlotRulerProfile,
  type WritingRulesConfig,
  type creativeBriefSchema,
  type creativePreferencesSchema,
  type worldSettingSchema,
} from '@closure/shared-contracts';
import {
  CheckmarkCircleRegular,
  FlashRegular,
  ShieldCheckmarkRegular,
} from '@fluentui/react-icons';
import { Badge, Button, Checkbox, FluentIcon } from '../../shared/components/fluent';
import { SpringCollapse } from '../../shared/components/motion';
import { cardSchemaApi, hasCardSchemaBridge } from '../../shared/api/cardSchema';
import {
  setAutonomyMode as setWorldSimAutonomyIpc,
  hasWorldSimV2Bridge,
} from '../../shared/api/worldSim';
import { upsertWorldCustomTable } from '../../shared/api/worldState';
import { useI18n } from '../../shared/i18n/useI18n';
import { hasConfiguredWorldGuardrails } from '../../shared/store/agentSettingsSlice';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { storage } from '../../shared/store/storage';
import { useToastStore } from '../../shared/store/toastStore';
import { notifySandboxReadonly } from '../tour/sandboxGuard';
import {
  resolveLocalizedSuiteName,
  resolveLocalizedTitlePresetLabel,
} from '../writing-rules/builtInSuites';

type CreativeBrief = z.infer<typeof creativeBriefSchema>;
type WorldSetting = z.infer<typeof worldSettingSchema>;
type CreativePreferences = z.infer<typeof creativePreferencesSchema>;

export type GenreCascadeItemKey =
  | 'styleSuite'
  | 'guardrails'
  | 'plotRuler'
  | 'cardSchema'
  | 'customTables'
  | 'worldSim'
  | 'atlas'
  | 'visualStyleKit';

export const GENRE_CASCADE_STORAGE_PREFIX = {
  atlas: 'wave10.atlasGenrePreset:',
  worldSim: 'wave10.worldSimGenrePack:',
  visualStyleKit: 'wave10.visualGenreRecipe:',
} as const;

export interface GenreCascadeBarProps {
  genreTags: readonly string[];
  effectiveProfile: BookDistributionProfile;
  creativeBrief: CreativeBrief | undefined;
  worldSetting: WorldSetting | undefined;
  creativePreferences: CreativePreferences | undefined;
  writingRules: WritingRulesConfig | undefined;
  projectPath?: string;
  projectId?: string;
  isSandboxShowcase: boolean;
  resolvedLocale: string;
  onUpdateBrief: (patch: Partial<CreativeBrief>) => void;
  onUpdateWorldSetting: (next: Record<string, unknown>) => void;
  onUpdateCreativePreferences: (patch: Partial<CreativePreferences>) => void;
  onSaveWritingRules: (next: WritingRulesConfig) => Promise<void>;
}

const VISUAL_RECIPE_I18N_KEYS: Readonly<Record<string, string>> = {
  genre_xianxia_cultivation: 'overviewSetup.visualRecipeLabels.genreXianxiaCultivation',
  genre_urban_supernatural_ln: 'overviewSetup.visualRecipeLabels.genreUrbanSupernaturalLn',
  genre_urban_noir_clueboard: 'overviewSetup.visualRecipeLabels.genreUrbanNoirClueboard',
  genre_western_fantasy_epic: 'overviewSetup.visualRecipeLabels.genreWesternFantasyEpic',
  genre_ancient_mystery: 'overviewSetup.visualRecipeLabels.genreAncientMystery',
  genre_scifi_cyber_wasteland: 'overviewSetup.visualRecipeLabels.genreScifiCyberWasteland',
  genre_modern_romance_soft: 'overviewSetup.visualRecipeLabels.genreModernRomanceSoft',
};

function formatVisualRecipeLabel(key: string, t: (k: string) => string): string {
  const i18nKey = VISUAL_RECIPE_I18N_KEYS[key];
  if (i18nKey) {
    const val = t(i18nKey);
    if (val && val !== i18nKey) return val;
  }
  return key.replace(/^genre_/, '').replace(/_/g, ' ');
}

function isFiveStageCustomized(rules: WritingRulesConfig | undefined): boolean {
  if (!rules?.fiveStageStyle) return false;
  return STYLE_STAGE_SLOTS.some((slot) => rules.fiveStageStyle[slot]?.userCustomized === true);
}

export function GenreCascadeBar({
  genreTags,
  effectiveProfile,
  creativeBrief,
  worldSetting,
  creativePreferences,
  writingRules,
  projectPath,
  projectId,
  isSandboxShowcase,
  resolvedLocale,
  onUpdateBrief,
  onUpdateWorldSetting,
  onUpdateCreativePreferences,
  onSaveWritingRules,
}: GenreCascadeBarProps) {
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const worldCustomTables = useWorldStateStore((s) => s.worldCustomTables);
  const loadWorldCustomTables = useWorldStateStore((s) => s.loadWorldCustomTables);

  const [expanded, setExpanded] = useState(true);
  const [schemaPreviewOpen, setSchemaPreviewOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [appliedCardPresets, setAppliedCardPresets] = useState<string[]>([]);

  const normProjectKey = projectPath ? normalizeProjectPathForCompare(projectPath) : '';

  const bundle = useMemo(
    () => resolveGenrePresetBundle(genreTags, effectiveProfile),
    [genreTags, effectiveProfile],
  );

  // Hydrate applied card preset IDs when desktop bridge exists
  useEffect(() => {
    if (!projectPath || !hasCardSchemaBridge()) {
      setAppliedCardPresets([]);
      return;
    }
    let cancelled = false;
    void cardSchemaApi
      .getCardSchema({ projectPath })
      .then((res) => {
        if (!cancelled) {
          setAppliedCardPresets(res.schema.appliedPresetIds ?? []);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectPath]);

  const recommendedSuite = useMemo(
    () => BUILT_IN_STYLE_SUITES.find((s) => s.suiteId === bundle.styleSuiteId),
    [bundle.styleSuiteId],
  );
  const recommendedTitlePreset = useMemo(
    () => BUILTIN_TITLE_PRESETS.find((p) => p.presetId === bundle.titlePresetId),
    [bundle.titlePresetId],
  );
  const recommendedRuler = GENRE_PLOT_RULER_PRESETS[bundle.plotRulerKey];
  const recommendedCardPack = useMemo(
    () => getBuiltinCardPresetPack(bundle.cardPresetPackId, { allowAdult: bundle.allowAdult }),
    [bundle.cardPresetPackId, bundle.allowAdult],
  );
  const recommendedTablePresets = useMemo(
    () =>
      bundle.customTablePresetIds
        .map((id) => getBuiltinCustomTablePreset(id))
        .filter((item): item is NonNullable<typeof item> => Boolean(item)),
    [bundle.customTablePresetIds],
  );
  const recommendedWorldSimPack = useMemo(
    () => getWorldSimPresetPack(bundle.worldSimPresetPackId),
    [bundle.worldSimPresetPackId],
  );
  const recommendedAtlasPreset = useMemo(
    () => getAtlasGenrePreset(bundle.atlasPresetId),
    [bundle.atlasPresetId],
  );
  const recommendedGuardrails = useMemo(
    () =>
      buildRecommendedWorldGuardrails({
        genreTags,
        genre: creativeBrief?.genre,
        audience: creativeBrief?.audience,
        powerSystemType: creativeBrief?.power_system_type,
        bookDistributionProfile: effectiveProfile,
      }),
    [
      genreTags,
      creativeBrief?.genre,
      creativeBrief?.audience,
      creativeBrief?.power_system_type,
      effectiveProfile,
    ],
  );

  const savedAtlasPresetId = normProjectKey
    ? storage.get<string | null>(`${GENRE_CASCADE_STORAGE_PREFIX.atlas}${normProjectKey}`, null)
    : null;
  const savedWorldSimPackId = normProjectKey
    ? storage.get<string | null>(`${GENRE_CASCADE_STORAGE_PREFIX.worldSim}${normProjectKey}`, null)
    : null;
  const savedVisualRecipeKey = normProjectKey
    ? storage.get<string | null>(
        `${GENRE_CASCADE_STORAGE_PREFIX.visualStyleKit}${normProjectKey}`,
        null,
      )
    : null;

  const existingTableIds = useMemo(
    () => new Set((worldCustomTables ?? []).map((tbl) => tbl.tableId)),
    [worldCustomTables],
  );

  const items = useMemo(() => {
    const activeSuiteId = getActiveStyleSuiteId(writingRules?.fiveStageStyle);
    const styleCustomized = isFiveStageCustomized(writingRules);
    const styleSynced = !styleCustomized && activeSuiteId === bundle.styleSuiteId;

    const existingGuardrails = worldSetting?.world_guardrails;
    const guardrailsConfigured = hasConfiguredWorldGuardrails(existingGuardrails);
    const guardrailsSynced =
      Boolean(existingGuardrails?.presetPackId) &&
      existingGuardrails?.presetPackId === recommendedGuardrails.presetPackId;
    const guardrailsCustomized = guardrailsConfigured && !guardrailsSynced;

    const existingRuler = creativeBrief?.plot_ruler_profile;
    const rulerCustomized =
      existingRuler?.source === 'author_custom' || existingRuler?.source === 'decon_derived';
    const rulerSynced = !rulerCustomized && existingRuler?.presetKey === bundle.plotRulerKey;

    const cardSchemaSynced = appliedCardPresets.includes(bundle.cardPresetPackId);

    const missingTables = recommendedTablePresets.filter(
      (p) => !existingTableIds.has(p.tableDef.tableId),
    );
    const customTablesSynced = recommendedTablePresets.length > 0 && missingTables.length === 0;

    const existingAutonomy = creativePreferences?.worldSimAutonomyMode;
    const worldSimCustomized =
      Boolean(existingAutonomy) &&
      Boolean(recommendedWorldSimPack) &&
      existingAutonomy !== recommendedWorldSimPack!.recommendedAutonomyMode &&
      savedWorldSimPackId !== bundle.worldSimPresetPackId;
    const worldSimSynced =
      savedWorldSimPackId === bundle.worldSimPresetPackId &&
      (!recommendedWorldSimPack ||
        existingAutonomy === recommendedWorldSimPack.recommendedAutonomyMode);

    const atlasSynced = savedAtlasPresetId === bundle.atlasPresetId;
    const atlasCustomized = Boolean(savedAtlasPresetId) && !atlasSynced;

    const visualSynced = savedVisualRecipeKey === bundle.visualGenreRecipeKey;
    const visualCustomized = Boolean(savedVisualRecipeKey) && !visualSynced;

    const guardrailPackId = recommendedGuardrails.presetPackId ?? 'universal-core';
    const guardrailPackKey = `overviewSetup.presetPack_${guardrailPackId.replace(/-/g, '_')}`;
    const guardrailPackLabel = t(guardrailPackKey);

    return [
      {
        key: 'styleSuite' as const,
        label: t('overviewSetup.cascadeItemStyleSuite'),
        targetText: recommendedSuite
          ? `${resolveLocalizedSuiteName(recommendedSuite, t)}${
              recommendedTitlePreset
                ? ` · ${resolveLocalizedTitlePresetLabel(recommendedTitlePreset, t)}`
                : ''
            }`
          : bundle.styleSuiteId,
        customized: styleCustomized,
        alreadySynced: styleSynced,
      },
      {
        key: 'guardrails' as const,
        label: t('overviewSetup.cascadeItemGuardrails'),
        targetText: guardrailPackLabel === guardrailPackKey ? guardrailPackId : guardrailPackLabel,
        customized: guardrailsCustomized,
        alreadySynced: guardrailsSynced,
      },
      {
        key: 'plotRuler' as const,
        label: t('overviewSetup.cascadeItemPlotRuler'),
        targetText: recommendedRuler?.label ?? bundle.plotRulerKey,
        customized: rulerCustomized,
        alreadySynced: rulerSynced,
      },
      {
        key: 'cardSchema' as const,
        label: t('overviewSetup.cascadeItemCardSchema'),
        targetText: recommendedCardPack
          ? `${recommendedCardPack.name} (${t('overviewSetup.cascadeCardPackMeta', {
              categories: recommendedCardPack.customCategories.length,
              fields: recommendedCardPack.customFields.length,
            })})`
          : bundle.cardPresetPackId,
        customized: false,
        alreadySynced: cardSchemaSynced,
      },
      {
        key: 'customTables' as const,
        label: t('overviewSetup.cascadeItemCustomTables'),
        targetText:
          recommendedTablePresets.length > 0
            ? recommendedTablePresets.map((p) => p.name).join(' / ')
            : t('overviewSetup.cascadeNoneRecommended'),
        customized: false,
        alreadySynced: customTablesSynced,
      },
      {
        key: 'worldSim' as const,
        label: t('overviewSetup.cascadeItemWorldSim'),
        targetText: recommendedWorldSimPack
          ? `${recommendedWorldSimPack.name} (${recommendedWorldSimPack.factionClockTemplates.length} / ${recommendedWorldSimPack.actorAgendaTemplates.length})`
          : bundle.worldSimPresetPackId,
        customized: worldSimCustomized,
        alreadySynced: worldSimSynced,
      },
      {
        key: 'atlas' as const,
        label: t('overviewSetup.cascadeItemAtlas'),
        targetText: recommendedAtlasPreset
          ? `${recommendedAtlasPreset.name} · ${recommendedAtlasPreset.generatorTemplate}`
          : bundle.atlasPresetId,
        customized: atlasCustomized,
        alreadySynced: atlasSynced,
      },
      {
        key: 'visualStyleKit' as const,
        label: t('overviewSetup.cascadeItemVisualKit'),
        targetText: formatVisualRecipeLabel(bundle.visualGenreRecipeKey, t),
        customized: visualCustomized,
        alreadySynced: visualSynced,
      },
    ];
  }, [
    appliedCardPresets,
    bundle,
    creativeBrief?.plot_ruler_profile,
    creativePreferences?.worldSimAutonomyMode,
    existingTableIds,
    recommendedAtlasPreset,
    recommendedCardPack,
    recommendedGuardrails.presetPackId,
    recommendedRuler?.label,
    recommendedSuite,
    recommendedTablePresets,
    recommendedTitlePreset,
    recommendedWorldSimPack,
    savedAtlasPresetId,
    savedVisualRecipeKey,
    savedWorldSimPackId,
    t,
    worldSetting?.world_guardrails,
    writingRules,
  ]);

  const [selectedKeys, setSelectedKeys] = useState<Set<GenreCascadeItemKey>>(() => new Set());

  // Re-evaluate default checked selection whenever matched genre bundle changes:
  // ALWAYS leave user-customized configs unchecked to enforce non-destructive protection.
  const bundleFingerprint = `${bundle.primary.bundleId}|${genreTags.join(',')}|${effectiveProfile}`;
  useEffect(() => {
    const defaults = new Set<GenreCascadeItemKey>();
    for (const item of items) {
      if (!item.customized && !item.alreadySynced) {
        defaults.add(item.key);
      }
    }
    setSelectedKeys(defaults);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bundleFingerprint]);

  const toggleItem = (key: GenreCascadeItemKey) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleApplySelected = async () => {
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (syncing || selectedKeys.size === 0) return;
    setSyncing(true);
    let appliedCount = 0;

    try {
      // 1. Five-Stage Style Suite & default title preset
      if (selectedKeys.has('styleSuite')) {
        const baseRules =
          writingRules ??
          createDefaultWritingRulesConfig({ bookDistributionProfile: effectiveProfile });
        let nextRules = applyStyleSuiteToWritingRulesConfig(baseRules, bundle.styleSuiteId);
        if (bundle.titlePresetId) {
          nextRules = {
            ...nextRules,
            chapterTitlePolicy: {
              ...nextRules.chapterTitlePolicy,
              defaultRule: {
                ...(nextRules.chapterTitlePolicy.defaultRule ?? {
                  enabled: true,
                  exampleTitles: [],
                  antiCloneMode: 'diverse_hooks',
                }),
                presetCardId: bundle.titlePresetId,
              },
            },
          };
        }
        await onSaveWritingRules(nextRules);
        appliedCount += 1;
      }

      // 2. World Guardrails (preserve user-filled tierAnchors/rules non-destructively)
      if (selectedKeys.has('guardrails')) {
        const existingPower = worldSetting?.world_guardrails?.powerAndMapGuard;
        const existingCanon = worldSetting?.world_guardrails?.canonAndRuleGuard;
        const mergedGuardrails = {
          ...recommendedGuardrails,
          powerAndMapGuard: recommendedGuardrails.powerAndMapGuard
            ? {
                ...recommendedGuardrails.powerAndMapGuard,
                tierAnchors:
                  existingPower?.tierAnchors && existingPower.tierAnchors.length > 0
                    ? existingPower.tierAnchors
                    : recommendedGuardrails.powerAndMapGuard.tierAnchors,
                ...(existingPower?.ceilingSummary
                  ? { ceilingSummary: existingPower.ceilingSummary }
                  : {}),
                ...(existingPower?.socialReferenceConstant
                  ? { socialReferenceConstant: existingPower.socialReferenceConstant }
                  : {}),
              }
            : recommendedGuardrails.powerAndMapGuard,
          canonAndRuleGuard: recommendedGuardrails.canonAndRuleGuard
            ? {
                ...recommendedGuardrails.canonAndRuleGuard,
                immutableMacroEvents:
                  existingCanon?.immutableMacroEvents &&
                  existingCanon.immutableMacroEvents.length > 0
                    ? existingCanon.immutableMacroEvents
                    : recommendedGuardrails.canonAndRuleGuard.immutableMacroEvents,
                immutableCoreRules:
                  existingCanon?.immutableCoreRules && existingCanon.immutableCoreRules.length > 0
                    ? existingCanon.immutableCoreRules
                    : recommendedGuardrails.canonAndRuleGuard.immutableCoreRules,
              }
            : recommendedGuardrails.canonAndRuleGuard,
        };
        onUpdateWorldSetting({
          ...(worldSetting ?? {}),
          world_guardrails: mergedGuardrails,
        });
        appliedCount += 1;
      }

      // 3. Plot Ruler (+ structure_pattern ONLY when unset/blank)
      if (selectedKeys.has('plotRuler') && recommendedRuler) {
        const nextProfile: PlotRulerProfile = {
          ...recommendedRuler,
          source: 'genre_preset',
          generatedAt: new Date().toISOString(),
        };
        const briefPatch: Partial<CreativeBrief> = {
          plot_ruler_profile: nextProfile,
        };
        if (
          (!creativeBrief?.structure_pattern || creativeBrief.structure_pattern === 'blank') &&
          bundle.recommendedPatternIds[0]
        ) {
          briefPatch.structure_pattern = bundle.recommendedPatternIds[0];
        }
        onUpdateBrief(briefPatch);
        appliedCount += 1;
      }

      // 4. Setting Card Schema Preset Pack (non-destructive merge)
      if (selectedKeys.has('cardSchema') && projectPath && hasCardSchemaBridge()) {
        try {
          const res = await cardSchemaApi.applyCardPreset({
            projectPath,
            presetId: bundle.cardPresetPackId,
          });
          if (res.ok) {
            setAppliedCardPresets(res.schema.appliedPresetIds ?? []);
          }
          appliedCount += 1;
        } catch {
          // Ignore bridge error gracefully while still completing remaining items
        }
      } else if (selectedKeys.has('cardSchema')) {
        setAppliedCardPresets((prev) =>
          prev.includes(bundle.cardPresetPackId) ? prev : [...prev, bundle.cardPresetPackId],
        );
        appliedCount += 1;
      }

      // 5. Custom System Table Blueprints (create missing only, never overwrite existing)
      if (selectedKeys.has('customTables') && recommendedTablePresets.length > 0) {
        const targetProjectId = projectId;
        let createdAny = false;
        if (targetProjectId) {
          for (const preset of recommendedTablePresets) {
            if (existingTableIds.has(preset.tableDef.tableId)) continue;
            try {
              await upsertWorldCustomTable({
                projectId: targetProjectId,
                schema: preset.tableDef,
                rows: preset.sampleInitialRows.map((row) => ({
                  rowKey: row.rowKey,
                  values: { ...row.values },
                })),
              });
              createdAny = true;
            } catch {
              // Skip if bridge unavailable or table already exists
            }
          }
          if (createdAny) {
            await loadWorldCustomTables();
          }
        }
        appliedCount += 1;
      }

      // 6. WorldSim V2 Starter Pack
      if (selectedKeys.has('worldSim') && recommendedWorldSimPack) {
        if (normProjectKey) {
          storage.set(
            `${GENRE_CASCADE_STORAGE_PREFIX.worldSim}${normProjectKey}`,
            recommendedWorldSimPack.presetId,
          );
        }
        onUpdateCreativePreferences({
          worldSimAutonomyMode: recommendedWorldSimPack.recommendedAutonomyMode,
        });
        if (projectPath && hasWorldSimV2Bridge()) {
          void setWorldSimAutonomyIpc({
            projectPath,
            mode: recommendedWorldSimPack.recommendedAutonomyMode,
          });
        }
        appliedCount += 1;
      }

      // 7. Atlas Genre Preset Anchor
      if (selectedKeys.has('atlas') && recommendedAtlasPreset) {
        if (normProjectKey) {
          storage.set(
            `${GENRE_CASCADE_STORAGE_PREFIX.atlas}${normProjectKey}`,
            recommendedAtlasPreset.presetId,
          );
        }
        appliedCount += 1;
      }

      // 8. Wave 9B BookStyleKit Visual Genre Recipe Anchor
      if (selectedKeys.has('visualStyleKit')) {
        if (normProjectKey) {
          storage.set(
            `${GENRE_CASCADE_STORAGE_PREFIX.visualStyleKit}${normProjectKey}`,
            bundle.visualGenreRecipeKey,
          );
        }
        appliedCount += 1;
      }

      if (appliedCount > 0) {
        showToast(t('overviewSetup.cascadeSyncDoneToast', { count: appliedCount }), 'success');
      }
    } finally {
      setSyncing(false);
    }
  };

  if (genreTags.length === 0) {
    return (
      <div
        className="overview-cascade-bar overview-cascade-bar--empty"
        data-testid="genre-cascade-bar"
        data-cascade-empty="true"
      >
        <div className="overview-cascade-bar__head">
          <span className="overview-cascade-bar__title-row">
            <FlashRegular aria-hidden="true" />
            <span className="overview-cascade-bar__title">{t('overviewSetup.cascadeTitle')}</span>
          </span>
          <span className="overview-cascade-bar__hint">
            {t('overviewSetup.cascadePickGenreHint')}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="overview-cascade-bar"
      data-testid="genre-cascade-bar"
      data-cascade-bundle-id={bundle.primary.bundleId}
    >
      <div className="overview-cascade-bar__head">
        <div className="overview-cascade-bar__title-row">
          <FlashRegular aria-hidden="true" />
          <span className="overview-cascade-bar__title">{t('overviewSetup.cascadeTitle')}</span>
          <Badge
            appearance="tint"
            color="brand"
            size="small"
            data-testid="genre-cascade-bundle-badge"
          >
            {bundle.primary.label}
          </Badge>
          {bundle.allowAdult && bundle.primary.adultOnly ? (
            <Badge appearance="tint" color="danger" size="small">
              R18
            </Badge>
          ) : null}
        </div>

        <div className="overview-cascade-bar__head-actions">
          <Button
            size="small"
            appearance="primary"
            icon={<CheckmarkCircleRegular />}
            disabled={isSandboxShowcase || syncing || selectedKeys.size === 0}
            data-testid="genre-cascade-sync-btn"
            onClick={() => {
              void handleApplySelected();
            }}
          >
            {syncing
              ? t('overviewSetup.cascadeSyncingBtn')
              : t('overviewSetup.cascadeSyncSelectedBtn', { count: selectedKeys.size })}
          </Button>
          <Button
            size="small"
            appearance="subtle"
            aria-expanded={expanded}
            aria-controls={expanded ? 'overview-cascade-bar-grid' : undefined}
            icon={
              <FluentIcon
                name="chevronDown"
                className={`overview-chevron${expanded ? ' is-open' : ''}`}
              />
            }
            iconPosition="after"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? t('overviewSetup.cascadeCollapse') : t('overviewSetup.cascadeExpand')}
          </Button>
        </div>
      </div>

      <p className="overview-cascade-bar__subtitle">{t('overviewSetup.cascadeSubtitle')}</p>

      <SpringCollapse
        open={expanded}
        id="overview-cascade-bar-grid"
        className="overview-collapse-host"
      >
        <div className="overview-cascade-bar__grid" role="list">
          {items.map((item) => {
            const checked = selectedKeys.has(item.key);
            return (
              <div
                key={item.key}
                role="listitem"
                className={`overview-cascade-item${item.customized ? ' is-protected' : ''}${item.alreadySynced ? ' is-synced' : ''}`}
                data-cascade-item={item.key}
                data-cascade-customized={item.customized ? 'true' : 'false'}
              >
                <div className="overview-cascade-item__top">
                  <Checkbox
                    size="medium"
                    checked={checked}
                    disabled={isSandboxShowcase || syncing}
                    label={item.label}
                    data-testid={`cascade-check-${item.key}`}
                    onChange={() => toggleItem(item.key)}
                  />
                  <div className="overview-cascade-item__badges">
                    {item.customized ? (
                      <Badge
                        size="small"
                        appearance="tint"
                        color="warning"
                        icon={<ShieldCheckmarkRegular />}
                        data-cascade-protected-badge={item.key}
                      >
                        {t('overviewSetup.cascadeProtectedBadge')}
                      </Badge>
                    ) : item.alreadySynced ? (
                      <Badge size="small" appearance="tint" color="success">
                        {t('overviewSetup.cascadeSyncedBadge')}
                      </Badge>
                    ) : (
                      <Badge size="small" appearance="outline" color="informative">
                        {t('overviewSetup.cascadePendingBadge')}
                      </Badge>
                    )}
                  </div>
                </div>

                <div className="overview-cascade-item__target">{item.targetText}</div>

                {item.key === 'cardSchema' && recommendedCardPack ? (
                  <div className="overview-cascade-item__preview-wrap">
                    <Button
                      size="small"
                      appearance="subtle"
                      aria-expanded={schemaPreviewOpen}
                      aria-controls={
                        schemaPreviewOpen ? 'overview-cascade-field-preview' : undefined
                      }
                      icon={
                        <FluentIcon
                          name="chevronDown"
                          className={`overview-chevron${schemaPreviewOpen ? ' is-open' : ''}`}
                        />
                      }
                      iconPosition="after"
                      data-testid="cascade-card-schema-preview-toggle"
                      onClick={() => setSchemaPreviewOpen((v) => !v)}
                    >
                      {schemaPreviewOpen
                        ? t('overviewSetup.cascadeHideFieldsBtn')
                        : t('overviewSetup.cascadePreviewFieldsBtn')}
                    </Button>
                    <SpringCollapse
                      open={schemaPreviewOpen}
                      id="overview-cascade-field-preview"
                      className="overview-collapse-host overview-collapse-host--full"
                    >
                      <div
                        className="overview-cascade-field-preview"
                        data-testid="cascade-card-schema-preview"
                      >
                        {recommendedCardPack.customCategories.length > 0 ? (
                          <div className="overview-cascade-preview-row">
                            <span className="overview-cascade-preview-label">
                              {t('overviewSetup.cascadePreviewCategoriesLabel')}
                            </span>
                            <span>
                              {recommendedCardPack.customCategories.map((c) => c.label).join(' · ')}
                            </span>
                          </div>
                        ) : null}
                        <div className="overview-cascade-preview-row">
                          <span className="overview-cascade-preview-label">
                            {t('overviewSetup.cascadePreviewFieldsLabel')}
                          </span>
                          <span>
                            {recommendedCardPack.customFields
                              .slice(0, 8)
                              .map((f) => `${f.label} (${f.control})`)
                              .join(' · ')}
                          </span>
                        </div>
                      </div>
                    </SpringCollapse>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </SpringCollapse>
    </div>
  );
}
