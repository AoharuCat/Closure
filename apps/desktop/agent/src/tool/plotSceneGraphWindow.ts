import { sliceUtf8Head, utf8ByteLength } from '@closure/shared-contracts';
import {
  formatOutlineWindow,
  hasExplicitPlotWindow,
  type PlotWindowOptions,
  type PlotWindowResult,
} from './plotWindowFormatter';

type Rec = Record<string, unknown>;

const MAX_BYTES = 32_000;
const AUTO_EPS = 4;
const AUTO_BYTES = 24_000;

const asStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const asRec = (v: unknown): Rec | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : null;
const clip = (t: string, n: number) => {
  const s = t.replace(/\s+/g, ' ').trim();
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`;
};

function resolveSceneItems(obj: Rec): { key: 'nodes' | 'scenes'; items: Rec[] } | null {
  if (Array.isArray(obj.nodes)) {
    return { key: 'nodes', items: obj.nodes.map(asRec).filter((x): x is Rec => x !== null) };
  }
  if (Array.isArray(obj.scenes)) {
    return { key: 'scenes', items: obj.scenes.map(asRec).filter((x): x is Rec => x !== null) };
  }
  return null;
}

const sceneNodeId = (sc: Rec) => asStr(sc.id) ?? asStr(sc.sceneId);
const sceneEpId = (sc: Rec) => asStr(sc.episodeId) ?? asStr(sc.episode_id) ?? 'unassigned';

function formatCompactSceneLine(sc: Rec): string {
  const id = sceneNodeId(sc) ?? 'unknown';
  const ep = sceneEpId(sc);
  const title = asStr(sc.title) ?? asStr(sc.name);
  const beat =
    asStr(sc.beat) ??
    asStr(sc.core_event) ??
    asStr(sc.goal) ??
    asStr(sc.summary) ??
    asStr(sc.conflict) ??
    asStr(sc.purpose);
  return `- ${id} | ${ep}${title ? ` | ${clip(title, 24)}` : ''}${beat ? ` | ${clip(beat, 36)}` : ''}`;
}

function resolveTargetEpPositions(
  epIds: readonly string[],
  o: PlotWindowOptions,
  matchedScene?: Rec,
): { positions: Set<number>; centerPos: number | undefined } {
  if (
    o.compact &&
    !matchedScene &&
    !o.targetSceneId &&
    o.fromEpisodeIndex === undefined &&
    o.toEpisodeIndex === undefined &&
    !o.phaseId &&
    o.volumeIndex === undefined
  ) {
    return { positions: new Set(), centerPos: undefined };
  }
  if (o.fromEpisodeIndex !== undefined || o.toEpisodeIndex !== undefined) {
    const lo = o.fromEpisodeIndex ?? -Infinity;
    const hi = o.toEpisodeIndex ?? Infinity;
    const out = new Set<number>();
    epIds.forEach((id, i) => {
      const m = /(\d+)$/.exec(id);
      const num = m ? Number.parseInt(m[1]!, 10) : i + 1;
      if (num >= lo && num <= hi) out.add(i);
    });
    const sorted = [...out].sort((a, b) => a - b);
    const centerPos = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : undefined;
    return { positions: out, centerPos };
  }
  let center = 0;
  if (matchedScene) {
    const found = epIds.indexOf(sceneEpId(matchedScene));
    center = found >= 0 ? found : 0;
  } else if (o.targetEpisodeId) {
    const found = epIds.indexOf(o.targetEpisodeId);
    center = found >= 0 ? found : 0;
  } else if (o.targetEpisodeIndex !== undefined) {
    const found = epIds.findIndex((id, i) => {
      const m = /(\d+)$/.exec(id);
      return (m ? Number.parseInt(m[1]!, 10) : i + 1) === o.targetEpisodeIndex;
    });
    center = found >= 0 ? found : Math.min(epIds.length - 1, Math.max(0, o.targetEpisodeIndex - 1));
  }
  const out = new Set<number>();
  for (let p = Math.max(0, center - 1); p <= Math.min(epIds.length - 1, center + 1); p += 1) {
    out.add(p);
  }
  return { positions: out, centerPos: epIds.length > 0 ? center : undefined };
}

export function formatSceneGraphWindow(
  raw: string,
  opts: PlotWindowOptions = {},
  maxBytes = MAX_BYTES,
): PlotWindowResult {
  const rawBytes = utf8ByteLength(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const out = rawBytes <= maxBytes ? raw : sliceUtf8Head(raw, maxBytes);
    return { output: out, windowed: rawBytes > maxBytes, totalBytes: utf8ByteLength(out) };
  }
  const obj = asRec(parsed);
  const resolved = obj ? resolveSceneItems(obj) : null;
  if (!obj || !resolved) {
    const s = JSON.stringify(parsed);
    const out = utf8ByteLength(s) <= maxBytes ? s : sliceUtf8Head(s, maxBytes);
    return { output: out, windowed: rawBytes > maxBytes, totalBytes: utf8ByteLength(out) };
  }
  const { items } = resolved;
  const epIds = [...new Set(items.map(sceneEpId))];
  const matchedScene = opts.targetSceneId
    ? items.find((sc) => sceneNodeId(sc) === opts.targetSceneId)
    : undefined;
  if (!hasExplicitPlotWindow(opts) && epIds.length <= AUTO_EPS && rawBytes <= AUTO_BYTES) {
    return { output: raw, windowed: false, totalBytes: rawBytes, totalEpisodes: epIds.length };
  }
  const { positions: targetPositions, centerPos } = resolveTargetEpPositions(
    epIds,
    opts,
    matchedScene,
  );
  const expandedEpSet = new Set([...targetPositions].map((p) => epIds[p]!));
  const detailItems = items.filter((sc) => expandedEpSet.has(sceneEpId(sc)));
  const compactItems = items.filter((sc) => !expandedEpSet.has(sceneEpId(sc)));
  const sceneMissNote =
    opts.targetSceneId && !matchedScene ? `（当前可见范围内未命中场次 ${opts.targetSceneId}）` : '';
  const render = (expList: Rec[], restList: Rec[], includeEdges: boolean, maxDetailLen: number) => {
    const parts = [
      `# 场景结构（窗口视图：共 ${items.length} 场 / ${epIds.length} 集，展开 ${expList.length} 场${matchedScene ? `，聚焦场次 ${opts.targetSceneId}` : ''}）${sceneMissNote}`,
    ];
    if (expList.length > 0) {
      const json = JSON.stringify(expList, null, 2);
      parts.push(
        '## 当前/目标邻域完整分场',
        utf8ByteLength(json) <= maxDetailLen
          ? json
          : `${sliceUtf8Head(json, maxDetailLen)}\n…（邻域分场详情已按预算收敛）`,
      );
    }
    if (restList.length > 0) {
      parts.push(['## 其余分场单行索引', ...restList.map(formatCompactSceneLine)].join('\n'));
    }
    if (includeEdges && Array.isArray(obj.edges) && obj.edges.length > 0) {
      const keptIds = new Set(expList.map((s) => asStr(s.id)).filter(Boolean));
      const relEdges = obj.edges.filter((e) => {
        const er = asRec(e);
        return er && keptIds.has(asStr(er.from)) && keptIds.has(asStr(er.to));
      });
      if (relEdges.length > 0) parts.push(`## 邻域连边\n${JSON.stringify(relEdges)}`);
    }
    return parts.join('\n\n');
  };
  let best = '';
  let expandedCount = detailItems.length;
  const centerEp =
    (centerPos !== undefined ? epIds[centerPos] : undefined) ??
    opts.targetEpisodeId ??
    epIds[Math.floor(epIds.length / 2)] ??
    epIds[0];
  const centerOnly = detailItems.filter((sc) => sceneEpId(sc) === centerEp);
  const attempts: Array<readonly [Rec[], Rec[], boolean, number]> = [
    [detailItems, compactItems, true, Math.max(2_000, maxBytes - 4_000)],
    [detailItems, compactItems, false, Math.max(1_500, Math.floor(maxBytes * 0.65))],
    [
      centerOnly,
      items.filter((sc) => sceneEpId(sc) !== centerEp),
      false,
      Math.floor(maxBytes * 0.5),
    ],
  ];
  if (matchedScene) {
    attempts.push([
      [matchedScene],
      items.filter((sc) => sc !== matchedScene),
      false,
      Math.floor(maxBytes * 0.5),
    ]);
  }
  attempts.push([[], items, false, 0]);
  for (const [expList, restList, incEdges, budget] of attempts) {
    best = render(expList, restList, incEdges, budget);
    expandedCount = expList.length;
    if (utf8ByteLength(best) <= maxBytes) break;
  }
  if (utf8ByteLength(best) > maxBytes) best = sliceUtf8Head(best, maxBytes);
  return {
    output: best,
    windowed: true,
    totalBytes: utf8ByteLength(best),
    totalEpisodes: epIds.length,
    expandedEpisodes: expandedCount,
  };
}

export interface BundleWindowSection {
  readonly label: string;
  readonly toolId: string;
  readonly rawOutput: string;
  readonly headerSuffix?: string;
  readonly preserveVerbatim?: boolean;
}

export function formatPlotBundleWindow(
  sections: readonly BundleWindowSection[],
  opts: PlotWindowOptions = {},
  maxBytes = MAX_BYTES,
): PlotWindowResult {
  const joinedRaw = sections
    .map((s) => `## ${s.label}（${s.toolId}${s.headerSuffix ?? ''}）\n${s.rawOutput}`)
    .join('\n\n');
  const rawBytes = utf8ByteLength(joinedRaw);
  if (rawBytes <= AUTO_BYTES && !hasExplicitPlotWindow(opts)) {
    return { output: joinedRaw, windowed: false, totalBytes: rawBytes };
  }
  const perSectionCap = Math.max(
    1_200,
    Math.floor((maxBytes - 800) / Math.max(1, sections.length)),
  );
  const renderSection = (s: BundleWindowSection, cap: number, compact: boolean) => {
    let body = s.rawOutput;
    if (!s.preserveVerbatim) {
      const subOpts = compact ? { ...opts, compact: true } : opts;
      if (s.toolId === 'outline_read') {
        body = formatOutlineWindow(body, subOpts, compact ? cap : Math.min(cap * 2, 8_000)).output;
      } else if (s.toolId === 'scene_graph_read') {
        body = formatSceneGraphWindow(
          body,
          subOpts,
          compact ? cap : Math.min(cap * 3, 12_000),
        ).output;
      } else if (utf8ByteLength(body) > cap) {
        body = `${sliceUtf8Head(body, Math.max(120, cap - 60))}\n…（已按 bundle 预算收敛）`;
      }
    }
    return `## ${s.label}（${s.toolId}${s.headerSuffix ?? ''}）\n${body}`;
  };
  let out = sections.map((s) => renderSection(s, perSectionCap, false)).join('\n\n');
  if (utf8ByteLength(out) > maxBytes) {
    const tightCap = Math.max(600, Math.floor((maxBytes - 600) / Math.max(1, sections.length)));
    out = sections.map((s) => renderSection(s, tightCap, true)).join('\n\n');
  }
  if (utf8ByteLength(out) > maxBytes) out = sliceUtf8Head(out, maxBytes);
  return { output: out, windowed: true, totalBytes: utf8ByteLength(out) };
}

export function formatPlotBundleFromOutcomes(
  entries: ReadonlyArray<{
    label: string;
    outcome: {
      ok: boolean;
      toolId: string;
      result?: { output: string };
      error?: string;
    };
    sourceChanged: boolean;
    guidance: string;
  }>,
  opts: PlotWindowOptions,
): PlotWindowResult {
  return formatPlotBundleWindow(
    entries.map(({ label, outcome, sourceChanged, guidance }) => {
      if (!outcome.result) {
        const body = outcome.error ?? '调用失败';
        return {
          label,
          toolId: outcome.toolId,
          headerSuffix: '：失败',
          rawOutput: sourceChanged ? guidance : body,
          preserveVerbatim: sourceChanged,
        };
      }
      return {
        label,
        toolId: outcome.toolId,
        headerSuffix: outcome.ok && !sourceChanged ? '' : '（受限/失败）',
        rawOutput: sourceChanged ? guidance : outcome.result.output || '（空返回）',
        preserveVerbatim: sourceChanged,
      };
    }),
    opts,
  );
}

export function buildPlotBundleTasks(input: {
  resolvedBundleHorizon: boolean;
  explicitHorizon?: boolean;
  episodeId?: string;
  sceneId?: string;
  promiseProjection?: string;
  characterId?: string;
  refId?: string;
  artifactKey?: string;
}): Array<{ label: string; toolId: string; params: Record<string, unknown> }> {
  const {
    resolvedBundleHorizon,
    explicitHorizon,
    episodeId,
    sceneId,
    promiseProjection,
    characterId,
    refId,
    artifactKey,
  } = input;
  const tasks: Array<{ label: string; toolId: string; params: Record<string, unknown> }> = [
    { label: '总大纲', toolId: 'outline_read', params: {} },
    {
      label: '多线场景结构',
      toolId: 'scene_graph_read',
      params: {
        ...(resolvedBundleHorizon
          ? { chapterTimeHorizon: true }
          : explicitHorizon === false
            ? { chapterTimeHorizon: false }
            : {}),
        ...(episodeId ? { episodeId } : {}),
      },
    },
    {
      label: '伏笔与承诺',
      toolId: 'query_promise',
      params: {
        ...(sceneId ? { sceneId } : {}),
        ...(episodeId ? { episodeId } : {}),
        ...(promiseProjection ? { projection: promiseProjection } : {}),
      },
    },
    { label: '情绪曲线', toolId: 'emotion_curve_read', params: sceneId ? { sceneId } : {} },
    { label: '成长曲线', toolId: 'growth_curve_read', params: characterId ? { characterId } : {} },
    { label: '节奏曲线', toolId: 'pacing_curve_read', params: refId ? { refId } : {} },
  ];
  if (episodeId) {
    tasks.push({
      label: '跨章反馈账本',
      toolId: 'feedback_ledger_read',
      params: { episodeId, ...(artifactKey ? { artifactKey } : {}) },
    });
  }
  return tasks;
}
