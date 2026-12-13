import { createHash } from 'node:crypto';
import { stableStringify } from '@closure/shared-contracts/atlas';
import { z } from 'zod';
import type { AtlasSyncCandidate } from '../tool/atlas-sync';
import type { LlmNodeDeps } from './llm-node';

export interface PostAcceptAtlasSemanticReviewContext {
  llmDeps: LlmNodeDeps;
  projectPath: string;
  sessionId?: string;
  episodeId?: string;
  chapterId?: string;
  artifacts: Readonly<Record<string, unknown>>;
  candidates: readonly AtlasSyncCandidate[];
}

export type AtlasReviewTarget = {
  collection: 'objects' | 'connections' | 'features';
  id: string;
};

export const ATLAS_SEMANTIC_REVIEW_SYSTEM_PROMPT = [
  '你是只读的《地点地图写后语义连贯性审核员》（atlas_sync_review）。',
  '你的唯一职责是对比「本轮已接受的新章正文/剧情摘要 + 待落图的地图命令变更 command + 现有地图 workspace 局部快照 + 已有前文剧情上下文」，判断本次地图自动变更是否与前文剧情或空间拓扑存在硬矛盾。',
  '判定准则：',
  '1. 若新章明确发生的正常剧情推进（例如原本完好的城门/桥梁在本章被炸毁、坍塌、封印，或新增不违背旧设定的局部空间细节）与现有地图状态衔接自然、不违背历史章节既成事实，输出 verdict="no-impact" 且 findings=[]。',
  '2. 若拟落图的变更与前文已确立剧情直接冲突（如前文已彻底毁灭的地点在无重建前提下被当作完好对象修改，或时间线/角色到达路径与旧章铁证矛盾），输出 verdict="impact"，并在 findings 中给出 code="old-plot-conflict"。',
  '3. 若拟落图的变更违背现有空间拓扑、距离/连通性或地图物理不变量，输出 verdict="impact"，并在 findings 中给出 code="spatial-conflict"。',
  '4. 若上下文不足以确认或存在无法消解的歧义，严禁猜测通过，必须输出 verdict="unknown" 并在 summary 中写明不确定原因。',
  '严格只输出一个 JSON 对象（禁止附加解释文字）：',
  '{"verdict":"no-impact"|"impact"|"unknown","summary":"简明审计结论","findings":[{"code":"old-plot-conflict"|"spatial-conflict"|"source-ambiguity"|"review-uncertain","target":{"collection":"objects"|"connections"|"features","id":"目标ID"},"message":"具体矛盾事实说明"}]}',
].join('\n');

export const llmAtlasSemanticReviewSchema = z.object({
  verdict: z.enum(['no-impact', 'impact', 'unknown']),
  summary: z.string().max(4096).optional().default(''),
  findings: z
    .array(
      z.object({
        code: z
          .enum(['old-plot-conflict', 'spatial-conflict', 'source-ambiguity', 'review-uncertain'])
          .optional(),
        target: z
          .object({
            collection: z.enum(['objects', 'connections', 'features']),
            id: z.string().min(1).max(256),
          })
          .optional(),
        message: z.string().min(1).max(4096),
      }),
    )
    .max(64)
    .optional()
    .default([]),
});

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeStableJson(value: unknown): string {
  try {
    return stableStringify(value);
  } catch {
    try {
      return JSON.stringify(value) ?? 'null';
    } catch {
      return String(value);
    }
  }
}

export function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

export function extractCommandReviewTargets(
  command: unknown,
  fallbackLocationObjectId?: string,
): { targets: AtlasReviewTarget[]; primaryTarget: AtlasReviewTarget } {
  const targets: AtlasReviewTarget[] = [];
  const seen = new Set<string>();
  const add = (collection: unknown, id: unknown) => {
    if (
      (collection === 'objects' || collection === 'connections' || collection === 'features') &&
      typeof id === 'string' &&
      id.trim().length > 0
    ) {
      const cleanId = id.trim().slice(0, 256);
      const key = `${collection}:${cleanId}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ collection, id: cleanId });
      }
    }
  };
  if (command && typeof command === 'object') {
    const cmd = command as {
      storyPatches?: Array<{ collection?: unknown; id?: unknown }>;
      deltas?: Array<{ collection?: unknown; id?: unknown }>;
    };
    if (Array.isArray(cmd.storyPatches)) {
      for (const patch of cmd.storyPatches) add(patch?.collection, patch?.id);
    }
    if (Array.isArray(cmd.deltas)) {
      for (const delta of cmd.deltas) add(delta?.collection, delta?.id);
    }
  }
  const fallbackId =
    typeof fallbackLocationObjectId === 'string' && fallbackLocationObjectId.trim().length > 0
      ? fallbackLocationObjectId.trim().slice(0, 256)
      : 'atlas-workspace';
  const primaryTarget: AtlasReviewTarget = targets[0] ?? { collection: 'objects', id: fallbackId };
  return { targets, primaryTarget };
}

export function buildFocusedDraftExcerpt(
  draftText: string,
  keywords: readonly string[],
  maxChars = 3000,
): string {
  const clean = draftText.trim();
  if (!clean) return '';
  if (clean.length <= maxChars) return clean;
  const paragraphs = clean
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const matched: string[] = [];
  const validKeywords = keywords.filter((k) => k.length >= 2);
  let budget = Math.floor(maxChars * 0.6);
  for (const p of paragraphs) {
    if (validKeywords.some((k) => p.includes(k))) {
      matched.push(p);
      budget -= p.length + 1;
      if (budget <= 0) break;
    }
  }
  const head = clean.slice(0, 900);
  const tail = clean.slice(-900);
  const parts = [
    head,
    ...(matched.length > 0 ? ['[命中地点/变更段落]', ...matched] : []),
    '[章节尾段]',
    tail,
  ];
  return parts.join('\n').slice(0, maxChars);
}

export function summarizeWorkspaceForSemanticReview(
  workspace: unknown,
  targets: readonly AtlasReviewTarget[],
): { summary: Record<string, unknown>; keywords: string[] } {
  const keywords: string[] = [];
  if (!workspace || typeof workspace !== 'object') {
    return { summary: { present: false }, keywords };
  }
  const ws = workspace as {
    projectId?: unknown;
    revision?: unknown;
    objects?: Record<string, Record<string, unknown>>;
    connections?: Record<string, Record<string, unknown>>;
    features?: Record<string, Record<string, unknown>>;
  };
  const objects = ws.objects && typeof ws.objects === 'object' ? ws.objects : {};
  const connections = ws.connections && typeof ws.connections === 'object' ? ws.connections : {};
  const features = ws.features && typeof ws.features === 'object' ? ws.features : {};

  const targetObjectIds = new Set<string>();
  const targetEntities: Array<Record<string, unknown>> = [];
  for (const t of targets) {
    keywords.push(t.id);
    if (t.collection === 'objects' && Object.hasOwn(objects, t.id)) {
      const obj = objects[t.id]!;
      targetObjectIds.add(t.id);
      if (typeof obj.title === 'string' && obj.title.trim()) keywords.push(obj.title.trim());
      targetEntities.push({
        collection: 'objects',
        id: t.id,
        title: obj.title,
        kind: obj.kind,
        locationId: obj.locationId,
        parentObjectId: obj.parentObjectId,
        adoption: obj.adoption,
        version: obj.version,
        properties: obj.properties,
      });
    } else if (t.collection === 'connections' && Object.hasOwn(connections, t.id)) {
      const conn = connections[t.id]!;
      const fromObj = (conn.from as { objectId?: unknown } | undefined)?.objectId;
      const toObj = (conn.destination as { objectId?: unknown } | undefined)?.objectId;
      if (typeof fromObj === 'string') targetObjectIds.add(fromObj);
      if (typeof toObj === 'string') targetObjectIds.add(toObj);
      targetEntities.push({
        collection: 'connections',
        id: t.id,
        from: conn.from,
        destination: conn.destination,
        direction: conn.direction,
        passageKind: conn.passageKind,
        condition: conn.condition,
        version: conn.version,
      });
    } else if (t.collection === 'features' && Object.hasOwn(features, t.id)) {
      const feat = features[t.id]!;
      if (typeof feat.objectId === 'string') targetObjectIds.add(feat.objectId);
      targetEntities.push({
        collection: 'features',
        id: t.id,
        objectId: feat.objectId,
        layerId: feat.layerId,
        kind: feat.kind,
      });
    }
  }

  const adjacentConnections: Array<Record<string, unknown>> = [];
  for (const [connId, conn] of Object.entries(connections)) {
    if (adjacentConnections.length >= 12) break;
    const fromId = (conn?.from as { objectId?: unknown } | undefined)?.objectId;
    const toId = (conn?.destination as { objectId?: unknown } | undefined)?.objectId;
    if (
      (typeof fromId === 'string' && targetObjectIds.has(fromId)) ||
      (typeof toId === 'string' && targetObjectIds.has(toId))
    ) {
      adjacentConnections.push({
        connectionId: connId,
        from: fromId,
        to: toId,
        direction: conn.direction,
        passageKind: conn.passageKind,
        condition: conn.condition,
      });
    }
  }

  return {
    summary: {
      projectId: ws.projectId,
      revision: ws.revision,
      objectCount: Object.keys(objects).length,
      connectionCount: Object.keys(connections).length,
      targetEntities,
      adjacentConnections,
    },
    keywords,
  };
}

export function buildPriorPlotContextSummary(
  artifacts: Readonly<Record<string, unknown>>,
  currentEpisodeId?: string,
): { text: string; hasHistory: boolean } {
  const sections: string[] = [];

  const outlines = artifacts['episode_outlines'];
  if (Array.isArray(outlines) && outlines.length > 0) {
    const typedOutlines = outlines.filter(
      (
        e,
      ): e is {
        id?: unknown;
        index?: unknown;
        title?: unknown;
        core_event?: unknown;
        summary?: unknown;
      } => Boolean(e && typeof e === 'object'),
    );
    const current = currentEpisodeId
      ? typedOutlines.find((e) => e.id === currentEpisodeId)
      : undefined;
    const currentIdx = typeof current?.index === 'number' ? current.index : undefined;
    const prior = typedOutlines
      .filter((e) => {
        if (currentEpisodeId && e.id === currentEpisodeId) return false;
        if (currentIdx !== undefined && typeof e.index === 'number') return e.index < currentIdx;
        return true;
      })
      .slice(-16);
    if (prior.length > 0) {
      const lines = prior.map((e) => {
        const idx = typeof e.index === 'number' ? `#${e.index + 1}` : String(e.id ?? '');
        const title = typeof e.title === 'string' && e.title.trim() ? e.title.trim() : '';
        const core =
          typeof e.core_event === 'string' && e.core_event.trim()
            ? e.core_event.trim()
            : typeof e.summary === 'string' && e.summary.trim()
              ? e.summary.trim()
              : '';
        return `- ${idx} ${title}${core ? `：${core.slice(0, 140)}` : ''}`.trim();
      });
      sections.push(`【前文集纲】\n${lines.join('\n').slice(0, 1800)}`);
    }
  }

  const storyMemory = artifacts['story_memory_raw'];
  if (storyMemory !== undefined && storyMemory !== null) {
    const rawText =
      typeof storyMemory === 'string' ? storyMemory.trim() : safeStableJson(storyMemory);
    if (rawText && rawText !== '{}' && rawText !== '[]') {
      sections.push(`【故事记忆摘要】\n${rawText.slice(0, 1400)}`);
    }
  }

  const worldSnapshot = artifacts['world_state_snapshot'];
  if (worldSnapshot !== undefined && worldSnapshot !== null) {
    const snapText =
      typeof worldSnapshot === 'string' ? worldSnapshot.trim() : safeStableJson(worldSnapshot);
    if (snapText && snapText !== '{}' && snapText !== '[]') {
      sections.push(`【已有世界状态快照】\n${snapText.slice(0, 1400)}`);
    }
  }

  return {
    text: sections.join('\n\n'),
    hasHistory: sections.length > 0,
  };
}
