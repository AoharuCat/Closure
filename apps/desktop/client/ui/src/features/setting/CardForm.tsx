/**
 * 设定卡全字段表单（task 08-30-asset-cards-visualization A2 波，design §3/§5；CR patch 波
 * 修订：tier 未标判定含 null、卡名空值回显、relationships 只读占位）。
 *
 * 受控组件（InsightCard 纯受控壳哲学）：props 进（card）、props 出（onSave 整张新卡）——
 * 卡数据零 store 直连，B 波（页面集成）负责「构造新数组替换目标卡 → updateField('asset_cards')」。
 * 例外订阅：resolvedLocale（i18n，WorkingStyleSection 自含订阅先例）——标签经 fieldSpec
 * 标签出口传 t 渲染（AC7 中文人话）。
 * 选中卡切换时建议宿主以 `key={card.id}` 挂载（清空草稿/折叠态血缘）。
 *
 * 结构：卡头（name blur 存[空值回显存量，CR P17] / id 只读 / type / status select /
 * tier 三态——未标判定 `tier !== core/micro` 含 yaml null，CR P13）→ 创作摘要先显示
 * [F7 §7.10：base 组 summary 上提为表单第一个编辑器，分区渲染时过滤同字段——恰好一次，
 * review/slice-A.md D-10] → FIELD_SPEC 组序分区（主显展开、次显折叠 useState 局部）→
 * secrets 全宽长文本 → relationships 只读摘要（CR P7，KR-010 后置）→ object 数组占位
 * （SKIP_OBJECT_ARRAYS）→ details kv 自由表。
 *
 * F7（2026-09-28 Fluent 2 迁移）：status 换共享 Fluent Select（原生 select root，
 * combobox 语义不变）；字段控件族的 Fluent 化在 formControls（slot className 契约见其头注 [D-1]）。
 *
 * W11b（design §16.4–§16.5 设定细修，PRD R13.9）：
 * - 卡头两行：大字号名称输入 + 行尾「⋯」（复制 id / 删除这张卡——删除仍经 onDeleteRequest
 *   交宿主确认框，只读时不出现）；元信息一行「类型 · id（弱化、可整段选中）· 状态 · 层级
 *   分段」。层级「默认」只在这里表达（列表行不再逐行挂角标）。
 * - 组内目录「跳到：摘要 / 性格 / …」：点击 = 展开该组（若收起）+ 滚到组首（卡头钉在滚动
 *   面顶部，滚动留出卡头高度）。可访问名「跳到「X」」——与组标题按钮「X」不重名。
 * - 组标题 = chevron 图标 + 组名（所有组同一折叠语义，不再用 CSS ▸/▾ 字符）；字段网格按
 *   容器宽固定 1 / 2 列（不随 auto-fill 漂移）。
 * - 关系目标显示卡名（宿主 resolveCardName；查不到回落 id 且不可点），点击 = 宿主 onOpenCard
 *   选中那张卡；id 进 title 提示。
 *
 * 入口契约：card.type 须为 8 类（A1 波列表对未知 type 走 JSON 只读视图，不经本表单）；
 * 防御性兜底返回 null。卡上 spec 外的未知字段经 formCardOps 浅展平天然保留。
 */

import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  applyAssetCardActions,
  isAssetCardLocked,
  resolveApplicableCustomFields,
  resolveAssetCardLockScope,
  resolveCustomCategoryDef,
  resolveEffectiveCharacterTier,
  resolveTier,
  type AssetCard,
  type AssetCardLockScope,
  type CardSchemaSpec,
  type CardTemporalStateResult,
  type CharacterAssetCard,
  type GrowthCurve,
  type QualifiedGraphResult,
} from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { SegmentedControl } from '../../shared/components/SegmentedControl';
import {
  Button,
  FluentIcon,
  Link,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Select,
  Tab,
  TabList,
  Tooltip,
  useRestoreFocusTarget,
} from '../../shared/components/fluent';
import { CollapseMotion, ContentTransition, isReducedMotion } from '../../shared/components/motion';
import { applyCardLockOption, coerceAssetCards } from './cardList';
import {
  AUTHOR_PROFILE_DOMAINS,
  FIELD_SPEC,
  STATUS_VALUES,
  VISIBILITY_VALUES,
  authorProfileDomainLabelFor,
  deleteCardLabel,
  detailsGroupLabel,
  displayGroups,
  groupLabelFor,
  isMainGroup,
  labelFor,
  legacyFieldsGroupLabel,
  objectArrayPlaceholders,
  statusLabelFor,
  tierDefaultBadgeLabel,
  tierLabelFor,
  tierUnsetLabel,
  typeLabelFor,
  unsupportedFieldNote,
  visibilityLabelFor,
  vocabFor,
} from './fieldSpec';
import type { AuthorProfileDomain, FieldSpecEntry, TypeFieldSpec } from './fieldSpec';
import {
  addChipValue,
  asLegacyFields,
  commitAuthorProfileDomain,
  commitNumberField,
  commitTextField,
  formatLegacyFieldValue,
  getPathValue,
  removeChipValue,
  setCardDetails,
  setPathValue,
} from './formCardOps';
import {
  projectCardRelationshipView,
  type CardRelationshipView,
  type EndpointGapReason,
} from './relationshipProjection';
import {
  ACTUALITY_OPTIONS,
  ASSERTION_KIND_OPTIONS,
  DIRECTION_OPTIONS,
  RELATION_TYPE_OPTIONS,
  canEditCardRelationEdge,
  canEditCardRelations,
  createDefaultAddRelationDraft,
  createEditDraftFromEdge,
  isCardLockedOrUnavailable,
  type CardRelationDraft,
  type CardRelationEditDraft,
  type CardRelationsControllerState,
} from './cardRelationsController';
import { CardTemporalEvidenceSection } from './CardTemporalEvidenceSection';
import { CharacterIdleActionsSubblock } from './CharacterIdleActionsSubblock';
import { CharacterNamingProfileSection } from './CharacterNamingProfileSection';
import { CharacterTierStudioSection } from './CharacterTierStudioSection';
import { CustomSchemaFieldsSection, type CandidateCardItem } from './CustomSchemaFieldsSection';
import { EvolutionStagesSection, type AnchorSuggestionItem } from './EvolutionStagesSection';
import { MasqueradeIdentitySection, type CharacterOption } from './MasqueradeIdentitySection';
import { SettingFluentIcon } from './settingIcons';
import { SuppressionArcSection } from './SuppressionArcSection';
import { CardEvolutionTimeline } from './timeline/CardEvolutionTimeline';
import {
  buildCardEvolutionTimelineModel,
  type TimelineChapterMeta,
  type TimelineEpisodeMeta,
} from './timeline/buildCardEvolutionTimelineModel';
import {
  FormBooleanControl,
  FormChipsControl,
  FormKvTable,
  FormNumberControl,
  FormSelectControl,
  FormTextControl,
} from './formControls';
import { CharacterGraphCardEntry } from '../characterGraph/CharacterGraphCardEntry';
import { LocationAtlasMiniCard } from './LocationAtlasMiniCard';
import { SettingVisualHeadAvatar, SettingVisualMorphStrip } from './SettingVisualMorphStrip';
import './formCardForm.css';

export interface CardFormProps {
  card: AssetCard;
  /** 落盘回调：收到「整张新卡」（含未知字段保留）；无变化不触发。 */
  onSave: (next: AssetCard) => void;
  /** 全表只读（field 级 locked / 审阅态）。 */
  readOnly?: boolean;
  /** 「⋯」菜单删除项透传（确认框归宿主）；未传或只读时不出现删除项。 */
  onDeleteRequest?: () => void;
  /** AI 新补充卡点击「删除此补充卡」时的快捷移除回调（未传回退 onDeleteRequest）。 */
  onDiscardAiNewCard?: () => void;
  onCopyRequest?: () => void;
  onMergeRequest?: () => void;
  /** W11b：关系目标 id → 卡名（null = 不在库，回落显示 id 且不可点）。 */
  resolveCardName?: (id: string) => string | null;
  /** W11b：点击关系目标 = 选中那张卡（宿主切换选中 + 窄窗翻详情面）。 */
  onOpenCard?: (id: string) => void;
  /**
   * S5：SettingPage 从权威 `creativeFields.relationship_graph` 按 `cardId ↔ nodeId`
   * 投影得到的独立只读关系视图（不回写待保存 card）。单测未传时可由 `relationshipGraph`
   * 或卡上未迁移旧 `relationships` 即时派生。
   */
  relationshipView?: CardRelationshipView;
  /** 可选原始 `relationship_graph`（未传 `relationshipView` 的独立挂载场景使用）。 */
  relationshipGraph?: unknown;
  /** S5 continuation：八类卡作者关系编辑控制器（`card-relations` 表面）。 */
  cardRelations?: CardRelationsControllerState;
  /** 角色卡多重马甲「知情人」候选列表（缺省从 store 降级派生）。 */
  allCharacterCards?: readonly CharacterOption[];
  /** 成长弧线原始数据（供按章变化轨迹虚线预告轨聚合）。 */
  growthCurveRaw?: unknown;
  /** 集纲原始数据（供预计掉马锚/封禁弧章节建议与时间线集名映射）。 */
  episodeOutlinesRaw?: unknown;
  /** 章节元数据列表（供按章变化轨迹章号与章名映射）。 */
  chapters?: readonly TimelineChapterMeta[];
  /** 单测或宿主预载的时态事实结果（可选）。 */
  preloadedTemporalState?: CardTemporalStateResult | null;
  /** 单测或宿主预载的角色关系图结果（可选）。 */
  preloadedCharacterGraph?: QualifiedGraphResult | null;
  /** 当前项目 ID（供时态状态与正文证据查询使用）。 */
  projectId?: string;
  /** 当前项目路径（供正文证据打开章节文件导航使用）。 */
  projectPath?: string;
  /** Wave 7 M4：项目级自定义卡片分类与 8 控件字段模板规格。 */
  cardSchema?: CardSchemaSpec | null;
  /** 当前项目是否已解锁成人拓展轨道。 */
  adultUnlocked?: boolean;
  /** 全部设定卡摘要（供 card_ref 引用选择器使用；缺省从 store 派生）。 */
  allCards?: readonly CandidateCardItem[];
  /** 大纲原始数据（供阶段演化分卷/阶段 phaseRef 候选使用）。 */
  outlineRaw?: unknown;
  /** S 级角色独立成长曲线（growth_curve）保存回调。 */
  onSaveGrowthCurve?: (nextCurves: GrowthCurve[]) => void;
  /** 快捷切换自定义字段模板随核心锁保护（core_identity）回调。 */
  onToggleCustomFieldCoreLock?: (fieldKey: string, nextCoreLock: boolean) => void;
  /** 打开「自定义卡片类别与字段模板」抽屉回调。 */
  onOpenSchemaDrawer?: () => void;
}

/** tier 分段的三个值（radiogroup 顺序 = 视觉顺序，方向键漫游按此序）。 */
const TIER_OPTIONS = [undefined, 'core', 'micro'] as const;
type TierOption = (typeof TIER_OPTIONS)[number];

/** 单卡一键防改锁三态胶囊（button + aria-pressed，不使用 radio 以免干扰层级分段角色查询）。 */
const LOCK_CAPSULE_OPTIONS: ReadonlyArray<'unlocked' | AssetCardLockScope> = [
  'unlocked',
  'core_identity',
  'full_card',
];

/** 元信息行的装饰分隔点（aria-hidden，非文案——不走 i18n）。 */
const META_SEP = '·';

/** Wave 9（方案 B）：角色卡轻量结构字段占位提示键映射。 */
const CHARACTER_FIELD_PLACEHOLDER_KEYS: Readonly<Record<string, string>> = {
  'personality.socialMask': 'settingLocksTimeline.characterCraft.socialMaskPlaceholder',
  'appearance.ironicProp': 'settingLocksTimeline.characterCraft.ironicPropPlaceholder',
};

/** Wave 9（方案 B）：性格三层剥洋葱阅读序（表层钩子 → 中层社交假面 → 底层内核）轻量视觉提示。 */
const CHARACTER_ONION_LAYER_META: Readonly<
  Record<string, { tierClass: string; hintKey: string; layerKey: 'outer' | 'mask' | 'core' }>
> = {
  'personality.surface': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--outer',
    hintKey: 'settingLocksTimeline.characterCraft.onionOuterHint',
    layerKey: 'outer',
  },
  'personality.socialMask': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--mask',
    hintKey: 'settingLocksTimeline.characterCraft.onionMaskHint',
    layerKey: 'mask',
  },
  'personality.innerTruth': {
    tierClass: 'card-form-onion-layer card-form-onion-layer--core',
    hintKey: 'settingLocksTimeline.characterCraft.onionCoreHint',
    layerKey: 'core',
  },
};

/** 组内目录的锚：摘要 / 各显示组 / 专项区 / 关系 / 高级台账 / 自定义字段。 */
type JumpSection = { key: string; label: string; collapsible: boolean };

function coerceEpisodeMetaAndSuggestions(raw: unknown): {
  episodes: TimelineEpisodeMeta[];
  suggestions: Array<{ value: string; gloss: string }>;
} {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { episodes?: unknown }).episodes)
      ? (raw as { episodes: unknown[] }).episodes
      : [];
  const episodes: TimelineEpisodeMeta[] = [];
  const suggestions: Array<{ value: string; gloss: string }> = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim().length > 0 ? rec.id.trim() : '';
    if (!id) continue;
    const index = typeof rec.index === 'number' && Number.isFinite(rec.index) ? rec.index : i + 1;
    const title =
      typeof rec.title === 'string' && rec.title.trim().length > 0 ? rec.title.trim() : undefined;
    episodes.push({ id, index, ...(title ? { title } : {}) });
    suggestions.push({
      value: id,
      gloss: title ? `${id} · ${title}` : id,
    });
  }
  return { episodes, suggestions };
}

const STANDARD_RELATION_TYPES = new Set([
  'family',
  'alliance',
  'romance',
  'rivalry',
  'mentor',
  'secret',
  'debt',
  'organization',
]);

function formatRelationTypeBadge(
  relationType: string,
  originalRelationType: string | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (relationType === 'custom') {
    const customLabel = t('settingPage.relationships.type.custom');
    return originalRelationType
      ? `${customLabel} · ${originalRelationType}`
      : `${customLabel} (custom)`;
  }
  if (STANDARD_RELATION_TYPES.has(relationType)) {
    return `${t(`settingPage.relationships.type.${relationType}`)} (${relationType})`;
  }
  return relationType;
}

function endpointGapLabel(
  reason: EndpointGapReason | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (reason) {
    case 'ambiguous-node':
      return t('settingPage.relationships.endpointGap.ambiguousNode');
    case 'missing-card':
      return t('settingPage.relationships.endpointGap.missingCard');
    case 'ambiguous-card-node':
      return t('settingPage.relationships.endpointGap.ambiguousCardNode');
    case 'missing-node':
    default:
      return t('settingPage.relationships.endpointGap.missingNode');
  }
}

function conflictReasonLabel(
  reason: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  switch (reason) {
    case 'ambiguous-source-card-node':
      return t('settingPage.relationships.conflictReason.ambiguousSource');
    case 'unresolved-or-ambiguous-target-card':
    case 'unresolved-or-ambiguous-node-endpoint':
      return t('settingPage.relationships.conflictReason.unresolvedTarget');
    case 'legacy-card-relationship-conflict':
      return t('settingPage.relationships.conflictReason.legacyMismatch');
    default:
      return t('settingPage.relationships.conflictReason.other');
  }
}

/** 短身份/感官属性可并排，叙述、标签集合与长文本保留整行；仅影响展示，不改变字段规格。 */
function isFullWidthField(entry: FieldSpecEntry): boolean {
  if (entry.control === 'textarea' || entry.control === 'string[]' || entry.control === 'kv')
    return true;
  if (entry.control !== 'text') return false;
  const group = entry.path.split('.')[0];
  return !['basics', 'environment', 'appearance', 'sensoryDetails'].includes(group);
}

function coercePhaseSuggestions(raw: unknown): AnchorSuggestionItem[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  const phases = Array.isArray(obj.phases) ? obj.phases : Array.isArray(obj.acts) ? obj.acts : [];
  const out: AnchorSuggestionItem[] = [];
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const rec = p as Record<string, unknown>;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `phase-${i + 1}`;
    const name =
      typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : typeof rec.title === 'string' && rec.title.trim()
          ? rec.title.trim()
          : '';
    out.push({ value: id, gloss: name ? `${id} · ${name}` : id });
  }
  return out;
}

export const CardForm = memo(function CardForm({
  card,
  onSave,
  readOnly = false,
  onDeleteRequest,
  onDiscardAiNewCard,
  onCopyRequest,
  onMergeRequest,
  resolveCardName,
  onOpenCard,
  relationshipView,
  relationshipGraph,
  cardRelations,
  allCharacterCards,
  growthCurveRaw,
  episodeOutlinesRaw,
  chapters,
  preloadedTemporalState,
  preloadedCharacterGraph,
  projectId,
  projectPath,
  cardSchema = null,
  adultUnlocked = false,
  allCards,
  outlineRaw,
  onSaveGrowthCurve,
  onToggleCustomFieldCoreLock,
  onOpenSchemaDrawer,
}: CardFormProps) {
  // i18n 自含订阅（WorkingStyleSection 先例——组件自订 resolvedLocale）：标签全走 fieldSpec
  // 标签出口传入 t（zh 真渲染中文人话，AC7）；卡**数据**仍受控 props 进出。
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const storeAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const storeGrowthCurve = useAppStore((s) => s.creativeFields.growth_curve);
  const storeEpisodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const storeOutline = useAppStore((s) => s.creativeFields.outline);
  const storeChapters = useAppStore((s) => s.novelChapters);
  const { t } = useI18n(resolvedLocale);
  const collapseBaseId = useId();

  // 折叠态局部（design §5：交互 affordance 留组件局部；跨卡记忆归 settingSlice 的列表折叠，
  // 非此物）。存「显式翻转」：主显默认开、次显默认合。
  const [collapsedOverride, setCollapsedOverride] = useState<Record<string, boolean>>({});
  const [cTierExpanded, setCTierExpanded] = useState(false);
  const [identityOpen, setIdentityOpen] = useState(false);
  const [activeView, setActiveView] = useState<'profile' | 'timeline'>('profile');
  const [timelineLoadedCount, setTimelineLoadedCount] = useState<number | null>(null);
  const [addRelationOpen, setAddRelationOpen] = useState(false);
  const [addDraft, setAddDraft] = useState<CardRelationDraft>(() =>
    createDefaultAddRelationDraft(),
  );
  const [editDraft, setEditDraft] = useState<CardRelationEditDraft | null>(null);

  useEffect(() => {
    setTimelineLoadedCount(null);
    setCTierExpanded(false);
    setIdentityOpen(false);
  }, [card.id]);

  // W11b 组内目录：分区 DOM 登记 + 「展开后再滚」的待办（收起组先展开，下一次提交后才有
  // 可滚到的内容）。卡头是滚动面里的 sticky 头——滚动留出其实测高度（scroll-margin-top）。
  const headRef = useRef<HTMLElement | null>(null);
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  const [pendingJump, setPendingJump] = useState<{ key: string; seq: number } | null>(null);
  // 「⋯」触发钮：删除走全局确认框，取消后焦点回到仍存活的菜单按钮（F1 requestConfirm 契约）。
  const restoreFocusTarget = useRestoreFocusTarget();

  useEffect(() => {
    if (pendingJump === null) return;
    const el = sectionRefs.current.get(pendingJump.key);
    if (!el) return;
    el.style.scrollMarginTop = `${headRef.current?.offsetHeight ?? 0}px`;
    // jsdom 无 scrollIntoView——可选调用静默降级；减少动态下即时跳转。
    el.scrollIntoView?.({ block: 'start', behavior: isReducedMotion() ? 'auto' : 'smooth' });
    // 键盘用户：焦点落到组标题（可折叠组是按钮），不触发二次滚动。
    const header = el.querySelector<HTMLElement>('.card-form-sect-header');
    if (header instanceof HTMLButtonElement) header.focus({ preventScroll: true });
  }, [pendingJump]);

  const effectiveCharacterOptions = useMemo<readonly CharacterOption[]>(() => {
    if (allCharacterCards !== undefined) return allCharacterCards;
    return coerceAssetCards(storeAssetCards)
      .filter((r) => r.type === 'character')
      .map((r) => ({ id: r.id, name: r.name }));
  }, [allCharacterCards, storeAssetCards]);

  const effectiveAllCards = useMemo<readonly CandidateCardItem[]>(() => {
    if (allCards !== undefined) return allCards;
    return coerceAssetCards(storeAssetCards).map((r) => ({
      id: r.id,
      name: r.name,
      type: r.type,
      customCategory:
        typeof (r.raw as { customCategory?: unknown }).customCategory === 'string'
          ? (r.raw as { customCategory: string }).customCategory
          : undefined,
    }));
  }, [allCards, storeAssetCards]);

  const effectiveGrowthCurve = growthCurveRaw !== undefined ? growthCurveRaw : storeGrowthCurve;
  const effectiveEpisodeOutlines =
    episodeOutlinesRaw !== undefined ? episodeOutlinesRaw : storeEpisodeOutlines;
  const effectiveOutline = outlineRaw !== undefined ? outlineRaw : storeOutline;
  const effectiveChapters = chapters !== undefined ? chapters : storeChapters;

  const { episodes: parsedEpisodes, suggestions: episodeSuggestions } = useMemo(
    () => coerceEpisodeMetaAndSuggestions(effectiveEpisodeOutlines),
    [effectiveEpisodeOutlines],
  );
  const phaseSuggestions = useMemo(
    () => coercePhaseSuggestions(effectiveOutline),
    [effectiveOutline],
  );
  const chapterSuggestions = useMemo<AnchorSuggestionItem[]>(
    () =>
      (effectiveChapters ?? []).map((ch, idx) => ({
        value: ch.id,
        gloss: ch.title
          ? `${ch.id} · ${ch.title}`
          : `${ch.id} · #${(ch as TimelineChapterMeta).order ?? ch.sortOrder ?? idx + 1}`,
      })),
    [effectiveChapters],
  );

  const previewTimelineCount = useMemo(
    () =>
      buildCardEvolutionTimelineModel({
        card,
        temporalState: preloadedTemporalState,
        characterGraph: preloadedCharacterGraph,
        growthCurveRaw: effectiveGrowthCurve,
        chapters: effectiveChapters,
        episodes: parsedEpisodes,
        t,
      }).totalCount,
    [
      card,
      preloadedTemporalState,
      preloadedCharacterGraph,
      effectiveGrowthCurve,
      effectiveChapters,
      parsedEpisodes,
      t,
    ],
  );

  const timelineBadgeCount =
    timelineLoadedCount !== null ? timelineLoadedCount : previewTimelineCount;

  // 入口断言 8 类（防御：store seam 是 unknown，A1 列表已归「其他」组走 JSON 视图）。
  const spec: TypeFieldSpec | undefined = (FIELD_SPEC as Record<string, TypeFieldSpec | undefined>)[
    card.type
  ];
  if (!spec) {
    if (typeof console !== 'undefined') {
      console.warn(`[CardForm] 未知卡类型 ${String(card.type)}——应由列表侧 JSON 只读视图处理`);
    }
    return null;
  }

  const save = (next: AssetCard | null) => {
    if (!next || readOnly) return;
    onSave(next);
  };

  // ── 卡头 ──
  // 卡名必填（schema）：空/纯空白 blur 拒绝并回显存量（CR P17——rejectEmpty 交给控件层）。
  const commitName = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === card.name) return;
    save({ ...card, name: trimmed });
  };
  const commitStatus = (value: string) => {
    if (value === card.status) return;
    save(setPathValue(card, 'status', value));
  };
  /** tier 三态：'core'/'micro' 写值；未标 → 删键（回落结构默认）。 */
  const commitTier = (value: TierOption) => {
    if (value === card.tier) return;
    save(setPathValue(card, 'tier', value));
  };
  const effectiveTier = resolveTier(card);
  // 未标判定（CR P13）：tier 经 unknown seam 可为 yaml null——判 `!== core/micro`（与
  // cardList.cardTier 同语义），null 时三态组不再零选中（radiogroup ARIA 违约）。
  const tierUnset = card.tier !== 'core' && card.tier !== 'micro';
  const tierValue: '__unset__' | 'core' | 'micro' = tierUnset
    ? '__unset__'
    : card.tier === 'core'
      ? 'core'
      : 'micro';

  // ── S2 身份（identity.subjectId 只读 / identity.aliases 可编辑）与作者档案域（authorProfile.domain）──
  const rawSubjectId = getPathValue(card, 'identity.subjectId');
  const establishedSubjectId =
    typeof rawSubjectId === 'string' && rawSubjectId.trim().length > 0 ? rawSubjectId.trim() : null;
  const rawDomain = getPathValue(card, 'authorProfile.domain');
  const currentDomain: AuthorProfileDomain =
    rawDomain === 'initial' || rawDomain === 'planned' || rawDomain === 'unspecified'
      ? rawDomain
      : 'unspecified';

  const commitDomain = (domain: AuthorProfileDomain) => {
    save(commitAuthorProfileDomain(card, domain));
  };

  // ── Wave 3C：单卡防改锁（仅拦截 AI 自动改写，作者本人手改顺畅不死锁）+ AI 补充审阅态 ──
  const isCardLocked = isAssetCardLocked(card);
  const currentLockOption: 'unlocked' | AssetCardLockScope = isCardLocked
    ? resolveAssetCardLockScope(card)
    : 'unlocked';

  const commitCardLockOption = (option: 'unlocked' | AssetCardLockScope) => {
    if (readOnly || option === currentLockOption) return;
    save(applyCardLockOption(card, option));
  };

  const aiSupplement = card.aiSupplement?.pendingReview === true ? card.aiSupplement : null;
  const aiUpdatedPaths = aiSupplement?.updatedPaths ?? [];
  const isPathAiUpdated = (fieldPath: string): boolean => {
    if (!aiSupplement || aiUpdatedPaths.length === 0) return false;
    return aiUpdatedPaths.some(
      (p) => p === fieldPath || fieldPath.startsWith(`${p}.`) || p.startsWith(`${fieldPath}.`),
    );
  };

  const handleAcceptAiSupplement = () => {
    if (readOnly || !aiSupplement) return;
    const accepted = applyAssetCardActions(
      [card],
      [{ op: 'accept_ai_supplement', cardId: card.id }],
      { actor: 'author_ui' },
    )[0];
    if (accepted) save(accepted);
  };

  const handleRevertAiSupplement = () => {
    if (readOnly || !aiSupplement) return;
    if (aiSupplement.kind === 'new_card') {
      if (onDiscardAiNewCard) {
        onDiscardAiNewCard();
      } else {
        onDeleteRequest?.();
      }
      return;
    }
    const reverted = applyAssetCardActions(
      [card],
      [{ op: 'revert_ai_supplement', cardId: card.id }],
      { actor: 'author_ui' },
    )[0];
    if (reverted) save(reverted);
  };

  const copyId = () => {
    // jsdom / 无剪贴板权限环境 navigator.clipboard 缺席——静默降级（结构页场景详情同款）。
    void navigator.clipboard?.writeText(card.id);
  };

  // ── 字段渲染 ──
  const renderField = (entry: FieldSpecEntry) => {
    const label = labelFor(card.type, entry.path, t);
    const value = getPathValue(card, entry.path);
    const placeholderKey =
      card.type === 'character' ? CHARACTER_FIELD_PLACEHOLDER_KEYS[entry.path] : undefined;
    const placeholder = placeholderKey ? t(placeholderKey) : undefined;
    switch (entry.control) {
      case 'text':
        return (
          <FormTextControl
            label={label}
            value={value}
            placeholder={placeholder}
            readOnly={readOnly}
            onCommit={(raw) => {
              save(commitTextField(card, entry.path, raw));
            }}
          />
        );
      case 'textarea':
        return (
          <FormTextControl
            multiline
            rows={2}
            label={label}
            value={value}
            placeholder={placeholder}
            readOnly={readOnly}
            onCommit={(raw) => {
              save(commitTextField(card, entry.path, raw));
            }}
          />
        );
      case 'number':
        return (
          <FormNumberControl
            label={label}
            value={value}
            min={entry.min}
            max={entry.max}
            readOnly={readOnly}
            onCommit={(v) => {
              save(commitNumberField(card, entry.path, v));
            }}
          />
        );
      case 'select':
        return (
          <FormSelectControl
            label={label}
            value={value}
            suggestions={vocabFor(entry.vocabKey)}
            readOnly={readOnly}
            t={t}
            onCommit={(raw) => {
              save(commitTextField(card, entry.path, raw));
            }}
          />
        );
      case 'string[]':
        return (
          <FormChipsControl
            label={label}
            value={value}
            suggestions={entry.vocabKey ? vocabFor(entry.vocabKey) : undefined}
            disabled={readOnly}
            t={t}
            onAdd={(item) => {
              save(addChipValue(card, entry.path, item));
            }}
            onRemove={(item) => {
              save(removeChipValue(card, entry.path, item));
            }}
          />
        );
      case 'boolean':
        return (
          <FormBooleanControl
            label={label}
            value={value}
            disabled={readOnly}
            onCommit={(v) => {
              const current = getPathValue(card, entry.path);
              const cur = current === true;
              if (v === cur) return;
              save(setPathValue(card, entry.path, v));
            }}
          />
        );
      case 'kv':
      default:
        return null; // kv 保留位（details 由内置 KvTable 渲染，spec 条目不使用）
    }
  };

  const placeholders = objectArrayPlaceholders(card, t);
  const legacyFields = asLegacyFields(card.legacyFields);

  // ── 创作摘要与作者声明别名先显示（F7 §7.10，review/slice-A.md [D-10] + S5 身份区）──
  // base 组的 summary 与 identity.aliases 提升到卡头之后、折叠长表单之前；
  // 下面的 displayGroups 渲染时把这两个条目过滤掉——**同字段恰好一次**（防双渲染回声打架），
  // 同时保持 basics.aliases 在「基本信息」组内独立存在、绝不与 identity.aliases 合并。
  const summaryLabel = labelFor(card.type, 'summary', t);
  const identityAliasesLabel = labelFor(card.type, 'identity.aliases', t);

  // ── 关系投影与作者编辑（S5：creativeFields.relationship_graph 为唯一主权威）──
  const effectiveRelationshipView =
    relationshipView ?? projectCardRelationshipView(card, relationshipGraph, resolveCardName);
  const hasRelationshipContent =
    effectiveRelationshipView.edges.length > 0 ||
    effectiveRelationshipView.conflicts.length > 0 ||
    effectiveRelationshipView.nodeMappingStatus === 'ambiguous';
  const showRelationshipsSection =
    hasRelationshipContent ||
    card.type === 'character' ||
    Boolean(cardRelations?.available) ||
    Boolean(cardRelations?.snapshot);

  const baseRelationEditCheck = canEditCardRelations({
    readOnly,
    card,
    snapshot: cardRelations?.snapshot ?? null,
    nodeMappingStatus: effectiveRelationshipView.nodeMappingStatus,
    busy: cardRelations?.busy ?? false,
    unresolved: cardRelations?.unresolved ?? null,
  });

  const readyRelationSnapshot =
    cardRelations?.snapshot?.status === 'ready' ? cardRelations.snapshot : null;
  const candidateTargetCards = readyRelationSnapshot
    ? readyRelationSnapshot.cards.filter((c) => c.id !== card.id && !isCardLockedOrUnavailable(c))
    : [];
  const candidatePerspectiveCards = readyRelationSnapshot
    ? readyRelationSnapshot.cards.filter(
        (c) => c.type === 'character' && !isCardLockedOrUnavailable(c),
      )
    : [];

  const isCTierMinimal = card.type === 'character' && card.characterTier === 'C' && !cTierExpanded;

  const matchingCustomCategories = useMemo(
    () =>
      cardSchema
        ? cardSchema.customCategories.filter(
            (cat) => cat.baseType === card.type && (adultUnlocked || !cat.adultOnly),
          )
        : [],
    [cardSchema, card.type, adultUnlocked],
  );
  const activeCustomCategoryDef = useMemo(
    () => resolveCustomCategoryDef(cardSchema, card),
    [cardSchema, card],
  );
  const hiddenBuiltInGroupSet = useMemo(
    () => new Set(activeCustomCategoryDef?.hideBuiltInGroups ?? []),
    [activeCustomCategoryDef],
  );
  const applicableCustomFields = useMemo(
    () =>
      cardSchema
        ? resolveApplicableCustomFields(cardSchema, card, { allowAdult: adultUnlocked })
        : [],
    [cardSchema, card, adultUnlocked],
  );
  const managedCustomKeys = useMemo(
    () => new Set(applicableCustomFields.map((f) => f.key)),
    [applicableCustomFields],
  );

  const freeFormDetails = useMemo<Record<string, unknown> | undefined>(() => {
    if (!card.details || typeof card.details !== 'object' || Array.isArray(card.details)) {
      return undefined;
    }
    if (managedCustomKeys.size === 0) return card.details;
    const entries = Object.entries(card.details).filter(([k]) => !managedCustomKeys.has(k));
    return entries.length > 0 ? Object.fromEntries(entries) : undefined;
  }, [card.details, managedCustomKeys]);

  const handleUpdateCustomDetailField = (key: string, value: unknown) => {
    if (readOnly) return;
    const prevDetails =
      card.details && typeof card.details === 'object' && !Array.isArray(card.details)
        ? { ...card.details }
        : {};
    if (value === undefined) {
      delete prevDetails[key];
    } else {
      prevDetails[key] = value;
    }
    save(setCardDetails(card, prevDetails));
  };

  const handleCommitFreeFormDetails = (nextFreeForm: Record<string, unknown> | undefined) => {
    if (managedCustomKeys.size === 0) {
      save(setCardDetails(card, nextFreeForm));
      return;
    }
    const merged: Record<string, unknown> = nextFreeForm ? { ...nextFreeForm } : {};
    if (card.details && typeof card.details === 'object' && !Array.isArray(card.details)) {
      for (const [k, v] of Object.entries(card.details)) {
        if (managedCustomKeys.has(k) && v !== undefined) {
          merged[k] = v;
        }
      }
    }
    save(setCardDetails(card, Object.keys(merged).length > 0 ? merged : undefined));
  };

  const currentVisibility =
    card.visibility && (VISIBILITY_VALUES as readonly string[]).includes(card.visibility)
      ? card.visibility
      : 'known';

  const commitVisibility = (vis: (typeof VISIBILITY_VALUES)[number]) => {
    if (readOnly) return;
    const nextVal = vis === 'known' && card.visibility === undefined ? undefined : vis;
    if (nextVal === card.visibility) return;
    save(setPathValue(card, 'visibility', nextVal));
  };

  const commitCustomCategory = (catId: string | undefined) => {
    if (readOnly) return;
    const normalized = catId?.trim() || undefined;
    if (normalized === card.customCategory) return;
    save(setPathValue(card, 'customCategory', normalized));
  };

  const effectiveCharacterTier = useMemo(
    () =>
      card.type === 'character'
        ? resolveEffectiveCharacterTier(card as CharacterAssetCard, effectiveGrowthCurve)
        : null,
    [card, effectiveGrowthCurve],
  );
  const isActivePlayerCharacter = effectiveCharacterTier === 'S' || effectiveCharacterTier === 'A';

  const groups = displayGroups(card.type)
    .filter((group) => !hiddenBuiltInGroupSet.has(group.key))
    .filter((group) => {
      if (card.type === 'character' && group.key === 'namingProfile') {
        return false;
      }
      if (
        isActivePlayerCharacter &&
        (group.key === 'npcAutonomy' || group.key === 'dramaticMisalignment')
      ) {
        return false;
      }
      if (
        card.type === 'character' &&
        !isActivePlayerCharacter &&
        group.key === 'dramaticMisalignment' &&
        !(card as CharacterAssetCard).dramaticMisalignment
      ) {
        return false;
      }
      return true;
    })
    .map((group) => ({
      ...group,
      fields: group.fields.filter(
        (f) =>
          f.path !== 'summary' &&
          f.path !== 'identity.aliases' &&
          f.path !== 'customCategory' &&
          f.path !== 'characterTier' &&
          !(card.type === 'character' && f.path.startsWith('appearance.idleActions.')),
      ),
    }))
    .filter((group) => group.fields.length > 0);
  const isGroupOpen = (key: string) =>
    collapsedOverride[key] !== undefined ? collapsedOverride[key] : isMainGroup(card.type, key);

  // 组内目录条目（显示序 = 表单自上而下的分区序）。
  const jumpSections: JumpSection[] = [
    { key: 'summary', label: summaryLabel, collapsible: false },
    ...(isActivePlayerCharacter && !isCTierMinimal && !hiddenBuiltInGroupSet.has('npcAutonomy')
      ? [{ key: 'npcAutonomy', label: groupLabelFor('npcAutonomy', t), collapsible: false }]
      : []),
    ...(card.type === 'character'
      ? [
          {
            key: 'namingProfile',
            label: t('settingLocksTimeline.group.namingProfile'),
            collapsible: false,
          },
        ]
      : []),
    ...(applicableCustomFields.length > 0
      ? [
          {
            key: 'customSchemaFields',
            label: t('settingPage.customFieldsUi.sectionTitle'),
            collapsible: false,
          },
        ]
      : []),
    ...(!isCTierMinimal
      ? groups.map((group) => ({
          key: group.key,
          label: groupLabelFor(group.key, t),
          collapsible: true,
        }))
      : []),
    ...(card.type === 'character' && !isCTierMinimal
      ? [
          {
            key: 'masqueradeIdentities',
            label: t('settingLocksTimeline.group.masqueradeIdentities'),
            collapsible: false,
          },
        ]
      : []),
    ...(card.type === 'golden_finger'
      ? [
          {
            key: 'suppressionArcs',
            label: t('settingLocksTimeline.group.suppressionArcs'),
            collapsible: false,
          },
        ]
      : []),
    ...(!isCTierMinimal
      ? [
          {
            key: 'evolutionStages',
            label: t('settingLocksTimeline.group.evolutionStages'),
            collapsible: false,
          },
        ]
      : []),
    ...(showRelationshipsSection && !isCTierMinimal
      ? [{ key: 'relationships', label: groupLabelFor('relationships', t), collapsible: false }]
      : []),
    { key: 'temporal', label: t('settingLocksTimeline.ledger.toggleTitle'), collapsible: true },
    ...(legacyFields.length > 0
      ? [{ key: 'legacyFields', label: legacyFieldsGroupLabel(t), collapsible: false }]
      : []),
    ...(!isCTierMinimal
      ? [{ key: 'details', label: detailsGroupLabel(t), collapsible: false }]
      : []),
  ];
  const jumpToGroupKey = (groupKey: string) => {
    if (isCTierMinimal) {
      setCTierExpanded(true);
    }
    const found = jumpSections.find((s) => s.key === groupKey);
    if (found) {
      jumpTo(found);
      return;
    }
    if (activeView !== 'profile') setActiveView('profile');
    setCollapsedOverride((prev) => ({ ...prev, [groupKey]: true }));
    setPendingJump((prev) => ({ key: groupKey, seq: (prev?.seq ?? 0) + 1 }));
  };
  const jumpTo = (section: JumpSection) => {
    if (activeView !== 'profile') {
      setActiveView('profile');
    }
    if (section.collapsible && !isGroupOpen(section.key)) {
      setCollapsedOverride((prev) => ({ ...prev, [section.key]: true }));
    }
    setPendingJump((prev) => ({ key: section.key, seq: (prev?.seq ?? 0) + 1 }));
  };
  const registerSection = (key: string) => (el: HTMLElement | null) => {
    if (el) sectionRefs.current.set(key, el);
    else sectionRefs.current.delete(key);
  };

  const canDelete = !readOnly && onDeleteRequest !== undefined;

  return (
    <div className={readOnly ? 'card-form is-readonly' : 'card-form'} data-card-type={card.type}>
      {/* ── 卡头（W11b 两行 + 单卡防改锁胶囊 + 视图切换 + 组内目录；钉在详情滚动面顶部）── */}
      <header className="card-form-head" ref={headRef}>
        <div className="card-form-title-row">
          {card.type === 'character' && effectiveCharacterTier === 'C' && (
            <SettingVisualHeadAvatar card={card} projectPath={projectPath} />
          )}
          <div className="card-form-title">
            <FormTextControl
              className="card-form-name"
              size="large"
              label={t('settingPage.head.name')}
              value={card.name}
              readOnly={readOnly}
              rejectEmpty
              onCommit={commitName}
            />
          </div>
          <Menu positioning="below-end">
            <MenuTrigger disableButtonEnhancement>
              <Button
                {...restoreFocusTarget}
                size="small"
                appearance="subtle"
                className="card-form-more"
                icon={<FluentIcon name="more" />}
                aria-label={t('settingPage.head.more')}
                title={t('settingPage.head.more')}
                data-card-form-more
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList aria-label={t('settingPage.head.more')}>
                <MenuItem
                  icon={<FluentIcon name="copy" />}
                  data-card-form-action="copy-id"
                  onClick={copyId}
                >
                  {t('settingPage.head.copyId')}
                </MenuItem>
                {!readOnly && onCopyRequest && (
                  <MenuItem data-card-form-action="copy-card" onClick={onCopyRequest}>
                    {t('locationCards.copy')}
                  </MenuItem>
                )}
                {!readOnly && onMergeRequest && (
                  <MenuItem data-card-form-action="merge" onClick={onMergeRequest}>
                    {t('locationCards.merge')}
                  </MenuItem>
                )}
                {canDelete && (
                  <>
                    <MenuDivider />
                    <MenuItem
                      icon={<FluentIcon name="delete" />}
                      className="closure-menu-item--danger card-form-delete"
                      data-card-form-action="delete"
                      onClick={onDeleteRequest}
                    >
                      {deleteCardLabel(t)}
                    </MenuItem>
                  </>
                )}
              </MenuList>
            </MenuPopover>
          </Menu>
        </div>
        <div className="card-form-meta">
          <span className="card-form-type-badge">{typeLabelFor(card.type, t)}</span>
          <span className="card-form-meta-sep" aria-hidden="true">
            {META_SEP}
          </span>
          <Select
            size="small"
            className="card-form-status-field"
            select={{ className: 'card-form-status' }}
            aria-label={t('settingPage.head.status')}
            value={card.status}
            disabled={readOnly}
            onChange={(e) => {
              commitStatus(e.target.value);
            }}
          >
            {STATUS_VALUES.map((s) => (
              <option key={s} value={s}>
                {statusLabelFor(s, t)}
              </option>
            ))}
          </Select>
          {/* 层级分段（radiogroup：方向键漫游即选中）。未标时在结构默认项上标「默认」——
              默认与否只在这里表达（列表行不再挂角标）。 */}
          <SegmentedControl<'__unset__' | 'core' | 'micro'>
            variant="unstyled"
            className="card-form-tier"
            optionClassName="card-form-tier-btn"
            activeOptionClassName="is-checked"
            aria-label={t('settingPage.head.tier')}
            disabled={readOnly}
            value={tierValue}
            onChange={(nextVal) => {
              commitTier(nextVal === '__unset__' ? undefined : nextVal);
            }}
            options={TIER_OPTIONS.map((tier) => ({
              value: tier ?? '__unset__',
              className: tier === undefined ? 'is-unset' : undefined,
              label: (
                <>
                  {tier === undefined ? tierUnsetLabel(t) : tierLabelFor(tier, t)}
                  {tier !== undefined && tierUnset && effectiveTier === tier && (
                    <span className="card-form-tier-default">{tierDefaultBadgeLabel(t)}</span>
                  )}
                </>
              ),
            }))}
          />
          {/* 单卡一键防改锁胶囊：未锁定 / 保护核心人设 / 整卡冻结（作者手改顺畅不死锁）。 */}
          <div
            className={`card-form-lock-capsule is-${currentLockOption}`}
            role="group"
            aria-label={t('settingLocksTimeline.lock.ariaLabel')}
            data-card-lock-capsule
            data-card-lock-mode={currentLockOption}
            data-card-locked={isCardLocked ? 'true' : undefined}
          >
            <SettingFluentIcon
              name={isCardLocked ? 'lock' : 'lockOpen'}
              filled={isCardLocked}
              className="card-form-lock-capsule-icon"
            />
            {LOCK_CAPSULE_OPTIONS.map((opt) => {
              const active = currentLockOption === opt;
              const hintKey =
                opt === 'unlocked'
                  ? 'settingLocksTimeline.lock.unlockedHint'
                  : opt === 'core_identity'
                    ? 'settingLocksTimeline.lock.coreIdentityHint'
                    : 'settingLocksTimeline.lock.fullCardHint';
              return (
                <button
                  key={opt}
                  type="button"
                  aria-pressed={active}
                  disabled={readOnly}
                  title={t(hintKey)}
                  className={`card-form-lock-btn card-form-lock-btn--${opt}${active ? ' is-active' : ''}`}
                  data-card-lock-option={opt}
                  onClick={() => {
                    commitCardLockOption(opt);
                  }}
                >
                  {t(`settingLocksTimeline.lock.${opt}`)}
                </button>
              );
            })}
            {isCardLocked && !readOnly && (
              <Tooltip label={t('settingLocksTimeline.lock.authorEditableNotice')} multiline>
                <span
                  className="card-form-lock-info-tip"
                  role="img"
                  tabIndex={0}
                  aria-label={t('settingLocksTimeline.lock.authorEditableNotice')}
                  data-card-lock-author-hint
                >
                  <FluentIcon name="info" />
                </span>
              </Tooltip>
            )}
          </div>
        </div>
        {/* 顶部双视图切换：设定档案 | 按章变化轨迹 (N) */}
        <TabList
          size="small"
          className="card-form-view-bar"
          aria-label={t('settingLocksTimeline.viewTabs.ariaLabel')}
          data-card-view-tabs
          selectedValue={activeView}
          onTabSelect={(_, data) => {
            setActiveView(data.value as 'profile' | 'timeline');
          }}
        >
          <Tab value="profile" className="card-form-view-tab" data-card-view-tab="profile">
            {t('settingLocksTimeline.viewTabs.profile')}
          </Tab>
          <Tab
            value="timeline"
            icon={<FluentIcon name="history" />}
            className="card-form-view-tab"
            data-card-view-tab="timeline"
          >
            {t('settingLocksTimeline.viewTabs.timeline', { count: timelineBadgeCount })}
          </Tab>
        </TabList>
        {/* 组内目录（仅「设定档案」视图展示）：按钮可访问名「跳到「X」」，与组标题按钮「X」不重名。 */}
        {activeView === 'profile' && (
          <nav className="card-form-jump" aria-label={t('settingPage.form.jumpNav')}>
            <span className="card-form-jump-label" aria-hidden="true">
              {t('settingPage.form.jumpLabel')}
            </span>
            {jumpSections.map((section) => (
              <Button
                key={section.key}
                size="small"
                appearance="subtle"
                className="card-form-jump-btn"
                aria-label={t('settingPage.form.jumpTo', { section: section.label })}
                data-card-form-jump={section.key}
                onClick={() => {
                  jumpTo(section);
                }}
              >
                {section.label}
              </Button>
            ))}
          </nav>
        )}
      </header>

      <div className="card-form-body">
        {aiSupplement && (
          <div
            className={`card-form-ai-banner is-${aiSupplement.kind}`}
            role="status"
            data-card-ai-banner={aiSupplement.kind}
          >
            <div className="card-form-ai-banner-main">
              <div className="card-form-ai-banner-head">
                <span className="card-form-ai-banner-badge">
                  <FluentIcon name="sparkle" />
                  <span>
                    {t(
                      aiSupplement.kind === 'field_update'
                        ? 'settingLocksTimeline.aiSupplement.badgeFieldUpdate'
                        : 'settingLocksTimeline.aiSupplement.badgeNewCard',
                    )}
                  </span>
                </span>
                <span className="card-form-ai-banner-source">
                  {aiSupplement.sourceChapterDisplayNumber
                    ? t('settingLocksTimeline.aiSupplement.fromChapter', {
                        chapter: aiSupplement.sourceChapterDisplayNumber,
                      })
                    : t(
                        aiSupplement.source === 'agent_tool'
                          ? 'settingLocksTimeline.aiSupplement.fromAgent'
                          : 'settingLocksTimeline.aiSupplement.fromStorySync',
                      )}
                </span>
              </div>
              <p className="card-form-ai-banner-title">
                {t(
                  aiSupplement.kind === 'field_update'
                    ? 'settingLocksTimeline.aiSupplement.bannerFieldUpdateTitle'
                    : 'settingLocksTimeline.aiSupplement.bannerNewCardTitle',
                )}
              </p>
              {aiUpdatedPaths.length > 0 && (
                <p className="card-form-ai-banner-fields" data-card-ai-updated-fields>
                  {t('settingLocksTimeline.aiSupplement.bannerUpdatedFields', {
                    fields: aiUpdatedPaths
                      .map((p) => {
                        if (p === 'details') return detailsGroupLabel(t);
                        if (p.startsWith('details.')) {
                          const detailKey = p.slice('details.'.length);
                          const i18nSubKey = `settingLocksTimeline.aiSupplement.detailField.${detailKey}`;
                          const subTranslated = t(i18nSubKey);
                          const subLabel =
                            subTranslated && subTranslated !== i18nSubKey
                              ? subTranslated
                              : detailKey;
                          return `${detailsGroupLabel(t)} · ${subLabel}`;
                        }
                        const resolved = labelFor(card.type, p, t);
                        if (
                          resolved.startsWith('settingPage.field.') ||
                          resolved.startsWith('settingLocksTimeline.field.')
                        ) {
                          const leaf = p.split('.').pop() ?? p;
                          return leaf.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
                        }
                        return resolved;
                      })
                      .join(t('settingLocksTimeline.aiSupplement.fieldListSep')),
                  })}
                </p>
              )}
            </div>
            {!readOnly && (
              <div className="card-form-ai-banner-actions">
                <Button
                  size="small"
                  appearance="primary"
                  data-card-ai-accept
                  onClick={handleAcceptAiSupplement}
                >
                  {t('settingLocksTimeline.aiSupplement.acceptAction')}
                </Button>
                <Button
                  size="small"
                  appearance="secondary"
                  data-card-ai-revert
                  onClick={handleRevertAiSupplement}
                >
                  {t(
                    aiSupplement.kind === 'field_update'
                      ? 'settingLocksTimeline.aiSupplement.revertAction'
                      : 'settingLocksTimeline.aiSupplement.deleteNewAction',
                  )}
                </Button>
              </div>
            )}
          </div>
        )}

        <ContentTransition transitionKey={activeView}>
          {activeView === 'timeline' ? (
            <CardEvolutionTimeline
              card={card}
              projectId={projectId}
              projectPath={projectPath}
              focusNodeIds={
                effectiveRelationshipView.nodeMappingStatus === 'mapped'
                  ? effectiveRelationshipView.nodeIds
                  : undefined
              }
              nodeMappingStatus={effectiveRelationshipView.nodeMappingStatus}
              growthCurveRaw={effectiveGrowthCurve}
              chapters={effectiveChapters}
              episodes={parsedEpisodes}
              preloadedTemporalState={preloadedTemporalState}
              preloadedCharacterGraph={preloadedCharacterGraph}
              cardSchema={cardSchema}
              applicableCustomFields={applicableCustomFields}
              phaseSuggestions={phaseSuggestions}
              episodeSuggestions={episodeSuggestions}
              chapterSuggestions={chapterSuggestions}
              readOnly={readOnly}
              onChangeEvolutionStages={(next) => {
                save(setPathValue(card, 'evolutionStages', next.length > 0 ? next : undefined));
              }}
              onCountChange={setTimelineLoadedCount}
              t={t}
            />
          ) : (
            <>
              {/* ── 创作摘要优先置顶（首屏首位，[M-P1-37]）：summary 字段的唯一编辑器 ── */}
              <section
                ref={registerSection('summary')}
                className={`card-form-sect card-form-sect-lead${isPathAiUpdated('summary') ? ' is-ai-updated' : ''}`}
                data-card-form-lead-summary
                data-ai-updated-field={isPathAiUpdated('summary') ? 'summary' : undefined}
              >
                <div className="card-form-field-label-row">
                  <span className="card-form-field-label">{summaryLabel}</span>
                  {isPathAiUpdated('summary') && (
                    <span className="card-form-ai-field-tag">
                      {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
                    </span>
                  )}
                </div>
                <FormTextControl
                  multiline
                  rows={3}
                  label={summaryLabel}
                  value={getPathValue(card, 'summary')}
                  readOnly={readOnly}
                  onCommit={(raw) => {
                    save(commitTextField(card, 'summary', raw));
                  }}
                />
              </section>

              {card.type === 'character' &&
                (effectiveCharacterTier === 'S' ||
                  effectiveCharacterTier === 'A' ||
                  effectiveCharacterTier === 'B') && (
                  <SettingVisualMorphStrip
                    card={card}
                    effectiveCharacterTier={effectiveCharacterTier}
                    projectPath={projectPath}
                    projectId={projectId}
                  />
                )}
              {(card.type === 'location' ||
                card.type === 'character' ||
                card.type === 'organization') && (
                <LocationAtlasMiniCard card={card} projectPath={projectPath} readOnly={readOnly} />
              )}
              {/* ── S2 高级身份与可见性（默认折叠，隐藏裸露 subjectId/card.id 技术字段）── */}
              <section className="card-form-sect card-form-sect-identity" data-card-form-identity>
                <button
                  type="button"
                  className={`card-form-sect-header card-form-identity-toggle${identityOpen ? ' is-open' : ''}`}
                  aria-expanded={identityOpen}
                  aria-controls={identityOpen ? `${collapseBaseId}-identity` : undefined}
                  data-card-form-identity-toggle
                  onClick={() => setIdentityOpen((prev) => !prev)}
                >
                  <FluentIcon name="chevronRight" className="card-form-sect-chevron" />
                  <span className="card-form-sect-title">
                    {t('settingPage.identity.sectionToggle')}
                  </span>
                  {!identityOpen && (
                    <span className="card-form-identity-summary">
                      {[
                        !isCTierMinimal ? visibilityLabelFor(currentVisibility, t) : null,
                        authorProfileDomainLabelFor(currentDomain, t),
                        card.customCategory
                          ? (matchingCustomCategories.find((c) => c.id === card.customCategory)
                              ?.label ?? card.customCategory)
                          : null,
                        Array.isArray(card.identity?.aliases) && card.identity.aliases.length > 0
                          ? t('settingPage.identity.aliasesCount', {
                              count: card.identity.aliases.length,
                            })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(` ${META_SEP} `)}
                    </span>
                  )}
                </button>

                <CollapseMotion visible={identityOpen}>
                  <div id={`${collapseBaseId}-identity`} className="card-form-collapse-motion">
                    <div className="card-form-identity-body">
                      <div className="card-form-identity-grid">
                        <div className="card-form-identity-item" data-card-form-subject-row>
                          <span className="card-form-field-label">
                            {t('settingPage.identity.subjectId')}
                          </span>
                          {establishedSubjectId !== null ? (
                            <code
                              className="card-form-subject-id"
                              data-card-subject-id={establishedSubjectId}
                              data-subject-established="true"
                            >
                              {establishedSubjectId}
                            </code>
                          ) : (
                            <span
                              className="card-form-subject-id is-unset"
                              data-card-subject-id=""
                              data-subject-established="false"
                            >
                              {t('settingPage.identity.subjectUnset')}
                            </span>
                          )}
                          <span className="card-form-identity-hint">
                            {t('settingPage.identity.readonlyHint')}
                          </span>
                        </div>

                        <div className="card-form-identity-item" data-card-form-author-profile>
                          <div className="card-form-author-head">
                            <span className="card-form-field-label">
                              {t('settingPage.authorProfile.label')}
                            </span>
                            <span
                              className="card-form-author-disclaimer"
                              data-author-profile-disclaimer
                            >
                              {t('settingPage.authorProfile.factDisclaimer')}
                            </span>
                          </div>
                          <SegmentedControl<AuthorProfileDomain>
                            variant="unstyled"
                            className="card-form-domain"
                            optionClassName="card-form-domain-btn"
                            activeOptionClassName="is-checked"
                            aria-label={t('settingPage.authorProfile.label')}
                            data-card-author-domain={currentDomain}
                            disabled={readOnly}
                            value={currentDomain}
                            onChange={commitDomain}
                            options={AUTHOR_PROFILE_DOMAINS.map((domain) => ({
                              value: domain,
                              label: authorProfileDomainLabelFor(domain, t),
                              buttonProps: { 'data-author-domain-option': domain },
                            }))}
                          />
                        </div>
                      </div>

                      {!isCTierMinimal && (
                        <div className="card-form-identity-item" data-card-visibility-bar>
                          <span className="card-form-field-label">
                            {t('settingPage.visibility.label')}
                          </span>
                          <div
                            className="card-form-pill-group"
                            role="group"
                            aria-label={t('settingPage.visibility.label')}
                          >
                            {VISIBILITY_VALUES.map((vis) => {
                              const selected = currentVisibility === vis;
                              return (
                                <button
                                  key={vis}
                                  type="button"
                                  aria-pressed={selected}
                                  disabled={readOnly}
                                  className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                                  data-card-visibility-option={vis}
                                  onClick={() => {
                                    commitVisibility(vis);
                                  }}
                                >
                                  {visibilityLabelFor(vis, t)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {(matchingCustomCategories.length > 0 || Boolean(card.customCategory)) && (
                        <div className="card-form-identity-item" data-card-custom-category-bar>
                          <div className="card-form-author-head">
                            <span className="card-form-field-label">
                              {t('settingPage.customCategoryUi.label')}
                            </span>
                            {!readOnly && onOpenSchemaDrawer && (
                              <Button
                                size="small"
                                appearance="subtle"
                                data-card-custom-category-manage
                                onClick={onOpenSchemaDrawer}
                              >
                                {t('settingPage.customCategoryUi.manageBtn')}
                              </Button>
                            )}
                          </div>
                          <div
                            className="card-form-pill-group"
                            role="group"
                            aria-label={t('settingPage.customCategoryUi.label')}
                          >
                            <button
                              type="button"
                              aria-pressed={!card.customCategory}
                              disabled={readOnly}
                              className={`card-form-pill-btn${!card.customCategory ? ' is-checked' : ''}`}
                              data-card-custom-category-option=""
                              onClick={() => commitCustomCategory(undefined)}
                            >
                              {t('settingPage.customCategoryUi.none')}
                            </button>
                            {matchingCustomCategories.map((cat) => {
                              const selected = card.customCategory === cat.id;
                              return (
                                <button
                                  key={cat.id}
                                  type="button"
                                  aria-pressed={selected}
                                  disabled={readOnly}
                                  title={cat.description}
                                  className={`card-form-pill-btn${selected ? ' is-checked' : ''}`}
                                  data-card-custom-category-option={cat.id}
                                  onClick={() => commitCustomCategory(cat.id)}
                                >
                                  {cat.label}
                                </button>
                              );
                            })}
                            {card.customCategory &&
                              !matchingCustomCategories.some(
                                (c) => c.id === card.customCategory,
                              ) && (
                                <span
                                  className="card-form-pill-btn is-checked"
                                  data-card-custom-category-unknown
                                >
                                  {card.customCategory}
                                </span>
                              )}
                          </div>
                        </div>
                      )}

                      {!isCTierMinimal && (
                        <div
                          className={`card-form-field card-form-field--full${isPathAiUpdated('identity.aliases') ? ' is-ai-updated' : ''}`}
                          data-card-form-identity-aliases
                          data-ai-updated-field={
                            isPathAiUpdated('identity.aliases') ? 'identity.aliases' : undefined
                          }
                        >
                          <div className="card-form-field-label-row">
                            <span className="card-form-field-label">{identityAliasesLabel}</span>
                            {isPathAiUpdated('identity.aliases') && (
                              <span className="card-form-ai-field-tag">
                                {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
                              </span>
                            )}
                          </div>
                          <FormChipsControl
                            label={identityAliasesLabel}
                            value={getPathValue(card, 'identity.aliases')}
                            disabled={readOnly}
                            t={t}
                            onAdd={(item) => {
                              save(addChipValue(card, 'identity.aliases', item));
                            }}
                            onRemove={(item) => {
                              save(removeChipValue(card, 'identity.aliases', item));
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </CollapseMotion>
              </section>

              {/* ── Wave 7 M5：S/A/B/C 四级人物刻画工坊与一键晋升（角色卡专属）── */}
              {card.type === 'character' && (
                <div ref={registerSection('characterTierStudio')}>
                  <CharacterTierStudioSection
                    card={card as CharacterAssetCard}
                    growthCurveRaw={effectiveGrowthCurve}
                    readOnly={readOnly}
                    cTierExpanded={cTierExpanded}
                    onToggleCTierExpanded={() => setCTierExpanded((v) => !v)}
                    onSaveCard={save}
                    onSaveGrowthCurve={
                      onSaveGrowthCurve ??
                      (!readOnly
                        ? (nextCurves) => {
                            useAppStore.getState().updateField('growth_curve', nextCurves);
                          }
                        : undefined)
                    }
                    onJumpToGroup={jumpToGroupKey}
                    projectPath={projectPath}
                    chessAgendaSectionRef={registerSection('npcAutonomy')}
                    t={t}
                  />
                </div>
              )}

              {/* ── Wave 7：角色命名与考据档案（角色卡专属，默认按有无数据智能展合）── */}
              {card.type === 'character' && (
                <div ref={registerSection('namingProfile')}>
                  <CharacterNamingProfileSection
                    profile={(card as CharacterAssetCard).namingProfile}
                    cardId={card.id}
                    otherCharacterCards={effectiveCharacterOptions}
                    readOnly={readOnly}
                    t={t}
                    onChange={(next) => {
                      save(setPathValue(card, 'namingProfile', next));
                    }}
                  />
                </div>
              )}

              {/* ── Wave 7 M4：一等公民自定义字段模板区（支持全部 8 种控件、promptTier 与随核心锁保护状态）── */}
              {cardSchema && applicableCustomFields.length > 0 && (
                <div ref={registerSection('customSchemaFields')}>
                  <CustomSchemaFieldsSection
                    card={card}
                    cardSchema={cardSchema}
                    applicableFields={applicableCustomFields}
                    allCards={effectiveAllCards}
                    readOnly={readOnly}
                    onUpdateDetailField={handleUpdateCustomDetailField}
                    onToggleFieldCoreLock={onToggleCustomFieldCoreLock}
                    onOpenCard={onOpenCard}
                    onOpenSchemaDrawer={onOpenSchemaDrawer}
                    t={t}
                  />
                </div>
              )}

              {/* ── 字段分区（displayGroups 显示序：主显在前展开、次显折叠；C 级极简未展开时隐藏冗余分组）── */}
              {!isCTierMinimal &&
                groups.map((group) => {
                  const main = isMainGroup(card.type, group.key);
                  const open = isGroupOpen(group.key);
                  const groupBodyId = `${collapseBaseId}-group-${group.key}`;
                  // 单字段组（path === key）：组标题即字段标签，不再重复渲染字段标签
                  const singleUntitled =
                    group.fields.length === 1 && group.fields[0].path === group.key;
                  const secrets = group.key === 'secrets';
                  return (
                    <section
                      key={group.key}
                      ref={registerSection(group.key)}
                      className={`card-form-sect${main ? ' is-main' : ''}${secrets ? ' card-form-sect-secrets' : ''}`}
                    >
                      <button
                        type="button"
                        className={`card-form-sect-header${open ? ' is-open' : ''}`}
                        aria-expanded={open}
                        aria-controls={open ? groupBodyId : undefined}
                        onClick={() => {
                          setCollapsedOverride((prev) => ({ ...prev, [group.key]: !open }));
                        }}
                      >
                        <FluentIcon name="chevronRight" className="card-form-sect-chevron" />
                        <span className="card-form-sect-title">{groupLabelFor(group.key, t)}</span>
                      </button>
                      <CollapseMotion visible={open}>
                        <div id={groupBodyId} className="card-form-collapse-motion">
                          <div className={`card-form-fields${singleUntitled ? ' is-single' : ''}`}>
                            {group.fields.map((entry) => {
                              const aiUpdated = isPathAiUpdated(entry.path);
                              const onionMeta =
                                card.type === 'character'
                                  ? CHARACTER_ONION_LAYER_META[entry.path]
                                  : undefined;
                              return (
                                <div
                                  key={entry.path}
                                  className={`card-form-field${singleUntitled ? ' is-untitled' : ''}${isFullWidthField(entry) ? ' card-form-field--full' : ''}${onionMeta ? ` ${onionMeta.tierClass}` : ''}${aiUpdated ? ' is-ai-updated' : ''}`}
                                  data-ai-updated-field={aiUpdated ? entry.path : undefined}
                                  data-onion-layer={onionMeta?.layerKey}
                                >
                                  {!singleUntitled && (
                                    <div className="card-form-field-label-row">
                                      <span className="card-form-field-label">
                                        {labelFor(card.type, entry.path, t)}
                                      </span>
                                      {onionMeta && (
                                        <span className="card-form-onion-hint">
                                          {t(onionMeta.hintKey)}
                                        </span>
                                      )}
                                      {aiUpdated && (
                                        <span className="card-form-ai-field-tag">
                                          {t('settingLocksTimeline.aiSupplement.fieldUpdatedTag')}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                  {renderField(entry)}
                                </div>
                              );
                            })}
                          </div>
                          {card.type === 'character' && group.key === 'appearance' && (
                            <CharacterIdleActionsSubblock
                              idleActions={(card as CharacterAssetCard).appearance?.idleActions}
                              cardId={card.id}
                              readOnly={readOnly}
                              isPathAiUpdated={isPathAiUpdated}
                              t={t}
                              onChange={(next) => {
                                save(setPathValue(card, 'appearance.idleActions', next));
                              }}
                            />
                          )}
                        </div>
                      </CollapseMotion>
                    </section>
                  );
                })}

              {/* ── Wave 3C：角色多重马甲与知情面 / 金手指中盘封禁破局弧 + Wave 7 全类型阶段演化 ── */}
              {card.type === 'character' && !isCTierMinimal && (
                <div ref={registerSection('masqueradeIdentities')}>
                  <MasqueradeIdentitySection
                    items={card.masqueradeIdentities}
                    currentCardId={card.id}
                    otherCharacterCards={effectiveCharacterOptions}
                    episodeSuggestions={episodeSuggestions}
                    readOnly={readOnly}
                    t={t}
                    onChange={(next) => {
                      save(
                        setPathValue(
                          card,
                          'masqueradeIdentities',
                          next.length > 0 ? next : undefined,
                        ),
                      );
                    }}
                  />
                </div>
              )}
              {card.type === 'golden_finger' && (
                <div ref={registerSection('suppressionArcs')}>
                  <SuppressionArcSection
                    arcs={card.suppressionArcs}
                    episodeSuggestions={episodeSuggestions}
                    readOnly={readOnly}
                    t={t}
                    onChange={(next) => {
                      save(
                        setPathValue(card, 'suppressionArcs', next.length > 0 ? next : undefined),
                      );
                    }}
                  />
                </div>
              )}
              {!isCTierMinimal && (
                <div ref={registerSection('evolutionStages')}>
                  <EvolutionStagesSection
                    card={card}
                    stages={card.evolutionStages}
                    cardSchema={cardSchema}
                    applicableCustomFields={applicableCustomFields}
                    phaseSuggestions={phaseSuggestions}
                    episodeSuggestions={episodeSuggestions}
                    chapterSuggestions={chapterSuggestions}
                    readOnly={readOnly}
                    t={t}
                    onChange={(next) => {
                      save(
                        setPathValue(card, 'evolutionStages', next.length > 0 ? next : undefined),
                      );
                    }}
                  />
                </div>
              )}

              {/* ── relationships 统一读面与作者编辑（S5：唯一权威 creativeFields.relationship_graph，
            覆盖八类卡；作者编辑走 desktop.applyCardRelation/undoCardRelation/reconcileCardRelation，
            绝不写回或保存 card.relationships；现有人物关系图入口仍仅角色卡渲染）── */}
              {showRelationshipsSection && !isCTierMinimal && (
                <section
                  ref={registerSection('relationships')}
                  className="card-form-sect card-form-sect-relationships"
                >
                  <div className="card-form-rel-head">
                    <span className="card-form-sect-header">
                      {groupLabelFor('relationships', t)}
                      <span className="card-form-rel-count">
                        {effectiveRelationshipView.edges.length}
                      </span>
                    </span>
                    <div className="card-form-rel-actions">
                      <span
                        className="card-form-rel-source-badge"
                        data-rel-source={
                          effectiveRelationshipView.fromLegacyFallback
                            ? 'legacy-fallback'
                            : 'relationship-graph'
                        }
                      >
                        {effectiveRelationshipView.fromLegacyFallback
                          ? t('settingPage.relationships.legacyFallbackBadge')
                          : t('settingPage.relationships.authorityBadge')}
                      </span>
                      {cardRelations && (cardRelations.available || cardRelations.snapshot) && (
                        <>
                          {cardRelations.lastUndo && (
                            <Button
                              size="small"
                              appearance="subtle"
                              disabled={!baseRelationEditCheck.allowed}
                              data-card-rel-undo
                              onClick={() => {
                                void cardRelations.undoLastRelation();
                              }}
                            >
                              {t('settingPage.relationships.editor.undo')}
                            </Button>
                          )}
                          <Button
                            size="small"
                            appearance="subtle"
                            disabled={!baseRelationEditCheck.allowed}
                            data-card-rel-open-add
                            data-card-rel-disabled-reason={
                              baseRelationEditCheck.allowed
                                ? undefined
                                : baseRelationEditCheck.reason
                            }
                            onClick={() => {
                              if (!addRelationOpen) {
                                const defaultDraft = createDefaultAddRelationDraft();
                                defaultDraft.targetCardId = candidateTargetCards[0]?.id ?? '';
                                defaultDraft.perspectiveCardId =
                                  card.type === 'character'
                                    ? card.id
                                    : (candidatePerspectiveCards[0]?.id ?? '');
                                setAddDraft(defaultDraft);
                              }
                              setAddRelationOpen((v) => !v);
                            }}
                          >
                            {addRelationOpen
                              ? t('settingPage.relationships.editor.cancelAdd')
                              : t('settingPage.relationships.editor.addRelation')}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {cardRelations?.snapshot && cardRelations.snapshot.status !== 'ready' && (
                    <div
                      className="card-form-rel-warning"
                      data-card-rel-snapshot-status={cardRelations.snapshot.status}
                    >
                      <span>
                        {t('settingPage.relationships.editor.snapshotUnavailable', {
                          reason: cardRelations.snapshot.reason,
                        })}
                      </span>
                      <Button
                        size="small"
                        appearance="subtle"
                        data-card-rel-refresh
                        onClick={() => {
                          void cardRelations.refresh();
                        }}
                      >
                        {t('settingPage.relationships.editor.refresh')}
                      </Button>
                    </div>
                  )}

                  {cardRelations?.unresolved &&
                    (cardRelations.unresolved.status === 'unknown' ||
                      cardRelations.unresolved.status === 'pending') && (
                      <div
                        className="card-form-rel-warning"
                        data-card-rel-unresolved={cardRelations.unresolved.status}
                        data-card-rel-operation-id={cardRelations.unresolved.operationId}
                      >
                        <span>
                          {t('settingPage.relationships.editor.unknownOutcomeWarning', {
                            operationId: cardRelations.unresolved.operationId,
                          })}
                        </span>
                        <Button
                          size="small"
                          disabled={cardRelations.busy}
                          data-card-rel-reconcile
                          onClick={() => {
                            void cardRelations.reconcilePending();
                          }}
                        >
                          {t('settingPage.relationships.editor.reconcile')}
                        </Button>
                      </div>
                    )}

                  {cardRelations?.unresolved?.status === 'not-found' && (
                    <div
                      className="card-form-rel-warning"
                      data-card-rel-unresolved="not-found"
                      data-card-rel-operation-id={cardRelations.unresolved.operationId}
                    >
                      <span>
                        {t('settingPage.relationships.editor.notFoundWarning', {
                          operationId: cardRelations.unresolved.operationId,
                        })}
                      </span>
                      <div className="card-form-rel-actions">
                        <Button
                          size="small"
                          disabled={cardRelations.busy}
                          data-card-rel-retry-not-found
                          onClick={() => {
                            void cardRelations.retryNotFound();
                          }}
                        >
                          {t('settingPage.relationships.editor.retrySameOperation')}
                        </Button>
                        <Button
                          size="small"
                          appearance="subtle"
                          disabled={cardRelations.busy}
                          data-card-rel-dismiss-not-found
                          onClick={() => {
                            cardRelations.dismissNotFound();
                          }}
                        >
                          {t('settingPage.relationships.editor.dismissNotFound')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {cardRelations?.notice &&
                    (cardRelations.notice.kind === 'conflict' ||
                      cardRelations.notice.kind === 'rejected' ||
                      cardRelations.notice.kind === 'error') && (
                      <div
                        className="card-form-rel-warning"
                        data-card-rel-notice={cardRelations.notice.kind}
                      >
                        <span>
                          {t(
                            `settingPage.relationships.editor.notice.${cardRelations.notice.kind}`,
                            {
                              message: cardRelations.notice.message ?? '',
                            },
                          )}
                        </span>
                        <Button
                          size="small"
                          appearance="subtle"
                          onClick={() => {
                            cardRelations.clearNotice();
                          }}
                        >
                          {t('settingPage.relationships.editor.dismissNotice')}
                        </Button>
                      </div>
                    )}

                  {effectiveRelationshipView.nodeMappingStatus === 'ambiguous' && (
                    <p className="card-form-rel-warning" data-rel-node-ambiguous>
                      {t('settingPage.relationships.nodeAmbiguousWarning', {
                        nodes: effectiveRelationshipView.nodeIds.join(', '),
                      })}
                    </p>
                  )}

                  {addRelationOpen && cardRelations && readyRelationSnapshot && (
                    <form
                      className="card-form-rel-editor"
                      data-card-rel-add-form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!baseRelationEditCheck.allowed || !addDraft.targetCardId) return;
                        if (addDraft.assertionKind === 'subjective' && !addDraft.perspectiveCardId)
                          return;
                        void cardRelations.addRelation(card.id, addDraft).then((ok) => {
                          if (ok) {
                            setAddRelationOpen(false);
                            setAddDraft(createDefaultAddRelationDraft());
                          }
                        });
                      }}
                    >
                      <div className="card-form-rel-editor-grid">
                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.orientationLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.orientationLabel')}
                            data-card-rel-draft-orientation
                            value={addDraft.orientation}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({
                                ...prev,
                                orientation: e.target.value as 'outbound' | 'inbound',
                              }));
                            }}
                          >
                            <option value="outbound">
                              {t('settingPage.relationships.orientation.outbound')}
                            </option>
                            <option value="inbound">
                              {t('settingPage.relationships.orientation.inbound')}
                            </option>
                          </Select>
                        </label>

                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.targetCardLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.targetCardLabel')}
                            data-card-rel-draft-target
                            value={addDraft.targetCardId}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({ ...prev, targetCardId: e.target.value }));
                            }}
                          >
                            <option value="">
                              {t('settingPage.relationships.editor.selectTargetPlaceholder')}
                            </option>
                            {candidateTargetCards.map((target) => (
                              <option key={target.id} value={target.id}>
                                {`${target.name} (${typeLabelFor(target.type, t)})`}
                              </option>
                            ))}
                          </Select>
                        </label>

                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.relationTypeLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.relationTypeLabel')}
                            data-card-rel-draft-type
                            value={addDraft.relationType}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({
                                ...prev,
                                relationType: e.target.value as CardRelationDraft['relationType'],
                              }));
                            }}
                          >
                            {RELATION_TYPE_OPTIONS.map((rt) => (
                              <option key={rt} value={rt}>
                                {t(`settingPage.relationships.type.${rt}`)}
                              </option>
                            ))}
                          </Select>
                        </label>

                        {addDraft.relationType === 'custom' && (
                          <label className="card-form-rel-editor-field">
                            <span>
                              {t('settingPage.relationships.editor.originalRelationTypeLabel')}
                            </span>
                            <input
                              type="text"
                              className="card-form-rel-editor-input"
                              aria-label={t(
                                'settingPage.relationships.editor.originalRelationTypeLabel',
                              )}
                              data-card-rel-draft-original-type
                              value={addDraft.originalRelationType}
                              disabled={!baseRelationEditCheck.allowed}
                              onChange={(e) => {
                                setAddDraft((prev) => ({
                                  ...prev,
                                  originalRelationType: e.target.value,
                                }));
                              }}
                            />
                          </label>
                        )}

                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.actualityLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.actualityLabel')}
                            data-card-rel-draft-actuality
                            value={addDraft.actuality}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({
                                ...prev,
                                actuality: e.target.value as CardRelationDraft['actuality'],
                              }));
                            }}
                          >
                            {ACTUALITY_OPTIONS.map((act) => (
                              <option key={act} value={act}>
                                {t(`settingPage.relationships.actuality.${act}`)}
                              </option>
                            ))}
                          </Select>
                        </label>

                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.directionLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.directionLabel')}
                            data-card-rel-draft-direction
                            value={addDraft.direction}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({
                                ...prev,
                                direction: e.target.value as CardRelationDraft['direction'],
                              }));
                            }}
                          >
                            {DIRECTION_OPTIONS.map((dir) => (
                              <option key={dir} value={dir}>
                                {t(`settingPage.relationships.direction.${dir}`)}
                              </option>
                            ))}
                          </Select>
                        </label>

                        <label className="card-form-rel-editor-field">
                          <span>{t('settingPage.relationships.editor.assertionKindLabel')}</span>
                          <Select
                            size="small"
                            aria-label={t('settingPage.relationships.editor.assertionKindLabel')}
                            data-card-rel-draft-assertion
                            value={addDraft.assertionKind}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              const nextAssertion = e.target
                                .value as CardRelationDraft['assertionKind'];
                              setAddDraft((prev) => ({
                                ...prev,
                                assertionKind: nextAssertion,
                                perspectiveCardId:
                                  nextAssertion === 'subjective'
                                    ? prev.perspectiveCardId ||
                                      (card.type === 'character'
                                        ? card.id
                                        : (candidatePerspectiveCards[0]?.id ?? ''))
                                    : '',
                              }));
                            }}
                          >
                            {ASSERTION_KIND_OPTIONS.map((ak) => (
                              <option key={ak} value={ak}>
                                {t(`settingPage.relationships.assertionKind.${ak}`)}
                              </option>
                            ))}
                          </Select>
                        </label>

                        {addDraft.assertionKind === 'subjective' && (
                          <label className="card-form-rel-editor-field">
                            <span>
                              {t('settingPage.relationships.editor.perspectiveCardLabel')}
                            </span>
                            <Select
                              size="small"
                              aria-label={t(
                                'settingPage.relationships.editor.perspectiveCardLabel',
                              )}
                              data-card-rel-draft-perspective
                              value={addDraft.perspectiveCardId}
                              disabled={!baseRelationEditCheck.allowed}
                              onChange={(e) => {
                                setAddDraft((prev) => ({
                                  ...prev,
                                  perspectiveCardId: e.target.value,
                                }));
                              }}
                            >
                              <option value="">
                                {t('settingPage.relationships.editor.selectPerspectivePlaceholder')}
                              </option>
                              {candidatePerspectiveCards.map((pc) => (
                                <option key={pc.id} value={pc.id}>
                                  {pc.name}
                                </option>
                              ))}
                            </Select>
                          </label>
                        )}

                        <label className="card-form-rel-editor-field card-form-rel-editor-field--full">
                          <span>{t('settingPage.relationships.editor.labelField')}</span>
                          <input
                            type="text"
                            className="card-form-rel-editor-input"
                            aria-label={t('settingPage.relationships.editor.labelField')}
                            data-card-rel-draft-label
                            value={addDraft.label}
                            disabled={!baseRelationEditCheck.allowed}
                            onChange={(e) => {
                              setAddDraft((prev) => ({ ...prev, label: e.target.value }));
                            }}
                          />
                        </label>
                      </div>

                      <div className="card-form-rel-editor-actions">
                        <Button
                          type="submit"
                          size="small"
                          disabled={
                            !baseRelationEditCheck.allowed ||
                            !addDraft.targetCardId ||
                            (addDraft.assertionKind === 'subjective' && !addDraft.perspectiveCardId)
                          }
                          data-card-rel-add-submit
                        >
                          {t('settingPage.relationships.editor.submitAdd')}
                        </Button>
                        <Button
                          type="button"
                          size="small"
                          appearance="subtle"
                          data-card-rel-add-cancel
                          onClick={() => {
                            setAddRelationOpen(false);
                          }}
                        >
                          {t('settingPage.relationships.editor.cancelAdd')}
                        </Button>
                      </div>
                    </form>
                  )}

                  {effectiveRelationshipView.edges.length > 0 ? (
                    <ul className="card-form-rel-list">
                      {effectiveRelationshipView.edges.map((edge, i) => {
                        const targetTitle = edge.peerCardId ?? edge.peerNodeId;
                        const edgeEditCheck = canEditCardRelationEdge({
                          baseCheck: baseRelationEditCheck,
                          edge,
                          snapshot: readyRelationSnapshot,
                        });
                        const isEditingThisEdge = editDraft?.edgeId === edge.id;
                        return (
                          <li
                            key={`${edge.id}-${i}`}
                            className={`card-form-rel-item${edge.missingEndpoint ? ' has-endpoint-gap' : ''}${edge.hasConflict ? ' has-conflict' : ''}`}
                            data-rel-edge-id={edge.id}
                            data-rel-orientation={edge.orientation}
                          >
                            <div className="card-form-rel-main">
                              <span
                                className={`card-form-rel-orientation is-${edge.orientation}`}
                                data-rel-orientation-badge={edge.orientation}
                              >
                                {t(`settingPage.relationships.orientation.${edge.orientation}`)}
                              </span>
                              {edge.canOpenPeerCard &&
                              edge.peerCardId &&
                              edge.peerCardName !== null &&
                              onOpenCard ? (
                                <Link
                                  as="button"
                                  className="card-form-rel-target"
                                  title={targetTitle}
                                  data-card-form-rel-target={edge.peerCardId}
                                  onClick={() => {
                                    onOpenCard(edge.peerCardId!);
                                  }}
                                >
                                  {edge.peerCardName}
                                </Link>
                              ) : (
                                <span
                                  className="card-form-rel-target is-unresolved"
                                  title={targetTitle}
                                  data-card-form-rel-missing={
                                    edge.missingEndpoint
                                      ? (edge.missingReason ?? 'missing-node')
                                      : undefined
                                  }
                                >
                                  {edge.peerFallbackLabel}
                                </span>
                              )}
                              {edge.missingEndpoint && (
                                <span
                                  className="card-form-rel-gap"
                                  data-rel-endpoint-gap={edge.missingReason ?? 'missing-node'}
                                >
                                  {endpointGapLabel(edge.missingReason, t)}
                                </span>
                              )}
                              {edge.hasConflict && (
                                <span
                                  className="card-form-rel-conflict-badge"
                                  data-rel-edge-conflict="true"
                                >
                                  {t('settingPage.relationships.edgeConflictBadge')}
                                </span>
                              )}
                              {edge.locked && (
                                <span className="card-form-lock-badge" data-rel-edge-locked="true">
                                  {t('settingPage.head.cardLocked')}
                                </span>
                              )}
                              {cardRelations &&
                                (cardRelations.available || cardRelations.snapshot) && (
                                  <div className="card-form-rel-edge-actions">
                                    <Button
                                      size="small"
                                      appearance="subtle"
                                      disabled={!edgeEditCheck.allowed}
                                      data-card-rel-edit={edge.id}
                                      data-card-rel-edge-disabled-reason={
                                        edgeEditCheck.allowed ? undefined : edgeEditCheck.reason
                                      }
                                      onClick={() => {
                                        if (isEditingThisEdge) {
                                          setEditDraft(null);
                                        } else {
                                          setEditDraft(createEditDraftFromEdge(edge));
                                        }
                                      }}
                                    >
                                      {isEditingThisEdge
                                        ? t('settingPage.relationships.editor.cancelEdit')
                                        : t('settingPage.relationships.editor.editEdge')}
                                    </Button>
                                    <Button
                                      size="small"
                                      appearance="subtle"
                                      disabled={!edgeEditCheck.allowed}
                                      data-card-rel-remove={edge.id}
                                      onClick={() => {
                                        void cardRelations.removeRelation(edge.id);
                                      }}
                                    >
                                      {t('settingPage.relationships.editor.removeEdge')}
                                    </Button>
                                  </div>
                                )}
                            </div>

                            <div className="card-form-rel-badges">
                              <span
                                className="card-form-rel-type"
                                data-rel-type={edge.relationType}
                                data-rel-original-type={edge.originalRelationType}
                              >
                                {formatRelationTypeBadge(
                                  edge.relationType,
                                  edge.originalRelationType,
                                  t,
                                )}
                              </span>
                              <span
                                className="card-form-rel-badge card-form-rel-actuality"
                                data-rel-actuality={edge.actuality}
                              >
                                {t(`settingPage.relationships.actuality.${edge.actuality}`)}
                              </span>
                              <span
                                className="card-form-rel-badge card-form-rel-direction"
                                data-rel-direction={edge.direction}
                              >
                                {t(`settingPage.relationships.direction.${edge.direction}`)}
                              </span>
                              <span
                                className="card-form-rel-badge card-form-rel-assertion"
                                data-rel-assertion={edge.assertionKind}
                              >
                                {edge.assertionKind === 'subjective' && edge.perspectiveCardId
                                  ? t(
                                      'settingPage.relationships.assertionKind.subjectiveWithPerspective',
                                      {
                                        perspective:
                                          edge.perspectiveCardName ?? edge.perspectiveCardId,
                                      },
                                    )
                                  : t(
                                      `settingPage.relationships.assertionKind.${edge.assertionKind}`,
                                    )}
                              </span>
                            </div>

                            {edge.label && (
                              <span className="card-form-rel-label">{edge.label}</span>
                            )}

                            {isEditingThisEdge && editDraft && cardRelations && (
                              <form
                                className="card-form-rel-editor"
                                data-card-rel-edit-form={edge.id}
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  if (!edgeEditCheck.allowed) return;
                                  if (
                                    editDraft.assertionKind === 'subjective' &&
                                    !editDraft.perspectiveCardId
                                  ) {
                                    return;
                                  }
                                  void cardRelations.updateRelation(editDraft).then((ok) => {
                                    if (ok) {
                                      setEditDraft(null);
                                    }
                                  });
                                }}
                              >
                                <div className="card-form-rel-editor-grid">
                                  <label className="card-form-rel-editor-field">
                                    <span>
                                      {t('settingPage.relationships.editor.relationTypeLabel')}
                                    </span>
                                    <Select
                                      size="small"
                                      aria-label={t(
                                        'settingPage.relationships.editor.relationTypeLabel',
                                      )}
                                      data-card-rel-edit-type={edge.id}
                                      value={editDraft.relationType}
                                      disabled={!edgeEditCheck.allowed}
                                      onChange={(e) => {
                                        setEditDraft((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                relationType: e.target
                                                  .value as CardRelationEditDraft['relationType'],
                                              }
                                            : prev,
                                        );
                                      }}
                                    >
                                      {RELATION_TYPE_OPTIONS.map((rt) => (
                                        <option key={rt} value={rt}>
                                          {t(`settingPage.relationships.type.${rt}`)}
                                        </option>
                                      ))}
                                    </Select>
                                  </label>

                                  {editDraft.relationType === 'custom' && (
                                    <label className="card-form-rel-editor-field">
                                      <span>
                                        {t(
                                          'settingPage.relationships.editor.originalRelationTypeLabel',
                                        )}
                                      </span>
                                      <input
                                        type="text"
                                        className="card-form-rel-editor-input"
                                        aria-label={t(
                                          'settingPage.relationships.editor.originalRelationTypeLabel',
                                        )}
                                        data-card-rel-edit-original-type={edge.id}
                                        value={editDraft.originalRelationType}
                                        disabled={!edgeEditCheck.allowed}
                                        onChange={(e) => {
                                          setEditDraft((prev) =>
                                            prev
                                              ? { ...prev, originalRelationType: e.target.value }
                                              : prev,
                                          );
                                        }}
                                      />
                                    </label>
                                  )}

                                  <label className="card-form-rel-editor-field">
                                    <span>
                                      {t('settingPage.relationships.editor.actualityLabel')}
                                    </span>
                                    <Select
                                      size="small"
                                      aria-label={t(
                                        'settingPage.relationships.editor.actualityLabel',
                                      )}
                                      data-card-rel-edit-actuality={edge.id}
                                      value={editDraft.actuality}
                                      disabled={!edgeEditCheck.allowed}
                                      onChange={(e) => {
                                        setEditDraft((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                actuality: e.target
                                                  .value as CardRelationEditDraft['actuality'],
                                              }
                                            : prev,
                                        );
                                      }}
                                    >
                                      {ACTUALITY_OPTIONS.map((act) => (
                                        <option key={act} value={act}>
                                          {t(`settingPage.relationships.actuality.${act}`)}
                                        </option>
                                      ))}
                                    </Select>
                                  </label>

                                  <label className="card-form-rel-editor-field">
                                    <span>
                                      {t('settingPage.relationships.editor.directionLabel')}
                                    </span>
                                    <Select
                                      size="small"
                                      aria-label={t(
                                        'settingPage.relationships.editor.directionLabel',
                                      )}
                                      data-card-rel-edit-direction={edge.id}
                                      value={editDraft.direction}
                                      disabled={!edgeEditCheck.allowed}
                                      onChange={(e) => {
                                        setEditDraft((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                direction: e.target
                                                  .value as CardRelationEditDraft['direction'],
                                              }
                                            : prev,
                                        );
                                      }}
                                    >
                                      {DIRECTION_OPTIONS.map((dir) => (
                                        <option key={dir} value={dir}>
                                          {t(`settingPage.relationships.direction.${dir}`)}
                                        </option>
                                      ))}
                                    </Select>
                                  </label>

                                  <label className="card-form-rel-editor-field">
                                    <span>
                                      {t('settingPage.relationships.editor.assertionKindLabel')}
                                    </span>
                                    <Select
                                      size="small"
                                      aria-label={t(
                                        'settingPage.relationships.editor.assertionKindLabel',
                                      )}
                                      data-card-rel-edit-assertion={edge.id}
                                      value={editDraft.assertionKind}
                                      disabled={!edgeEditCheck.allowed}
                                      onChange={(e) => {
                                        const nextAssertion = e.target
                                          .value as CardRelationEditDraft['assertionKind'];
                                        setEditDraft((prev) =>
                                          prev
                                            ? {
                                                ...prev,
                                                assertionKind: nextAssertion,
                                                perspectiveCardId:
                                                  nextAssertion === 'subjective'
                                                    ? prev.perspectiveCardId ||
                                                      (card.type === 'character'
                                                        ? card.id
                                                        : (candidatePerspectiveCards[0]?.id ?? ''))
                                                    : '',
                                              }
                                            : prev,
                                        );
                                      }}
                                    >
                                      {ASSERTION_KIND_OPTIONS.map((ak) => (
                                        <option key={ak} value={ak}>
                                          {t(`settingPage.relationships.assertionKind.${ak}`)}
                                        </option>
                                      ))}
                                    </Select>
                                  </label>

                                  {editDraft.assertionKind === 'subjective' && (
                                    <label className="card-form-rel-editor-field">
                                      <span>
                                        {t('settingPage.relationships.editor.perspectiveCardLabel')}
                                      </span>
                                      <Select
                                        size="small"
                                        aria-label={t(
                                          'settingPage.relationships.editor.perspectiveCardLabel',
                                        )}
                                        data-card-rel-edit-perspective={edge.id}
                                        value={editDraft.perspectiveCardId}
                                        disabled={!edgeEditCheck.allowed}
                                        onChange={(e) => {
                                          setEditDraft((prev) =>
                                            prev
                                              ? { ...prev, perspectiveCardId: e.target.value }
                                              : prev,
                                          );
                                        }}
                                      >
                                        <option value="">
                                          {t(
                                            'settingPage.relationships.editor.selectPerspectivePlaceholder',
                                          )}
                                        </option>
                                        {candidatePerspectiveCards.map((pc) => (
                                          <option key={pc.id} value={pc.id}>
                                            {pc.name}
                                          </option>
                                        ))}
                                      </Select>
                                    </label>
                                  )}

                                  <label className="card-form-rel-editor-field card-form-rel-editor-field--full">
                                    <span>{t('settingPage.relationships.editor.labelField')}</span>
                                    <input
                                      type="text"
                                      className="card-form-rel-editor-input"
                                      aria-label={t('settingPage.relationships.editor.labelField')}
                                      data-card-rel-edit-label={edge.id}
                                      value={editDraft.label}
                                      disabled={!edgeEditCheck.allowed}
                                      onChange={(e) => {
                                        setEditDraft((prev) =>
                                          prev ? { ...prev, label: e.target.value } : prev,
                                        );
                                      }}
                                    />
                                  </label>
                                </div>

                                <div className="card-form-rel-editor-actions">
                                  <Button
                                    type="submit"
                                    size="small"
                                    disabled={
                                      !edgeEditCheck.allowed ||
                                      (editDraft.assertionKind === 'subjective' &&
                                        !editDraft.perspectiveCardId)
                                    }
                                    data-card-rel-edit-save={edge.id}
                                  >
                                    {t('settingPage.relationships.editor.saveEdit')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="small"
                                    appearance="subtle"
                                    data-card-rel-edit-cancel={edge.id}
                                    onClick={() => {
                                      setEditDraft(null);
                                    }}
                                  >
                                    {t('settingPage.relationships.editor.cancelEdit')}
                                  </Button>
                                </div>
                              </form>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    card.type === 'character' && (
                      <p className="card-form-rel-empty">
                        {t('settingPage.relationships.emptyCharacterHint')}
                      </p>
                    )
                  )}

                  {effectiveRelationshipView.conflicts.length > 0 && (
                    <div className="card-form-rel-conflicts" data-card-form-rel-conflicts>
                      <span className="card-form-rel-conflicts-title">
                        {t('settingPage.relationships.conflictsTitle')}
                        <span className="card-form-rel-count">
                          {effectiveRelationshipView.conflicts.length}
                        </span>
                      </span>
                      <ul className="card-form-rel-conflict-list">
                        {effectiveRelationshipView.conflicts.map((conflict) => (
                          <li
                            key={conflict.id}
                            className="card-form-rel-conflict-item"
                            data-rel-conflict-reason={conflict.reason}
                          >
                            <span className="card-form-rel-conflict-reason">
                              {conflictReasonLabel(conflict.reason, t)}
                            </span>
                            <code className="card-form-rel-conflict-path">{conflict.path}</code>
                            <span className="card-form-rel-conflict-detail">
                              {[
                                conflict.targetId ? `→ ${conflict.targetId}` : null,
                                conflict.relationType ?? null,
                                conflict.label ?? null,
                              ]
                                .filter(Boolean)
                                .join(' · ') || formatLegacyFieldValue(conflict.rawValue)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <p className="card-form-rel-hint">
                    {t('settingPage.relationships.readonlyHint')}
                  </p>
                  {card.type === 'character' && <CharacterGraphCardEntry assetCardId={card.id} />}
                </section>
              )}

              {/* ── S5 continuation：高级状态与视角调试台账（Wave 3C 默认折叠收纳，常规阅览优先顶部「按章变化轨迹」）── */}
              {(() => {
                const ledgerOpen = isGroupOpen('temporal');
                const ledgerBodyId = `${collapseBaseId}-temporal`;
                return (
                  <section
                    ref={registerSection('temporal')}
                    className="card-form-sect card-form-sect-ledger"
                    data-card-form-advanced-ledger
                  >
                    <button
                      type="button"
                      className={`card-form-sect-header card-form-ledger-toggle${ledgerOpen ? ' is-open' : ''}`}
                      aria-expanded={ledgerOpen}
                      aria-controls={ledgerBodyId}
                      data-card-ledger-toggle
                      onClick={() => {
                        setCollapsedOverride((prev) => ({ ...prev, temporal: !ledgerOpen }));
                      }}
                    >
                      <FluentIcon name="chevronRight" className="card-form-sect-chevron" />
                      <span className="card-form-sect-title">
                        {t('settingLocksTimeline.ledger.toggleTitle')}
                      </span>
                      <span className="card-form-ledger-hint">
                        {t('settingLocksTimeline.ledger.toggleHint')}
                      </span>
                    </button>
                    <CollapseMotion visible={ledgerOpen} unmountOnExit={false}>
                      <div id={ledgerBodyId} className="card-form-collapse-motion">
                        <div
                          className="card-form-ledger-body"
                          data-collapsed={ledgerOpen ? 'false' : 'true'}
                        >
                          <CardTemporalEvidenceSection
                            card={card}
                            establishedSubjectId={establishedSubjectId}
                            focusNodeIds={
                              effectiveRelationshipView.nodeMappingStatus === 'mapped'
                                ? effectiveRelationshipView.nodeIds
                                : undefined
                            }
                            nodeMappingStatus={effectiveRelationshipView.nodeMappingStatus}
                            projectId={projectId}
                            projectPath={projectPath}
                            t={t}
                          />
                        </div>
                      </div>
                    </CollapseMotion>
                  </section>
                );
              })()}

              {/* ── object 数组占位（SKIP_OBJECT_ARRAYS——只读不改值）── */}
              {placeholders.length > 0 && (
                <section className="card-form-sect card-form-sect-skipnote">
                  <span className="card-form-sect-header">{unsupportedFieldNote(t)}</span>
                  <ul className="card-form-skipnote-list">
                    {placeholders.map((p) => (
                      <li key={p.path}>
                        <span className="card-form-field-label">{p.label}</span>
                        {unsupportedFieldNote(t)}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* ── S2 legacyFields 迁移保留原始数据（只读展示，保存时原样保留）── */}
              {legacyFields.length > 0 && (
                <section
                  ref={registerSection('legacyFields')}
                  className="card-form-sect card-form-sect-legacy"
                  data-card-form-legacy-fields
                >
                  <span className="card-form-sect-header">
                    {legacyFieldsGroupLabel(t)}
                    <span className="card-form-rel-count">{legacyFields.length}</span>
                  </span>
                  <p className="card-form-legacy-hint">{t('settingPage.legacyFields.hint')}</p>
                  <ul className="card-form-legacy-list">
                    {legacyFields.map((entry, idx) => (
                      <li
                        key={`${entry.path}-${idx}`}
                        className="card-form-legacy-item"
                        data-legacy-field-path={entry.path}
                      >
                        <code className="card-form-legacy-path">{entry.path}</code>
                        <code className="card-form-legacy-value">
                          {formatLegacyFieldValue(entry.value)}
                        </code>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* ── details 自由键值表（schema 已托管键由上方 CustomSchemaFieldsSection 渲染，此处保留自由扩展） ── */}
              {!isCTierMinimal && (
                <section
                  ref={registerSection('details')}
                  className="card-form-sect card-form-sect-details"
                >
                  <span className="card-form-sect-header">{detailsGroupLabel(t)}</span>
                  <FormKvTable
                    details={freeFormDetails}
                    readOnly={readOnly}
                    t={t}
                    onCommit={handleCommitFreeFormDetails}
                  />
                </section>
              )}
            </>
          )}
        </ContentTransition>
      </div>
    </div>
  );
});
