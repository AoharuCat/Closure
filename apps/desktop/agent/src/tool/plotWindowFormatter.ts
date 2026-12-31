import { sliceUtf8Head, utf8ByteLength } from '@closure/shared-contracts';

export interface PlotWindowOptions {
  readonly volumeIndex?: number;
  readonly phaseId?: string;
  readonly fromEpisodeIndex?: number;
  readonly toEpisodeIndex?: number;
  readonly compact?: boolean;
  readonly targetEpisodeId?: string;
  readonly targetEpisodeIndex?: number;
  readonly targetSceneId?: string;
}

export interface PlotWindowResult {
  readonly output: string;
  readonly windowed: boolean;
  readonly totalBytes: number;
  readonly totalEpisodes?: number;
  readonly expandedEpisodes?: number;
}

type Rec = Record<string, unknown>;
type Outcome = {
  ok: boolean;
  toolId: string;
  result?: { title: string; output: string; metadata?: Rec };
  error?: string;
};

const MAX_BYTES = 32_000;
const AUTO_EPS = 4;
const AUTO_BYTES = 24_000;
const CC_KEYS = [
  ['起因', 'inciting_cause'],
  ['导火索', 'trigger_fuse'],
  ['阻力升级', 'obstacle_escalation'],
  ['破局手段', 'solution_means'],
  ['反转', 'twist_type'],
  ['结算', 'payoff_settlement'],
] as const;

const asInt = (v: unknown) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : undefined;
const asStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const asRec = (v: unknown): Rec | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
const strList = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];
const clip = (t: string, n: number) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`;
};
const epIdx = (ep: Rec, p: number) => asInt(ep.index) ?? p + 1;
const grpKey = (ep: Rec) =>
  asStr(ep.phase_ref) ?? asStr(ep.volume_id) ?? asStr(ep.unit_ref) ?? 'default';

export function extractPlotWindowOptions(
  params?: Rec,
  extra?: Rec,
  fb?: { episodeId?: string; episodeIndex?: number; sceneId?: string },
): PlotWindowOptions {
  const pick = (k: string) => (extra?.[k] !== undefined ? extra[k] : params?.[k]);
  const out: Rec = {};
  for (const k of ['volumeIndex', 'fromEpisodeIndex', 'toEpisodeIndex'] as const) {
    const n = asInt(pick(k));
    if (n !== undefined) out[k] = n;
  }
  const phaseId = asStr(pick('phaseId'));
  const targetId = asStr(pick('episodeId')) ?? fb?.episodeId;
  const targetSceneId = asStr(pick('sceneId')) ?? fb?.sceneId;
  if (phaseId) out.phaseId = phaseId;
  if (pick('compact') === true) out.compact = true;
  if (targetId) out.targetEpisodeId = targetId;
  if (fb?.episodeIndex !== undefined) out.targetEpisodeIndex = fb.episodeIndex;
  if (targetSceneId) out.targetSceneId = targetSceneId;
  return out as PlotWindowOptions;
}

export const hasExplicitPlotWindow = (o: PlotWindowOptions) =>
  o.volumeIndex !== undefined ||
  o.phaseId !== undefined ||
  o.fromEpisodeIndex !== undefined ||
  o.toEpisodeIndex !== undefined ||
  o.compact === true;

function formatVolumeSummary(eps: readonly Rec[]): string {
  const g = new Map<string, { min: number; max: number; count: number; title?: string }>();
  eps.forEach((ep, p) => {
    const k = grpKey(ep);
    const i = epIdx(ep, p);
    const t = asStr(ep.phase_title) ?? asStr(ep.volume_title);
    const cur = g.get(k);
    if (!cur) g.set(k, { min: i, max: i, count: 1, title: t });
    else {
      cur.min = Math.min(cur.min, i);
      cur.max = Math.max(cur.max, i);
      cur.count += 1;
      if (!cur.title && t) cur.title = t;
    }
  });
  return [
    '## 全书卷目录摘要',
    ...[...g.entries()].map(
      ([k, v]) =>
        `- [${k}]${v.title ? ` ${v.title}` : ''}（${v.min === v.max ? `#${v.min}` : `#${v.min}-#${v.max}`}，共 ${v.count} 集）`,
    ),
  ].join('\n');
}

function formatDetailedEp(ep: Rec, p: number, max: number): string {
  const title = asStr(ep.title);
  const lines = [
    `### ${asStr(ep.id) ?? 'unknown'} #${epIdx(ep, p)}${title ? ` 《${title}》` : ''}`,
  ];
  for (const [k, v] of [
    ['摘要', ep.summary],
    ['写作目的', ep.purpose],
    ['核心事件', ep.core_event],
    ['戏剧预算', ep.dramaticBudget],
    ['章末钩子', ep.hook],
  ] as const) {
    const s = asStr(v);
    if (s) lines.push(`- ${k}：${clip(s, max)}`);
  }
  const unit = [
    asStr(ep.unit_ref) && `unit=${asStr(ep.unit_ref)}`,
    asStr(ep.unit_phase) && `phase=${asStr(ep.unit_phase)}`,
  ]
    .filter(Boolean)
    .join(' / ');
  if (unit) lines.push(`- 单元坐标：${unit}`);
  const cc = asRec(ep.conflict_chain);
  if (cc) {
    const parts = CC_KEYS.flatMap(([l, k]) =>
      asStr(cc[k]) ? [`${l}=${clip(asStr(cc[k])!, Math.min(80, max))}`] : [],
    );
    if (parts.length) lines.push(`- 冲突链：${parts.join(' → ')}`);
  }
  for (const [l, arr, sep] of [
    ['关联场次', strList(ep.sceneRefs).slice(0, 12), '、'],
    ['情绪拍点', strList(ep.emotional_beats), ' → '],
    ['节奏拍点', strList(ep.pacing_beats), ' → '],
    ['伏笔', strList(ep.foreshadowing), '；'],
    ['回收兑现', strList(ep.payoffs), '；'],
  ] as const) {
    if (arr.length) lines.push(`- ${l}：${clip(arr.map((x) => x.trim()).join(sep), max)}`);
  }
  return lines.join('\n');
}

function formatIndexLine(ep: Rec, p: number, snip: number): string {
  const title = asStr(ep.title);
  const b = asStr(ep.core_event) ?? asStr(ep.summary) ?? asStr(ep.purpose);
  return `- #${epIdx(ep, p)} ${asStr(ep.id) ?? 'unknown'}${title ? ` 《${clip(title, 24)}》` : ''}${snip > 0 && b ? ` | ${clip(b, snip)}` : ''}${snip > 0 && asStr(ep.unit_ref) ? ` | ${asStr(ep.unit_ref)}` : ''}`;
}

function resolveExpanded(eps: readonly Rec[], o: PlotWindowOptions): number[] {
  if (
    o.compact &&
    o.fromEpisodeIndex === undefined &&
    o.toEpisodeIndex === undefined &&
    !o.phaseId &&
    o.volumeIndex === undefined
  )
    return [];
  if (o.fromEpisodeIndex !== undefined || o.toEpisodeIndex !== undefined) {
    const lo = o.fromEpisodeIndex ?? -Infinity;
    const hi = o.toEpisodeIndex ?? Infinity;
    return eps.flatMap((ep, p) => (epIdx(ep, p) >= lo && epIdx(ep, p) <= hi ? [p] : []));
  }
  if (o.phaseId)
    return eps.flatMap((ep, p) =>
      (asStr(ep.phase_ref) ?? asStr(ep.unit_ref)) === o.phaseId ? [p] : [],
    );
  if (o.volumeIndex !== undefined) {
    const keys = [...new Set(eps.map(grpKey))];
    const target = keys[o.volumeIndex - 1] ?? keys[o.volumeIndex];
    return target ? eps.flatMap((ep, p) => (grpKey(ep) === target ? [p] : [])) : [];
  }
  let c = 0;
  if (o.targetEpisodeId)
    c = Math.max(
      0,
      eps.findIndex((e) => asStr(e.id) === o.targetEpisodeId),
    );
  else if (o.targetEpisodeIndex !== undefined)
    c = Math.max(
      0,
      eps.findIndex((e, p) => epIdx(e, p) === o.targetEpisodeIndex),
    );
  return Array.from(
    { length: Math.max(0, Math.min(eps.length - 1, c + 2) - Math.max(0, c - 2) + 1) },
    (_, i) => Math.max(0, c - 2) + i,
  );
}

export function formatEpisodesWindow(
  eps: readonly Rec[],
  raw: string,
  opts: PlotWindowOptions = {},
  maxBytes = MAX_BYTES,
): PlotWindowResult {
  const rawBytes = utf8ByteLength(raw);
  if (!hasExplicitPlotWindow(opts) && eps.length <= AUTO_EPS && rawBytes <= AUTO_BYTES)
    return { output: raw, windowed: false, totalBytes: rawBytes, totalEpisodes: eps.length };
  const exp = resolveExpanded(eps, opts);
  const ctr = exp[Math.floor(exp.length / 2)] ?? 0;
  const render = (pos: number[], fc: number, sc: number) => {
    const set = new Set(pos);
    const parts = [
      `# 集大纲（窗口视图：全书 ${eps.length} 集，完整展开 ${pos.length} 集）`,
      formatVolumeSummary(eps),
    ];
    if (pos.length)
      parts.push(
        ['## 当前/目标窗口完整细纲', ...pos.map((p) => formatDetailedEp(eps[p]!, p, fc))].join(
          '\n\n',
        ),
      );
    const rest = eps.flatMap((_, p) => (set.has(p) ? [] : [p]));
    if (rest.length)
      parts.push(
        ['## 其余集单行索引', ...rest.map((p) => formatIndexLine(eps[p]!, p, sc))].join('\n'),
      );
    return parts.join('\n\n');
  };
  let best = raw;
  let bestCount = exp.length;
  for (const [pos, fc, sc] of [
    [exp, 240, 42],
    [exp, 140, 20],
    [exp, 100, 0],
    [exp.filter((p) => Math.abs(p - ctr) <= 1), 100, 0],
    [exp.length ? [ctr] : [], 80, 0],
    [[], 0, 0],
  ] as const) {
    best = render([...pos], fc, sc);
    bestCount = pos.length;
    if (utf8ByteLength(best) <= maxBytes) break;
  }
  if (utf8ByteLength(best) > maxBytes) best = sliceUtf8Head(best, maxBytes);
  return {
    output: best,
    windowed: true,
    totalBytes: utf8ByteLength(best),
    totalEpisodes: eps.length,
    expandedEpisodes: bestCount,
  };
}

export function formatOutlineWindow(
  raw: string,
  opts: PlotWindowOptions = {},
  maxBytes = MAX_BYTES,
): PlotWindowResult {
  const rawBytes = utf8ByteLength(raw);
  if (!hasExplicitPlotWindow(opts) && rawBytes <= AUTO_BYTES)
    return { output: raw, windowed: false, totalBytes: rawBytes };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const out = rawBytes <= maxBytes ? raw : sliceUtf8Head(raw, maxBytes);
    return { output: out, windowed: rawBytes > maxBytes, totalBytes: utf8ByteLength(out) };
  }
  const obj = asRec(parsed);
  if (!obj || !Array.isArray(obj.phases)) {
    const s = JSON.stringify(parsed);
    const out = utf8ByteLength(s) <= maxBytes ? s : sliceUtf8Head(s, maxBytes);
    return { output: out, windowed: true, totalBytes: utf8ByteLength(out) };
  }
  const phases = obj.phases as unknown[];
  const dir = phases.map((r, i) => {
    const p = asRec(r) ?? {};
    const u = Array.isArray(p.story_units) ? p.story_units.length : 0;
    const sum = asStr(p.summary) ?? asStr(p.goal);
    return `- #${i + 1} [${asStr(p.id) ?? `vol-${i + 1}`}] ${asStr(p.title) ?? asStr(p.name) ?? ''}${u ? `（${u} 单元）` : ''}${sum ? ` | ${clip(sum, 60)}` : ''}`;
  });
  const targetIdx =
    opts.volumeIndex !== undefined
      ? opts.volumeIndex >= 1 && opts.volumeIndex <= phases.length
        ? opts.volumeIndex - 1
        : opts.volumeIndex
      : -1;
  const sel = phases.filter((r, i) => {
    const p = asRec(r) ?? {};
    return opts.phaseId
      ? asStr(p.id) === opts.phaseId
      : opts.volumeIndex !== undefined
        ? i === targetIdx
        : opts.compact !== true && i === 0;
  });
  const lines = [
    `# 总大纲（窗口视图：共 ${phases.length} 卷/阶段，展开 ${sel.length} 项）`,
    '## 全书卷目录摘要',
    ...dir,
  ];
  if (sel.length) {
    const detail = JSON.stringify(sel, null, 2);
    const room = Math.max(0, maxBytes - utf8ByteLength(lines.join('\n')) - 120);
    lines.push(
      '## 展开卷详情',
      utf8ByteLength(detail) <= room
        ? detail
        : `${sliceUtf8Head(detail, room)}\n…（卷详情已按预算收敛）`,
    );
  }
  const joined = lines.join('\n');
  const out = utf8ByteLength(joined) > maxBytes ? sliceUtf8Head(joined, maxBytes) : joined;
  return { output: out, windowed: true, totalBytes: utf8ByteLength(out) };
}

import { formatSceneGraphWindow } from './plotSceneGraphWindow';
export {
  buildPlotBundleTasks,
  formatPlotBundleFromOutcomes,
  formatPlotBundleWindow,
  formatSceneGraphWindow,
  type BundleWindowSection,
} from './plotSceneGraphWindow';
export {
  PROMISE_ARC_AUTO_BYTES,
  PROMISE_ARC_MAX_BYTES,
  applyPromiseOrArcWindowToOutcome,
  formatArcWindow,
  formatPromiseWindow,
  type PromiseArcWindowOptions,
  type PromiseArcWindowResult,
} from './plotPromiseAndArcWindow';

export function applyPlotWindowToOutcome<T extends Outcome>(
  kind: 'episodes' | 'outline' | 'scene_graph',
  out: T,
  params?: Rec,
  extra?: Rec,
): T {
  if (!out.ok || !out.result || typeof out.result.output !== 'string') return out;
  const opts = extractPlotWindowOptions(params, extra, {
    episodeId: asStr(params?.episodeId),
    sceneId: asStr(params?.sceneId),
  });
  if (kind === 'episodes') {
    if (asStr(params?.episodeId)) return out;
    const eps = Array.isArray(out.result.metadata?.episodes)
      ? (out.result.metadata.episodes as Rec[])
      : undefined;
    const res = eps ? formatEpisodesWindow(eps, out.result.output, opts) : undefined;
    if (!res?.windowed) return out;
    const { episodes: _dropped, ...restMeta } = out.result.metadata ?? {};
    return {
      ...out,
      result: {
        ...out.result,
        output: res.output,
        metadata: {
          ...restMeta,
          windowed: true,
          totalEpisodes: res.totalEpisodes,
          expandedEpisodes: res.expandedEpisodes,
          totalBytes: res.totalBytes,
        },
      },
    };
  }
  const res =
    kind === 'scene_graph'
      ? formatSceneGraphWindow(out.result.output, opts)
      : formatOutlineWindow(out.result.output, opts);
  return res.windowed
    ? {
        ...out,
        result: {
          ...out.result,
          output: res.output,
          metadata: {
            ...out.result.metadata,
            windowed: true,
            totalBytes: res.totalBytes,
            ...(res.totalEpisodes !== undefined ? { totalEpisodes: res.totalEpisodes } : {}),
            ...(res.expandedEpisodes !== undefined
              ? { expandedEpisodes: res.expandedEpisodes }
              : {}),
          },
        },
      }
    : out;
}
