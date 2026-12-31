/**
 * 世界面板纯函数层（W11d 拆分，task 09-29 design §16.7）：分组 / 过滤投影 + 「人话化」标签。
 *
 * 人话化纪律（design §16.4「技术原文换成人话，原文放提示」）：
 * - 故事时间 `t=12` → 「第 12 时点」（timePointLabel）。
 * - 变更路径（JSON Pointer）首段按已知键映射（i18n `worldState.pathLabels.*`），后续段原样或
 *   解析为主体名（`subject:<id>` 段 / 恰为已登记主体 id 的段）；首段未知 → 整条保留原文
 *   （不猜——开放 schema 的自造键是数据，猜错比露原文更糟）。
 * - 变更操作 op 按 i18n 映射（increment 按值正负分「增加 / 减少」）；未知 op 保留原文。
 * - 原文（路径 / op / 主体标识）只进 title 提示，由调用方拼。
 *
 * t 缺键回落裸键名（useI18n 既有特性）当探针判「已知键」——与 layerLabel 同款口径。
 */
import type { WorldAnchorRow, WorldSubjectRow } from '@closure/shared-contracts';
import { unescapePointerSegment } from './worldPatchValue';

/** i18n 译者面（useI18n.t 的结构类型——子组件 prop 传递用）。 */
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** 主体开放 type 中的已知展示名键（未知 type 回落原字符串——subject type 无枚举）。 */
const KNOWN_SUBJECT_TYPES = [
  'character',
  'group',
  'item',
  'faction',
  'quest',
  'location',
  'organization',
  'entity',
  'golden_finger',
  'rule',
  'lore',
  'concept',
] as const;

export function subjectTypeLabel(type: string, t: Translate): string {
  if ((KNOWN_SUBJECT_TYPES as readonly string[]).includes(type)) {
    const label = t(`worldState.typeLabels.${type}`);
    if (label !== `worldState.typeLabels.${type}`) return label;
  }
  const fallback: Record<string, string> = {
    golden_finger: '金手指',
    rule: '规则',
    lore: '设定',
    concept: '设定',
  };
  return fallback[type] ?? type;
}

export function axisLabel(axis: string, t: Translate): string {
  return t(`worldState.axisLabels.${axis}`);
}

/** 主体显示名（name 缺省回落 id——无卡锚主体常态）。 */
export function subjectDisplayName(subject: WorldSubjectRow): string {
  return subject.name && subject.name.length > 0 ? subject.name : subject.id;
}

/** 「第 N 时点」。 */
export function timePointLabel(storyTime: number, t: Translate): string {
  return t('worldState.timePoint', { t: storyTime });
}

/** 有锚点名时「入学首日 · 第 3 时点」，否则「第 3 时点」。 */
export function timePointNamed(
  label: string | undefined | null,
  storyTime: number,
  t: Translate,
): string {
  return label
    ? t('worldState.timePointNamed', { label, t: storyTime })
    : timePointLabel(storyTime, t);
}

/** 已知键探针：t 缺键回落裸键名 → 视为未知。 */
function knownLabel(key: string, t: Translate): string | null {
  const label = t(key);
  return label === key ? null : label;
}

const SUBJECT_SEGMENT_PREFIX = 'subject:';

/**
 * 变更路径人话化（纯函数）。`/suspects/小关的动机` → 「怀疑 · 小关的动机」；
 * `/relationship/subject:character:shen-yan` → 「关系 · 沈砚」；首段未知 → 原文。
 */
export function humanizeWorldPath(
  path: string,
  t: Translate,
  resolveSubjectName: (subjectId: string) => string | undefined,
): string {
  if (typeof path !== 'string' || path.length === 0) return '';
  const cleaned = path.startsWith('/') ? path.slice(1) : path;
  const segments = cleaned.split('/').map(unescapePointerSegment).filter(Boolean);
  if (segments.length === 0) return '';
  const first = segments[0]!;
  const head = knownLabel(`worldState.pathLabels.${first}`, t);
  if (head === null) {
    return segments.map((s) => resolveSubjectName(s) ?? s.replace(/_/g, ' ')).join(' · ');
  }
  const rest = segments
    .slice(1)
    .filter((seg) => seg.length > 0)
    .map((seg) => {
      if (seg.startsWith(SUBJECT_SEGMENT_PREFIX)) {
        const id = seg.slice(SUBJECT_SEGMENT_PREFIX.length);
        return resolveSubjectName(id) ?? id;
      }
      return resolveSubjectName(seg) ?? seg;
    });
  return [head, ...rest].join(' · ');
}

/** 变更操作人话化：increment 负值 → 「减少」；未知 op 原文。 */
export function worldOpLabel(op: string, value: unknown, t: Translate): string {
  const key = op === 'increment' && typeof value === 'number' && value < 0 ? 'decrement' : op;
  return knownLabel(`worldState.opLabels.${key}`, t) ?? op;
}

export type SubjectGroup = {
  type: string;
  label: string;
  rows: WorldSubjectRow[];
};

/**
 * 主体列表分组投影（纯函数）：搜索词即时过滤（name/id 不区分大小写包含）→ type
 * 分组（组序 = subjects 数组首遇序，稳定）→ 组内 lastStoryTime 降序（null = 登记
 * 未写沉底，契约注释「主体选择区沉底呈现」）。
 */
export function groupSubjects(
  subjects: WorldSubjectRow[],
  search: string,
  t: Translate,
): SubjectGroup[] {
  const q = search.trim().toLowerCase();
  const groups = new Map<string, WorldSubjectRow[]>();
  for (const s of subjects) {
    if (q) {
      const name = subjectDisplayName(s).toLowerCase();
      if (!name.includes(q) && !s.id.toLowerCase().includes(q)) continue;
    }
    const list = groups.get(s.type) ?? [];
    list.push(s);
    groups.set(s.type, list);
  }
  const result: SubjectGroup[] = [];
  for (const [type, rows] of groups) {
    rows.sort((a, b) => {
      // null 沉底（无任何变更的主体排在组末）；数值降序 = 最近活跃优先。
      if (a.lastStoryTime === null) return 1;
      if (b.lastStoryTime === null) return -1;
      return b.lastStoryTime - a.lastStoryTime;
    });
    result.push({ type, label: subjectTypeLabel(type, t), rows });
  }
  return result;
}

/**
 * 活跃主体条投影（纯函数）：lastStoryTime 落在最新时点前一格窗口内的主体，最近
 * 优先，至多 6 枚（mockup v3 语义）。latestT null（空库）时无活跃条。
 */
export function pickActiveSubjects(
  subjects: WorldSubjectRow[],
  latestT: number | null,
): WorldSubjectRow[] {
  if (latestT === null) return [];
  return subjects
    .filter(
      (s) =>
        s.lastStoryTime !== null && s.lastStoryTime >= latestT - 1 && s.lastStoryTime <= latestT,
    )
    .sort((a, b) => (b.lastStoryTime ?? 0) - (a.lastStoryTime ?? 0))
    .slice(0, 6);
}

/**
 * 时点搜索（W11d：搜索作用于当前分段）：锚点名 / 场景标题 / 章范围不区分大小写包含，
 * 或搜索词恰为时点数字（「12」命中第 12 时点）。空搜索词原样返回。
 */
export function filterAnchors(
  anchors: readonly WorldAnchorRow[],
  search: string,
): readonly WorldAnchorRow[] {
  const q = search.trim().toLowerCase();
  if (!q) return anchors;
  return anchors.filter(
    (a) =>
      String(a.t) === q ||
      (a.label ?? '').toLowerCase().includes(q) ||
      (a.title ?? '').toLowerCase().includes(q) ||
      (a.epRange ?? '').toLowerCase().includes(q),
  );
}
