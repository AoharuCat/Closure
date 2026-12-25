import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  resolveChapterIdForEpisode,
  type NativeReadContext,
  type PreflightStaleWarning,
} from '@closure/shared-contracts';
import { executeChainToolCall } from '../../gateway';
import type { NativeTurnReference } from '../../types';
import { registry } from '../registry';

export interface WorldPreflightInput {
  projectPath: string;
  sessionId: string;
  abort: AbortSignal;
  readContext: NativeReadContext;
  worldQuerySession: {
    sessionId: string;
    abort: AbortSignal;
    readContext: NativeReadContext;
    nativeTurnReference?: NativeTurnReference;
  };
  novelChapters?: ReadonlyArray<{ id: string; status?: unknown; sort_order?: unknown }>;
  episodeOutlines?: ReadonlyArray<{ id: string; index: number; status?: unknown }>;
  writablePreflight: boolean;
  onWorldStateKnown?: (enabled: boolean) => void;
  runBackfill?: (
    parentSessionId: string,
    options?: { abort?: AbortSignal; force?: boolean },
  ) => Promise<{ ok: boolean; degraded?: boolean; reason?: string; episodesWritten?: number }>;
}

export async function runPreFreezeWorldPreflight(input: WorldPreflightInput): Promise<{
  warnings: PreflightStaleWarning[];
  staleFields: string[];
  backfilled: boolean;
}> {
  const warnings: PreflightStaleWarning[] = [];
  const staleFields: string[] = [];
  if (input.readContext.t.kind === 'unknown') {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  const targetOrdinal =
    input.readContext.h.kind === 'chapter-bounded'
      ? input.readContext.h.targetOrdinal
      : (input.readContext.target.targetOrdinal ?? 0);
  if (targetOrdinal <= 0) {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  const priorEpisodeIds = input.readContext.presentationOrder.orderedEpisodeIds.slice(
    0,
    targetOrdinal,
  );
  if (priorEpisodeIds.length === 0) {
    input.onWorldStateKnown?.(false);
    return { warnings, staleFields, backfilled: false };
  }

  const staleTool = registry.get('list_stale_fields');
  if (staleTool) {
    try {
      const staleRes = await executeChainToolCall({
        tool: staleTool,
        toolId: 'list_stale_fields',
        params: {},
        ctx: { ...input.worldQuerySession, projectPath: input.projectPath },
      });
      const meta = staleRes.metadata as { ok?: unknown; staleFields?: unknown } | undefined;
      if (meta?.ok === true && Array.isArray(meta.staleFields)) {
        for (const f of meta.staleFields) {
          if (typeof f === 'string' && f.trim()) staleFields.push(f.trim());
        }
      }
    } catch {
      // ignore non-fatal list_stale_fields probe failure
    }
  }

  const summaryTool = registry.get('query_chapter_summary');
  let worldStateEnabled = false;
  const staleOrMissingEpisodes: Array<{
    episodeId: string;
    reason: 'generation-stale' | 'missing-slice';
  }> = [];

  if (summaryTool) {
    try {
      const byEp = new Map<string, Record<string, unknown>>();
      const staleSeen = new Set<string>();
      let hasStaleExclusions = false;
      const hasChapterProseFileOnDisk = (epId: string): boolean => {
        const chId = resolveChapterIdForEpisode(
          input.episodeOutlines as never,
          input.novelChapters as never,
          epId,
        );
        if (!chId) return false;
        const ch = (input.novelChapters ?? []).find((c) => c.id === chId) as
          | { sections?: Array<{ content_file?: unknown }> }
          | undefined;
        if (!Array.isArray(ch?.sections)) return false;
        for (const sec of ch.sections) {
          if (typeof sec?.content_file !== 'string' || !sec.content_file.trim()) continue;
          const abs = path.resolve(input.projectPath, sec.content_file);
          if (!existsSync(abs)) continue;
          try {
            if (readFileSync(abs, 'utf-8').trim().length > 0) return true;
          } catch {
            // ignore unreadable section file
          }
        }
        return false;
      };
      const isEpisodeDrafted = (epId: string): boolean => {
        const epOutline = input.episodeOutlines?.find((e) => e.id === epId);
        return (
          epOutline?.status === 'drafted' ||
          epOutline?.status === 'revised' ||
          epOutline?.status === 'locked' ||
          hasChapterProseFileOnDisk(epId) ||
          Boolean(
            resolveChapterIdForEpisode(
              input.episodeOutlines as never,
              input.novelChapters as never,
              epId,
            ),
          )
        );
      };
      const hasAnyPriorDraftedWithProseOrStatus = priorEpisodeIds.some((epId) => {
        const epOutline = input.episodeOutlines?.find((e) => e.id === epId);
        return (
          epOutline?.status === 'drafted' ||
          epOutline?.status === 'revised' ||
          epOutline?.status === 'locked' ||
          hasChapterProseFileOnDisk(epId)
        );
      });

      for (let offset = 0; offset < priorEpisodeIds.length; offset += 50) {
        const chunkIds = priorEpisodeIds.slice(offset, offset + 50);
        const res = await executeChainToolCall({
          tool: summaryTool,
          toolId: 'query_chapter_summary',
          params: { episodeIds: chunkIds },
          ctx: { ...input.worldQuerySession, projectPath: input.projectPath },
        });
        const meta = res.metadata as
          | {
              ok?: unknown;
              summaries?: Array<Record<string, unknown>>;
              qualification?: { exclusions?: Record<string, unknown> };
            }
          | undefined;
        if (meta?.ok === true && Array.isArray(meta.summaries)) {
          const summaries = meta.summaries;
          if (summaries.length > 0 || hasAnyPriorDraftedWithProseOrStatus) {
            worldStateEnabled = true;
          }
          for (const s of summaries) {
            if (s && typeof s.episodeId === 'string') byEp.set(s.episodeId, s);
            const isStale =
              s?.generationStale === true ||
              s?.status === 'generation-stale' ||
              (typeof s?.summary === 'object' &&
                s.summary !== null &&
                typeof (s.summary as { degradedNote?: unknown }).degradedNote === 'string' &&
                (s.summary as { degradedNote: string }).degradedNote.includes('stale'));
            if (isStale && typeof s?.episodeId === 'string' && !staleSeen.has(s.episodeId)) {
              staleSeen.add(s.episodeId);
              staleOrMissingEpisodes.push({ episodeId: s.episodeId, reason: 'generation-stale' });
            }
          }
          const exclusions = meta.qualification?.exclusions;
          if (
            exclusions &&
            Object.keys(exclusions).some((k) => k.includes('stale') || k.includes('changed'))
          ) {
            worldStateEnabled = true;
            hasStaleExclusions = true;
          }
        }
      }

      if (hasStaleExclusions) {
        for (const epId of priorEpisodeIds) {
          if (byEp.has(epId) || staleSeen.has(epId)) continue;
          if (!isEpisodeDrafted(epId)) continue;
          staleSeen.add(epId);
          staleOrMissingEpisodes.push({ episodeId: epId, reason: 'generation-stale' });
        }
      } else if (worldStateEnabled) {
        for (const epId of priorEpisodeIds) {
          if (byEp.has(epId) || staleSeen.has(epId)) continue;
          if (isEpisodeDrafted(epId)) {
            staleSeen.add(epId);
            staleOrMissingEpisodes.push({ episodeId: epId, reason: 'missing-slice' });
          }
        }
      }
    } catch (err) {
      input.abort.throwIfAborted();
      warnings.push({
        code: 'world-preflight-summary-probe-failed',
        message: `前序章节世界摘要探针降级跳过：${err instanceof Error ? err.message : String(err)}`,
        source: 'degraded-query',
      });
    }
  }

  let backfilled = false;
  if (worldStateEnabled && staleOrMissingEpisodes.length > 0) {
    if (input.writablePreflight && input.runBackfill) {
      try {
        const bf = await input.runBackfill(input.sessionId, { abort: input.abort });
        if (bf.ok && !bf.degraded) {
          backfilled = true;
        } else {
          warnings.push({
            code: 'world-preflight-backfill-incomplete',
            message: `写前世界切片增量同步未完全完成（${bf.reason ?? 'degraded'}），保留现有 amendment 并带警告继续`,
            source: 'generation-stale',
          });
        }
      } catch (err) {
        input.abort.throwIfAborted();
        warnings.push({
          code: 'world-preflight-backfill-failed',
          message: `写前增量同步异常（${err instanceof Error ? err.message : String(err)}），已降级继续`,
          source: 'generation-stale',
        });
      }
    } else {
      for (const item of staleOrMissingEpisodes.slice(0, 6)) {
        warnings.push({
          episodeId: item.episodeId,
          code:
            item.reason === 'generation-stale'
              ? 'world-slice-generation-stale'
              : 'world-slice-missing',
          message:
            item.reason === 'generation-stale'
              ? `前序分集 ${item.episodeId} 的世界状态切片已陈旧（只读/回放模式未改写世界库）`
              : `前序分集 ${item.episodeId} 缺少世界状态切片（只读/回放模式未触发补提取）`,
          source: input.writablePreflight
            ? item.reason === 'generation-stale'
              ? 'generation-stale'
              : 'world-slice'
            : 'readonly-replay',
        });
      }
    }
  }

  input.onWorldStateKnown?.(worldStateEnabled);
  return { warnings, staleFields, backfilled };
}
