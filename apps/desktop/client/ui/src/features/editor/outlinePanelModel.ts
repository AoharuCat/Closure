import {
  applyEpisodeActions,
  applyInfoReleaseActions,
  collectAllStoryUnits,
  infoReleaseMapSchema,
  normalizeStoryUnitSixSteps,
  normalizeUnitPhase,
  resolveEpisodeUnitRef,
  type CreativeFieldKey,
  type EpisodeAction,
  type EpisodeOutline,
  type EpisodeUnitPhase,
  type InfoReleaseEntry,
  type InfoReleaseMap,
  type MajorTurningPointType,
  type ManipulationMode,
  type OutlineStoryUnitContainer,
  type ResolvedStoryUnit,
  type StoryUnit,
  type StoryUnitFunctionalCastMember,
  type StoryUnitSixSteps,
} from '@closure/shared-contracts';
import type { StructureChapterFocusTarget } from '../../shared/store/structureSlice';
import { randomUUID } from '../../shared/util/id';

/**
 * dogfood R2 批次 C（大纲面板升级）纯函数模型层。
 *
 * 范式判据（ADR-3）：这里只做「不理解意义」的机械投影——按 phase_ref 过滤集纲、
 * 按 line.phase_ref 数场景、经 applyEpisodeActions（shared-contracts 单一写通道投影器）
 * 投影 update_episode patch。语义产出（打磨文案/细化集纲）走 sendAgentMessage 对话路径，
 * 不在本层。防御式 narrow：creativeFields 是 Partial<Record<CreativeFieldKey, unknown>>，
 * 本层收 unknown 出类型化结果。
 */

/**
 * W11c（design §16.6）：大纲页撤销 / 重做只作用于这两个字段——不撤别的页（设定卡、结构图）
 * 的修改（creativeFieldsSlice.undoField(scope)）。
 */
export const OUTLINE_UNDO_SCOPE: readonly CreativeFieldKey[] = ['outline', 'episode_outlines'];

/** update_episode 的 patch 形状（从契约的 discriminated union 成员推导，不复制字段清单）。 */
export type EpisodeUpdatePatch = Extract<EpisodeAction, { op: 'update_episode' }>['patch'];

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object';
}

/**
 * CR-15（dogfood R2）：集纲写投影的畸形值防线。null / undefined = 字段尚未建，宽容
 * coerce 成 []（首集写入合法路径）；其余非数组（字符串 / 对象等真畸形）返回 null，
 * 调用方据此 no-op（不 updateField）——原实现一律 coerce [] 再写，会把畸形在库数据
 * 静默清空成「只剩本次 patch 的一集」。
 */
function coerceEpisodeList(current: unknown): EpisodeOutline[] | null {
  if (current === null || current === undefined) return [];
  return Array.isArray(current) ? (current as EpisodeOutline[]) : null;
}

/**
 * F6-sliceA（§7.3「拖拽提供菜单/键盘移动替代」）：拖拽替代的纯移动投影。
 * from 位置元素移到 to 位置——与 OutlineEditor useDragReorder dragover 的 splice
 * 语义完全一致（中间元素整体让位），菜单/键盘路径与拖拽走同一状态更新流。
 * 越界 / 相等 → 原引用原样返回（调用方据此 no-op，不 markEdited 不重排）。
 */
export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (from === to) return items;
  if (from < 0 || to < 0 || from >= items.length || to >= items.length) return items;
  const next = [...items];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/**
 * OE-2 头部徽章：本卷「实际 M 场」——scene_graph.lines 中 phase_ref 命中本卷的线，
 * 其被 nodes.lineTags 引用的场景数（场景可属多线，按 node id 去重）。
 * 无命中线 / 无引用场景 → 0（UI 侧 0 = 不显示徽章）。大纲↔时间线首个可视桥。
 */
export function countPhaseScenes(sceneGraph: unknown, phaseId: string): number {
  if (!isRecord(sceneGraph)) return 0;
  const lines = sceneGraph.lines;
  if (!Array.isArray(lines)) return 0;

  const phaseLineIds = new Set<string>();
  for (const line of lines) {
    if (!isRecord(line) || line.phase_ref !== phaseId) continue;
    if (typeof line.id === 'string') phaseLineIds.add(line.id);
  }
  if (phaseLineIds.size === 0) return 0;

  const nodes = sceneGraph.nodes;
  if (!Array.isArray(nodes)) return 0;

  const sceneIds = new Set<string>();
  for (const node of nodes) {
    if (!isRecord(node) || !Array.isArray(node.lineTags)) continue;
    const tagged = node.lineTags.some((tag) => typeof tag === 'string' && phaseLineIds.has(tag));
    if (tagged && typeof node.id === 'string') sceneIds.add(node.id);
  }
  return sceneIds.size;
}

/**
 * W11c 详情栏「关联」页：本阶段的叙事线（line.phase_ref 命中）及其场景（lineTags 引用，
 * 按 storyTime 升序 + id 兜底）。一个场景挂多条本阶段的线时在每条线下各列一次（按线浏览）。
 * 形态守卫：scene_graph 畸形 / 元素坏 → 跳过，不崩。
 */
export type PhaseLineScenes = {
  lineId: string;
  lineName: string;
  scenes: Array<{ id: string; title?: string }>;
};

export function scenesByLineForPhase(sceneGraph: unknown, phaseId: string): PhaseLineScenes[] {
  if (!isRecord(sceneGraph) || !Array.isArray(sceneGraph.lines)) return [];
  const nodes = Array.isArray(sceneGraph.nodes) ? sceneGraph.nodes.filter(isRecord) : [];
  const out: PhaseLineScenes[] = [];
  for (const line of sceneGraph.lines) {
    if (!isRecord(line) || line.phase_ref !== phaseId || typeof line.id !== 'string') continue;
    const lineId = line.id;
    const scenes = nodes
      .filter(
        (n) => typeof n.id === 'string' && Array.isArray(n.lineTags) && n.lineTags.includes(lineId),
      )
      .sort(
        (a, b) =>
          numOrZero(a.storyTime) - numOrZero(b.storyTime) ||
          String(a.id).localeCompare(String(b.id)),
      )
      .map((n) =>
        typeof n.title === 'string' && n.title
          ? { id: n.id as string, title: n.title }
          : { id: n.id as string },
      );
    out.push({
      lineId,
      lineName: typeof line.name === 'string' && line.name ? line.name : lineId,
      scenes,
    });
  }
  return out;
}

/** W11c 阶段卡「集纲状态汇总」：各状态计数（schema 封闭枚举；缺状态 / 越界值不计）。 */
export type EpisodeStatusCounts = {
  planned: number;
  drafted: number;
  revised: number;
  locked: number;
};

export function episodeStatusCounts(episodes: readonly EpisodeOutline[]): EpisodeStatusCounts {
  const counts: EpisodeStatusCounts = { planned: 0, drafted: 0, revised: 0, locked: 0 };
  for (const ep of episodes) {
    const status = (ep as { status?: unknown }).status;
    if (status === 'planned' || status === 'drafted' || status === 'revised' || status === 'locked')
      counts[status]++;
  }
  return counts;
}

/**
 * OE-2 卷内集纲：episode_outlines 中 phase_ref 命中本卷的集，按 index 升序（章 = episode.index
 * 的读序约定）。非数组 / 无命中 → []。
 */
export function episodesForPhase(episodes: unknown, phaseId: string): EpisodeOutline[] {
  if (!Array.isArray(episodes)) return [];
  return episodes
    .filter((ep): ep is EpisodeOutline => isRecord(ep) && ep.phase_ref === phaseId)
    .sort((a, b) => (a.index || 0) - (b.index || 0));
}

/**
 * OE-2 集纲最小表单的写投影：经 shared-contracts 的 applyEpisodeActions（episode bounded
 * ops 的 update_episode op）投影出下一 full array——与 agent 工具 episode_outlines_update
 * 同一投影器，双通道铁律（手动 UI 与 AI 对话底层同走一个写通道）。调用方把结果交给
 * updateField('episode_outlines', next)（undo/持久化白拿）。
 *
 * 返回 null = current 真畸形非数组（CR-15）→ 调用方 no-op，不覆写在库数据。
 */
export function projectEpisodeUpdate(
  current: unknown,
  episodeId: string,
  patch: EpisodeUpdatePatch,
): EpisodeOutline[] | null {
  const list = coerceEpisodeList(current);
  if (list === null) return null;
  return applyEpisodeActions(list, [{ op: 'update_episode', episodeId, patch }]);
}

/**
 * CR-27（dogfood R2 批次 C 补完）：集纲手动增/删写投影（双通道铁律——episode_outlines_update
 * 工具已有 add_episode / remove_episode，此处给手动 UI 同一投影器 applyEpisodeActions 的
 * 通道）。畸形 current 政策同 projectEpisodeUpdate（null/undefined 宽容、真畸形 no-op）。
 */
export function projectEpisodeAdd(
  current: unknown,
  phaseId: string,
  title: string,
): EpisodeOutline[] | null {
  const list = coerceEpisodeList(current);
  if (list === null) return null;
  // index = 全局 max+1（index 是排序决策、无连续性契约——UI 增补取「排最后」的确定性
  // 决策；schema 数组 default 字段显式给全，保持落库对象 schema-valid）。
  const index =
    list.reduce((max, e) => Math.max(max, typeof e.index === 'number' ? e.index : 0), -1) + 1;
  const episode: EpisodeOutline = {
    id: `ep-${randomUUID()}`,
    index,
    title,
    character_progressions: [],
    emotional_beats: [],
    pacing_beats: [],
    foreshadowing: [],
    payoffs: [],
    dependsOn: [],
    phase_ref: phaseId,
    status: 'planned',
  };
  return applyEpisodeActions(list, [{ op: 'add_episode', episode }]);
}

export function projectEpisodeRemove(current: unknown, episodeId: string): EpisodeOutline[] | null {
  const list = coerceEpisodeList(current);
  if (list === null) return null;
  return applyEpisodeActions(list, [{ op: 'remove_episode', episodeId }]);
}

// ── CR-26（OE-4）：转折点 ↔ 锚点场景配对 ──
//
// majorTurningPointSchema 无显式 sceneRef（schema 注释明示「sceneRef 链接按落地公理推迟到
// 消费者」），本函数即消费者侧最小实现：锚点类转折点（core-anchor / secondary-anchor）与
// scene_graph 中 role 同类的场景按「同类第 n 个配第 n 个」确定性配对——纯机械计数（ADR-3 ✓，
// 「哪个转折点语义上对应哪场」是语义判断，归作者在时间线侧用 role 标记表达）。场景序 =
// storyTime 升序 + id 兜底（确定性）；fork-point 不关联（IF 分叉语义，设计 §OE-4）返回 null。

export type TurningPointAnchor = { id: string; title?: string };

function numOrZero(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function anchorScenesForTurningPoints(
  types: MajorTurningPointType[],
  sceneGraph: unknown,
): Array<TurningPointAnchor | null> {
  const byRole = new Map<string, TurningPointAnchor[]>();
  if (isRecord(sceneGraph) && Array.isArray(sceneGraph.nodes)) {
    const anchors = sceneGraph.nodes
      .filter(
        (n): n is Record<string, unknown> & { id: string } =>
          isRecord(n) &&
          typeof n.id === 'string' &&
          (n.role === 'core-anchor' || n.role === 'secondary-anchor'),
      )
      .sort(
        (a, b) =>
          numOrZero(a.storyTime) - numOrZero(b.storyTime) ||
          String(a.id).localeCompare(String(b.id)),
      );
    for (const n of anchors) {
      const role = String(n.role);
      const arr = byRole.get(role) ?? [];
      arr.push(
        typeof n.title === 'string' && n.title ? { id: n.id, title: n.title } : { id: n.id },
      );
      byRole.set(role, arr);
    }
  }
  const counters = new Map<string, number>();
  return types.map((type) => {
    if (type === 'fork-point') return null;
    const ordinal = counters.get(type) ?? 0;
    counters.set(type, ordinal + 1);
    return byRole.get(type)?.[ordinal] ?? null;
  });
}

/**
 * W11c 详情栏「关联」页「本阶段相关转折点」：转折点的配对锚点场景（anchorScenesForTurningPoints
 * 产出）挂在本阶段某条线上（线 phase_ref 命中）即算相关——纯机械 id 相等，不做语义猜测。
 * 返回转折点下标（升序）；未挂场景 / fork-point 不参与。
 */
export function turningPointIndexesForPhase(
  anchors: ReadonlyArray<TurningPointAnchor | null>,
  sceneGraph: unknown,
  phaseId: string,
): number[] {
  if (!isRecord(sceneGraph) || !Array.isArray(sceneGraph.lines) || !Array.isArray(sceneGraph.nodes))
    return [];
  const phaseLineIds = new Set<string>();
  for (const line of sceneGraph.lines) {
    if (isRecord(line) && line.phase_ref === phaseId && typeof line.id === 'string')
      phaseLineIds.add(line.id);
  }
  if (phaseLineIds.size === 0) return [];
  const inPhase = new Set<string>();
  for (const node of sceneGraph.nodes) {
    if (!isRecord(node) || typeof node.id !== 'string' || !Array.isArray(node.lineTags)) continue;
    if (node.lineTags.some((tag) => typeof tag === 'string' && phaseLineIds.has(tag)))
      inPhase.add(node.id);
  }
  const out: number[] = [];
  anchors.forEach((anchor, i) => {
    if (anchor && inPhase.has(anchor.id)) out.push(i);
  });
  return out;
}

// ── CR-29（OE-3）：「活跃 = 最近 agent/user 编辑过的 phase」追踪 ──
//
// 记录存模块级而非组件 state：OutlineEditor 页切换即卸载（WorkspaceLayout switch 挂载），
// 本地 state 活不过重挂，而「活跃卷」恰恰要在下次挂载时决定默认（软）选中——W11c 起它只在
// 没有持久化选中（outlineViewSlice）时生效，且不自动打开详情栏。不进
// creativeFieldsSlice（这是页面级书签非应用状态）。
// 跨项目残留 id 无害——渲染侧 some() 归一化，不命中回退首卷。测试用 reset 复位。

let activePhaseRecord: string | null = null;

export function recordActivePhase(id: string): void {
  activePhaseRecord = id;
}

export function getRecordedActivePhase(): string | null {
  return activePhaseRecord;
}

export function resetActivePhaseTracking(): void {
  activePhaseRecord = null;
}

function stableJson(v: unknown): string {
  return JSON.stringify(v) ?? 'null';
}

/**
 * CR-29：diff 两份 outline.phases，返回「最近被编辑」的 phase id——新增或内容变化取末个
 * （多卷同改时后者覆盖，与「最近」语义一致）。prev/next 非数组 → null（不判）。删除不追
 * （被删卷不可能成为活跃卷，渲染侧归一化回退首卷）。
 */
export function latestChangedPhaseId(prev: unknown, next: unknown): string | null {
  if (!Array.isArray(prev) || !Array.isArray(next)) return null;
  const prevById = new Map<string, unknown>();
  for (const p of prev) {
    if (isRecord(p) && typeof p.id === 'string') prevById.set(p.id, p);
  }
  let changed: string | null = null;
  for (const p of next) {
    if (!isRecord(p) || typeof p.id !== 'string') continue;
    const before = prevById.get(p.id);
    if (before === undefined || stableJson(before) !== stableJson(p)) changed = p.id;
  }
  return changed;
}

/**
 * CR-29：diff 两份 episode_outlines，返回「最近被编辑的集所在卷」（phase_ref）。覆盖 agent
 * 落盘（applySelectedPatches 直写 store）与用户编辑回声（updateField）两条路；删除的集从
 * prev 取其 phase_ref（集已不在 next，卷仍应成为活跃卷）。无 phase_ref 的变更不追（挂不上卷）。
 */
export function latestChangedEpisodePhase(prev: unknown, next: unknown): string | null {
  if (!Array.isArray(prev) || !Array.isArray(next)) return null;
  const prevById = new Map<string, unknown>();
  for (const e of prev) {
    if (isRecord(e) && typeof e.id === 'string') prevById.set(e.id, e);
  }
  let changed: string | null = null;
  for (const e of next) {
    if (!isRecord(e) || typeof e.id !== 'string' || typeof e.phase_ref !== 'string') continue;
    const before = prevById.get(e.id);
    if (before === undefined || stableJson(before) !== stableJson(e)) changed = e.phase_ref;
  }
  if (changed !== null) return changed;
  const nextIds = new Set<unknown>();
  for (const e of next) {
    if (isRecord(e) && typeof e.id === 'string') nextIds.add(e.id);
  }
  for (const e of prev) {
    if (
      isRecord(e) &&
      typeof e.id === 'string' &&
      !nextIds.has(e.id) &&
      typeof e.phase_ref === 'string'
    ) {
      changed = e.phase_ref;
    }
  }
  return changed;
}

// ── Wave 8A Batch 8A.3：中观小故事单元沙盘、六步规范归一、四拍循环与双向跳转模型 ──

/** 规范六步键位顺序（与 creative-fields.ts storyUnitSixStepsSchema 严格一致）。 */
export const CANONICAL_SIX_STEP_KEYS: readonly (keyof StoryUnitSixSteps)[] = [
  'incident',
  'desire',
  'obstacle',
  'solution',
  'climax_twist',
  'harvest_hook',
];

/** 四拍循序（起 → 承 → 转 → 合）。 */
export const UNIT_PHASE_ORDER: readonly EpisodeUnitPhase[] = [
  'setup',
  'escalate',
  'climax',
  'harvest',
];

/** 6 类信息差三方知情图例（与 creative-fields.ts manipulationModeSchema 1:1 映射）。 */
export const INFO_GAP_MODE_META: ReadonlyArray<{
  mode: ManipulationMode;
  labelKey: string;
  legendKey: string;
  readerKnows: boolean;
  protagonistKnows: boolean;
  enemyKnows: boolean;
}> = [
  {
    mode: 'protagonist_advantage',
    labelKey: 'outlinePage.v3.infoGap.protagonist_advantage',
    legendKey: 'outlinePage.v3.infoGap.legend_protagonist_advantage',
    readerKnows: true,
    protagonistKnows: true,
    enemyKnows: false,
  },
  {
    mode: 'reveal_first',
    labelKey: 'outlinePage.v3.infoGap.reveal_first',
    legendKey: 'outlinePage.v3.infoGap.legend_reveal_first',
    readerKnows: true,
    protagonistKnows: false,
    enemyKnows: true,
  },
  {
    mode: 'sustain_unknown',
    labelKey: 'outlinePage.v3.infoGap.sustain_unknown',
    legendKey: 'outlinePage.v3.infoGap.legend_sustain_unknown',
    readerKnows: false,
    protagonistKnows: false,
    enemyKnows: true,
  },
  {
    mode: 'method_foreseen',
    labelKey: 'outlinePage.v3.infoGap.method_foreseen',
    legendKey: 'outlinePage.v3.infoGap.legend_method_foreseen',
    readerKnows: false,
    protagonistKnows: true,
    enemyKnows: false,
  },
  {
    mode: 'omniscient_coincidence',
    labelKey: 'outlinePage.v3.infoGap.omniscient_coincidence',
    legendKey: 'outlinePage.v3.infoGap.legend_omniscient_coincidence',
    readerKnows: true,
    protagonistKnows: false,
    enemyKnows: false,
  },
  {
    mode: 'subjective_mislead',
    labelKey: 'outlinePage.v3.infoGap.subjective_mislead',
    legendKey: 'outlinePage.v3.infoGap.legend_subjective_mislead',
    readerKnows: false,
    protagonistKnows: true,
    enemyKnows: true,
  },
];

/** 点击循环切换集纲四拍：空 → 起 → 承 → 转 → 合 → 空。 */
export function cycleEpisodeUnitPhase(raw: unknown): EpisodeUnitPhase | null {
  const current = normalizeUnitPhase(raw);
  if (!current) return 'setup';
  const idx = UNIT_PHASE_ORDER.indexOf(current);
  if (idx < 0 || idx === UNIT_PHASE_ORDER.length - 1) return null;
  return UNIT_PHASE_ORDER[idx + 1] ?? null;
}

/**
 * 归一化读取大纲下某个分卷归属的全部小故事单元（含分卷级与根级兼容槽，统一经
 * `collectAllStoryUnits` + `normalizeStoryUnitSixSteps` 归一化）。
 * 未写 `phase_ref` 的根级单元默认归入首卷展示，防止单卷/骨架模式数据隐身。
 */
export function collectPhaseStoryUnits(
  outline: OutlineStoryUnitContainer | null | undefined,
  phaseId: string,
  isFirstPhase: boolean,
): ResolvedStoryUnit[] {
  const all = collectAllStoryUnits(outline);
  return all.filter((u) => {
    if (u.phase_ref === phaseId) return true;
    if (isFirstPhase && u.source === 'root' && !u.phase_ref) return true;
    return false;
  });
}

/** 构造规范六步写入对象：无损承接历史别名键并只落规范 6 键。 */
export function updateNormalizedSixSteps(
  unit: StoryUnit | Record<string, unknown>,
  stepKey: keyof StoryUnitSixSteps,
  value: string,
): StoryUnitSixSteps | undefined {
  const base = normalizeStoryUnitSixSteps(unit) ?? {};
  const next: StoryUnitSixSteps = { ...base };
  const trimmed = value;
  if (trimmed.trim().length > 0) {
    next[stepKey] = trimmed;
  } else {
    delete next[stepKey];
  }
  const hasAny = CANONICAL_SIX_STEP_KEYS.some(
    (k) => typeof next[k] === 'string' && next[k]!.trim().length > 0,
  );
  return hasAny ? next : undefined;
}

export type StoryUnitBeatCoverage = Record<EpisodeUnitPhase, boolean>;

export type StoryUnitSilentSignals = {
  beats: StoryUnitBeatCoverage;
  supplyTargets: Array<{ id: string; label: string }>;
  hasObstacle: boolean;
  hasSolution: boolean;
  obstacleSolutionStatus: 'paired' | 'missing_solution' | 'none';
  hasRenewalHook: boolean;
  isFreeformOverride: boolean;
  missingBystander: boolean;
  missingMasquerader: boolean;
};

function castMemberRole(member: StoryUnitFunctionalCastMember): string | undefined {
  if (typeof member === 'string') return member.trim() || undefined;
  return member.functionalRole?.trim() || undefined;
}

/** 计算中观故事单元泳道头的 Tier 1 静默信号（不理解意义、纯结构字段投影）。 */
export function inspectStoryUnitSignals(
  unit: ResolvedStoryUnit | StoryUnit,
  unitEpisodes: readonly EpisodeOutline[],
  allUnits: readonly Pick<StoryUnit, 'id' | 'title'>[],
): StoryUnitSilentSignals {
  const beats: StoryUnitBeatCoverage = {
    setup: false,
    escalate: false,
    climax: false,
    harvest: false,
  };
  let hasTwistEpisode = false;
  for (const ep of unitEpisodes) {
    const ph = normalizeUnitPhase(ep.unit_phase);
    if (ph) beats[ph] = true;
    if (ep.conflict_chain?.twist_type?.trim()) hasTwistEpisode = true;
  }

  const sixSteps = normalizeStoryUnitSixSteps(unit);
  const hasObstacle = Boolean(
    sixSteps?.obstacle?.trim() || unit.anti_block_lock?.obstacle_category?.trim(),
  );
  const hasSolution = Boolean(
    sixSteps?.solution?.trim() || unit.anti_block_lock?.solution_source?.trim(),
  );
  const obstacleSolutionStatus: StoryUnitSilentSignals['obstacleSolutionStatus'] = hasObstacle
    ? hasSolution
      ? 'paired'
      : 'missing_solution'
    : 'none';

  const hasRenewalHook = Boolean(
    sixSteps?.harvest_hook?.trim() ||
      unit.anti_deflation_renewal?.next_desire_seed?.trim() ||
      unit.anti_deflation_renewal?.renewal_type,
  );

  const isFreeformOverride = Boolean(
    unit.freeform_override === true || unit.intentional_variance_reason?.trim(),
  );

  const titleById = new Map<string, string>();
  for (const candidate of allUnits) {
    titleById.set(candidate.id, candidate.title?.trim() || candidate.id);
  }
  const supplyTargets = (unit.supplies_prerequisite_for ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0)
    .map((id) => ({ id, label: titleById.get(id) ?? id }));

  const castRoles = (unit.functional_cast ?? [])
    .map((m) => castMemberRole(m) ?? '')
    .filter(Boolean);
  const hasBystander = castRoles.some((r) => r.includes('背景人物') || r.includes('围观'));
  const hasMasquerader = castRoles.some((r) => r.includes('伪装人物') || r.includes('伪装'));
  const needsMasqueraderHint =
    hasTwistEpisode || unit.plot_mode === '悬疑解谜' || unit.plot_mode === '博弈谋略';

  return {
    beats,
    supplyTargets,
    hasObstacle,
    hasSolution,
    obstacleSolutionStatus,
    hasRenewalHook,
    isFreeformOverride,
    missingBystander: (unit.functional_cast?.length ?? 0) > 0 && !hasBystander,
    missingMasquerader: needsMasqueraderHint && !hasMasquerader,
  };
}

/** 将分卷集纲按归属 StoryUnit 分组（统一走 resolveEpisodeUnitRef，保留未归组区）。 */
export function groupPhaseEpisodesByUnit(
  units: readonly ResolvedStoryUnit[],
  episodes: readonly EpisodeOutline[],
): {
  byUnitId: Map<string, EpisodeOutline[]>;
  unassigned: EpisodeOutline[];
} {
  const unitIdSet = new Set(units.map((u) => u.id));
  const byUnitId = new Map<string, EpisodeOutline[]>();
  for (const u of units) byUnitId.set(u.id, []);
  const unassigned: EpisodeOutline[] = [];

  for (const ep of episodes) {
    const ref = resolveEpisodeUnitRef(ep as { unit_ref?: unknown; story_unit_id?: unknown });
    if (ref && unitIdSet.has(ref)) {
      byUnitId.get(ref)!.push(ep);
    } else {
      unassigned.push(ep);
    }
  }
  return { byUnitId, unassigned };
}

/** 集纲行静默就绪圆点推导。 */
export function computeEpisodeReadiness(ep: EpisodeOutline): 'ready' | 'partial' | 'draft' {
  const hasTitle = Boolean(ep.title?.trim());
  const hasBody = Boolean(ep.core_event?.trim() || ep.summary?.trim() || ep.purpose?.trim());
  const hasHook = Boolean(ep.hook?.trim());
  if (hasTitle && hasBody && hasHook) return 'ready';
  if (hasTitle && (hasBody || hasHook)) return 'partial';
  return 'draft';
}

/** 在指定分卷（可选单元）新增一章，返回新列表与新建 id（支持 Enter 连续直写聚焦）。 */
export function projectEpisodeAddInUnit(
  current: unknown,
  phaseId: string,
  title: string,
  opts?: { unitId?: string; unitPhase?: EpisodeUnitPhase },
): { next: EpisodeOutline[]; createdId: string } | null {
  const list = coerceEpisodeList(current);
  if (list === null) return null;
  const index =
    list.reduce((max, e) => Math.max(max, typeof e.index === 'number' ? e.index : 0), -1) + 1;
  const createdId = `ep-${randomUUID()}`;
  const episode: EpisodeOutline = {
    id: createdId,
    index,
    title,
    character_progressions: [],
    emotional_beats: [],
    pacing_beats: [],
    foreshadowing: [],
    payoffs: [],
    dependsOn: [],
    phase_ref: phaseId,
    ...(opts?.unitId ? { unit_ref: opts.unitId } : {}),
    ...(opts?.unitPhase ? { unit_phase: opts.unitPhase } : {}),
    status: 'planned',
  };
  return {
    next: applyEpisodeActions(list, [{ op: 'add_episode', episode }]),
    createdId,
  };
}

/** 批量把一组集纲归入目标小故事单元（打包成单元 / 快捷归组）。 */
export function projectAssignEpisodesToUnit(
  current: unknown,
  episodeIds: readonly string[],
  unitId: string | null,
): EpisodeOutline[] | null {
  const list = coerceEpisodeList(current);
  if (list === null || episodeIds.length === 0) return list;
  const actions: EpisodeAction[] = episodeIds.map((episodeId) => ({
    op: 'update_episode',
    episodeId,
    patch: { unit_ref: unitId },
  }));
  return applyEpisodeActions(list, actions);
}

/** 在同一列表作用域内移动某章位置（通过交换/重排 index 槽位经 applyEpisodeActions 投影）。 */
export function projectEpisodeReorder(
  current: unknown,
  scopedEpisodes: readonly EpisodeOutline[],
  fromIndex: number,
  toIndex: number,
): EpisodeOutline[] | null {
  const list = coerceEpisodeList(current);
  if (list === null) return null;
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= scopedEpisodes.length ||
    toIndex >= scopedEpisodes.length
  ) {
    return list;
  }
  const reordered = moveItem([...scopedEpisodes], fromIndex, toIndex);
  const originalIndices = scopedEpisodes.map((ep, i) =>
    typeof ep.index === 'number' ? ep.index : i,
  );
  const sortedIndices = [...originalIndices].sort((a, b) => a - b);
  const actions: EpisodeAction[] = [];
  for (let i = 0; i < reordered.length; i++) {
    const ep = reordered[i]!;
    const nextIdx = sortedIndices[i]!;
    if (ep.index !== nextIdx) {
      actions.push({ op: 'update_episode', episodeId: ep.id, patch: { index: nextIdx } });
    }
  }
  if (actions.length === 0) return list;
  return applyEpisodeActions(list, actions);
}

/** 查找该章在 scene_graph 中阅读序首个场景 id（无场景返回 null）。 */
export function findFirstSceneIdForChapter(
  sceneGraph: unknown,
  chapterIndex: number | undefined,
): string | null {
  if (typeof chapterIndex !== 'number' || !Number.isFinite(chapterIndex)) return null;
  const nodes = (sceneGraph as { nodes?: unknown } | null | undefined)?.nodes;
  if (!Array.isArray(nodes)) return null;
  const inChapter = nodes
    .filter((n): n is Record<string, unknown> => isRecord(n))
    .filter((n) => {
      const po = n.presentationOrder as { chapter?: unknown } | undefined;
      return isRecord(po) && po.chapter === chapterIndex;
    })
    .sort((a, b) => {
      const pa = (a.presentationOrder as { pos?: number } | undefined)?.pos ?? 0;
      const pb = (b.presentationOrder as { pos?: number } | undefined)?.pos ?? 0;
      return pa - pb;
    });
  return inChapter.length > 0 && typeof inChapter[0].id === 'string' ? inChapter[0].id : null;
}

function phaseLineIdsFromGraph(sceneGraph: unknown, phaseId: string): string[] {
  if (!isRecord(sceneGraph) || !Array.isArray(sceneGraph.lines)) return [];
  const out: string[] = [];
  for (const line of sceneGraph.lines) {
    if (isRecord(line) && line.phase_ref === phaseId && typeof line.id === 'string') {
      out.push(line.id);
    }
  }
  return out;
}

/** 构造「单章 → 结构页」聚焦目标（彻底解除 SceneNode 存在性限制，永远可用）。 */
export function buildEpisodeStructureFocus(
  phaseId: string,
  ep: EpisodeOutline,
  sceneGraph: unknown,
): StructureChapterFocusTarget {
  const ch = typeof ep.index === 'number' && Number.isFinite(ep.index) ? ep.index : 0;
  const resolvedPhaseId = ep.phase_ref ?? phaseId;
  const unitId = resolveEpisodeUnitRef(ep as { unit_ref?: unknown; story_unit_id?: unknown });
  const lineIds = phaseLineIdsFromGraph(sceneGraph, resolvedPhaseId);
  return {
    phaseId: resolvedPhaseId,
    ...(unitId ? { unitId } : {}),
    chapterFrom: ch,
    chapterTo: ch,
    episodeId: ep.id,
    ...(lineIds.length > 0 ? { lineIds } : {}),
    label: ep.title?.trim() || `E${ch + 1}`,
  };
}

/** 构造「故事单元 → 结构页泳道」聚焦目标（无场景/无集纲也可跳到本卷区间）。 */
export function buildUnitStructureFocus(
  phaseId: string,
  unit: Pick<StoryUnit, 'id' | 'title'>,
  unitEpisodes: readonly EpisodeOutline[],
  phaseEpisodes: readonly EpisodeOutline[],
  sceneGraph: unknown,
): StructureChapterFocusTarget {
  const source = unitEpisodes.length > 0 ? unitEpisodes : phaseEpisodes;
  const indices = source
    .map((e) => e.index)
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  const chapterFrom = indices.length > 0 ? Math.min(...indices) : 0;
  const chapterTo = indices.length > 0 ? Math.max(...indices) : chapterFrom;
  const lineIds = phaseLineIdsFromGraph(sceneGraph, phaseId);
  return {
    phaseId,
    unitId: unit.id,
    chapterFrom,
    chapterTo,
    ...(lineIds.length > 0 ? { lineIds } : {}),
    label: unit.title?.trim() || unit.id,
  };
}

/** 读取单章关联的 info_release_map 条目（兼容按 episodeId 或 sceneRef 匹配）。 */
export function resolveEpisodeInfoGapEntry(
  rawInfoReleaseMap: unknown,
  episodeId: string,
  sceneId?: string | null,
): InfoReleaseEntry | undefined {
  const parsed = infoReleaseMapSchema.safeParse(rawInfoReleaseMap);
  if (!parsed.success) return undefined;
  return parsed.data.entries.find(
    (entry) =>
      entry.episodeId === episodeId ||
      entry.sceneRef === `episode:${episodeId}` ||
      (sceneId ? entry.sceneRef === sceneId : false),
  );
}

/** 切换/更新单章 6 类信息差操控模式，经 applyInfoReleaseActions 投影下一份 info_release_map。 */
export function projectEpisodeInfoGapUpdate(
  rawInfoReleaseMap: unknown,
  episodeId: string,
  mode: ManipulationMode | null,
  opts?: { sceneId?: string | null; notes?: string },
): InfoReleaseMap {
  const parsed = infoReleaseMapSchema.safeParse(rawInfoReleaseMap);
  const current: InfoReleaseMap = parsed.success
    ? parsed.data
    : { entries: [], version: 0, updatedBy: 'user' };
  const existing = resolveEpisodeInfoGapEntry(current, episodeId, opts?.sceneId);

  if (mode === null) {
    if (!existing) return current;
    return applyInfoReleaseActions(current, [{ op: 'remove_entry', entryId: existing.id }]);
  }

  const nextEntry: InfoReleaseEntry = {
    id: existing?.id ?? `info-ep-${episodeId}`,
    sceneRef: existing?.sceneRef ?? opts?.sceneId ?? `episode:${episodeId}`,
    episodeId,
    ...(existing?.reveal ? { reveal: existing.reveal } : {}),
    ...(existing?.withhold ? { withhold: existing.withhold } : {}),
    ...(existing?.dramaticIrony ? { dramaticIrony: existing.dramaticIrony } : {}),
    directive: {
      mode,
      actions: existing?.directive?.actions?.length
        ? existing.directive.actions
        : [
            mode === 'protagonist_advantage'
              ? 'dramatic_irony'
              : mode === 'sustain_unknown'
                ? 'withhold'
                : 'plant',
          ],
      ...(existing?.directive?.forbiddenMoves
        ? { forbiddenMoves: existing.directive.forbiddenMoves }
        : {}),
      ...(existing?.directive?.target ? { target: existing.directive.target } : {}),
    },
    ...(opts?.notes !== undefined
      ? opts.notes.trim()
        ? { notes: opts.notes }
        : {}
      : existing?.notes
        ? { notes: existing.notes }
        : {}),
  };

  return applyInfoReleaseActions(current, [
    { op: existing ? 'update_entry' : 'add_entry', entry: nextEntry },
  ]);
}
