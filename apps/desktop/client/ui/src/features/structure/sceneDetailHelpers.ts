import type { z } from 'zod';
import {
  episodeOutlineSchema,
  outlineV2Schema,
  type SceneEdge,
  type SceneGraph,
  type SceneNodeRole,
} from '@closure/shared-contracts';
import { PENDING_CHAPTER_SENTINEL, resolveSceneChapterRange } from './stream/sceneGraphGuards';

export type OutlineV2 = z.infer<typeof outlineV2Schema>;
export type EpisodeOutline = z.infer<typeof episodeOutlineSchema>;
export type SceneNode = SceneGraph['nodes'][number];
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** 自由文本 debounce（mirror OutlineEditor DEBOUNCE_MS）。 */
export const TEXT_DEBOUNCE_MS = 500;

/** 叙事枚举 select 里「自定义…」哨兵值（schema 收任意 string——哨兵不会落库）。 */
export const CUSTOM_SENTINEL = '__custom__';

export const ROLE_KEYS: ReadonlyArray<{ value: SceneNodeRole; labelKey: string }> = [
  { value: 'normal', labelKey: 'structure.role.normal' },
  { value: 'core-anchor', labelKey: 'structure.role.coreAnchor' },
  { value: 'secondary-anchor', labelKey: 'structure.role.secondaryAnchor' },
  { value: 'fork-point', labelKey: 'structure.role.forkPoint' },
];

export const EDGE_TYPES: ReadonlyArray<SceneEdge['type']> = ['CAUSAL', 'SUSPENSE'];

export const EMPTY_GRAPH = { lines: [], nodes: [], edges: [] } as unknown as SceneGraph;

export type OpenerRefs = {
  /** 最近一次点击来源区（定位作用域——同一场景在因果区与工作台各有一枚元素）。 */
  region: { current: 'causal' | 'workbench' };
  /** 最近一次点击的卡 / chip（作者正看的那枚；关闭即清，消费前校验身份）。 */
  opener: { current: HTMLElement | null };
};

/** CSS 属性选择器值转义（CSS.escape 的守卫版——nodeId 含引号/反斜杠时裸插值会让
 * querySelector 整层 SyntaxError；CSS.escape 不可用的环境退手工双字符转义）。 */
export function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * 「画布空白处」判定：点击落在 `.structure-page` 滚动容器内，且不在任何可交互 /
 * 可识别的元素上（卡 / chip / 泳道标签 / 列头 / 区头 / 按钮 / 输入 / 菜单 / 对话框 /
 * 详情栏自身）。工具条与小地图在 `.structure-page` 之外（W10b `.structure-header`），
 * 图例是 Popover（portal），天然不算；这里仍把它们列进排除表，防止布局迁移期误关。
 * 已脱离文档的目标（菜单项点击后立即卸载）一律不算空白。
 */
const NON_BLANK_SELECTOR = [
  '[data-scene-detail]',
  '[data-node-id]',
  '[data-stream-col-line]',
  '.stream-sticky-header',
  '.stream-volume-band',
  '.stream-unit-band',
  '.stream-chapter-gutter',
  '.stream-subbar',
  '.structure-v3-header',
  '[data-lane-id]',
  '[data-lane-edit]',
  '[data-col-value]',
  '[data-col-index]',
  '[data-band-phase]',
  '[data-edge-id]',
  '[data-edge-badge-id]',
  '[data-pending-total]',
  '[data-menu-key]',
  '[data-testid^="timeline-ctx"]',
  '[data-testid="timeline-visibility-input"]',
  '[data-spatial-validation-popover]',
  '[data-spatial-override-panel]',
  '[data-undercurrent-popover]',
  '.structure-spatial-popover',
  '.structure-undercurrent-popover',
  '.spatial-override-popover-surface',
  '[data-zone-header]',
  '.structure-zone-header',
  '.structure-skeleton-title',
  '.structure-header',
  '.structure-zoombar',
  '.structure-focus-banner',
  '.structure-subgrid-band',
  '.timeline-minimap',
  '.structure-legend',
  'button',
  'a',
  'input',
  'select',
  'textarea',
  'label',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="menu"]',
  '[role="menuitem"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="separator"]',
  '[role="tab"]',
  '[aria-expanded]',
].join(', ');

export function isBlankCanvasTarget(target: Element | null): boolean {
  if (!target || !target.isConnected) return false;
  if (!target.closest('.structure-page, .stream-viewport')) return false;
  return target.closest(NON_BLANK_SELECTOR) === null;
}

/** Esc 不关栏的来源：对话框 / 菜单 / 下拉列表内，或任何文本输入里（输入面各自处理 Esc）。 */
export const ESC_IGNORE_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  'input',
  'textarea',
  '[contenteditable="true"]',
].join(', ');

/**
 * 呈现序显示文案：形态缺失或非数值 →「-」；待编排哨兵章 → pendingLabel；否则「章 / pos」。
 */
export function formatPresentationOrder(
  po: { chapter: number; pos: number } | undefined | null,
  pendingLabel: string,
): string {
  if (!po || !Number.isFinite(po.chapter) || !Number.isFinite(po.pos)) return '-';
  if (po.chapter === PENDING_CHAPTER_SENTINEL) return pendingLabel;
  return `${po.chapter} / ${po.pos}`;
}

/**
 * 「所属章」人读格式：「第 N 章 · {title}」（N = index+1，工作台列头同口径）。查不到 /
 * 索引非法（非有限、非整数、负数）→ 回退原 id；有章号无标题 → 无标题专用键。
 */
export function formatEpisodeMembership(
  episode: EpisodeOutline | null | undefined,
  fallbackId: string,
  translate: Translate,
): string {
  if (!episode) return fallbackId;
  if (!Number.isFinite(episode.index) || !Number.isInteger(episode.index) || episode.index < 0) {
    return fallbackId;
  }
  const n = episode.index + 1;
  const title = typeof episode.title === 'string' ? episode.title.trim() : '';
  return title !== ''
    ? translate('sceneDetail.episodeValue', { n, title })
    : translate('sceneDetail.episodeValueNoTitle', { n });
}

/** 边类型显示层映射（存储原值 CAUSAL / SUSPENSE 不动）。 */
export const EDGE_TYPE_LABEL_KEY: Readonly<Record<SceneEdge['type'], string>> = {
  CAUSAL: 'sceneDetail.edgeTypeCausal',
  SUSPENSE: 'sceneDetail.edgeTypeSuspense',
};

/** 显示层本地化（未知值回退原文——自由数据不因映射缺席而消失）。 */
export function edgeTypeLabel(type: SceneEdge['type'], translate: (key: string) => string): string {
  const key = (EDGE_TYPE_LABEL_KEY as Record<string, string | undefined>)[type];
  return key !== undefined ? translate(key) : String(type);
}

/** One resolved act (phase) the selected scene belongs to via its lines. */
export type ResolvedAct = { phaseId: string; title: string };

/**
 * 幕解析：沿场景的 lineTags 找带 `phase_ref` 的线，命中 `outline.phases` 的收集
 * `{phaseId, title}`（按 phaseId 去重）。解析不到返回 []（幕分节隐藏）。
 */
export function resolveSceneActs(
  graph: SceneGraph,
  outline: OutlineV2 | undefined,
  nodeId: string,
): ResolvedAct[] {
  if (!outline) return [];
  const phases = Array.isArray(outline?.phases) ? outline.phases : [];
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return [];
  const lineById = new Map(graph.lines.map((l) => [l.id, l] as const));
  const phaseById = new Map(phases.map((p) => [p.id, p] as const));
  const out: ResolvedAct[] = [];
  const seen = new Set<string>();
  for (const lineTag of node.lineTags) {
    const phaseRef = lineById.get(lineTag)?.phase_ref;
    if (!phaseRef) continue;
    const phase = phaseById.get(phaseRef);
    if (!phase || seen.has(phase.id)) continue;
    seen.add(phase.id);
    out.push({ phaseId: phase.id, title: phase.title });
  }
  return out;
}

/** 节拍解析：场景 `episodeId` 命中 `episode_outlines` 时返回该章，否则 null（节拍分节隐藏）。 */
export function resolveSceneEpisode(
  episodeOutlines: EpisodeOutline[] | undefined,
  nodeId: string,
  graph: SceneGraph,
): EpisodeOutline | null {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node?.episodeId) return null;
  if (!Array.isArray(episodeOutlines)) return null;
  return episodeOutlines.find((e) => e.id === node.episodeId) ?? null;
}

/**
 * 头部身份行：「第 N 章 · 线名、线名」。章按工作台同一解析序（presentationSpans →
 * episodeId → presentationOrder.chapter）；解析不到 = 待编排；跨章 = 「第 A–B 章」。
 * 章表元素级形状守卫（注水 / 手改 yaml 的坏元素跳过）。
 */
export function formatSceneIdentity(
  node: SceneNode,
  graph: SceneGraph,
  episodeOutlines: unknown,
  translate: Translate,
): string {
  const episodeById = new Map<string, EpisodeOutline>();
  const episodeByIndex = new Map<number, EpisodeOutline>();
  if (Array.isArray(episodeOutlines)) {
    for (const ep of episodeOutlines as unknown[]) {
      if (ep === null || typeof ep !== 'object') continue;
      const e = ep as EpisodeOutline;
      if (typeof e.id !== 'string' || typeof e.index !== 'number') continue;
      episodeById.set(e.id, e);
      episodeByIndex.set(e.index, e);
    }
  }
  const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
  const chapter =
    range === null
      ? translate('sceneDetail.identityPending')
      : range.colStart === range.colEnd
        ? translate('sceneDetail.identityChapter', { n: range.colStart + 1 })
        : translate('sceneDetail.identityChapterRange', {
            from: range.colStart + 1,
            to: range.colEnd + 1,
          });
  const nameById = new Map(graph.lines.map((l) => [l.id, l.name] as const));
  const lineTags = Array.isArray(node.lineTags) ? node.lineTags : [];
  const lines =
    lineTags.length > 0
      ? lineTags.map((id) => nameById.get(id) ?? id).join(translate('sceneDetail.lineSeparator'))
      : translate('sceneDetail.identityNoLines');
  return translate('sceneDetail.identity', { chapter, lines });
}
