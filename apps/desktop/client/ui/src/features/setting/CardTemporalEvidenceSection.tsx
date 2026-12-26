/**
 * 八类设定卡通用 H/T/POV 实际状态与正文证据区 + 作者旧版记录序浏览（S5 D2.1 / AC10）。
 *
 * 严格遵循叙事域、角色关系图与卡片时态状态契约：
 * - 八类设定卡统一通过已登记的 H/T/POV 选项（`desktop.readCharacterGraphSelectionOptions` ->
 *   `desktop.selectCharacterGraphContext`）获取真实原生 `GraphContext`，直接调用冻结接口
 *   `desktop.readCardTemporalState({ requestId, context, cardId: card.id, budget: CARD_TEMPORAL_STATE_LIMITS })`。
 * - 通用卡片时态状态（`readCardTemporalState`）无需关系图节点映射；无关系节点的设定卡照常查询。
 *   关系图节点映射规则（`readCharacterGraphCharacters` + `resolveProvenCharacterNodeIds`）仅用于
 *   保留的角色关系图局部边查询（`queryCharacterGraph`）。
 * - 绝不把旧版记录序（`legacy-record-order`）当作实际故事时间 T 自动选用，也绝不把未知 T 静默选为「最新」；
 *   按 `horizonId` 刷新选项，原样保留原生返回的 `ordinalDomainRef`（含 `revision`）与字符串 `point`。
 * - 真实展示后端返回的 `fields`（含直接按原序展示的 `field.history`，绝不在前端二次排序或 reduce）、
 *   顶层 `history`（已核验断言记录集合，跨时间域无全局时间全序保证；完整保留 `replace` / `remove` / 反证，
 *   绝不过滤删除或替换）、`evidenceOnly`、`evidence`、`gaps`、`truncated` 与 `status`（`available` /
 *   `partial` / `unavailable`）；实际时间坐标严格使用 `assertion.time.value.tick`（原始字符串）与
 *   `domainId@r{revision}`，绝不使用 `patch.storyTime` 或做数值转换；存在 `gaps` 或 `truncated` 或
 *   `partial` 时明确警示非完整事实定论。
 * - 正文证据通过 `desktop.openCharacterGraphEvidence({ requestId, context, evidence })` 打开，仅当存在真实
 *   `navigationRef` 时可触发跳转；角色主观视角（Character POV）当前无整章跳转，真实展示不可用，绝不伪造句柄/偏移/路由。
 * - 绝不从 `authorProfile` 或作者 `relationship_graph` 伪造时态事实、标签或主体身份。
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  CARD_TEMPORAL_STATE_LIMITS,
  reduceSubject,
  type AssetCard,
  type CardTemporalScope,
  type CardTemporalStateRequest,
  type CardTemporalStateResult,
  type CharacterGraphCharacterChoices,
  type GraphContext,
  type GraphEvidence,
  type GraphReadSelectionOptions,
  type GraphReadSelectionRequest,
  type NarrativeAssertion,
  type NarrativeFieldState,
  type QualifiedGraphResult,
  type WorldAnchorRow,
  type WorldIssue,
  type WorldPatch,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';
import { Button, FluentIcon, Select } from '../../shared/components/fluent';
import { CollapseMotion } from '../../shared/components/motion';
import { fetchWorldOverview, fetchWorldSubjectDetail } from '../../shared/api/worldState';
import { useAppStore } from '../../shared/store/appStore';
import { useWorldStateStore } from '../../shared/store/worldStateStore';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { randomUUID } from '../../shared/util/id';
import { openWriting } from '../editor/openWriting';
import { characterGraphNavigationRoute } from '../characterGraph/characterGraphNavigation';
import { buildSnapshotEntries, type WorldSnapshotEntry } from '../world-state/worldPatchValue';
import { makeSceneJumpResolver } from '../world-state/worldSceneJump';
import { getDesktopBridge } from '../../shared/api/callDesktop';

export { CARD_TEMPORAL_STATE_LIMITS };

/** 稳定的空节点 ID 数组引用，防止默认参数在每次渲染时分配新数组导致无限重查循环。 */
export const EMPTY_FOCUS_NODE_IDS: readonly string[] = Object.freeze([]);

export type CardTemporalStatus =
  'subject-unset' | 'bridge-unavailable' | 'loading' | 'error' | 'empty' | 'ready';

export interface DerivedCardTemporalState {
  status: 'subject-unset' | 'unavailable' | 'empty' | 'ready';
  snapshotEntries: WorldSnapshotEntry[];
  patches: WorldPatch[];
  issues: WorldIssue[];
  anchors: readonly WorldAnchorRow[];
}

export type ProvenCharacterNodeResolution =
  | { status: 'mapped'; nodeIds: readonly [string] }
  | { status: 'unmapped'; reason: 'character-node-unmapped' }
  | { status: 'ambiguous'; reason: 'character-node-ambiguous' };

/**
 * 纯函数：解析角色卡在关系图中的真实已验证 `nodeId`（仅用于角色关系图边查询 `queryCharacterGraph`，
 * 通用 `readCardTemporalState` 不依赖任何图节点映射）。
 */
export function resolveProvenCharacterNodeIds(input: {
  cardId: string;
  choices?: CharacterGraphCharacterChoices | null;
  parentNodeMappingStatus?: 'mapped' | 'unmapped' | 'ambiguous';
  parentFocusNodeIds?: readonly string[];
}): ProvenCharacterNodeResolution {
  const {
    cardId,
    choices,
    parentNodeMappingStatus,
    parentFocusNodeIds = EMPTY_FOCUS_NODE_IDS,
  } = input;

  if (parentNodeMappingStatus === 'ambiguous') {
    return { status: 'ambiguous', reason: 'character-node-ambiguous' };
  }

  if (choices) {
    const matched = choices.characters
      .filter(
        (entry) =>
          entry.card.id === cardId &&
          typeof entry.nodeId === 'string' &&
          entry.nodeId.trim().length > 0,
      )
      .map((entry) => entry.nodeId.trim());
    const unique = Array.from(new Set(matched));
    if (unique.length === 0) {
      return { status: 'unmapped', reason: 'character-node-unmapped' };
    }
    if (unique.length > 1) {
      return { status: 'ambiguous', reason: 'character-node-ambiguous' };
    }
    return { status: 'mapped', nodeIds: [unique[0]] };
  }

  if (parentNodeMappingStatus === 'unmapped') {
    return { status: 'unmapped', reason: 'character-node-unmapped' };
  }

  const validParentIds = Array.from(
    new Set(
      parentFocusNodeIds
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim()),
    ),
  );
  if (validParentIds.length === 0) {
    return { status: 'unmapped', reason: 'character-node-unmapped' };
  }
  if (validParentIds.length > 1) {
    return { status: 'ambiguous', reason: 'character-node-ambiguous' };
  }
  return { status: 'mapped', nodeIds: [validParentIds[0]] };
}

/**
 * 纯函数：仅当原生返回的 `times` 中恰好存在唯一一个 `actual-ordinal` 项时才返回其 ID；
 * 绝不选用 `legacy-record-order` 作为实际时间 T，也绝不在存在多个时间项或空项时静默挑选「最新」。
 */
export function selectDefaultActualTimeId(times: GraphReadSelectionOptions['times']): string {
  const actualTimes = times.filter((tm) => tm.kind === 'actual-ordinal');
  return actualTimes.length === 1 ? actualTimes[0].id : '';
}

/**
 * 纯函数：从 `establishedSubjectId` 与 `WorldSubjectDetail` 派生指定旧版记录序上限
 * （`recordOrderCeiling`，兼容旧入参名 `asOfT`）下的主体记录序累加预览与事件列表。
 * 注意：`WorldPatch.storyTime` / `WorldAnchorRow.t` 是旧版记录序而非实际故事时间域（`ReadOrdinalDomainRef`）；
 * 绝不读取 `card.authorProfile` 或作者 `relationship_graph`。
 */
export function deriveCardTemporalState(input: {
  establishedSubjectId: string | null;
  detail: WorldSubjectDetail | null;
  anchors: readonly WorldAnchorRow[];
  recordOrderCeiling?: number | null;
  asOfT?: number | null;
}): DerivedCardTemporalState {
  const { establishedSubjectId, detail, anchors } = input;
  const ceiling =
    input.recordOrderCeiling !== undefined ? input.recordOrderCeiling : (input.asOfT ?? null);
  if (!establishedSubjectId) {
    return {
      status: 'subject-unset',
      snapshotEntries: [],
      patches: [],
      issues: [],
      anchors: [],
    };
  }
  if (!detail) {
    return {
      status: 'unavailable',
      snapshotEntries: [],
      patches: [],
      issues: [],
      anchors,
    };
  }
  const reduced = reduceSubject(detail.patches, establishedSubjectId, ceiling ?? undefined);
  const snapshotEntries = buildSnapshotEntries(detail.patches, ceiling, reduced.state);
  const visiblePatches = detail.patches
    .filter((p) => (ceiling === null ? true : p.storyTime <= ceiling))
    .slice()
    .sort((a, b) => b.storyTime - a.storyTime);

  return {
    status: visiblePatches.length === 0 && snapshotEntries.length === 0 ? 'empty' : 'ready',
    snapshotEntries,
    patches: visiblePatches,
    issues: reduced.issues,
    anchors,
  };
}

/**
 * 纯函数：构造 H/T/POV 上下文选择请求（仅使用 `readCharacterGraphSelectionOptions` 返回的已登记项）。
 */
export function buildCharacterTemporalSelection(input: {
  projectId: string;
  requestId?: string;
  mode: 'history' | 'belief';
  sourceRevision: string;
  optionsRevision: string;
  horizonId: string;
  timeId: string;
  viewpointId: string;
}): GraphReadSelectionRequest {
  return {
    projectId: input.projectId,
    requestId: input.requestId ?? randomUUID(),
    mode: input.mode,
    sourceRevision: input.sourceRevision,
    optionsRevision: input.optionsRevision,
    horizonId: input.horizonId,
    timeId: input.timeId,
    viewpointId: input.viewpointId,
  };
}

/**
 * 纯函数：构造通用八类卡时态状态读取请求（直接使用 `selectCharacterGraphContext` 返回的原生 `GraphContext`
 * 与冻结常量 `CARD_TEMPORAL_STATE_LIMITS`，绝不伪造或强转 `GraphContext`）。
 */
export function buildCardTemporalStateRequest(input: {
  requestId?: string;
  context: GraphContext;
  cardId: string;
  budget?: { maxWork: number; maxAssertions: number; maxTokens: number };
}): CardTemporalStateRequest {
  return {
    requestId: input.requestId ?? randomUUID(),
    context: input.context,
    cardId: input.cardId,
    budget: input.budget
      ? {
          maxWork: input.budget.maxWork,
          maxAssertions: input.budget.maxAssertions,
          maxTokens: input.budget.maxTokens,
        }
      : { ...CARD_TEMPORAL_STATE_LIMITS },
  };
}

/**
 * 纯函数：格式化 NarrativeAssertion 的精确实际故事时间坐标。
 * 严格使用 `assertion.time.domain.domainId`、`assertion.time.domain.revision` 与
 * 原始字符串 `assertion.time.value.tick`，绝不读取 `assertion.patch.storyTime`，
 * 绝不做 Number 转换，也绝不虚构 `assertion.time.point`；缺失或非精确序值返回 null。
 */
export function formatAssertionActualTime(assertion: NarrativeAssertion): {
  label: string;
  domainId: string;
  revision: string;
  tick: string;
} | null {
  const tm = assertion.time;
  if (!tm || tm.value.kind !== 'exact') {
    return null;
  }
  return {
    label: `${tm.domain.domainId}@r${tm.domain.revision}:${tm.value.tick}`,
    domainId: tm.domain.domainId,
    revision: String(tm.domain.revision),
    tick: tm.value.tick,
  };
}

const KNOWN_FIELD_PATH_KEYS: Readonly<Record<string, string>> = {
  '/status/location': 'settingPage.temporal.fieldPath.statusLocation',
  '/status/health': 'settingPage.temporal.fieldPath.statusHealth',
  '/status/mood': 'settingPage.temporal.fieldPath.statusMood',
  '/status/identity': 'settingPage.temporal.fieldPath.statusIdentity',
  '/penalty/cost': 'settingPage.temporal.fieldPath.penaltyCost',
  '/rumor/origin': 'settingPage.temporal.fieldPath.rumorOrigin',
  '/secrets/truth': 'settingPage.temporal.fieldPath.secretsTruth',
  '/secrets/surface': 'settingPage.temporal.fieldPath.secretsSurface',
};

function decodeJsonPointerSegment(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * 将 JSON Pointer 字段路径映射为面向小说作者的可读面包屑名称。
 */
export function humanizeTemporalFieldPath(
  path: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const knownKey = KNOWN_FIELD_PATH_KEYS[path];
  if (knownKey) {
    return t(knownKey);
  }
  if (path.startsWith('/relations/')) {
    const target = path
      .slice('/relations/'.length)
      .split('/')
      .filter(Boolean)
      .map(decodeJsonPointerSegment)
      .join(' · ');
    if (target) {
      return t('settingPage.temporal.fieldPath.relationsPrefix', { target });
    }
  }
  const segments = path.split('/').filter(Boolean).map(decodeJsonPointerSegment);
  return segments.length > 0 ? segments.join(' · ') : path;
}

function formatSnapshotScalar(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function resolveFieldEffectiveScalar(state: unknown, path: string): string {
  if (state !== null && typeof state === 'object' && path.startsWith('/')) {
    const segments = path.split('/').slice(1).map(decodeJsonPointerSegment);
    let cursor: unknown = state;
    for (const seg of segments) {
      if (
        cursor !== null &&
        typeof cursor === 'object' &&
        seg in (cursor as Record<string, unknown>)
      ) {
        cursor = (cursor as Record<string, unknown>)[seg];
      } else {
        cursor = undefined;
        break;
      }
    }
    if (cursor !== undefined) return formatSnapshotScalar(cursor);
  }
  return formatSnapshotScalar(state);
}

type DomainPillTone = 'fact' | 'belief' | 'claim';
const BELIEF_DOMAINS = new Set(['belief', 'cognitive', 'character_belief', 'character-belief']);
const CLAIM_DOMAINS = new Set(['public-claim', 'social', 'rumor', 'unspoken_subtext']);

function resolveDomainBadge(input: {
  domain: string;
  path: string;
  pov?: CardTemporalScope['pov'];
  perspectiveSubjectId?: string;
  characterNameByRef: ReadonlyMap<string, string>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}): { tone: DomainPillTone; label: string } {
  const { domain, path, pov, perspectiveSubjectId, characterNameByRef, t } = input;
  if (perspectiveSubjectId || pov?.kind === 'character' || BELIEF_DOMAINS.has(domain)) {
    const name =
      (perspectiveSubjectId && characterNameByRef.get(perspectiveSubjectId)) ||
      (pov?.kind === 'character' &&
        ((pov.cardId && characterNameByRef.get(pov.cardId)) ||
          characterNameByRef.get(pov.subjectId)));
    const label = name
      ? t('settingPage.temporal.domainBelief', { name })
      : t('settingPage.temporal.domainBeliefGeneric');
    return { tone: 'belief', label };
  }
  if (CLAIM_DOMAINS.has(domain) || path.startsWith('/rumor/')) {
    return { tone: 'claim', label: t('settingPage.temporal.domainPublicClaim') };
  }
  return { tone: 'fact', label: t('settingPage.temporal.domainFact') };
}

const OP_LABEL_KEYS: Record<string, string> = {
  replace: 'settingPage.temporal.opSet',
  increment: 'settingPage.temporal.opIncrement',
  append: 'settingPage.temporal.opAppend',
  remove: 'settingPage.temporal.opRemove',
};
const formatFriendlyOp = (op: NarrativeAssertion['patch']['op'], t: (k: string) => string) =>
  t(OP_LABEL_KEYS[op] ?? `settingPage.temporal.actualState.op.${String(op)}`);

export function formatScopeSummary(
  scope: CardTemporalScope,
  t: (key: string, vars?: Record<string, string | number>) => string,
  characterNameByRef: ReadonlyMap<string, string>,
): string {
  const { h, t: tm, pov } = scope;
  const hPart =
    h.kind === 'chapter-bounded'
      ? t('settingPage.temporal.scopeChapter', { ordinal: h.targetOrdinal })
      : t(
          `settingPage.temporal.${h.kind === 'whole-book-author-plan' ? 'scopeAuthorPlan' : 'scopeUnavailable'}`,
        );
  const tPart =
    tm.kind === 'actual-ordinal-bound'
      ? t('settingPage.temporal.scopeTimePoint', { point: tm.point })
      : tm.kind === 'ordinal-bound'
        ? t('settingPage.temporal.scopeLegacyOrder', { ceiling: tm.ceiling })
        : t('settingPage.temporal.scopeTimeUnknown');
  let povPart = t('settingPage.temporal.povReader');
  if (pov.kind === 'author') povPart = t('settingPage.temporal.povAuthor');
  else if (pov.kind === 'unavailable') povPart = t('settingPage.temporal.scopePovUnavailable');
  else if (pov.kind === 'character') {
    const ref =
      (pov.cardId && characterNameByRef.get(pov.cardId)) || characterNameByRef.get(pov.subjectId);
    povPart = t('settingPage.temporal.scopePovCharacter', {
      name: ref ?? pov.cardId ?? pov.subjectId,
    });
  }
  return `${hPart} · ${tPart} · ${povPart}`;
}

export interface CardTemporalEvidenceSectionProps {
  card: AssetCard;
  establishedSubjectId: string | null;
  focusNodeIds?: readonly string[];
  nodeMappingStatus?: 'mapped' | 'unmapped' | 'ambiguous';
  projectId?: string;
  projectPath?: string;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function CardTemporalEvidenceSection({
  card,
  establishedSubjectId,
  focusNodeIds = EMPTY_FOCUS_NODE_IDS,
  nodeMappingStatus,
  projectId,
  projectPath,
  t,
}: CardTemporalEvidenceSectionProps) {
  const rawAssetCards = useAppStore((s) => s.creativeFields.asset_cards);
  const sceneGraph = useAppStore((s) => s.creativeFields.scene_graph);
  const episodeOutlines = useAppStore((s) => s.creativeFields.episode_outlines);
  const novelChapters = useAppStore((s) => s.novelChapters as NovelChapterMeta[]);
  const goWorldSubject = useWorldStateStore((s) => s.goWorldSubject);
  const setActivePage = useAppStore((s) => s.setActivePage);

  const characterNameByRef = useMemo(() => {
    const map = new Map<string, string>();
    if (!Array.isArray(rawAssetCards)) return map;
    for (const item of rawAssetCards) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      if (!name) continue;
      if (typeof rec.id === 'string' && rec.id.trim()) {
        map.set(rec.id.trim(), name);
      }
      const identity = rec.identity;
      if (identity && typeof identity === 'object') {
        const subjectId = (identity as Record<string, unknown>).subjectId;
        if (typeof subjectId === 'string' && subjectId.trim()) {
          map.set(subjectId.trim(), name);
        }
      }
    }
    return map;
  }, [rawAssetCards]);

  // 稳定化 focusNodeIds 语义依赖：即使父组件每次渲染传入新数组实例（或未传），只要内容未变就不重触发查询
  const focusNodeIdsKey = focusNodeIds.join('\u0000');
  const stableFocusNodeIds = useMemo<readonly string[]>(
    () => (focusNodeIds.length === 0 ? EMPTY_FOCUS_NODE_IDS : [...focusNodeIds]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [focusNodeIdsKey],
  );

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [anchors, setAnchors] = useState<readonly WorldAnchorRow[]>([]);
  const [detail, setDetail] = useState<WorldSubjectDetail | null>(null);
  // 旧版记录序上限筛选（null = 全部记录，非实际故事时间 T 的「最新」）
  const [recordOrderCeiling, setRecordOrderCeiling] = useState<number | null>(null);

  // 八类卡通用 H/T/POV 实际状态（readCardTemporalState）与角色关系图证据状态
  const [charOptions, setCharOptions] = useState<GraphReadSelectionOptions | null>(null);
  const [charOptionsError, setCharOptionsError] = useState<string | null>(null);
  const [charMode, setCharMode] = useState<'history' | 'belief'>('history');
  const [charHorizonId, setCharHorizonId] = useState<string>('');
  const [charTimeId, setCharTimeId] = useState<string>('');
  const [charViewpointId, setCharViewpointId] = useState<string>('');
  const [cardTemporalState, setCardTemporalState] = useState<CardTemporalStateResult | null>(null);
  const [charQueryResult, setCharQueryResult] = useState<QualifiedGraphResult | null>(null);
  const [charQueryEmptyReason, setCharQueryEmptyReason] = useState<string | null>(null);
  const [charRelGraphEmptyReason, setCharRelGraphEmptyReason] = useState<string | null>(null);
  const [charQueryLoading, setCharQueryLoading] = useState(false);
  const [charNavFeedback, setCharNavFeedback] = useState<'unavailable' | 'stale' | null>(null);

  // 次级工程台账静默折叠（保持子树 DOM 100% 挂载）
  const drawerBaseId = useId();
  const [rawRecordsOpen, setRawRecordsOpen] = useState(false);
  const [legacyRecordsOpen, setLegacyRecordsOpen] = useState(false);

  const reqSeqRef = useRef(0);
  const charSeqRef = useRef(0);
  const activeCharRequestIdRef = useRef<string | null>(null);

  const readDesktop = useCallback(
    () => (typeof window !== 'undefined' ? getDesktopBridge() : undefined),
    [],
  );

  const cancelInFlightCharRead = useCallback(
    (targetProjectId: string | undefined) => {
      const pendingReqId = activeCharRequestIdRef.current;
      activeCharRequestIdRef.current = null;
      if (!pendingReqId || !targetProjectId || typeof window === 'undefined') return;
      const cancelFn = readDesktop()?.characterGraph?.cancelCharacterGraphRead;
      if (typeof cancelFn === 'function') {
        void cancelFn({ projectId: targetProjectId, requestId: pendingReqId }).catch(() => {});
      }
    },
    [readDesktop],
  );

  const desktopRef = readDesktop();

  const hasWorldBridge =
    typeof desktopRef?.world?.worldOverview === 'function' &&
    typeof desktopRef?.world?.worldSubjectDetail === 'function';

  // 八类卡通用 H/T/POV 选择与时态状态桥接（不限角色卡，无需关系图节点映射）
  const hasSelectionBridge =
    typeof desktopRef?.characterGraph?.readCharacterGraphSelectionOptions === 'function' &&
    typeof desktopRef?.characterGraph?.selectCharacterGraphContext === 'function';

  const hasCardTemporalBridge =
    hasSelectionBridge && typeof desktopRef?.characterGraph?.readCardTemporalState === 'function';

  const hasCharRelationGraphBridge =
    card.type === 'character' &&
    hasSelectionBridge &&
    typeof desktopRef?.characterGraph?.queryCharacterGraph === 'function';

  const hasAnyHtpovBridge = hasCardTemporalBridge || hasCharRelationGraphBridge;

  const loadWorldTemporal = useCallback(async () => {
    if (!establishedSubjectId || !projectId || !hasWorldBridge) {
      setDetail(null);
      setAnchors([]);
      setError(null);
      setLoading(false);
      return;
    }
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const [overviewRes, detailRes] = await Promise.all([
        fetchWorldOverview(projectId),
        fetchWorldSubjectDetail(projectId, establishedSubjectId),
      ]);
      if (seq !== reqSeqRef.current) return;
      setAnchors(overviewRes.anchors ?? []);
      setDetail(detailRes);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
      setDetail(null);
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [establishedSubjectId, projectId, hasWorldBridge]);

  useEffect(() => {
    setRecordOrderCeiling(null);
    void loadWorldTemporal();
  }, [loadWorldTemporal]);

  // 为全部八类设定卡加载已登记 H/T/POV 选项（无需预先存在关系节点或本地 subjectId）
  useEffect(() => {
    cancelInFlightCharRead(projectId);
    setCharOptions(null);
    setCharOptionsError(null);
    setCardTemporalState(null);
    setCharQueryResult(null);
    setCharQueryEmptyReason(null);
    setCharRelGraphEmptyReason(null);
    setCharNavFeedback(null);
    if (!projectId || !hasAnyHtpovBridge) return;
    const desktop = readDesktop();
    if (!desktop?.characterGraph?.readCharacterGraphSelectionOptions) return;
    const seq = ++charSeqRef.current;
    const reqId = randomUUID();
    activeCharRequestIdRef.current = reqId;
    void desktop.characterGraph
      .readCharacterGraphSelectionOptions({
        projectId,
        requestId: reqId,
        mode: charMode,
      })
      .then((res) => {
        if (seq !== charSeqRef.current) return;
        activeCharRequestIdRef.current = null;
        if (res.projectId !== projectId || res.mode !== charMode) {
          setCharOptionsError('character-graph:selection-response-mismatch');
          return;
        }
        setCharOptions(res);
        const defaultH =
          res.selectedHorizonId ??
          (res.times.length > 0 && res.horizons.length === 1 ? res.horizons[0].id : '');
        // 严格只对唯一已登记的 actual-ordinal 自动选中；绝不把 legacy-record-order 自动选作 T，也不静默选最新
        const defaultActualT = selectDefaultActualTimeId(res.times);
        const defaultT =
          defaultActualT ||
          (!hasCardTemporalBridge && res.times.length === 1 ? res.times[0].id : '');
        const matchingCharPov =
          card.type === 'character'
            ? res.viewpoints.find((vp) => vp.kind === 'character' && vp.cardId === card.id)
            : undefined;
        const defaultVp =
          matchingCharPov?.id ?? (res.viewpoints.length === 1 ? res.viewpoints[0].id : '');
        setCharHorizonId(defaultH);
        setCharTimeId(defaultT);
        setCharViewpointId(defaultVp);
      })
      .catch((err) => {
        if (seq !== charSeqRef.current) return;
        activeCharRequestIdRef.current = null;
        setCharOptionsError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelInFlightCharRead(projectId);
    };
  }, [
    card.id,
    card.type,
    projectId,
    hasAnyHtpovBridge,
    hasCardTemporalBridge,
    charMode,
    cancelInFlightCharRead,
  ]);

  const handleHorizonChange = useCallback(
    (nextHorizonId: string) => {
      setCharHorizonId(nextHorizonId);
      setCardTemporalState(null);
      setCharQueryResult(null);
      setCharQueryEmptyReason(null);
      setCharRelGraphEmptyReason(null);
      if (!nextHorizonId) {
        setCharTimeId('');
        return;
      }
      if (!projectId || !hasAnyHtpovBridge) return;
      const desktop = readDesktop();
      if (!desktop?.characterGraph?.readCharacterGraphSelectionOptions) return;
      const needsScopedOptions =
        charOptions !== null &&
        ((charOptions.selectedHorizonId !== undefined &&
          charOptions.selectedHorizonId !== nextHorizonId) ||
          charOptions.times.length === 0);
      if (!needsScopedOptions) return;

      cancelInFlightCharRead(projectId);
      const seq = ++charSeqRef.current;
      const reqId = randomUUID();
      activeCharRequestIdRef.current = reqId;
      setCharTimeId('');
      void desktop.characterGraph
        .readCharacterGraphSelectionOptions({
          projectId,
          requestId: reqId,
          mode: charMode,
          horizonId: nextHorizonId,
        })
        .then((res) => {
          if (seq !== charSeqRef.current) return;
          activeCharRequestIdRef.current = null;
          if (res.projectId !== projectId || res.mode !== charMode) {
            setCharOptionsError('character-graph:selection-response-mismatch');
            return;
          }
          setCharOptions(res);
          setCharHorizonId(res.selectedHorizonId ?? nextHorizonId);
          const defaultActualT = selectDefaultActualTimeId(res.times);
          setCharTimeId(
            defaultActualT ||
              (!hasCardTemporalBridge && res.times.length === 1 ? res.times[0].id : ''),
          );
        })
        .catch((err) => {
          if (seq !== charSeqRef.current) return;
          activeCharRequestIdRef.current = null;
          setCharOptionsError(err instanceof Error ? err.message : String(err));
        });
    },
    [
      projectId,
      hasAnyHtpovBridge,
      hasCardTemporalBridge,
      charOptions,
      charMode,
      cancelInFlightCharRead,
    ],
  );

  const runTemporalSelectionQuery = useCallback(
    async (
      opts: GraphReadSelectionOptions,
      horizonId: string,
      timeId: string,
      viewpointId: string,
    ) => {
      if (!projectId || !hasAnyHtpovBridge) return;
      const desktop = readDesktop();
      if (!desktop?.characterGraph?.selectCharacterGraphContext) return;
      if (!horizonId || !timeId || !viewpointId) {
        setCardTemporalState(null);
        setCharQueryResult(null);
        return;
      }
      cancelInFlightCharRead(projectId);
      const seq = ++charSeqRef.current;
      setCharQueryLoading(true);
      setCharNavFeedback(null);
      setCharQueryEmptyReason(null);
      setCharRelGraphEmptyReason(null);
      try {
        const selectReqId = randomUUID();
        activeCharRequestIdRef.current = selectReqId;
        const selectionReq = buildCharacterTemporalSelection({
          projectId,
          requestId: selectReqId,
          mode: opts.mode,
          sourceRevision: opts.sourceRevision,
          optionsRevision: opts.optionsRevision,
          horizonId,
          timeId,
          viewpointId,
        });
        const ctxRes = await desktop.characterGraph.selectCharacterGraphContext(selectionReq);
        if (seq !== charSeqRef.current) return;
        activeCharRequestIdRef.current = null;
        if (ctxRes.projectId !== projectId) {
          setCardTemporalState(null);
          setCharQueryResult(null);
          setCharQueryEmptyReason('character-graph:selection-response-mismatch');
          return;
        }
        if (ctxRes.status !== 'available') {
          setCardTemporalState(null);
          setCharQueryResult(null);
          setCharQueryEmptyReason(ctxRes.reason);
          return;
        }
        if (ctxRes.context.projectId !== projectId || ctxRes.context.mode !== opts.mode) {
          setCardTemporalState(null);
          setCharQueryResult(null);
          setCharQueryEmptyReason('character-graph:context-mismatch');
          return;
        }

        // 1. 通用八类卡时态状态查询（readCardTemporalState）：不依赖关系图节点映射，直接使用原生返回的 ctxRes.context
        if (typeof desktop.characterGraph.readCardTemporalState === 'function') {
          const stateReqId = randomUUID();
          activeCharRequestIdRef.current = stateReqId;
          const stateReq = buildCardTemporalStateRequest({
            requestId: stateReqId,
            context: ctxRes.context,
            cardId: card.id,
            budget: CARD_TEMPORAL_STATE_LIMITS,
          });
          const stateRes = await desktop.characterGraph.readCardTemporalState(stateReq);
          if (seq !== charSeqRef.current) return;
          activeCharRequestIdRef.current = null;
          if (stateRes.requestId !== stateReqId || stateRes.context.projectId !== projectId) {
            setCardTemporalState(null);
            setCharQueryEmptyReason('card-temporal-state:response-mismatch');
            return;
          }
          setCardTemporalState(stateRes);
        }

        // 2. 角色关系图边查询（仅 character 卡且存在 queryCharacterGraph 时）：严格校验真实图节点映射，绝不拿 card.id 伪造 nodeId
        if (
          card.type === 'character' &&
          typeof desktop.characterGraph.queryCharacterGraph === 'function'
        ) {
          if (nodeMappingStatus === 'ambiguous') {
            setCharQueryResult(null);
            setCharRelGraphEmptyReason('character-node-ambiguous');
            if (typeof desktop.characterGraph.readCardTemporalState !== 'function') {
              setCharQueryEmptyReason('character-node-ambiguous');
            }
            return;
          }

          let choices: CharacterGraphCharacterChoices | null = null;
          if (typeof desktop.characterGraph.readCharacterGraphCharacters === 'function') {
            const charsReqId = randomUUID();
            activeCharRequestIdRef.current = charsReqId;
            choices = await desktop.characterGraph.readCharacterGraphCharacters({
              requestId: charsReqId,
              context: ctxRes.context,
            });
            if (seq !== charSeqRef.current) return;
            activeCharRequestIdRef.current = null;
            if (choices.projectId !== projectId) {
              setCharQueryResult(null);
              setCharRelGraphEmptyReason('character-graph:project-mismatch');
              if (typeof desktop.characterGraph.readCardTemporalState !== 'function') {
                setCharQueryEmptyReason('character-graph:project-mismatch');
              }
              return;
            }
          }

          const nodeResolution = resolveProvenCharacterNodeIds({
            cardId: card.id,
            choices,
            parentNodeMappingStatus: nodeMappingStatus,
            parentFocusNodeIds: stableFocusNodeIds,
          });
          if (nodeResolution.status !== 'mapped') {
            setCharQueryResult(null);
            setCharRelGraphEmptyReason(nodeResolution.reason);
            if (typeof desktop.characterGraph.readCardTemporalState !== 'function') {
              setCharQueryEmptyReason(nodeResolution.reason);
            }
            return;
          }

          const queryReqId = randomUUID();
          activeCharRequestIdRef.current = queryReqId;
          const queryRes = await desktop.characterGraph.queryCharacterGraph({
            requestId: queryReqId,
            context: ctxRes.context,
            focusNodeIds: nodeResolution.nodeIds,
            budget: { maxNodes: 24, maxEdges: 48, maxDepth: 1, maxWork: 200 },
            direction: 'both',
          });
          if (seq !== charSeqRef.current) return;
          activeCharRequestIdRef.current = null;
          setCharQueryResult(queryRes);
        }
      } catch (err) {
        if (seq !== charSeqRef.current) return;
        activeCharRequestIdRef.current = null;
        setCardTemporalState(null);
        setCharQueryResult(null);
        setCharQueryEmptyReason(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === charSeqRef.current) {
          setCharQueryLoading(false);
        }
      }
    },
    [
      card.id,
      card.type,
      stableFocusNodeIds,
      nodeMappingStatus,
      projectId,
      hasAnyHtpovBridge,
      cancelInFlightCharRead,
    ],
  );

  useEffect(() => {
    if (
      projectId &&
      hasAnyHtpovBridge &&
      charOptions &&
      charHorizonId &&
      charTimeId &&
      charViewpointId
    ) {
      void runTemporalSelectionQuery(charOptions, charHorizonId, charTimeId, charViewpointId);
    }
  }, [
    projectId,
    hasAnyHtpovBridge,
    charOptions,
    charHorizonId,
    charTimeId,
    charViewpointId,
    runTemporalSelectionQuery,
  ]);

  const derived = useMemo(
    () =>
      deriveCardTemporalState({
        establishedSubjectId,
        detail,
        anchors,
        recordOrderCeiling,
      }),
    [establishedSubjectId, detail, anchors, recordOrderCeiling],
  );

  const resolveSceneJump = useMemo(
    () =>
      makeSceneJumpResolver({
        sceneGraph,
        episodeOutlines,
        chapters: novelChapters,
      }),
    [sceneGraph, episodeOutlines, novelChapters],
  );

  const handleOpenWorldPanel = () => {
    const targetSubjectId =
      cardTemporalState && cardTemporalState.status !== 'unavailable'
        ? cardTemporalState.identity.subjectId
        : establishedSubjectId;
    if (!targetSubjectId) return;
    goWorldSubject(targetSubjectId);
    useWorldStateStore.getState().setWorldActiveTab('state');
    setActivePage('world_sandbox');
  };

  const handleOpenEvidence = async (context: GraphContext, ev: GraphEvidence) => {
    if (!projectId || !projectPath || ev.status !== 'current' || !ev.navigationRef) return;
    const desktop = readDesktop();
    if (!desktop?.characterGraph?.openCharacterGraphEvidence) return;
    setCharNavFeedback(null);
    const controller = new AbortController();
    const navigate = characterGraphNavigationRoute(projectId, projectPath);
    try {
      const res = await desktop.characterGraph.openCharacterGraphEvidence({
        requestId: randomUUID(),
        context,
        evidence: ev,
      });
      const outcome = navigate(res, { kind: 'chapter', evidence: ev }, controller.signal);
      if (outcome !== 'opened') {
        setCharNavFeedback(outcome);
      }
    } catch {
      setCharNavFeedback('unavailable');
    }
  };

  const evidenceByAssertionId = useMemo(() => {
    const map = new Map<string, GraphEvidence[]>();
    if (!cardTemporalState || cardTemporalState.status === 'unavailable') return map;
    for (const item of cardTemporalState.evidence) {
      const list = map.get(item.assertionId) ?? [];
      list.push(item.evidence);
      map.set(item.assertionId, list);
    }
    return map;
  }, [cardTemporalState]);

  const flattenedCharEvidence = useMemo(() => {
    if (!charQueryResult) return [];
    const items: Array<{ edgeId: string; relationType: string; evidence: GraphEvidence }> = [];
    for (const edge of charQueryResult.edges) {
      for (const ev of edge.evidence) {
        items.push({ edgeId: edge.id, relationType: edge.relationType, evidence: ev });
      }
    }
    return items;
  }, [charQueryResult]);

  const activeScopePov =
    cardTemporalState && cardTemporalState.status !== 'unavailable'
      ? cardTemporalState.scope.pov
      : undefined;
  const isCharacterPovLocked = activeScopePov?.kind === 'character';

  const renderEvidenceQuoteCards = (
    linkedEvidence: readonly GraphEvidence[],
    context: GraphContext,
    assertionId: string,
    rowKey: string,
  ) => {
    if (linkedEvidence.length === 0) return null;
    return (
      <div className="card-temporal-quote-list" data-card-temporal-assertion-evidence={assertionId}>
        {linkedEvidence.map((ev, evIdx) => {
          const jumpDisabled = isCharacterPovLocked || ev.status !== 'current' || !ev.navigationRef;
          return (
            <div
              key={`${rowKey}:ev:${evIdx}:${ev.id}`}
              className="card-temporal-quote-card"
              data-card-temporal-evidence-item={ev.id}
              data-card-temporal-evidence-role={ev.role}
            >
              <div className="card-temporal-quote-body">
                <div className="card-temporal-quote-meta">
                  <span
                    className={`card-temporal-freshness-dot${ev.status !== 'current' ? ' card-temporal-freshness-dot--stale' : ''}`}
                    aria-hidden="true"
                  />
                  <span className="card-form-rel-badge">{ev.role}</span>
                  {ev.sourceRef && (
                    <span className="card-temporal-coord-badge">{ev.sourceRef}</span>
                  )}
                  {!ev.navigationRef && (
                    <span
                      className="card-form-rel-badge"
                      data-card-temporal-evidence-nav-unavailable={ev.reason ?? 'no-navigation-ref'}
                    >
                      {t('settingPage.temporal.actualState.evidenceNavUnavailable', {
                        reason: ev.reason ?? 'no-navigation-ref',
                      })}
                    </span>
                  )}
                </div>
                {ev.excerpt && <p className="card-temporal-quote-excerpt">{`“${ev.excerpt}”`}</p>}
              </div>
              <Button
                size="small"
                appearance="subtle"
                icon={<FluentIcon name="openInNew" />}
                disabled={jumpDisabled}
                title={
                  isCharacterPovLocked
                    ? t('settingPage.temporal.jumpDisabledCharacterPov')
                    : undefined
                }
                data-card-temporal-open-evidence={ev.id}
                onClick={() => {
                  void handleOpenEvidence(context, ev);
                }}
              >
                {t('settingPage.temporal.jumpToProse')}
              </Button>
            </div>
          );
        })}
      </div>
    );
  };

  const renderAssertionRow = (
    assertion: NarrativeAssertion,
    context: GraphContext,
    kind: 'field-history' | 'history' | 'evidence-only',
    rowKey: string,
    isLatestInField = false,
  ) => {
    const linkedEvidence = evidenceByAssertionId.get(assertion.id) ?? [];
    const actualTime = formatAssertionActualTime(assertion);
    const naturalRawTime = assertion.time?.original?.text?.trim() ?? '';
    const domainBadge = resolveDomainBadge({
      domain: assertion.domain,
      path: assertion.patch.path,
      pov: activeScopePov,
      perspectiveSubjectId:
        assertion.perspectiveSubjectId ??
        (assertion as NarrativeAssertion & { holderSubjectId?: string }).holderSubjectId,
      characterNameByRef,
      t,
    });

    const isTimelineStep = kind === 'field-history';
    const stepClassName = isTimelineStep
      ? [
          'card-temporal-step',
          isLatestInField && assertion.patch.op !== 'remove' ? 'card-temporal-step--latest' : '',
          assertion.patch.op === 'remove' ? 'card-temporal-step--remove' : '',
        ]
          .filter(Boolean)
          .join(' ')
      : 'card-form-rel-item';
    return (
      <li
        key={rowKey}
        className={stepClassName}
        data-card-temporal-assertion={assertion.id}
        data-card-temporal-assertion-op={assertion.patch.op}
        data-card-temporal-assertion-kind={kind}
      >
        <div className={isTimelineStep ? 'card-temporal-step-head' : 'card-form-rel-main'}>
          {naturalRawTime && <span className="card-temporal-natural-time">{naturalRawTime}</span>}
          {actualTime ? (
            <span
              className={isTimelineStep ? 'card-temporal-coord-badge' : 'card-form-rel-badge'}
              data-card-temporal-assertion-time={actualTime.label}
              data-card-temporal-assertion-tick={actualTime.tick}
              data-card-temporal-assertion-time-domain={`${actualTime.domainId}@r${actualTime.revision}`}
            >
              {actualTime.label}
            </span>
          ) : (
            <span
              className="card-form-rel-badge"
              data-card-temporal-assertion-time-uncomparable="true"
            >
              {t('settingPage.temporal.actualState.timeUncomparableBadge')}
            </span>
          )}
          <span className="card-form-rel-badge" data-card-temporal-op-badge={assertion.patch.op}>
            {formatFriendlyOp(assertion.patch.op, t)}
          </span>
          <span
            className={`card-temporal-domain-pill card-temporal-domain-pill--${domainBadge.tone}`}
            data-card-temporal-domain-badge={assertion.domain}
          >
            <FluentIcon
              name={
                domainBadge.tone === 'belief'
                  ? 'eye'
                  : domainBadge.tone === 'claim'
                    ? 'chat'
                    : 'book'
              }
              width={11}
              height={11}
            />{' '}
            {domainBadge.label}
          </span>
          {assertion.label && (
            <span
              className="card-form-rel-badge"
              data-card-temporal-assertion-label={assertion.label}
            >
              {assertion.label}
            </span>
          )}
          {assertion.perspectiveSubjectId && (
            <span
              className="card-form-rel-badge"
              data-card-temporal-assertion-perspective={assertion.perspectiveSubjectId}
            >
              {t('settingPage.temporal.scopePovCharacter', {
                name:
                  characterNameByRef.get(assertion.perspectiveSubjectId) ??
                  assertion.perspectiveSubjectId,
              })}
            </span>
          )}
          {assertion.contradicts.length > 0 && (
            <span
              className="card-form-rel-badge"
              data-card-temporal-assertion-contradicts={assertion.contradicts.join(',')}
            >
              {t('settingPage.temporal.actualState.contradictsBadge', {
                ids: assertion.contradicts.join(', '),
              })}
            </span>
          )}
          {!isTimelineStep && (
            <code className="card-temporal-raw-path" title={assertion.patch.path}>
              {humanizeTemporalFieldPath(assertion.patch.path, t)}
            </code>
          )}
          {assertion.patch.value !== undefined && (
            <span
              className={
                isTimelineStep && isLatestInField
                  ? 'card-temporal-current-value'
                  : 'card-form-legacy-value'
              }
            >
              {formatSnapshotScalar(assertion.patch.value)}
            </span>
          )}
        </div>
        {assertion.patch.summary && (
          <span className="card-form-rel-label">{assertion.patch.summary}</span>
        )}
        {renderEvidenceQuoteCards(linkedEvidence, context, assertion.id, rowKey)}
      </li>
    );
  };
  return (
    <section
      className="card-form-sect card-form-sect-temporal card-temporal-section"
      data-card-form-temporal
      data-card-temporal-section
      data-card-temporal-status={
        cardTemporalState
          ? cardTemporalState.status
          : !establishedSubjectId
            ? 'subject-unset'
            : !hasWorldBridge || !projectId
              ? 'bridge-unavailable'
              : loading
                ? 'loading'
                : error
                  ? 'error'
                  : derived.status
      }
    >
      {/* 顶部规划设定 vs 正文已发生证据静态分界条 */}
      <div className="card-temporal-boundary-banner" data-card-temporal-boundary-banner>
        <span>
          <FluentIcon name="documentText" width={13} height={13} />{' '}
          {t('settingPage.temporal.boundaryDisclaimer')}
        </span>
        <span className="card-form-temporal-disclaimer" data-temporal-disclaimer>
          {t('settingPage.temporal.factVsPlanDisclaimer')}
        </span>
      </div>
      <div className="card-form-rel-head">
        <span className="card-form-sect-header">
          {t('settingPage.temporal.title')}
          {derived.status === 'ready' && (
            <span className="card-form-rel-count">{derived.patches.length}</span>
          )}
        </span>
        <div className="card-form-temporal-actions">
          {(establishedSubjectId !== null ||
            (cardTemporalState && cardTemporalState.status !== 'unavailable')) && (
            <Button
              size="small"
              appearance="subtle"
              data-card-temporal-open-world-panel
              onClick={handleOpenWorldPanel}
            >
              {t('settingPage.temporal.openWorldPanel')}
            </Button>
          )}
        </div>
      </div>
      {/* ── 1. 八类设定卡通用 H/T/POV 实际状态与已核验正文证据（readCardTemporalState）── */}
      {projectId && hasAnyHtpovBridge && (charOptions !== null || charOptionsError !== null) && (
        <div className="card-form-temporal-htpov" data-card-temporal-htpov>
          <div className="card-form-rel-head">
            <span className="card-form-field-label">{t('settingPage.temporal.htpovTitle')}</span>
            {charOptions && (
              <span
                className="card-form-rel-badge"
                data-card-temporal-actual-time-status={charOptions.actualStoryTime.status}
              >
                {charOptions.actualStoryTime.status === 'available'
                  ? t('settingPage.temporal.actualTimeAvailableBadge')
                  : t('settingPage.temporal.actualTimeUnavailableBadge', {
                      reason: charOptions.actualStoryTime.reason,
                    })}
              </span>
            )}
          </div>
          {charOptionsError ? (
            <p
              className="card-form-temporal-unavailable"
              data-card-temporal-htpov-unavailable={charOptionsError}
            >
              {t('settingPage.temporal.htpovUnavailable', { reason: charOptionsError })}
            </p>
          ) : charOptions ? (
            <>
              <div className="card-form-temporal-bar card-temporal-htpov-bar">
                <label className="card-form-temporal-control">
                  <span>{t('settingPage.temporal.modeLabel')}</span>
                  <Select
                    size="small"
                    aria-label={t('settingPage.temporal.modeLabel')}
                    data-card-temporal-mode-select
                    value={charMode}
                    onChange={(e) => {
                      setCharMode(e.target.value as 'history' | 'belief');
                    }}
                  >
                    <option value="history">{t('settingPage.temporal.modeHistory')}</option>
                    <option value="belief">{t('settingPage.temporal.modeBelief')}</option>
                  </Select>
                </label>
                <label className="card-form-temporal-control">
                  <span>{t('settingPage.temporal.chapterLabel')}</span>
                  <Select
                    size="small"
                    aria-label={t('settingPage.temporal.chapterLabel')}
                    data-card-temporal-chapter-select
                    value={charHorizonId}
                    onChange={(e) => {
                      handleHorizonChange(e.target.value);
                    }}
                  >
                    <option value="">{t('settingPage.temporal.selectChapterPlaceholder')}</option>
                    {charOptions.horizons.map((h) => {
                      const ch = novelChapters.find((c) => c.id === h.chapterId)?.title;
                      const lbl = ch
                        ? `${h.ordinal}. ${ch}`
                        : t('settingPage.temporal.scopeChapter', { ordinal: h.ordinal });
                      const bKey =
                        h.boundary === 'before-episode'
                          ? 'horizonBoundaryBefore'
                          : h.boundary === 'through-published-episode'
                            ? 'horizonBoundaryThrough'
                            : '';
                      return (
                        <option key={h.id} value={h.id}>
                          {bKey ? `${lbl} · ${t(`settingPage.temporal.${bKey}`)}` : lbl}
                        </option>
                      );
                    })}
                  </Select>
                </label>
                <label className="card-form-temporal-control">
                  <span>{t('settingPage.temporal.htpovTimeLabel')}</span>
                  <Select
                    size="small"
                    aria-label={t('settingPage.temporal.htpovTimeLabel')}
                    data-card-temporal-time-select
                    value={charTimeId}
                    onChange={(e) => setCharTimeId(e.target.value)}
                  >
                    <option value="">{t('settingPage.temporal.selectTimePlaceholder')}</option>
                    {charOptions.times.map((tm) => (
                      <option key={tm.id} value={tm.id}>
                        {tm.kind === 'legacy-record-order'
                          ? t('settingPage.temporal.timeOptionLegacyRecordOrder', {
                              ceiling: tm.ceiling,
                            })
                          : t('settingPage.temporal.timeOptionActualOrdinal', {
                              domainId: `${tm.ordinalDomainRef.domainId}@r${tm.ordinalDomainRef.revision}`,
                              point: tm.point,
                            })}
                      </option>
                    ))}
                  </Select>
                </label>
                {charMode === 'belief' && (
                  <label className="card-form-temporal-control">
                    <span>{t('settingPage.temporal.povCharacterLabel')}</span>
                    <Select
                      size="small"
                      aria-label={t('settingPage.temporal.povCharacterLabel')}
                      data-card-temporal-pov-select
                      value={charViewpointId}
                      onChange={(e) => setCharViewpointId(e.target.value)}
                    >
                      <option value="">
                        {t('settingPage.temporal.selectPovCharacterPlaceholder')}
                      </option>
                      {charOptions.viewpoints.map((vp) => (
                        <option key={vp.id} value={vp.id}>
                          {vp.kind === 'reader'
                            ? t('settingPage.temporal.povReader')
                            : ((vp.cardId ? characterNameByRef.get(vp.cardId) : undefined) ??
                              characterNameByRef.get(vp.subjectId) ??
                              vp.cardId ??
                              vp.subjectId)}
                        </option>
                      ))}
                    </Select>
                  </label>
                )}
              </div>
              {charOptions.unavailable.length > 0 && (
                <p
                  className="card-form-temporal-unavailable"
                  data-card-temporal-htpov-unavailable={charOptions.unavailable
                    .map((u) => `${u.axis}:${u.reason}`)
                    .join(',')}
                >
                  {t('settingPage.temporal.htpovUnavailable', {
                    reason: charOptions.unavailable.map((u) => `${u.axis}:${u.reason}`).join(', '),
                  })}
                </p>
              )}
              {charNavFeedback && (
                <p
                  className="card-form-rel-warning"
                  data-card-temporal-evidence-feedback={charNavFeedback}
                >
                  {t(`settingPage.temporal.evidenceFeedback.${charNavFeedback}`)}
                </p>
              )}
              {charQueryLoading ? (
                <p className="card-form-temporal-loading">{t('settingPage.temporal.loading')}</p>
              ) : cardTemporalState ? (
                <div
                  className="card-form-temporal-actual-state"
                  data-card-temporal-actual-state
                  data-card-temporal-state
                  data-card-temporal-state-status={cardTemporalState.status}
                >
                  {cardTemporalState.status === 'unavailable' ? (
                    <p
                      className="card-form-temporal-unavailable"
                      data-card-temporal-state-unavailable={cardTemporalState.reason}
                      data-card-temporal-htpov-unavailable={cardTemporalState.reason}
                    >
                      {cardTemporalState.reason === 'actual-time-required'
                        ? t('settingPage.temporal.actualState.unavailableActualTimeRequired')
                        : t('settingPage.temporal.actualState.unavailableWithReason', {
                            reason: cardTemporalState.reason,
                          })}
                    </p>
                  ) : (
                    <>
                      <div className="card-form-rel-main" data-card-temporal-state-summary>
                        <span
                          className="card-form-rel-badge"
                          data-card-temporal-state-badge={cardTemporalState.status}
                        >
                          {cardTemporalState.status === 'available'
                            ? t('settingPage.temporal.actualState.statusAvailable')
                            : t('settingPage.temporal.actualState.statusPartial')}
                        </span>
                        <span
                          className="card-form-rel-badge"
                          data-card-temporal-state-identity={`${cardTemporalState.identity.cardId}:${cardTemporalState.identity.subjectId}`}
                        >
                          {t('settingPage.temporal.actualState.identitySummary', {
                            cardId: cardTemporalState.identity.cardId,
                            cardType: cardTemporalState.identity.cardType,
                            subjectId: cardTemporalState.identity.subjectId,
                            subjectType: cardTemporalState.identity.subjectType,
                          })}
                        </span>
                        <code className="card-temporal-raw-path" data-card-temporal-state-scope>
                          {formatScopeSummary(cardTemporalState.scope, t, characterNameByRef)}
                        </code>
                      </div>
                      {(cardTemporalState.status === 'partial' ||
                        cardTemporalState.truncated ||
                        cardTemporalState.gaps.length > 0) && (
                        <div
                          className="card-form-rel-warning"
                          data-card-temporal-state-incomplete-warning
                        >
                          <span>{t('settingPage.temporal.actualState.incompleteClaimNotice')}</span>
                          {cardTemporalState.truncated && (
                            <span
                              className="card-form-rel-badge"
                              data-card-temporal-state-truncated="true"
                            >
                              {t('settingPage.temporal.actualState.truncatedBadge')}
                            </span>
                          )}
                          {cardTemporalState.gaps.length > 0 && (
                            <ul className="card-form-legacy-list" data-card-temporal-state-gaps>
                              {cardTemporalState.gaps.map((gap) => (
                                <li
                                  key={gap}
                                  className="card-form-legacy-item"
                                  data-card-temporal-state-gap={gap}
                                >
                                  <code className="card-form-legacy-path">{gap}</code>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                      {cardTemporalState.scope.pov.kind === 'character' && (
                        <p
                          className="card-form-temporal-disclaimer"
                          data-card-temporal-char-pov-nav-unavailable
                        >
                          {t('settingPage.temporal.actualState.charPovNoChapterNavNotice')}
                        </p>
                      )}
                      {/* 后端折叠字段演变卡（fields: NarrativeFieldState[]，严格保留 field.history 后端数组原序） */}
                      <div
                        className="card-form-temporal-snapshot"
                        data-card-temporal-state-fields
                        data-card-temporal-fields
                      >
                        <span className="card-form-field-label">
                          {t('settingPage.temporal.actualState.fieldsTitle')}
                        </span>
                        {cardTemporalState.fields.length === 0 ? (
                          <p
                            className="card-form-temporal-empty"
                            data-card-temporal-state-fields-empty
                          >
                            {t('settingPage.temporal.actualState.fieldsEmptyNotice')}
                          </p>
                        ) : (
                          <ul
                            className="card-temporal-evolution-list"
                            data-card-temporal-state-field-list
                          >
                            {cardTemporalState.fields.map((field: NarrativeFieldState) => {
                              const fieldKey = `${field.subjectId}:${field.domain}:${field.perspectiveSubjectId ?? ''}:${field.path}`;
                              const domainBadge = resolveDomainBadge({
                                domain: field.domain,
                                path: field.path,
                                pov: cardTemporalState.scope.pov,
                                perspectiveSubjectId:
                                  field.perspectiveSubjectId ??
                                  (field as NarrativeFieldState & { holderSubjectId?: string })
                                    .holderSubjectId,
                                characterNameByRef,
                                t,
                              });
                              const fieldTruncated = Boolean(
                                (field as NarrativeFieldState & { truncated?: boolean }).truncated,
                              );
                              return (
                                <li
                                  key={fieldKey}
                                  className="card-temporal-evolution-card"
                                  data-card-temporal-field-path={field.path}
                                  data-card-temporal-field-domain={field.domain}
                                >
                                  <div className="card-temporal-evolution-header">
                                    <div className="card-temporal-evolution-title-group">
                                      <span
                                        className="card-temporal-field-title"
                                        title={field.path}
                                      >
                                        {humanizeTemporalFieldPath(field.path, t)}
                                      </span>
                                      <span
                                        className={`card-temporal-domain-pill card-temporal-domain-pill--${domainBadge.tone}`}
                                        data-card-temporal-domain-pill={domainBadge.tone}
                                      >
                                        <FluentIcon
                                          name={
                                            domainBadge.tone === 'belief'
                                              ? 'eye'
                                              : domainBadge.tone === 'claim'
                                                ? 'chat'
                                                : 'book'
                                          }
                                          width={11}
                                          height={11}
                                        />{' '}
                                        {domainBadge.label}
                                      </span>
                                      {fieldTruncated && (
                                        <span
                                          className="card-form-rel-badge"
                                          data-card-temporal-field-truncated="true"
                                        >
                                          {t('settingPage.temporal.actualState.truncatedBadge')}
                                        </span>
                                      )}
                                      {field.issueCount > 0 && (
                                        <span
                                          className="card-form-rel-badge"
                                          data-card-temporal-field-issues={field.issueCount}
                                        >
                                          {t('settingPage.temporal.actualState.fieldIssuesBadge', {
                                            count: field.issueCount,
                                          })}
                                        </span>
                                      )}
                                      {field.conflicts.length > 0 && (
                                        <span
                                          className="card-form-rel-badge"
                                          data-card-temporal-field-conflicts={field.conflicts
                                            .map((c) => c.id)
                                            .join(',')}
                                        >
                                          {t(
                                            'settingPage.temporal.actualState.fieldConflictsBadge',
                                            {
                                              ids: field.conflicts.map((c) => c.id).join(', '),
                                            },
                                          )}
                                        </span>
                                      )}
                                    </div>
                                    <span
                                      className="card-temporal-current-value"
                                      data-card-temporal-field-state-value
                                    >
                                      {resolveFieldEffectiveScalar(field.state, field.path)}
                                    </span>
                                  </div>
                                  {field.history.length > 0 && (
                                    <div
                                      className="card-form-temporal-patches"
                                      data-card-temporal-field-history={field.path}
                                    >
                                      <span className="card-form-field-label">
                                        {t('settingPage.temporal.actualState.fieldHistoryTitle')}
                                      </span>
                                      {/* 严禁二次排序：100% 保持后端 field.history 原生数组顺序 */}
                                      <ul
                                        className="card-temporal-timeline"
                                        data-card-temporal-field-history-list={field.path}
                                      >
                                        {field.history.map((assertion, idx) =>
                                          renderAssertionRow(
                                            assertion,
                                            cardTemporalState.context,
                                            'field-history',
                                            `field-history:${fieldKey}:${idx}:${assertion.id}`,
                                            idx === field.history.length - 1,
                                          ),
                                        )}
                                      </ul>
                                    </div>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                      {/* 次级工程台账折叠（CollapseMotion unmountOnExit=false，保持 DOM 100% 挂载） */}
                      {(cardTemporalState.history.length > 0 ||
                        cardTemporalState.evidenceOnly.length > 0) && (
                        <div className="card-temporal-drawer">
                          <button
                            type="button"
                            className="card-temporal-drawer-toggle"
                            aria-expanded={rawRecordsOpen}
                            aria-controls={`${drawerBaseId}-raw-records`}
                            onClick={() => setRawRecordsOpen((prev) => !prev)}
                          >
                            <span>{t('settingPage.temporal.rawRecordsDrawerTitle')}</span>
                            <FluentIcon
                              name="chevronDown"
                              className={`card-temporal-drawer-chevron${rawRecordsOpen ? ' is-open' : ''}`}
                            />
                          </button>
                          <CollapseMotion visible={rawRecordsOpen} unmountOnExit={false}>
                            <div
                              id={`${drawerBaseId}-raw-records`}
                              className="card-form-collapse-motion"
                            >
                              <div
                                className="card-temporal-drawer-body"
                                data-collapsed={rawRecordsOpen ? 'false' : 'true'}
                              >
                                {/* 已核验断言记录集合（history: NarrativeAssertion[]，无跨域时间全序保证，保留 replace/remove/反证） */}
                                {cardTemporalState.history.length > 0 && (
                                  <div
                                    className="card-form-temporal-patches"
                                    data-card-temporal-state-history
                                    data-card-temporal-state-records
                                  >
                                    <span className="card-form-field-label">
                                      {t('settingPage.temporal.actualState.historyTitle')}
                                    </span>
                                    <span
                                      className="card-form-temporal-disclaimer"
                                      data-card-temporal-state-records-notice
                                    >
                                      {t(
                                        'settingPage.temporal.actualState.historyCollectionNotice',
                                      )}
                                    </span>
                                    <ul
                                      className="card-form-rel-list"
                                      data-card-temporal-state-history-list
                                    >
                                      {cardTemporalState.history.map((assertion, idx) =>
                                        renderAssertionRow(
                                          assertion,
                                          cardTemporalState.context,
                                          'history',
                                          `record:${idx}:${assertion.id}`,
                                        ),
                                      )}
                                    </ul>
                                  </div>
                                )}
                                {/* 仅作证据断言（evidenceOnly: NarrativeAssertion[]） */}
                                {cardTemporalState.evidenceOnly.length > 0 && (
                                  <div
                                    className="card-form-temporal-patches"
                                    data-card-temporal-state-evidence-only
                                  >
                                    <span className="card-form-field-label">
                                      {t('settingPage.temporal.actualState.evidenceOnlyTitle')}
                                    </span>
                                    <ul
                                      className="card-form-rel-list"
                                      data-card-temporal-state-evidence-only-list
                                    >
                                      {cardTemporalState.evidenceOnly.map((assertion, idx) =>
                                        renderAssertionRow(
                                          assertion,
                                          cardTemporalState.context,
                                          'evidence-only',
                                          `evidence-only:${idx}:${assertion.id}`,
                                        ),
                                      )}
                                    </ul>
                                  </div>
                                )}
                              </div>
                            </div>
                          </CollapseMotion>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : null}
              {/* 角色关系图边证据附区（仅当 character 卡且调用了 queryCharacterGraph 时展示） */}
              {card.type === 'character' && flattenedCharEvidence.length > 0 && charQueryResult && (
                <ul className="card-form-rel-list" data-card-temporal-evidence-list>
                  {flattenedCharEvidence.map(({ evidence: ev }, idx) => (
                    <li
                      key={ev.id}
                      className="card-form-rel-item"
                      data-card-temporal-evidence-item={ev.id}
                    >
                      {renderEvidenceQuoteCards(
                        [ev],
                        charQueryResult.context,
                        `char-edge:${idx}`,
                        `char-edge:${idx}`,
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {card.type === 'character' &&
                !cardTemporalState &&
                charRelGraphEmptyReason === 'character-node-unmapped' && (
                  <p
                    className="card-form-temporal-unavailable"
                    data-card-temporal-htpov-unavailable="character-node-unmapped"
                    data-card-temporal-htpov-empty="character-node-unmapped"
                  >
                    {t('settingPage.temporal.nodeUnmappedNotice')}
                  </p>
                )}
              {card.type === 'character' &&
                !cardTemporalState &&
                charRelGraphEmptyReason === 'character-node-ambiguous' && (
                  <p
                    className="card-form-temporal-unavailable"
                    data-card-temporal-htpov-unavailable="character-node-ambiguous"
                    data-card-temporal-htpov-empty="character-node-ambiguous"
                  >
                    {t('settingPage.temporal.nodeAmbiguousNotice')}
                  </p>
                )}
              {!charQueryLoading &&
                !cardTemporalState &&
                flattenedCharEvidence.length === 0 &&
                charRelGraphEmptyReason !== 'character-node-unmapped' &&
                charRelGraphEmptyReason !== 'character-node-ambiguous' && (
                  <p
                    className="card-form-temporal-empty"
                    data-card-temporal-htpov-empty={
                      charQueryEmptyReason ?? charQueryResult?.completeness ?? 'no-evidence'
                    }
                  >
                    {charQueryEmptyReason
                      ? t('settingPage.temporal.htpovEmptyWithReason', {
                          reason: charQueryEmptyReason,
                        })
                      : t('settingPage.temporal.htpovEmpty')}
                  </p>
                )}
            </>
          ) : null}
        </div>
      )}
      {/* ── 2. 独立标注的作者事件记录浏览（worldOverview / worldSubjectDetail，按旧版记录序归入次级折叠区）── */}
      {establishedSubjectId === null ? (
        <p
          className="card-form-temporal-unavailable"
          data-card-temporal-unavailable="subject-unset"
        >
          {t('settingPage.temporal.subjectUnsetNotice')}
        </p>
      ) : !hasWorldBridge || !projectId ? (
        !hasAnyHtpovBridge ? (
          <p
            className="card-form-temporal-unavailable"
            data-card-temporal-unavailable="bridge-unavailable"
          >
            {t('settingPage.temporal.bridgeUnavailableNotice')}
          </p>
        ) : null
      ) : loading ? (
        <p className="card-form-temporal-loading" data-card-temporal-loading>
          {t('settingPage.temporal.loading')}
        </p>
      ) : error ? (
        <div className="card-form-temporal-error" data-card-temporal-unavailable="error">
          <span>{t('settingPage.temporal.errorNotice', { error })}</span>
          <Button
            size="small"
            appearance="subtle"
            onClick={() => {
              void loadWorldTemporal();
            }}
          >
            {t('settingPage.temporal.retry')}
          </Button>
        </div>
      ) : (
        <div className="card-temporal-drawer">
          <button
            type="button"
            className="card-temporal-drawer-toggle"
            aria-expanded={legacyRecordsOpen}
            aria-controls={`${drawerBaseId}-legacy-records`}
            onClick={() => setLegacyRecordsOpen((prev) => !prev)}
          >
            <span>{t('settingPage.temporal.legacyRecordsDrawerTitle')}</span>
            <FluentIcon
              name="chevronDown"
              className={`card-temporal-drawer-chevron${legacyRecordsOpen ? ' is-open' : ''}`}
            />
          </button>
          <CollapseMotion visible={legacyRecordsOpen} unmountOnExit={false}>
            <div id={`${drawerBaseId}-legacy-records`} className="card-form-collapse-motion">
              <div
                className="card-form-temporal-body card-temporal-drawer-body"
                data-collapsed={legacyRecordsOpen ? 'false' : 'true'}
                data-card-temporal-legacy-record-browser
              >
                <p className="card-form-temporal-disclaimer" data-card-temporal-record-order-notice>
                  {t('settingPage.temporal.recordOrderAuthorityNotice')}
                </p>
                {/* 旧版记录序上限筛选（明确标示为记录序 #，非实际故事时间 T） */}
                <div className="card-form-temporal-bar" data-card-temporal-asof-bar>
                  <span className="card-form-field-label">
                    {t('settingPage.temporal.asOfLabel')}
                  </span>
                  <Select
                    size="small"
                    aria-label={t('settingPage.temporal.asOfLabel')}
                    data-card-temporal-asof-select
                    value={recordOrderCeiling === null ? '' : String(recordOrderCeiling)}
                    onChange={(e) => {
                      const raw = e.target.value;
                      setRecordOrderCeiling(raw === '' ? null : Number(raw));
                    }}
                  >
                    <option value="">{t('settingPage.temporal.asOfLatest')}</option>
                    {anchors.map((a) => (
                      <option key={a.t} value={String(a.t)}>
                        {a.label
                          ? t('settingPage.temporal.recordAnchorOptionWithLabel', {
                              seq: a.t,
                              label: a.label,
                            })
                          : t('settingPage.temporal.recordAnchorOption', { seq: a.t })}
                      </option>
                    ))}
                  </Select>
                </div>
                {derived.status === 'empty' ? (
                  <p className="card-form-temporal-empty" data-card-temporal-unavailable="empty">
                    {t('settingPage.temporal.emptyNotice')}
                  </p>
                ) : (
                  <>
                    {derived.snapshotEntries.length > 0 && (
                      <div className="card-form-temporal-snapshot" data-card-temporal-snapshot>
                        <span className="card-form-field-label">
                          {t('settingPage.temporal.snapshotTitle')}
                        </span>
                        <ul className="card-form-legacy-list">
                          {derived.snapshotEntries.map((entry) => (
                            <li
                              key={entry.pointer}
                              className="card-form-legacy-item"
                              data-card-temporal-snapshot-key={entry.pointer}
                            >
                              <code className="card-form-legacy-path">{entry.displayKey}</code>
                              <span className="card-form-legacy-value">
                                {formatSnapshotScalar(entry.value)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {derived.patches.length > 0 && (
                      <div className="card-form-temporal-patches" data-card-temporal-patches>
                        <span className="card-form-field-label">
                          {t('settingPage.temporal.patchesTitle')}
                        </span>
                        <ul className="card-form-rel-list">
                          {derived.patches.map((patch) => {
                            const jumpTarget = patch.evidenceSceneId
                              ? resolveSceneJump(patch.evidenceSceneId)
                              : null;
                            return (
                              <li
                                key={patch.id}
                                className="card-form-rel-item"
                                data-card-temporal-patch={patch.id}
                              >
                                <div className="card-form-rel-main">
                                  <span
                                    className="card-form-rel-badge"
                                    data-temporal-patch-t={patch.storyTime}
                                  >
                                    {t('settingPage.temporal.recordBadge', {
                                      seq: patch.storyTime,
                                    })}
                                  </span>
                                  <span
                                    className="card-form-rel-badge"
                                    data-temporal-patch-axis={patch.axis}
                                  >
                                    {t(`worldState.axisLabels.${patch.axis}`)}
                                  </span>
                                  <span
                                    className="card-form-rel-badge"
                                    data-temporal-patch-source={patch.source}
                                  >
                                    {patch.source === 'amendment'
                                      ? t('settingPage.temporal.sourceAmendment')
                                      : t('settingPage.temporal.sourceDerived')}
                                  </span>
                                  <code className="card-form-legacy-path">{patch.path}</code>
                                  {patch.evidenceSceneId && (
                                    <Button
                                      size="small"
                                      appearance="subtle"
                                      disabled={!jumpTarget}
                                      data-card-temporal-scene-jump={patch.evidenceSceneId}
                                      onClick={() => {
                                        if (jumpTarget) {
                                          void openWriting(jumpTarget.chapter, {
                                            requireExisting: true,
                                          });
                                        }
                                      }}
                                    >
                                      {t('settingPage.temporal.openSceneEvidence', {
                                        sceneId: patch.evidenceSceneId,
                                      })}
                                    </Button>
                                  )}
                                </div>
                                {patch.summary && (
                                  <span className="card-form-rel-label">{patch.summary}</span>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </CollapseMotion>
        </div>
      )}
    </section>
  );
}
