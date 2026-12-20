import { useId, useMemo, useState } from 'react';
import {
  CLIMAX_BUILD_MODE_VOCAB,
  normalizeUnitPhase,
  PAYOFF_SETTLEMENT_DIMENSIONS,
  PROMISE_CATEGORY_VOCAB,
  promiseRegistrySchema,
  resolveEpisodeUnitRef,
  TWIST_MECHANISM_VOCAB,
  type EpisodeClimaxStakesCard,
  type EpisodeConflictChain,
  type EpisodeOutline,
  type EpisodePayoffSettlement,
  type EpisodeUnitPhase,
  type ManipulationMode,
  type PayoffSettlementDimensionKey,
  type PromiseEntry,
  type ResolvedStoryUnit,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Switch,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { DetailPane } from '../../shared/components/detail-pane';
import { PanelHeaderAction } from '../../shared/components/panel';
import { useAppStore } from '../../shared/store/appStore';
import {
  findFirstSceneIdForChapter,
  INFO_GAP_MODE_META,
  projectEpisodeInfoGapUpdate,
  resolveEpisodeInfoGapEntry,
  UNIT_PHASE_ORDER,
  type EpisodeUpdatePatch,
} from '../editor/outlinePanelModel';
import { AutoGrowTextarea } from './AutoGrowTextarea';
import { EpisodeDramaticBudgetSection } from './EpisodeDramaticBudgetSection';
import { findChapterForEpisode, openOrCreateChapterForEpisode } from './episodeWritingBridge';
import { isOutlineBlankTarget } from './PhaseDetailPane';
import {
  buildExpectationAnchorPatch,
  EXPECTATION_ANCHOR_ITEMS,
  PROMISE_ANCHOR_REF_PREFIX,
  resolveEpisodeExpectationAnchors,
} from './PhaseEpisodes';
import { phaseDetailPaneStore } from './phaseDetailPaneState';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const STATUS_OPTIONS = ['planned', 'drafted', 'revised', 'locked'] as const;
const STATUS_LABEL_KEYS: Record<(typeof STATUS_OPTIONS)[number], string> = {
  planned: 'outline.episodeStatusPlanned',
  drafted: 'outline.episodeStatusDrafted',
  revised: 'outline.episodeStatusRevised',
  locked: 'outline.episodeStatusLocked',
};

const CLIMAX_MODE_SET = new Set<string>(CLIMAX_BUILD_MODE_VOCAB.map((v) => v.value));
const TWIST_SET = new Set<string>(TWIST_MECHANISM_VOCAB.map((v) => v.value));
const EXPECTATION_ANCHOR_VALUE_SET = new Set<string>(EXPECTATION_ANCHOR_ITEMS.map((i) => i.value));
const PROMISE_CATEGORY_GLOSS = new Map<string, string>(
  PROMISE_CATEGORY_VOCAB.map((item) => [item.value, item.gloss]),
);

export interface EpisodeTacticalPaneProps {
  episode: EpisodeOutline;
  phaseEpisodes: readonly EpisodeOutline[];
  phaseUnits: readonly ResolvedStoryUnit[];
  sceneGraph: unknown;
  open: boolean;
  locked: boolean;
  aiDisabled: boolean;
  onExited: () => void;
  onClose: () => void;
  onUpdateEpisode: (episodeId: string, patch: EpisodeUpdatePatch) => void;
  onRemoveEpisode: (ep: EpisodeOutline) => void;
  onDiscussEpisode: (ep: EpisodeOutline) => void;
  onJumpStructureEpisode: (ep: EpisodeOutline) => void;
  onJumpToScene?: (sceneId: string) => void;
  t: Translate;
}

/**
 * Wave 8A V3：右侧单层 DetailPane — 单章战术卡检视器（Zero Nested Cards）。
 * 覆盖：基础信息与核心卖点节拍、高潮反推筹码卡、四因冲突链与 9 类转折、
 * 6 类信息差（读✓ 主✓ 敌✗ 图例）、四重爽点精选 1–2 维结算与反套路刻意破格、
 * 以及彻底双轨解耦的「期待锚挂接 expectation_anchor_refs」与「自由文本 ep.foreshadowing」。
 */
export function EpisodeTacticalPane({
  episode,
  phaseEpisodes,
  phaseUnits,
  sceneGraph,
  open,
  locked,
  aiDisabled,
  onExited,
  onClose,
  onUpdateEpisode,
  onRemoveEpisode,
  onDiscussEpisode,
  onJumpStructureEpisode,
  onJumpToScene,
  t,
}: EpisodeTacticalPaneProps) {
  const { width } = phaseDetailPaneStore.useState();
  const baseId = useId();
  const restoreFocusTarget = useRestoreFocusTarget();

  const novelChapters = useAppStore((s) => s.novelChapters);
  const rawPromiseRegistry = useAppStore((s) => s.creativeFields.promise_registry);
  const rawInfoReleaseMap = useAppStore((s) => s.creativeFields.info_release_map);
  const updateField = useAppStore((s) => s.updateField);

  const [foreshadowDraft, setForeshadowDraft] = useState('');

  const openPromises = useMemo<PromiseEntry[]>(() => {
    const parsed = promiseRegistrySchema.safeParse(rawPromiseRegistry);
    if (!parsed.success) return [];
    return parsed.data.promises.filter((p) => p.status === 'open');
  }, [rawPromiseRegistry]);

  const matchedChapter = useMemo(
    () => findChapterForEpisode(novelChapters, episode),
    [novelChapters, episode],
  );
  const matchedSceneId = useMemo(
    () => findFirstSceneIdForChapter(sceneGraph, episode.index),
    [sceneGraph, episode.index],
  );
  const infoGapEntry = useMemo(
    () => resolveEpisodeInfoGapEntry(rawInfoReleaseMap, episode.id, matchedSceneId),
    [rawInfoReleaseMap, episode.id, matchedSceneId],
  );
  const activeInfoGapMode: ManipulationMode | null = infoGapEntry?.directive?.mode ?? null;

  const resolvedUnitRef = resolveEpisodeUnitRef(
    episode as { unit_ref?: unknown; story_unit_id?: unknown },
  );
  const resolvedUnitPhase = normalizeUnitPhase(episode.unit_phase);
  const stakes = episode.climax_stakes_card ?? {};
  const chain = episode.conflict_chain ?? {};
  const payoffSettlementObj = stakes.payoff_settlement ?? {};
  const payoffTagSet = new Set(episode.payoffs ?? []);
  const anchorRefs = resolveEpisodeExpectationAnchors(episode);
  const anchorTagSet = new Set(anchorRefs);

  // 自由文本伏笔：剔除历史污染的 11 类期待锚枚举词，仅编辑纯粹自由文本伏笔；
  // 若存在旧枚举词，改写自由文本伏笔时必须同步将 anchorRefs 迁移写入 expectation_anchor_refs，防止静默丢失。
  const rawForeshadowing = episode.foreshadowing ?? [];
  const hasLegacyAnchorsInForeshadowing = rawForeshadowing.some(
    (item) => typeof item === 'string' && EXPECTATION_ANCHOR_VALUE_SET.has(item),
  );
  const freeForeshadowList = rawForeshadowing.filter(
    (item) => typeof item === 'string' && !EXPECTATION_ANCHOR_VALUE_SET.has(item),
  );

  const priorEpisodes = useMemo(
    () =>
      phaseEpisodes.filter(
        (other) => other.id !== episode.id && (other.index ?? 0) < (episode.index ?? 0),
      ),
    [phaseEpisodes, episode.id, episode.index],
  );

  const isPayoffDimensionActive = (
    dimKey: PayoffSettlementDimensionKey,
    dimValue: string,
  ): boolean => payoffTagSet.has(dimValue) || Boolean(payoffSettlementObj[dimKey]?.trim());

  const selectedPayoffCount = PAYOFF_SETTLEMENT_DIMENSIONS.filter((d) =>
    isPayoffDimensionActive(d.key, d.value),
  ).length;

  const updateConflictChain = (patch: Partial<EpisodeConflictChain>) => {
    if (locked) return;
    const nextChain: EpisodeConflictChain = { ...chain, ...patch };
    const hasAny = Object.values(nextChain).some(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );
    onUpdateEpisode(episode.id, { conflict_chain: hasAny ? nextChain : null });
  };

  const updateClimaxStakes = (patch: Partial<EpisodeClimaxStakesCard>) => {
    if (locked) return;
    const next: EpisodeClimaxStakesCard = { ...stakes, ...patch };
    const nextRecord = next as Record<string, unknown>;
    const stakesRecord = stakes as Record<string, unknown>;
    const patchRecord = patch as Record<string, unknown>;

    const hasBuildMode = Boolean(next.build_mode?.trim());
    const hasAtStake = Boolean(next.protagonist_at_stake?.trim());
    const hasTargetReward = Boolean(next.target_reward?.trim());
    const hasCompression = Boolean(
      next.compression_episodes && next.compression_episodes.length > 0,
    );
    const hasPayoffObj = Boolean(
      next.payoff_settlement &&
        Object.values(next.payoff_settlement).some(
          (v) => typeof v === 'string' && v.trim().length > 0,
        ),
    );

    const cleaned: EpisodeClimaxStakesCard = {};
    const assignField = <K extends keyof EpisodeClimaxStakesCard>(
      key: K,
      hasValue: boolean,
      value: EpisodeClimaxStakesCard[K],
    ) => {
      if (hasValue) {
        cleaned[key] = value;
      } else if (key in stakesRecord || key in patchRecord) {
        // 显式置 undefined（而非省略键），配合 applyEpisodeActions 删除已清空字段，防止浅合并弹回旧值
        cleaned[key] = undefined;
      }
    };

    assignField('build_mode', hasBuildMode, next.build_mode);
    assignField('protagonist_at_stake', hasAtStake, next.protagonist_at_stake);
    assignField('target_reward', hasTargetReward, next.target_reward);
    assignField('compression_episodes', hasCompression, next.compression_episodes);
    assignField('payoff_settlement', hasPayoffObj, next.payoff_settlement);

    const knownKeys = new Set([
      'build_mode',
      'protagonist_at_stake',
      'target_reward',
      'compression_episodes',
      'payoff_settlement',
    ]);
    let hasOtherValue = false;
    for (const key of Object.keys(nextRecord)) {
      if (knownKeys.has(key)) continue;
      const val = nextRecord[key];
      const isEmptyString = typeof val === 'string' && val.trim().length === 0;
      const isEmptyArray = Array.isArray(val) && val.length === 0;
      if (val !== undefined && val !== null && !isEmptyString && !isEmptyArray) {
        (cleaned as Record<string, unknown>)[key] = val;
        hasOtherValue = true;
      } else if (key in stakesRecord || key in patchRecord) {
        (cleaned as Record<string, unknown>)[key] = undefined;
      }
    }

    const hasAny =
      hasBuildMode ||
      hasAtStake ||
      hasTargetReward ||
      hasCompression ||
      hasPayoffObj ||
      hasOtherValue;
    onUpdateEpisode(episode.id, {
      climax_stakes_card: hasAny ? cleaned : null,
    });
  };

  const toggleCompressionEpisode = (targetEpId: string) => {
    if (locked) return;
    const cur = stakes.compression_episodes ?? [];
    const next = cur.includes(targetEpId)
      ? cur.filter((id) => id !== targetEpId)
      : [...cur, targetEpId];
    updateClimaxStakes({ compression_episodes: next.length > 0 ? next : undefined });
  };

  const togglePayoffDimension = (dimKey: PayoffSettlementDimensionKey, dimValue: string) => {
    if (locked) return;
    const active = isPayoffDimensionActive(dimKey, dimValue);
    const nextPayoffs = active
      ? (episode.payoffs ?? []).filter((x) => x !== dimValue)
      : payoffTagSet.has(dimValue)
        ? [...(episode.payoffs ?? [])]
        : [...(episode.payoffs ?? []), dimValue];
    const nextSettlementObj: EpisodePayoffSettlement = { ...payoffSettlementObj };
    if (active) {
      // 显式置 undefined（而非 delete）以穿透 applyEpisodeActions 的 payoff_settlement 浅合并
      nextSettlementObj[dimKey] = undefined;
    }
    const settlementStr = PAYOFF_SETTLEMENT_DIMENSIONS.filter(
      (d) => nextPayoffs.includes(d.value) || Boolean(nextSettlementObj[d.key]?.trim()),
    )
      .map((d) => d.value)
      .join('、');
    const nextChain: EpisodeConflictChain = {
      ...chain,
      payoff_settlement: settlementStr || undefined,
    };
    const hasChain = Object.values(nextChain).some(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );

    const hasSettlementObj = Object.values(nextSettlementObj).some(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );
    const hasStakes = Boolean(
      stakes.build_mode?.trim() ||
        stakes.protagonist_at_stake?.trim() ||
        stakes.target_reward?.trim() ||
        (stakes.compression_episodes && stakes.compression_episodes.length > 0) ||
        hasSettlementObj,
    );
    const nextStakes: EpisodeClimaxStakesCard = {
      ...stakes,
      ...(hasSettlementObj
        ? { payoff_settlement: nextSettlementObj }
        : 'payoff_settlement' in stakes
          ? { payoff_settlement: undefined }
          : {}),
    };

    onUpdateEpisode(episode.id, {
      payoffs: nextPayoffs,
      conflict_chain: hasChain ? nextChain : null,
      climax_stakes_card: hasStakes ? nextStakes : null,
    });
  };

  const updatePayoffDetail = (
    dimKey: PayoffSettlementDimensionKey,
    dimValue: string,
    text: string,
  ) => {
    if (locked) return;
    const nextSettlementObj: EpisodePayoffSettlement = {
      ...payoffSettlementObj,
      [dimKey]: text || undefined,
    };
    const hasSettlementObj = Object.values(nextSettlementObj).some(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );
    const hasStakes = Boolean(
      stakes.build_mode?.trim() ||
        stakes.protagonist_at_stake?.trim() ||
        stakes.target_reward?.trim() ||
        (stakes.compression_episodes && stakes.compression_episodes.length > 0) ||
        hasSettlementObj,
    );
    const nextStakes: EpisodeClimaxStakesCard = {
      ...stakes,
      ...(hasSettlementObj
        ? { payoff_settlement: nextSettlementObj }
        : 'payoff_settlement' in stakes
          ? { payoff_settlement: undefined }
          : {}),
    };
    // 同步确保已填详情的维度在 episode.payoffs 与 conflict_chain.payoff_settlement 中一致保留
    const nextPayoffs =
      text.trim().length > 0 && !payoffTagSet.has(dimValue)
        ? [...(episode.payoffs ?? []), dimValue]
        : [...(episode.payoffs ?? [])];
    const settlementStr = PAYOFF_SETTLEMENT_DIMENSIONS.filter(
      (d) => nextPayoffs.includes(d.value) || Boolean(nextSettlementObj[d.key]?.trim()),
    )
      .map((d) => d.value)
      .join('、');
    const nextChain: EpisodeConflictChain = {
      ...chain,
      payoff_settlement: settlementStr || undefined,
    };
    const hasChain = Object.values(nextChain).some(
      (v) => typeof v === 'string' && v.trim().length > 0,
    );
    onUpdateEpisode(episode.id, {
      payoffs: nextPayoffs,
      conflict_chain: hasChain ? nextChain : null,
      climax_stakes_card: hasStakes ? nextStakes : null,
    });
  };

  const handleToggleInfoGap = (mode: ManipulationMode) => {
    if (locked) return;
    const nextMode = activeInfoGapMode === mode ? null : mode;
    const nextMap = projectEpisodeInfoGapUpdate(rawInfoReleaseMap, episode.id, nextMode, {
      sceneId: matchedSceneId,
    });
    updateField('info_release_map', nextMap);
  };

  const handleInfoGapNotesChange = (notes: string) => {
    if (locked || !activeInfoGapMode) return;
    const nextMap = projectEpisodeInfoGapUpdate(rawInfoReleaseMap, episode.id, activeInfoGapMode, {
      sceneId: matchedSceneId,
      notes,
    });
    updateField('info_release_map', nextMap);
  };

  const handleAddFreeForeshadow = () => {
    if (locked) return;
    const clean = foreshadowDraft.trim();
    if (!clean) return;
    // 绝对禁止将 11 类期待锚枚举词塞进 ep.foreshadowing，若命中则引导写入 expectation_anchor_refs
    if (EXPECTATION_ANCHOR_VALUE_SET.has(clean)) {
      if (!anchorTagSet.has(clean)) {
        onUpdateEpisode(episode.id, buildExpectationAnchorPatch(episode, clean));
      } else if (hasLegacyAnchorsInForeshadowing) {
        onUpdateEpisode(episode.id, {
          foreshadowing: freeForeshadowList,
          expectation_anchor_refs: anchorRefs,
        });
      }
      setForeshadowDraft('');
      return;
    }
    if (freeForeshadowList.includes(clean)) {
      setForeshadowDraft('');
      return;
    }
    onUpdateEpisode(episode.id, {
      foreshadowing: [...freeForeshadowList, clean],
      ...(hasLegacyAnchorsInForeshadowing ? { expectation_anchor_refs: anchorRefs } : {}),
    });
    setForeshadowDraft('');
  };

  const handleRemoveFreeForeshadow = (text: string) => {
    if (locked) return;
    onUpdateEpisode(episode.id, {
      foreshadowing: freeForeshadowList.filter((item) => item !== text),
      ...(hasLegacyAnchorsInForeshadowing ? { expectation_anchor_refs: anchorRefs } : {}),
    });
  };

  const toggleAnchorRef = (refValue: string) => {
    if (locked) return;
    onUpdateEpisode(episode.id, buildExpectationAnchorPatch(episode, refValue));
  };

  const togglePromiseLink = (promiseId: string) => {
    if (locked) return;
    const prefixed = `${PROMISE_ANCHOR_REF_PREFIX}${promiseId}`;
    const targetRef =
      anchorTagSet.has(promiseId) && !anchorTagSet.has(prefixed) ? promiseId : prefixed;
    onUpdateEpisode(episode.id, buildExpectationAnchorPatch(episode, targetRef));
  };

  const buildModeVal = stakes.build_mode?.trim() ?? '';
  const twistVal = chain.twist_type?.trim() ?? '';
  const statusVal = episode.status ?? 'planned';
  const isFreeform = episode.freeform_override === true;

  const meta = t('outlinePage.v3.epPaneMeta', {
    index: (episode.index ?? 0) + 1,
    status: t(STATUS_LABEL_KEYS[statusVal] ?? 'outline.episodeStatusPlanned'),
  });

  return (
    <DetailPane
      className="outline-ep-tactical-pane"
      data-outline-inspector="episode"
      data-episode-pane-id={episode.id}
      open={open}
      onExited={onExited}
      onClose={onClose}
      label={t('outlinePage.v3.epPaneLabel')}
      closeLabel={t('outlinePage.pane.close')}
      resizeLabel={t('outlinePage.pane.resize')}
      width={width}
      onResize={phaseDetailPaneStore.resizeBy}
      isBlankTarget={isOutlineBlankTarget}
      meta={meta}
      title={
        <Input
          className="closure-detail-pane__title-input"
          appearance="filled-lighter"
          readOnly={locked}
          value={episode.title ?? ''}
          placeholder={t('outlinePage.pane.episodeTitlePlaceholder')}
          aria-label={t('outline.episodeTitle')}
          onChange={(e) => {
            if (e.target.value.trim()) onUpdateEpisode(episode.id, { title: e.target.value });
          }}
        />
      }
      actions={
        <>
          <PanelHeaderAction
            icon={<FluentIcon name="openInNew" />}
            label={t('outlinePage.v3.epStructureBtn')}
            data-testid="ep-inspector-jump-structure"
            onClick={() => onJumpStructureEpisode(episode)}
          />
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <PanelHeaderAction
                {...restoreFocusTarget}
                icon={<FluentIcon name="more" />}
                label={t('outlinePage.pane.more')}
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<FluentIcon name="edit" />}
                  onClick={() => {
                    void openOrCreateChapterForEpisode({
                      episode,
                      action: matchedChapter ? 'open' : 'create',
                      t,
                    });
                  }}
                >
                  {t(
                    matchedChapter
                      ? 'outlinePage.episodeBridge.openChapter'
                      : 'outlinePage.episodeBridge.createAndWrite',
                  )}
                </MenuItem>
                <MenuItem
                  icon={<FluentIcon name="chat" />}
                  disabled={aiDisabled || locked}
                  onClick={() => onDiscussEpisode(episode)}
                >
                  {t('outline.epDiscuss')}
                </MenuItem>
                <MenuDivider />
                <MenuItem
                  icon={<FluentIcon name="delete" />}
                  className="closure-menu-item--danger"
                  disabled={locked}
                  onClick={() => onRemoveEpisode(episode)}
                >
                  {t('outline.removeEpisode')}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        </>
      }
    >
      {/* 1. 章纲基础与卖点节拍 */}
      <section className="outline-inspector-section" data-section="ep-core">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.epCoreSection')}</h3>

        <div className="outline-inspector-grid">
          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-unit`}>
              {t('outlinePage.storyUnits.epUnitLabel')}
            </label>
            <Select
              id={`${baseId}-unit`}
              size="small"
              disabled={locked}
              value={resolvedUnitRef ?? ''}
              onChange={(e) => onUpdateEpisode(episode.id, { unit_ref: e.target.value || null })}
            >
              <option value="">{t('outlinePage.storyUnits.epUnitNone')}</option>
              {phaseUnits.map((u, idx) => (
                <option key={u.id} value={u.id}>
                  U{idx + 1} · {u.title}
                </option>
              ))}
            </Select>
          </div>

          <div className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-phase`}>
              {t('outlinePage.storyUnits.epUnitPhaseLabel')}
            </label>
            <Select
              id={`${baseId}-phase`}
              size="small"
              disabled={locked}
              value={resolvedUnitPhase ?? ''}
              onChange={(e) =>
                onUpdateEpisode(episode.id, {
                  unit_phase: e.target.value ? (e.target.value as EpisodeUnitPhase) : null,
                })
              }
            >
              <option value="">{t('outlinePage.storyUnits.epUnitPhaseNone')}</option>
              {UNIT_PHASE_ORDER.map((ph) => (
                <option key={ph} value={ph}>
                  {t(`outlinePage.storyUnits.unitPhase_${ph}`)}
                </option>
              ))}
            </Select>
          </div>

          <div className="outline-pane-field outline-inspector-grid--wide">
            <label className="outline-pane-label" htmlFor={`${baseId}-status`}>
              {t('outlinePage.v3.epStatusLabel')}
            </label>
            <Select
              id={`${baseId}-status`}
              size="small"
              disabled={locked}
              value={statusVal}
              onChange={(e) =>
                onUpdateEpisode(episode.id, {
                  status: e.target.value as EpisodeOutline['status'],
                })
              }
            >
              {STATUS_OPTIONS.map((st) => (
                <option key={st} value={st}>
                  {t(STATUS_LABEL_KEYS[st])}
                </option>
              ))}
            </Select>
          </div>
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-purpose`}>
            {t('outline.episodePurpose')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-purpose`}
            size="small"
            rows={1}
            readOnly={locked}
            value={episode.purpose ?? ''}
            onChange={(e) => onUpdateEpisode(episode.id, { purpose: e.target.value })}
          />
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-core-event`}>
            {t('outline.episodeCoreEvent')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-core-event`}
            size="small"
            rows={2}
            readOnly={locked}
            value={episode.core_event ?? ''}
            onChange={(e) => onUpdateEpisode(episode.id, { core_event: e.target.value })}
          />
        </div>
        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-hook`}>
            {t('outline.episodeHook')}
          </label>
          <AutoGrowTextarea
            id={`${baseId}-hook`}
            size="small"
            rows={2}
            readOnly={locked}
            value={episode.hook ?? ''}
            onChange={(e) => onUpdateEpisode(episode.id, { hook: e.target.value })}
          />
        </div>

        <Switch
          checked={episode.selling_point_beat === true}
          disabled={locked}
          data-testid="ep-inspector-selling-point-switch"
          label={t('outlinePage.v3.sellingPointBeatLabel')}
          onChange={(_, data) =>
            onUpdateEpisode(episode.id, { selling_point_beat: data.checked ? true : null })
          }
        />
      </section>

      {/* 1b. Wave 19C：集级戏剧预算与显式场次关联 */}
      <EpisodeDramaticBudgetSection
        episode={episode}
        sceneGraph={sceneGraph}
        locked={locked}
        onUpdateEpisode={onUpdateEpisode}
        onJumpToScene={onJumpToScene}
        t={t}
      />

      {/* 2. 高潮反推筹码卡 */}
      <section className="outline-inspector-section" data-section="ep-climax-stakes">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.climaxStakesSection')}</h3>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-build-mode`}>
            {t('outlinePage.v3.climaxBuildModeLabel')}
          </label>
          <Select
            id={`${baseId}-build-mode`}
            size="small"
            disabled={locked}
            data-testid="ep-inspector-build-mode"
            value={buildModeVal}
            onChange={(e) => updateClimaxStakes({ build_mode: e.target.value || undefined })}
          >
            <option value="">{t('outlinePage.v3.climaxBuildModeUnset')}</option>
            {buildModeVal && !CLIMAX_MODE_SET.has(buildModeVal) && (
              <option value={buildModeVal}>
                {t('outlinePage.storyUnits.customCurrentValueOption', { value: buildModeVal })}
              </option>
            )}
            {CLIMAX_BUILD_MODE_VOCAB.map((entry) => (
              <option key={entry.value} value={entry.value} title={entry.gloss}>
                {entry.value}
              </option>
            ))}
          </Select>
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-at-stake`}>
            {t('outlinePage.v3.protagonistAtStakeLabel')}
          </label>
          <Input
            id={`${baseId}-at-stake`}
            size="small"
            readOnly={locked}
            data-testid="ep-inspector-at-stake"
            value={stakes.protagonist_at_stake ?? ''}
            placeholder={t('outlinePage.v3.protagonistAtStakePlaceholder')}
            onChange={(e) =>
              updateClimaxStakes({ protagonist_at_stake: e.target.value || undefined })
            }
          />
        </div>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-target-reward`}>
            {t('outlinePage.v3.targetRewardLabel')}
          </label>
          <Input
            id={`${baseId}-target-reward`}
            size="small"
            readOnly={locked}
            data-testid="ep-inspector-target-reward"
            value={stakes.target_reward ?? ''}
            placeholder={t('outlinePage.v3.targetRewardPlaceholder')}
            onChange={(e) => updateClimaxStakes({ target_reward: e.target.value || undefined })}
          />
        </div>

        <div className="outline-pane-field">
          <span className="outline-pane-label">{t('outlinePage.v3.compressionEpisodesLabel')}</span>
          {priorEpisodes.length === 0 ? (
            <p className="outline-pane-empty">{t('outlinePage.v3.compressionEpisodesEmpty')}</p>
          ) : (
            <div className="outline-ep-chip-group" data-testid="ep-inspector-compression-chips">
              {priorEpisodes.map((prior) => {
                const active = (stakes.compression_episodes ?? []).includes(prior.id);
                return (
                  <button
                    key={prior.id}
                    type="button"
                    disabled={locked}
                    aria-pressed={active}
                    className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                    onClick={() => toggleCompressionEpisode(prior.id)}
                  >
                    E{(prior.index ?? 0) + 1} · {prior.title}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 3. 四因冲突链与三族九类转折 */}
      <section className="outline-inspector-section" data-section="ep-conflict-chain">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.conflictChainSection')}</h3>

        <div className="outline-pane-field">
          <label className="outline-pane-label" htmlFor={`${baseId}-twist`}>
            {t('outlinePage.storyUnits.twistLabel')}
          </label>
          <Select
            id={`${baseId}-twist`}
            size="small"
            disabled={locked}
            data-testid="ep-inspector-twist-select"
            value={twistVal}
            onChange={(e) => updateConflictChain({ twist_type: e.target.value || undefined })}
          >
            <option value="">{t('outlinePage.storyUnits.twistNone')}</option>
            {twistVal && !TWIST_SET.has(twistVal) && (
              <option value={twistVal}>
                {t('outlinePage.storyUnits.customCurrentValueOption', { value: twistVal })}
              </option>
            )}
            {TWIST_MECHANISM_VOCAB.map((entry) => (
              <option key={entry.value} value={entry.value} title={entry.gloss}>
                {entry.value}
              </option>
            ))}
          </Select>
        </div>

        {(
          [
            ['inciting_cause', 'outlinePage.v3.incitingCauseLabel'],
            ['trigger_fuse', 'outlinePage.v3.triggerFuseLabel'],
            ['obstacle_escalation', 'outlinePage.v3.obstacleEscalationLabel'],
            ['solution_means', 'outlinePage.v3.solutionMeansLabel'],
          ] as const
        ).map(([fieldKey, labelKey]) => (
          <div key={fieldKey} className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-${fieldKey}`}>
              {t(labelKey)}
            </label>
            <Input
              id={`${baseId}-${fieldKey}`}
              size="small"
              readOnly={locked}
              value={chain[fieldKey] ?? ''}
              placeholder="—"
              onChange={(e) => updateConflictChain({ [fieldKey]: e.target.value || undefined })}
            />
          </div>
        ))}
      </section>

      {/* 4. 6 类信息差操控（带 读✓ 主✓ 敌✗ 图例） */}
      <section className="outline-inspector-section" data-section="ep-info-gap">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.infoGapSection')}</h3>
        <p className="outline-inspector-tip">{t('outlinePage.v3.infoGapHint')}</p>
        <div
          className="outline-infogap-grid"
          role="group"
          aria-label={t('outlinePage.v3.infoGapSection')}
          data-testid="ep-inspector-infogap-grid"
        >
          {INFO_GAP_MODE_META.map((item) => {
            const active = activeInfoGapMode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                disabled={locked}
                aria-pressed={active}
                data-infogap-mode={item.mode}
                className={`outline-infogap-chip${active ? ' is-active' : ''}`}
                onClick={() => handleToggleInfoGap(item.mode)}
              >
                <span className="outline-infogap-chip__name">{t(item.labelKey)}</span>
                <span className="outline-infogap-chip__legend">{t(item.legendKey)}</span>
              </button>
            );
          })}
        </div>
        {activeInfoGapMode && (
          <Input
            size="small"
            readOnly={locked}
            data-testid="ep-inspector-infogap-notes"
            value={infoGapEntry?.notes ?? ''}
            placeholder={t('outlinePage.v3.infoGapNotesPlaceholder')}
            onChange={(e) => handleInfoGapNotesChange(e.target.value)}
          />
        )}
      </section>

      {/* 5. 四重爽点精选 1–2 维结算 + 反套路自由度 */}
      <section className="outline-inspector-section" data-section="ep-payoff-freeform">
        <h3 className="outline-pane-section-title">{t('outlinePage.v3.payoffSection')}</h3>
        <p className="outline-inspector-tip">{t('outlinePage.v3.payoffSelectivityHint')}</p>

        <div
          className="outline-ep-chip-group"
          role="group"
          aria-label={t('outlinePage.v3.payoffSection')}
          data-testid="ep-inspector-payoff-chips"
        >
          {PAYOFF_SETTLEMENT_DIMENSIONS.map((dim) => {
            const active = isPayoffDimensionActive(dim.key, dim.value);
            return (
              <button
                key={dim.key}
                type="button"
                disabled={locked}
                aria-pressed={active}
                title={dim.gloss}
                data-payoff-dim={dim.key}
                className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                onClick={() => togglePayoffDimension(dim.key, dim.value)}
              >
                {dim.value}
              </button>
            );
          })}
        </div>

        {selectedPayoffCount > 2 && (
          <p className="outline-gentle-advisory" data-testid="ep-inspector-payoff-over2-hint">
            {t('outlinePage.v3.payoffOverTwoHint', { count: selectedPayoffCount })}
          </p>
        )}

        {PAYOFF_SETTLEMENT_DIMENSIONS.filter((dim) =>
          isPayoffDimensionActive(dim.key, dim.value),
        ).map((dim) => (
          <div key={dim.key} className="outline-pane-field">
            <label className="outline-pane-label" htmlFor={`${baseId}-payoff-${dim.key}`}>
              {dim.value}
            </label>
            <Input
              id={`${baseId}-payoff-${dim.key}`}
              size="small"
              readOnly={locked}
              data-testid={`ep-inspector-payoff-detail-${dim.key}`}
              value={payoffSettlementObj[dim.key] ?? ''}
              placeholder={t('outlinePage.v3.payoffDetailPlaceholder', { dim: dim.value })}
              onChange={(e) => updatePayoffDetail(dim.key, dim.value, e.target.value)}
            />
          </div>
        ))}

        <div className="outline-freeform-inline">
          <Switch
            checked={isFreeform}
            disabled={locked}
            data-testid="ep-inspector-freeform-switch"
            label={t('outlinePage.v3.freeformToggleLabel')}
            onChange={(_, data) =>
              onUpdateEpisode(episode.id, {
                freeform_override: data.checked ? true : null,
                ...(!data.checked ? { intentional_variance_reason: null } : {}),
              })
            }
          />
          {(isFreeform || Boolean(episode.intentional_variance_reason?.trim())) && (
            <Input
              size="small"
              readOnly={locked}
              data-testid="ep-inspector-variance-reason"
              value={episode.intentional_variance_reason ?? ''}
              placeholder={t('outlinePage.v3.freeformReasonPlaceholder')}
              onChange={(e) =>
                onUpdateEpisode(episode.id, {
                  freeform_override: true,
                  intentional_variance_reason: e.target.value || null,
                })
              }
            />
          )}
        </div>
      </section>

      {/* 6. 期待锚挂接 & 自由文本伏笔（严格双轨解耦） */}
      <section className="outline-inspector-section" data-section="ep-anchors-foreshadow">
        <h3 className="outline-pane-section-title">
          {t('outlinePage.v3.anchorsAndForeshadowSection')}
        </h3>

        <div className="outline-pane-field">
          <span className="outline-pane-label">
            {t('outlinePage.storyUnits.expectationAnchorsLabel')}
          </span>
          <div
            className="outline-ep-chip-group"
            role="group"
            aria-label={t('outlinePage.storyUnits.expectationAnchorsLabel')}
            data-testid="ep-inspector-anchor-chips"
          >
            {EXPECTATION_ANCHOR_ITEMS.map((item) => {
              const active = anchorTagSet.has(item.value);
              return (
                <button
                  key={item.value}
                  type="button"
                  disabled={locked}
                  aria-pressed={active}
                  data-anchor-tag={item.value}
                  title={PROMISE_CATEGORY_GLOSS.get(item.promiseCategory)}
                  className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                  onClick={() => toggleAnchorRef(item.value)}
                >
                  {t(item.i18nKey)}
                </button>
              );
            })}
          </div>
        </div>

        {openPromises.length > 0 && (
          <div className="outline-pane-field" data-testid="ep-inspector-promise-links">
            <span className="outline-pane-label">
              {t('outlinePage.storyUnits.linkedPromisesLabel')}
            </span>
            <div className="outline-ep-chip-group">
              {openPromises.map((promise) => {
                const prefixed = `${PROMISE_ANCHOR_REF_PREFIX}${promise.id}`;
                const active = anchorTagSet.has(prefixed) || anchorTagSet.has(promise.id);
                return (
                  <button
                    key={promise.id}
                    type="button"
                    disabled={locked}
                    aria-pressed={active}
                    data-promise-ref={promise.id}
                    title={promise.summary}
                    className={`outline-ep-tag-chip${active ? ' is-active' : ''}`}
                    onClick={() => togglePromiseLink(promise.id)}
                  >
                    {promise.title}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div className="outline-pane-field" data-testid="ep-inspector-free-foreshadow">
          <span className="outline-pane-label">{t('outlinePage.v3.freeForeshadowLabel')}</span>
          {freeForeshadowList.length > 0 ? (
            <div className="outline-story-unit-cast-chips">
              {freeForeshadowList.map((note, idx) => (
                <span key={`${episode.id}-fs-${idx}`} className="outline-story-unit-cast-chip">
                  <span>{note}</span>
                  {!locked && (
                    <button
                      type="button"
                      className="outline-story-unit-cast-chip__remove"
                      aria-label={t('outlinePage.v3.freeForeshadowRemoveAria', { text: note })}
                      onClick={() => handleRemoveFreeForeshadow(note)}
                    >
                      ×
                    </button>
                  )}
                </span>
              ))}
            </div>
          ) : (
            <p className="outline-pane-empty">{t('outlinePage.v3.freeForeshadowEmpty')}</p>
          )}
          {!locked && (
            <div className="outline-story-unit-cast-add-row">
              <Input
                size="small"
                className="outline-story-unit-cast-input"
                data-testid="ep-inspector-foreshadow-input"
                value={foreshadowDraft}
                placeholder={t('outlinePage.v3.freeForeshadowPlaceholder')}
                onChange={(e) => setForeshadowDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleAddFreeForeshadow();
                  }
                }}
              />
              <Button
                size="small"
                appearance="subtle"
                data-testid="ep-inspector-foreshadow-add-btn"
                onClick={handleAddFreeForeshadow}
              >
                {t('outlinePage.storyUnits.functionalCastAddBtn')}
              </Button>
            </div>
          )}
        </div>
      </section>
    </DetailPane>
  );
}
