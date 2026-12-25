import {
  emotionCurveSchema,
  episodeOutlineSchema,
  type AuthorPulse,
  type EmotionCurve,
  type EmotionPoint,
  type EpisodeOutline,
  type OutlinePhase,
  type SceneNode,
} from '@closure/shared-contracts';
import {
  MAX_CHAPTER_TRACKS,
  PENDING_CHAPTER_SENTINEL,
  resolveSceneChapterRange,
} from './workbenchLayout';

/**
 * dogfood R2 批次 B（SP-4 情绪叠层）→ 08-26 结构页重构 批 2 迁移 → Wave 8 P0-10b 全粒度蓄水池升级：
 *
 * 本文件原持有「绝对定位叠层组件 EmotionOverlay」（30px 格常量坐标换算）。批 2
 * 卡化（SceneCard）后行高/卡位自适应，常量坐标对不上卡——色条迁入卡内渲染
 * （SceneCard 底部 `.emotion-bar`），并在 Wave 8 P0-10b 补齐章/集/卷粒度投影与
 * 空章列头蓄水池条（`.emotion-chapter-bar`）：
 *   - `deriveEmotionTint`：EmotionPoint → 蓄水池视觉四元组（tier / polarity / strokeVar / opacity / title）。
 *   - `resolveEmotionCurve`：store unknown 值的 shape-guard 归一。
 *   - `resolveEmotionPointsForTimeline`：支持 `scene` / `episode` / `chapter` / `act` 全粒度映射，
 *     彻底解除章/集粒度下静默零渲染的限制。
 *
 * 数据 = creativeFields.emotion_curve（Story 5.1 双轨：语义情绪词一等 + VAD 可选投影）。
 *   - `points[].refId`：按 `unit` 指向 SceneNode.id、EpisodeOutline.id、章号（如 `ch-1`/`chapter-1`/`第1章`）
 *     或分卷 Phase.id；全粒度投影器统一归一化到场景卡（`byNode`）与章列头（`byChapter`）。
 *   - `points[].sceneMood`/`sceneVad`：读者氛围层（语义 + 可选 VAD）。
 *   - `points[].characters[]`：per-character 情绪对（emotion→emotionEnd 语义转变 + 可选 vad/vadEnd）。
 *
 * Wave 8 蓄水池着色纪律（6 主题语义 Token，绝不复用 `--error` 报错红，绝不写死 `#hex`/`rgba`）：
 *   - **VAD 选择**：sceneVad 优先；否则取 characters[] 里带 vad 的条目做 v/a 算术平均。
 *   - **蓄水池极性三档**：
 *     - `v > +0.15` → `pos` / `rebound`（暖琥珀爽点峰，`--plot-reservoir-rebound-stroke`）；
 *     - `v < −0.15` → `neg` / `compress`（深靛蓝危机蓄水，`--plot-reservoir-compress-stroke`，绝不染红）；
 *     - 中间（`|v| ≤ 0.15`）→ `mid` / `neutral`（柔和鼠尾草鸽灰，`--plot-reservoir-override-stroke`）；
 *     - 仅语义词无 VAD → `semantic`（紫灰唤醒色，`--plot-reservoir-arousal-stroke`）。
 *   - **饱和度代理**：arousal −1..1 → 条不透明度 0.4..1.0（越界先钳制至 [-1, 1]）。
 *   - hover title 显原始情绪词（sceneMood + 角色 emotion→emotionEnd，原样）。
 */

/** valence 三档阈值（|v| ≤ 0.15 视为中性——蓄水池零轴缓冲带）。 */
const VALENCE_TIER_THRESHOLD = 0.15;
/** 语义词-only（无 VAD）条的基础不透明度。 */
const SEMANTIC_ONLY_OPACITY = 0.8;
/** arousal(−1) → 条不透明度下限（低唤醒 = 淡条）。 */
const AROUSAL_OPACITY_FLOOR = 0.4;
/** arousal(+1) → 条不透明度上限（高唤醒 = 实条）。 */
const AROUSAL_OPACITY_SPAN = 0.6;

export type EmotionReservoirPolarity = 'rebound' | 'compress' | 'neutral' | 'semantic';

export type EmotionTint = {
  /** 色相三档 + 语义词-only 档（CSS 类后缀：pos=暖琥珀爆发 / neg=深靛蓝蓄水 / mid=灰平缓 / semantic=紫灰语义） */
  tier: 'pos' | 'neg' | 'mid' | 'semantic';
  /** 蓄水池语义极性（与 --plot-reservoir-* 语义 Token 1:1 对应） */
  polarity: EmotionReservoirPolarity;
  /** 6 主题语义 CSS 变量名（严禁 --error 红或裸色） */
  strokeVar:
    | '--plot-reservoir-rebound-stroke'
    | '--plot-reservoir-compress-stroke'
    | '--plot-reservoir-override-stroke'
    | '--plot-reservoir-arousal-stroke';
  /** 条不透明度（arousal 代理；semantic 档固定） */
  opacity: number;
  /** hover tooltip——原始情绪词原样（sceneMood + 角色对 + 执笔热力兜底） */
  title: string;
  /** 仅当 authorPulse 非默认 'craft' 时输出轻量语义脉冲微标 */
  authorPulse?: Exclude<AuthorPulse, 'craft'>;
  pulseStrokeVar?:
    | '--plot-reservoir-rebound-stroke'
    | '--plot-reservoir-override-stroke'
    | '--plot-reservoir-arousal-stroke';
};

const AUTHOR_PULSE_STROKE_MAP: Readonly<
  Record<Exclude<AuthorPulse, 'craft'>, NonNullable<EmotionTint['pulseStrokeVar']>>
> = {
  skip: '--plot-reservoir-override-stroke',
  fond: '--plot-reservoir-rebound-stroke',
  obsessed: '--plot-reservoir-arousal-stroke',
};

const AUTHOR_PULSE_FALLBACK_LABELS: Readonly<Record<Exclude<AuthorPulse, 'craft'>, string>> = {
  skip: '略过过门',
  fond: '顺手偏爱',
  obsessed: '倾注执念',
};

/** 仅当 authorPulse 非默认 'craft' 时返回语义 CSS 变量微标；空态零占位。 */
export function deriveAuthorPulseTint(
  pulse?: AuthorPulse,
):
  | { pulse: Exclude<AuthorPulse, 'craft'>; strokeVar: NonNullable<EmotionTint['pulseStrokeVar']> }
  | undefined {
  if (!pulse || pulse === 'craft') return undefined;
  return { pulse, strokeVar: AUTHOR_PULSE_STROKE_MAP[pulse] };
}

export type ResolvedTimelineEmotions = {
  /** SceneNode.id → EmotionPoint（直连场点，或由章/集/卷粒度自动投影至该章内场景） */
  byNode: Map<string, EmotionPoint>;
  /** 0-based 章列下标（episode.index）→ EmotionPoint（章/集/卷粒度用于空章及列头蓄水条） */
  byChapter: Map<number, EmotionPoint>;
};

const TIER_TO_RESERVOIR: Record<
  EmotionTint['tier'],
  { polarity: EmotionReservoirPolarity; strokeVar: EmotionTint['strokeVar'] }
> = {
  pos: { polarity: 'rebound', strokeVar: '--plot-reservoir-rebound-stroke' },
  neg: { polarity: 'compress', strokeVar: '--plot-reservoir-compress-stroke' },
  mid: { polarity: 'neutral', strokeVar: '--plot-reservoir-override-stroke' },
  semantic: { polarity: 'semantic', strokeVar: '--plot-reservoir-arousal-stroke' },
};

function mean(xs: number[]): number {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/**
 * Reduce one EmotionPoint to the bar's visual tuple. Pure & deterministic —
 * exported for unit tests (tier boundaries / reservoir polarity / multi-character
 * mean / verbatim title composition all lock here).
 */
export function deriveEmotionTint(point: EmotionPoint): EmotionTint {
  // schema 产物 characters 恒为数组；?? [] 兼容未经 zod 的调用方（纯函数测试
  // 直接构造 point），不逼调用方补 default。
  const characters = point.characters ?? [];
  // title：语义词原样拼接（氛围在前，角色对 `emotion→emotionEnd` 在后）。
  const parts: string[] = [];
  if (point.sceneMood) parts.push(point.sceneMood);
  for (const c of characters) {
    parts.push(c.emotionEnd ? `${c.emotion}→${c.emotionEnd}` : c.emotion);
  }
  const pulseTint = deriveAuthorPulseTint(point.authorPulse);
  if (parts.length === 0 && pulseTint) {
    parts.push(AUTHOR_PULSE_FALLBACK_LABELS[pulseTint.pulse]);
  }
  if (point.authorImpulseNote?.trim()) {
    parts.push(point.authorImpulseNote.trim());
  }
  const title = parts.join(' · ');
  const pulseFields = pulseTint
    ? { authorPulse: pulseTint.pulse, pulseStrokeVar: pulseTint.strokeVar }
    : {};

  // VAD 选择：sceneVad 优先；否则 characters 带 vad 条目的算术平均。
  let v: number | null = null;
  let a = 0;
  if (point.sceneVad) {
    v = point.sceneVad.v;
    a = point.sceneVad.a;
  } else {
    const vads = characters.flatMap((c) => (c.vad ? [c.vad] : []));
    if (vads.length > 0) {
      v = mean(vads.map((x) => x.v));
      a = mean(vads.map((x) => x.a));
    }
  }
  if (v === null) {
    return {
      tier: 'semantic',
      ...TIER_TO_RESERVOIR.semantic,
      opacity: SEMANTIC_ONLY_OPACITY,
      title,
      ...pulseFields,
    };
  }
  const tier: EmotionTint['tier'] =
    v > VALENCE_TIER_THRESHOLD ? 'pos' : v < -VALENCE_TIER_THRESHOLD ? 'neg' : 'mid';
  // CR-13：arousal 先钳到 [-1,1] 再映射（mirror pacingHeatOpacity 的越界裁剪先例）。
  const arousal = Math.min(1, Math.max(-1, a));
  const opacity = AROUSAL_OPACITY_FLOOR + (AROUSAL_OPACITY_SPAN / 2) * (arousal + 1);
  return {
    tier,
    ...TIER_TO_RESERVOIR[tier],
    opacity,
    title,
    ...pulseFields,
  };
}

/**
 * Shape-guard + normalise the raw creativeFields.emotion_curve store value
 * (unknown → parsed EmotionCurve | undefined). safeParse：残缺/畸形数据（mid-
 * patch hydration）静默降级为「无叠层」，绝不抛——同 NTP 对 scene_graph 的
 * isSceneGraphLike 防御 seam。
 */
export function resolveEmotionCurve(raw: unknown): EmotionCurve | undefined {
  const parsed = emotionCurveSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function isValidChapterIndex(index: number): boolean {
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < MAX_CHAPTER_TRACKS &&
    index !== PENDING_CHAPTER_SENTINEL
  );
}

function parseOrdinalToZeroBased(rawNum: string, allowZeroBased: boolean): number | null {
  const parsed = Number.parseInt(rawNum, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  if (parsed === 0) return 0;
  const idx = allowZeroBased ? parsed : parsed - 1;
  return isValidChapterIndex(idx) ? idx : null;
}

/**
 * 将章/集粒度的 `point.refId` 解析为 0-based 章列下标（`episode.index`）：
 * 1. 精确命中 `episode.id` 永远最优先（兼容 `e0` / `ep-1` / UUID 等任意集 ID）；
 * 2. 兜底识别常见自然序号表达（`ch-1` / `chapter-1` / `第1章` / `第1集` / `ep-1` / 纯数字）。
 */
function resolveChapterIndexForPoint(
  refId: string,
  unit: EmotionCurve['unit'],
  episodeById: ReadonlyMap<string, EpisodeOutline>,
  numericIsZeroBased: boolean,
): number | null {
  const trimmed = refId.trim();
  if (!trimmed) return null;

  const exactEpisode = episodeById.get(trimmed);
  if (exactEpisode && isValidChapterIndex(exactEpisode.index)) {
    return exactEpisode.index;
  }

  const chapterMatch = /^(?:ch|chapter)[-_:\s]*0*(\d+)$/i.exec(trimmed);
  if (chapterMatch) {
    return parseOrdinalToZeroBased(chapterMatch[1]!, false);
  }

  const cjkMatch = /^第\s*0*(\d+)\s*[章集回]$/.exec(trimmed);
  if (cjkMatch) {
    return parseOrdinalToZeroBased(cjkMatch[1]!, false);
  }

  if (unit === 'episode') {
    const epMatch = /^(?:ep|episode)[-_:\s]*0*(\d+)$/i.exec(trimmed);
    if (epMatch) {
      return parseOrdinalToZeroBased(epMatch[1]!, false);
    }
    const shortEpMatch = /^e(\d+)$/i.exec(trimmed);
    if (shortEpMatch) {
      return parseOrdinalToZeroBased(shortEpMatch[1]!, numericIsZeroBased);
    }
  }

  if (/^\d+$/.test(trimmed)) {
    return parseOrdinalToZeroBased(trimmed, numericIsZeroBased);
  }

  return null;
}

function resolvePhaseIdForActPoint(refId: string, phases: readonly OutlinePhase[]): string | null {
  const trimmed = refId.trim();
  if (!trimmed) return null;
  const direct = phases.find((p) => p.id === trimmed);
  if (direct) return direct.id;

  const ordinalMatch =
    /^(?:act|phase|vol|volume)[-_:\s]*0*(\d+)$/i.exec(trimmed) ??
    /^第\s*0*(\d+)\s*[卷幕]$/.exec(trimmed);
  if (ordinalMatch) {
    const idx = Number.parseInt(ordinalMatch[1]!, 10) - 1;
    if (idx >= 0 && idx < phases.length) return phases[idx]!.id;
  }
  return null;
}

function normalizeValidEpisodes(rawEpisodes: readonly unknown[] | undefined): EpisodeOutline[] {
  if (!Array.isArray(rawEpisodes)) return [];
  const valid: EpisodeOutline[] = [];
  for (const item of rawEpisodes) {
    const parsed = episodeOutlineSchema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  return valid;
}

/**
 * 全粒度情绪曲线投影器（Wave 8 P0-10b）：
 * - `unit === 'scene'`：按 `node.id` 精确匹配（不污染章列头，100% 保持原场级语义）。
 * - `unit === 'chapter' | 'episode'`：同时产出 `byChapter`（驱动章列头蓄水条，空章亦可渲染）
 *   与 `byNode`（通过 `resolveSceneChapterRange` / `episodeId` / `presentationOrder.chapter` 投影到该章全部场景卡）。
 * - `unit === 'act'`：按分卷 `phase.id` → `episode.phase_ref` 展开至对应章列与场景卡。
 *
 * 纯函数、确定性、对半水合/畸形输入静默容错。
 */
export function resolveEmotionPointsForTimeline(
  curve: EmotionCurve | undefined,
  nodes: readonly SceneNode[] | undefined,
  rawEpisodes?: readonly unknown[],
  phases?: readonly OutlinePhase[],
): ResolvedTimelineEmotions {
  const byNode = new Map<string, EmotionPoint>();
  const byChapter = new Map<number, EmotionPoint>();
  if (!curve || curve.points.length === 0) return { byNode, byChapter };

  const byRefId = new Map<string, EmotionPoint>();
  for (const point of curve.points) {
    byRefId.set(point.refId, point);
  }

  const safeNodes = Array.isArray(nodes) ? nodes : [];
  if (curve.unit === 'scene') {
    for (const point of curve.points) {
      byNode.set(point.refId, point);
    }
    return { byNode, byChapter };
  }

  const episodes = normalizeValidEpisodes(rawEpisodes);
  const episodeById = new Map<string, EpisodeOutline>();
  const episodeByIndex = new Map<number, EpisodeOutline>();
  for (const ep of episodes) {
    episodeById.set(ep.id, ep);
    episodeByIndex.set(ep.index, ep);
  }

  const numericIsZeroBased = curve.points.some((p) => /^(?:e)?0$/i.test(p.refId.trim()));

  if (curve.unit === 'act') {
    const safePhases = Array.isArray(phases) ? phases : [];
    for (const point of curve.points) {
      const phaseId = resolvePhaseIdForActPoint(point.refId, safePhases);
      if (!phaseId) continue;
      for (const ep of episodes) {
        if (ep.phase_ref === phaseId && isValidChapterIndex(ep.index) && !byChapter.has(ep.index)) {
          byChapter.set(ep.index, point);
        }
      }
    }
  } else {
    // chapter / episode granularity
    for (const point of curve.points) {
      const chapterIdx = resolveChapterIndexForPoint(
        point.refId,
        curve.unit,
        episodeById,
        numericIsZeroBased,
      );
      if (chapterIdx !== null) {
        byChapter.set(chapterIdx, point);
      }
    }
  }

  // Project onto every scene node (direct node.id match still wins if present).
  for (const node of safeNodes) {
    const directNodePoint = byRefId.get(node.id);
    if (directNodePoint) {
      byNode.set(node.id, directNodePoint);
      continue;
    }

    if (node.episodeId) {
      const directEpPoint = byRefId.get(node.episodeId);
      if (directEpPoint) {
        byNode.set(node.id, directEpPoint);
        continue;
      }
    }

    if (Array.isArray(node.presentationSpans)) {
      let spanMatch: EmotionPoint | undefined;
      for (const span of node.presentationSpans) {
        if (span && typeof span === 'object' && typeof span.episodeId === 'string') {
          const hit = byRefId.get(span.episodeId);
          if (hit) {
            spanMatch = hit;
            break;
          }
        }
      }
      if (spanMatch) {
        byNode.set(node.id, spanMatch);
        continue;
      }
    }

    const range = resolveSceneChapterRange(node, episodeById, episodeByIndex);
    if (range) {
      for (let c = range.colStart; c <= range.colEnd; c++) {
        const chapterPoint = byChapter.get(c);
        if (chapterPoint) {
          byNode.set(node.id, chapterPoint);
          break;
        }
      }
      continue;
    }

    // Fallback when episode_outlines is absent/incomplete: match node.presentationOrder.chapter directly.
    const rawChapter = node.presentationOrder?.chapter;
    if (typeof rawChapter === 'number' && isValidChapterIndex(rawChapter)) {
      const chapterPoint = byChapter.get(rawChapter);
      if (chapterPoint) {
        byNode.set(node.id, chapterPoint);
      }
    }
  }

  return { byNode, byChapter };
}
