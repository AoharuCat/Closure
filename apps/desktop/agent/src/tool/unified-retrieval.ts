import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  UNIFIED_RETRIEVAL_TOOL_IDS,
  inspectAtlasInputSchema,
  inspectPlotInputSchema,
  inspectWorldInputSchema,
  normalizeChapterIdParam,
  readChaptersInputSchema,
  recallStoryInputSchema,
  resolveChapterIdsForEpisode,
  searchCraftInputSchema,
  type InspectAtlasInput,
  type InspectPlotInput,
  type InspectWorldInput,
  type ReadChaptersInput,
  type RecallStoryInput,
  type ResolvableChapter,
  type ResolvableEpisode,
  type SearchCraftInput,
} from '@closure/shared-contracts';
import { executeChainToolCall } from '../gateway';
import { resolveAuthoritativeReadContext } from '../gateway/lanes';
import { currentNativeChapterOperation } from '../nodes/native-chapter-operation';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';
import { stripStructuredRestrictedBlocks } from '../writing-rules/dualTrackCanonIsolation';
import { defineTool } from './define';
import {
  applyRangeRead,
  extractRangeReadRequest,
  wrapFacadeWithRangeAndCache,
} from './readCacheAndRange';
import { registry } from './registry';
import { executeRemoteTool } from './remote';
import {
  applyPinnedCraftGuideBoost,
  readPinnedCraftGuideIdsFromProject,
} from './searchCraftHelpers';

export { UNIFIED_RETRIEVAL_TOOL_IDS, applyPinnedCraftGuideBoost, stripStructuredRestrictedBlocks };
export { M2_CORE_READONLY_TOOL_IDS as M2_BROADENED_READONLY_TOOL_IDS } from '../agent/agentDefinitions';

export interface HindsightReadFacadeProviderInput {
  readonly projectPath: string;
  readonly allowAdult: boolean;
  readonly query?: string;
  readonly domain?: string | readonly string[];
  readonly chapterId?: string | null;
  readonly maxChars?: number;
}

export type HindsightReadFacadeProvider = (
  input: HindsightReadFacadeProviderInput,
) =>
  | Promise<{ readonly hasHindsightData: boolean; readonly markdown: string } | null>
  | { readonly hasHindsightData: boolean; readonly markdown: string }
  | null;

let registeredHindsightReadFacadeProvider: HindsightReadFacadeProvider | null = null;

/**
 * Pure read-only provider seam for Hindsight summaries inside `inspect_world(mode="writing_rules")`
 * and `recall_story(mode="memory")`. Defaults to delegating via internal Shell `hindsight_read_summary`.
 */
export function registerHindsightReadFacadeProvider(
  provider: HindsightReadFacadeProvider | null,
): void {
  registeredHindsightReadFacadeProvider = provider;
}

async function fetchHindsightSummaryForFacade(
  ctx: ToolContext,
  effectiveCtx: ToolContext,
  options: {
    readonly query?: string;
    readonly domain?: readonly string[];
    readonly maxChars?: number;
  },
): Promise<{ readonly text: string; readonly allowAdult?: boolean } | null> {
  const povKind = effectiveCtx.readContext?.pov?.kind;
  if (povKind === 'character' || povKind === 'reader') return null;
  const rcAllowAdult =
    (effectiveCtx.readContext as { allowAdult?: boolean } | undefined)?.allowAdult === true;
  if (registeredHindsightReadFacadeProvider && ctx.projectPath) {
    try {
      const res = await registeredHindsightReadFacadeProvider({
        projectPath: ctx.projectPath,
        allowAdult: rcAllowAdult,
        ...(options.query ? { query: options.query } : {}),
        ...(options.domain ? { domain: options.domain } : {}),
        maxChars: options.maxChars ?? 2400,
      });
      if (!res || !res.hasHindsightData || !res.markdown.trim()) return null;
      return {
        text: sanitizeOutputForNativeReadContext(res.markdown.trim(), effectiveCtx.readContext, {
          allowAdult: rcAllowAdult,
        }),
        allowAdult: rcAllowAdult,
      };
    } catch {
      return null;
    }
  }
  const hsOut = await delegateInternalShellRead(
    'hindsight_read_summary',
    {
      ...(options.query ? { query: options.query } : {}),
      ...(options.domain ? { domain: options.domain } : {}),
      maxChars: options.maxChars ?? 2400,
    },
    stripNonDriftUnavailableReadContext(ctx),
  );
  if (!hsOut.ok || !hsOut.result?.output?.trim()) return null;
  if (hsOut.result.metadata?.hasHindsightData === false) return null;
  const allowAdult = readAuthoritativeAllowAdult(hsOut.result);
  return { text: hsOut.result.output.trim(), allowAdult };
}

const SOURCE_CHANGED_REASON = 'read-context-unavailable:source-changed';
const SOURCE_CHANGED_GUIDANCE =
  '项目元数据（project.yaml）已更新，当前会话旧阅读范围已失效（read-context-unavailable:source-changed）。严禁继续并行重试其他读工具；请立即调用 ask_author（传 readContextChoices）重新确认阅读范围。';
const COLD_START_OR_SCOPE_PENDING_REASONS = new Set([
  'read-context-cold-start-no-chapters',
  'read-context-scope-pending',
  'read-context-unavailable:ancestor-unavailable',
  'ancestor-unavailable',
  'read-context-unavailable:legacy-missing-evidence',
  'legacy-missing-evidence',
]);
const COLD_START_OR_SCOPE_PENDING_GAPS = new Set([
  'read-context-cold-start-no-chapters',
  'read-context-scope-pending',
]);

const ALLOWED_MATERIAL_ROOTS = ['research', 'materials', 'references'] as const;
export const AUTHORITATIVE_ALLOW_ADULT_SYMBOL = Symbol.for('closure.authoritativeAllowAdult');

export function readAuthoritativeAllowAdult(result: ToolResult | undefined): boolean | undefined {
  const val =
    result && typeof result === 'object'
      ? (result as unknown as Record<symbol, unknown>)[AUTHORITATIVE_ALLOW_ADULT_SYMBOL]
      : undefined;
  return typeof val === 'boolean' ? val : undefined;
}

function preserveAuthoritativeAllowAdult(
  result: ToolResult,
  allowAdult: boolean | undefined,
): ToolResult {
  if (allowAdult !== undefined && result && typeof result === 'object') {
    Object.defineProperty(result, AUTHORITATIVE_ALLOW_ADULT_SYMBOL, {
      value: allowAdult,
      enumerable: false,
      configurable: true,
    });
  }
  return result;
}

function combineAuthoritativeAllowAdult(
  outcomes: readonly DelegatedOutcome[],
): boolean | undefined {
  let sawTrue = false;
  for (const o of outcomes) {
    const v = readAuthoritativeAllowAdult(o.result);
    if (v === false) return false;
    if (v === true) sawTrue = true;
  }
  return sawTrue ? true : undefined;
}

export function sanitizeOutputForNativeReadContext(
  output: string,
  readContext?: ToolContext['readContext'],
  options?: { readonly allowAdult?: boolean },
): string {
  if (!output) return output;
  const povKind = readContext?.pov?.kind;
  const resolvedAllowAdult =
    options?.allowAdult !== undefined
      ? options.allowAdult === true
      : (readContext as { allowAdult?: boolean } | undefined)?.allowAdult === true;
  return stripStructuredRestrictedBlocks(output, {
    stripAuthorOnly: povKind === 'character' || povKind === 'reader',
    stripAdultOnly: !resolvedAllowAdult,
  });
}

function resolveEffectiveContext(ctx: ToolContext): ToolContext {
  const chapterOperation = currentNativeChapterOperation();
  const opScope =
    chapterOperation?.projectPath === ctx.projectPath
      ? chapterOperation.readToolContext()
      : undefined;
  const { nativeOccurrence: _omitNativeOccurrence, ...restCtx } = ctx;
  void _omitNativeOccurrence;

  const resolvedReadContext = resolveAuthoritativeReadContext(
    opScope?.readContext,
    ctx.readContext,
  );
  const resolvedTurnRef = opScope?.nativeTurnReference ?? ctx.nativeTurnReference;
  return {
    ...restCtx,
    ...(opScope ?? {}),
    ...(resolvedReadContext !== undefined ? { readContext: resolvedReadContext } : {}),
    ...(resolvedTurnRef !== undefined ? { nativeTurnReference: resolvedTurnRef } : {}),
    abort: opScope ? AbortSignal.any([opScope.abort, ctx.abort]) : ctx.abort,
  };
}

function isSourceChangedString(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  return (
    value.includes(SOURCE_CHANGED_REASON) ||
    /read-context-unavailable:[^\s]*source-changed/i.test(value) ||
    value === 'source-changed' ||
    value === 'read-context-source-changed'
  );
}

function outcomeHasSourceChanged(outcome: DelegatedOutcome): boolean {
  const meta = outcome.result?.metadata;
  if (meta && typeof meta === 'object') {
    if (isSourceChangedString(meta.reason)) return true;
    if (
      meta.readContextStatus === 'unavailable' &&
      typeof meta.reason === 'string' &&
      meta.reason.includes('source-changed')
    ) {
      return true;
    }
  }
  if (isSourceChangedString(outcome.error)) return true;
  if (
    typeof outcome.result?.output === 'string' &&
    outcome.result.output.includes(SOURCE_CHANGED_REASON)
  ) {
    return true;
  }
  return false;
}

function ensureSourceChangedGuidance(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return SOURCE_CHANGED_GUIDANCE;
  if (trimmed.includes(SOURCE_CHANGED_REASON) && trimmed.includes('ask_author')) {
    return trimmed;
  }
  return `${trimmed}\n\n${SOURCE_CHANGED_GUIDANCE}`;
}

function stripNonDriftUnavailableReadContext(ctx: ToolContext): ToolContext {
  const rc = ctx.readContext;
  if (rc?.h?.kind === 'unavailable' && !isSourceChangedString(rc.h.reason)) {
    return { ...ctx, readContext: undefined };
  }
  return ctx;
}

function checkAuthorStructuredReadGate(
  facadeId: string,
  mode: string,
  effectiveCtx: ToolContext,
  options?: { readonly allowColdStartStatic?: boolean },
): ToolResult | null {
  const rc = effectiveCtx.readContext;
  if (!rc) return null;
  const unavailableReason = rc.h?.kind === 'unavailable' ? rc.h.reason : undefined;
  if (unavailableReason !== undefined && isSourceChangedString(unavailableReason)) {
    return {
      title: `${facadeId}(${mode})`,
      output: SOURCE_CHANGED_GUIDANCE,
      metadata: {
        ok: false,
        facadeToolId: facadeId,
        mode,
        reason: SOURCE_CHANGED_REASON,
        readContextStatus: 'unavailable',
        sourceChanged: true,
        actionRequired: 'ask_author_read_context',
      },
    };
  }
  const povKind = rc.pov?.kind;
  if (povKind === 'character' || povKind === 'reader') {
    return {
      title: `${facadeId}(${mode})`,
      output: `当前视角为「${povKind}」，无权读取作者全知维度的 ${facadeId}(mode="${mode}") 内容。请使用符合当前视角的检索模式或通过 ask_author 切换为作者视角。`,
      metadata: {
        ok: false,
        facadeToolId: facadeId,
        mode,
        reason: 'read-context-pov-restricted',
        readContextStatus: 'restricted',
        pov: povKind,
      },
    };
  }
  if (unavailableReason !== undefined) {
    if (options?.allowColdStartStatic === true) return null;
    return {
      title: `${facadeId}(${mode})`,
      output: `当前阅读范围不可用（${unavailableReason}）。请通过 ask_author（传 readContextChoices）确认阅读范围后再查询。`,
      metadata: {
        ok: false,
        facadeToolId: facadeId,
        mode,
        reason: `read-context-unavailable:${unavailableReason}`,
        readContextStatus: 'unavailable',
      },
    };
  }
  return null;
}

interface DelegatedOutcome {
  ok: boolean;
  toolId: string;
  result?: ToolResult;
  error?: string;
}

async function delegateUnderlyingTool(
  underlyingId: string,
  params: Record<string, unknown>,
  ctx: ToolContext,
): Promise<DelegatedOutcome> {
  const tool = registry.get(underlyingId);
  if (!tool) {
    return {
      ok: false,
      toolId: underlyingId,
      error: `底层工具 "${underlyingId}" 未注册，无法执行委托查询。`,
    };
  }

  ctx.abort?.throwIfAborted?.();
  const effectiveCtx = resolveEffectiveContext(ctx);

  try {
    const rawResult = await executeChainToolCall({
      tool,
      toolId: underlyingId,
      params,
      ctx: effectiveCtx,
    });
    ctx.abort?.throwIfAborted?.();
    const allowAdult = readAuthoritativeAllowAdult(rawResult);
    const sanitizedOutput = sanitizeOutputForNativeReadContext(
      rawResult.output,
      effectiveCtx.readContext,
      allowAdult !== undefined ? { allowAdult } : undefined,
    );
    const result: ToolResult =
      sanitizedOutput === rawResult.output
        ? rawResult
        : preserveAuthoritativeAllowAdult({ ...rawResult, output: sanitizedOutput }, allowAdult);
    return {
      ok: !result.output.startsWith('Error:') && result.metadata?.ok !== false,
      toolId: underlyingId,
      result,
    };
  } catch (err) {
    ctx.abort?.throwIfAborted?.();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return {
      ok: false,
      toolId: underlyingId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function delegateInternalShellRead(
  underlyingId: string,
  params: Record<string, unknown>,
  ctx: ToolContext,
): Promise<DelegatedOutcome> {
  if (registry.get(underlyingId)) return delegateUnderlyingTool(underlyingId, params, ctx);
  ctx.abort?.throwIfAborted?.();
  const effectiveCtx = resolveEffectiveContext(ctx);
  try {
    const rawResult = await executeRemoteTool(underlyingId, params, effectiveCtx);
    ctx.abort?.throwIfAborted?.();
    const allowAdult = readAuthoritativeAllowAdult(rawResult);
    const sanitizedOutput = sanitizeOutputForNativeReadContext(
      rawResult.output,
      effectiveCtx.readContext,
      allowAdult !== undefined ? { allowAdult } : undefined,
    );
    const result: ToolResult =
      sanitizedOutput === rawResult.output
        ? rawResult
        : preserveAuthoritativeAllowAdult({ ...rawResult, output: sanitizedOutput }, allowAdult);
    return {
      ok: !result.output.startsWith('Error:') && result.metadata?.ok !== false,
      toolId: underlyingId,
      result,
    };
  } catch (err) {
    ctx.abort?.throwIfAborted?.();
    if (err instanceof Error && err.name === 'AbortError') throw err;
    return {
      ok: false,
      toolId: underlyingId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function classifyColdStartOrScopePendingMeta(
  meta: Record<string, unknown> | undefined,
): { matched: false } | { matched: true; coldStartNoChapters: boolean } {
  if (!meta || isSourceChangedString(meta.reason)) return { matched: false };
  const usage = meta.narrativeReadUsage;
  if (usage && typeof usage === 'object' && !Array.isArray(usage)) {
    const rawGaps = (usage as { gaps?: unknown }).gaps;
    if (Array.isArray(rawGaps) && rawGaps.length > 0) {
      const gaps = rawGaps.filter((g): g is string => typeof g === 'string');
      if (gaps.some((g) => isSourceChangedString(g))) return { matched: false };
      if (
        gaps.length === rawGaps.length &&
        gaps.every((g) => COLD_START_OR_SCOPE_PENDING_GAPS.has(g))
      ) {
        return {
          matched: true,
          coldStartNoChapters: gaps.includes('read-context-cold-start-no-chapters'),
        };
      }
      if (
        gaps.some(
          (g) => !COLD_START_OR_SCOPE_PENDING_GAPS.has(g) && g !== 'read-context-unavailable',
        )
      ) {
        return { matched: false };
      }
    }
  }
  if (meta.coldStartNoChapters === true) return { matched: true, coldStartNoChapters: true };
  if (meta.scopePending === true) return { matched: true, coldStartNoChapters: false };
  if (typeof meta.reason === 'string' && COLD_START_OR_SCOPE_PENDING_REASONS.has(meta.reason)) {
    return {
      matched: true,
      coldStartNoChapters: meta.reason === 'read-context-cold-start-no-chapters',
    };
  }
  return { matched: false };
}

function deriveResultCount(baseMeta: Record<string, unknown>): number | undefined {
  if (typeof baseMeta.count === 'number' && Number.isFinite(baseMeta.count)) return baseMeta.count;
  if (typeof baseMeta.hitCount === 'number' && Number.isFinite(baseMeta.hitCount))
    return baseMeta.hitCount;
  if (Array.isArray(baseMeta.rows)) return baseMeta.rows.length;
  if (Array.isArray(baseMeta.summaries)) return baseMeta.summaries.length;
  if (Array.isArray(baseMeta.entries)) return baseMeta.entries.length;
  return undefined;
}

function compactExtraMeta(extraMeta?: Record<string, unknown>): Record<string, unknown> {
  if (!extraMeta) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(extraMeta)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function forwardSingleDelegatedResult(
  facadeId: string,
  mode: string,
  outcome: DelegatedOutcome,
  extraMeta?: Record<string, unknown>,
): ToolResult {
  const sourceChanged = outcomeHasSourceChanged(outcome);
  const cleanedExtra = compactExtraMeta(extraMeta);
  if (!outcome.result) {
    const baseError = outcome.error ?? `${outcome.toolId} 执行失败`;
    return {
      title: `${facadeId}(${mode})`,
      output: sourceChanged ? ensureSourceChangedGuidance(baseError) : baseError,
      metadata: {
        ...cleanedExtra,
        ok: false,
        facadeToolId: facadeId,
        mode,
        delegatedToolId: outcome.toolId,
        delegatedToolIds: [outcome.toolId],
        reason: sourceChanged ? SOURCE_CHANGED_REASON : 'delegated-tool-failed',
        ...(sourceChanged
          ? {
              readContextStatus: 'unavailable',
              sourceChanged: true,
              actionRequired: 'ask_author_read_context',
            }
          : {}),
      },
    };
  }
  const baseMeta =
    outcome.result.metadata && typeof outcome.result.metadata === 'object'
      ? outcome.result.metadata
      : {};
  const derivedCount = deriveResultCount(baseMeta);
  const singleProof = baseMeta.researchArchiveRead;
  return {
    title: outcome.result.title || `${facadeId}(${mode})`,
    output: sourceChanged
      ? ensureSourceChangedGuidance(outcome.result.output)
      : outcome.result.output,
    metadata: {
      ...cleanedExtra,
      ...baseMeta,
      ...(derivedCount !== undefined && baseMeta.count === undefined
        ? { count: derivedCount }
        : {}),
      ok: sourceChanged ? false : outcome.ok,
      facadeToolId: facadeId,
      mode,
      delegatedToolId: outcome.toolId,
      delegatedToolIds: [outcome.toolId],
      ...(sourceChanged
        ? {
            reason: SOURCE_CHANGED_REASON,
            readContextStatus: 'unavailable',
            sourceChanged: true,
            actionRequired: 'ask_author_read_context',
          }
        : {}),
      ...(singleProof !== undefined
        ? {
            researchArchiveRead: singleProof,
            delegatedArchiveProofs: [singleProof],
          }
        : {}),
    },
  };
}

function validationErrorResult(
  facadeId: string,
  mode: string,
  reason: string,
  message: string,
  extraMeta?: Record<string, unknown>,
): ToolResult {
  return {
    title: `${facadeId}(${mode})`,
    output: message,
    metadata: { ...compactExtraMeta(extraMeta), ok: false, facadeToolId: facadeId, mode, reason },
  };
}

function sliceTextByCharRange(
  text: string,
  offsetChar?: number,
  limitChar?: number,
  extra?: Record<string, unknown>,
): { text: string; sliced: boolean; totalChars: number; start: number; end: number } {
  const req = extractRangeReadRequest({ offsetChar, limitChar }, extra);
  const res = applyRangeRead(text, req);
  return {
    text: res.text,
    sliced: res.ranged,
    totalChars: res.totalChars,
    start: res.start,
    end: res.end,
  };
}

function formatBundleSection(label: string, outcome: DelegatedOutcome): string {
  const sourceChanged = outcomeHasSourceChanged(outcome);
  if (!outcome.result) {
    const body = outcome.error ?? '调用失败';
    return `## ${label}（${outcome.toolId}：失败）\n${sourceChanged ? ensureSourceChangedGuidance(body) : body}`;
  }
  const statusTag = outcome.ok && !sourceChanged ? '' : '（受限/失败）';
  const body = sourceChanged
    ? ensureSourceChangedGuidance(outcome.result.output)
    : outcome.result.output || '（空返回）';
  return `## ${label}（${outcome.toolId}${statusTag}）\n${body}`;
}

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeMaterialRelativePath(rawPath: string): string | null {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0') || normalized.includes(':')) return null;
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
  const root = segments[0]?.toLowerCase();
  if (!root || !(ALLOWED_MATERIAL_ROOTS as readonly string[]).includes(root)) return null;
  return normalized;
}

function extractEntryIdsFromCatalogOutcome(outcome: DelegatedOutcome): string[] {
  const metaRows = outcome.result?.metadata?.rows;
  if (Array.isArray(metaRows)) {
    const ids = metaRows
      .map((row) => asPlainObject(row)?.entryId)
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    if (ids.length > 0) return Array.from(new Set(ids));
  }
  const output = outcome.result?.output ?? '';
  const ids: string[] = [];
  for (const match of output.matchAll(/^\s*-\s+([^\s·]+)\s*·/gm)) {
    const id = match[1]?.trim();
    if (id) ids.push(id);
  }
  return Array.from(new Set(ids));
}

export function boundedAllowedEpisodeIdSet(
  readContext: ToolContext['readContext'],
): Set<string> | null {
  if (!readContext || readContext.h?.kind !== 'chapter-bounded') return null;
  const ordered = readContext.presentationOrder?.orderedEpisodeIds;
  if (!Array.isArray(ordered) || ordered.length === 0) return new Set();
  if (readContext.h.targetOrdinal < 0) return new Set();
  const maxIndex = Math.min(ordered.length - 1, readContext.h.targetOrdinal);
  return new Set(ordered.slice(0, maxIndex + 1));
}

export function formatEpisodeOutlines(
  doc: Record<string, unknown>,
  opts: { episodeId?: string; allowedEpisodeIds?: Set<string> | null },
): string {
  const rawEpisodes = Array.isArray(doc.episode_outlines) ? doc.episode_outlines : [];
  const filtered = rawEpisodes
    .map((ep) => asPlainObject(ep))
    .filter((ep): ep is Record<string, unknown> => Boolean(ep))
    .filter((ep) => {
      const id = typeof ep.id === 'string' ? ep.id.trim() : '';
      if (opts.episodeId && id !== opts.episodeId) return false;
      if (opts.allowedEpisodeIds && (!id || !opts.allowedEpisodeIds.has(id))) return false;
      return true;
    });

  if (filtered.length === 0) {
    return opts.episodeId
      ? `未找到集大纲 ${opts.episodeId}（或超出当前有界章节视野）。`
      : '当前项目尚未配置集大纲（episode_outlines 为空或当前有界章节视野内无可用分集）。';
  }
  const lines: string[] = [
    `## 集大纲清单（共 ${filtered.length} 集${opts.allowedEpisodeIds ? ' · 已按当前章视野过滤' : ''}）`,
  ];
  for (const ep of filtered) {
    const id = String(ep.id ?? '');
    const index = typeof ep.index === 'number' ? `#${ep.index + 1}` : '';
    const title = typeof ep.title === 'string' && ep.title ? ` ${ep.title}` : '';
    lines.push('', `### ${index} ${id}${title}`.trim());
    for (const [k, v] of Object.entries(ep)) {
      if (k === 'id' || k === 'index' || k === 'title' || v === undefined || v === null || v === '')
        continue;
      lines.push(`- ${k}：${typeof v === 'string' ? v : JSON.stringify(v)}`);
    }
  }
  return lines.join('\n');
}

async function resolveChapterIdsByEpisodeFromProject(
  projectPath: string | undefined,
  episodeIds: readonly string[],
): Promise<string[]> {
  if (!projectPath || episodeIds.length === 0) return [];
  try {
    const raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf-8');
    const parsed = asPlainObject(yaml.parse(raw.replace(/^\uFEFF/, '')));
    if (!parsed) return [];
    const rawEpisodes = Array.isArray(parsed.episode_outlines) ? parsed.episode_outlines : [];
    const episodes: ResolvableEpisode[] = rawEpisodes.flatMap((ep) => {
      const rec = asPlainObject(ep);
      if (!rec || typeof rec.id !== 'string' || typeof rec.index !== 'number') return [];
      return [{ id: rec.id, index: rec.index }];
    });
    const novel = asPlainObject(parsed.novel);
    const rawChapters = Array.isArray(novel?.chapters) ? novel.chapters : [];
    const chapters: ResolvableChapter[] = rawChapters.flatMap((ch) => {
      const rec = asPlainObject(ch);
      if (!rec || typeof rec.id !== 'string') return [];
      return [
        {
          id: rec.id,
          ...(typeof rec.sort_order === 'number' ? { sort_order: rec.sort_order } : {}),
          ...(Array.isArray(rec.episodeRefs)
            ? {
                episodeRefs: rec.episodeRefs.filter(
                  (r): r is string => typeof r === 'string' && r.length > 0,
                ),
              }
            : {}),
        },
      ];
    });
    const out: string[] = [];
    for (const epId of episodeIds) {
      for (const chId of resolveChapterIdsForEpisode(episodes, chapters, epId)) {
        if (chId && !out.includes(chId)) out.push(chId);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function collectBundleMetadata(
  facadeId: string,
  mode: string,
  outcomes: readonly DelegatedOutcome[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  const anySourceChanged = outcomes.some(outcomeHasSourceChanged);
  const requireAllOk = facadeId === 'read_chapters' && mode === 'full_text';
  const overallOk = anySourceChanged
    ? false
    : requireAllOk
      ? outcomes.length > 0 && outcomes.every((o) => o.ok)
      : outcomes.some((o) => o.ok);
  const subResults: Array<{
    toolId: string;
    callIndex: number;
    ok: boolean;
    metadata?: Record<string, unknown>;
    error?: string;
  }> = [];
  const archiveProofs: Record<string, unknown[]> = {};
  const delegatedArchiveProofs: unknown[] = [];
  const chapterReads: unknown[] = [];
  for (let callIndex = 0; callIndex < outcomes.length; callIndex += 1) {
    const o = outcomes[callIndex]!;
    const entry = o.result
      ? {
          toolId: o.toolId,
          callIndex,
          ok: o.ok,
          ...(o.result.metadata ? { metadata: o.result.metadata } : {}),
        }
      : { toolId: o.toolId, callIndex, ok: false, error: o.error };
    subResults.push(entry);
    const proof = o.result?.metadata?.researchArchiveRead;
    if (proof !== undefined) {
      const bucket = archiveProofs[o.toolId] ?? [];
      bucket.push(proof);
      archiveProofs[o.toolId] = bucket;
      delegatedArchiveProofs.push(proof);
    }
    const chapterRead = o.result?.metadata?.nativeChapterSourceRead;
    if (chapterRead !== undefined && o.ok) {
      chapterReads.push(chapterRead);
    }
  }
  return {
    ok: overallOk,
    facadeToolId: facadeId,
    mode,
    delegatedToolIds: outcomes.map((o) => o.toolId),
    subResults,
    ...(anySourceChanged
      ? {
          reason: SOURCE_CHANGED_REASON,
          readContextStatus: 'unavailable',
          sourceChanged: true,
          actionRequired: 'ask_author_read_context',
        }
      : {}),
    ...(Object.keys(archiveProofs).length > 0 ? { researchArchiveReads: archiveProofs } : {}),
    ...(delegatedArchiveProofs.length > 0 ? { delegatedArchiveProofs } : {}),
    ...(chapterReads.length > 0 ? { nativeChapterSourceReads: chapterReads } : {}),
    ...(extra ?? {}),
  };
}

// ── 1. recall_story ──────────────────────────────────────────────────────────

export const recallStoryTool = defineTool<RecallStoryInput>({
  id: 'recall_story',
  description:
    'Unified read-only story retrieval across cards, prose passages, relationships, memory, reference materials, and chapter archives. ' +
    'Modes: search (semantic and keyword search returning cited excerpts with evidence handles), expand (expand context around an evidence handle), ' +
    'catalog (browse entity directory), entry (read one full setting card), entries (batch-read full setting cards by ID list or type), ' +
    'relations (traverse links from a single entity), relationship_graph (read the full character relationship graph), ' +
    'mentions (check character appearances and mention stats), memory (query story memory notes), ' +
    'materials (list or read author reference materials under research/, materials/, or references/), ' +
    'chapter_archive (read pre-chapter research archives), and ' +
    'sessions (list, search, or batch-read prior same-project chat sessions to resume context). Strictly respects active chapter horizon, timeline, and perspective isolation.',
  parameters: recallStoryInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'search';
    switch (mode) {
      case 'search': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const queryText = params.query ?? (typeof extra.query === 'string' ? extra.query : '');
        const mapped: Record<string, unknown> = {
          ...extra,
          action: 'search',
          query: queryText,
          ...(params.entryType ? { entry_type: params.entryType } : {}),
          ...(params.status ? { status: params.status } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.k !== undefined ? { k: params.k } : {}),
          ...(params.totalTokens !== undefined ? { total_tokens: params.totalTokens } : {}),
          ...(params.outputReserve !== undefined ? { output_reserve: params.outputReserve } : {}),
        };
        const povKind = effectiveCtx.readContext?.pov?.kind;
        const canSearchMaterialsAndCache =
          Boolean(queryText.trim()) && povKind !== 'character' && povKind !== 'reader';
        const [out, supplement] = await Promise.all([
          delegateUnderlyingTool('query_story', mapped, ctx),
          canSearchMaterialsAndCache
            ? delegateInternalShellRead(
                'material_library_read',
                { action: 'search_supplement', query: queryText.trim(), limit: params.k ?? 10 },
                stripNonDriftUnavailableReadContext(ctx),
              )
            : Promise.resolve<DelegatedOutcome | null>(null),
        ]);
        const searchLocatorMeta = {
          ...(queryText.trim() ? { query: queryText.trim() } : {}),
          ...(params.entryType ? { entryType: params.entryType } : {}),
        };
        const forwarded = forwardSingleDelegatedResult(
          'recall_story',
          'search',
          out,
          searchLocatorMeta,
        );
        if (outcomeHasSourceChanged(out)) {
          return forwarded;
        }
        const supText =
          supplement?.ok && supplement.result?.output?.trim()
            ? supplement.result.output.trim()
            : '';
        if (!supText) {
          return forwarded;
        }
        const supHitCount =
          typeof supplement?.result?.metadata?.hitCount === 'number'
            ? supplement.result.metadata.hitCount
            : typeof supplement?.result?.metadata?.count === 'number'
              ? supplement.result.metadata.count
              : 1;
        if (forwarded.metadata?.ok === false) {
          const prep = classifyColdStartOrScopePendingMeta(forwarded.metadata);
          if (!prep.matched) {
            return forwarded;
          }
          // Cold-start / scope-pending project without story readContext yet: return project research/references,
          // global materials, and Scheme C research cache pool hits cleanly without leaking unavailable red-box telemetry.
          const {
            narrativeReadUsage: rawUsage,
            readContextStatus: rawReadContextStatus,
            reason: _omitFailureReason,
            ...restForwardedMeta
          } = forwarded.metadata;
          const keepUsage =
            rawUsage &&
            typeof rawUsage === 'object' &&
            (rawUsage as { status?: unknown }).status !== 'unavailable'
              ? { narrativeReadUsage: rawUsage }
              : {};
          const keepReadContextStatus =
            rawReadContextStatus !== undefined && rawReadContextStatus !== 'unavailable'
              ? { readContextStatus: rawReadContextStatus }
              : {};
          return {
            title: `recall_story(search): ${queryText.trim()}`,
            output: supText,
            metadata: {
              ...restForwardedMeta,
              ...keepUsage,
              ...keepReadContextStatus,
              ...searchLocatorMeta,
              ok: true,
              facadeToolId: 'recall_story',
              mode: 'search',
              supplementalMaterialsOnly: true,
              supplementalMaterialsIncluded: true,
              supplementalMaterialHitCount: supHitCount,
              count: supHitCount,
              scopePending: true,
              coldStartNoChapters: prep.coldStartNoChapters,
            },
          };
        }
        return {
          ...forwarded,
          output: `${forwarded.output}\n\n${supText}`,
          metadata: {
            ...forwarded.metadata,
            ...searchLocatorMeta,
            supplementalMaterialsIncluded: true,
            supplementalMaterialHitCount: supHitCount,
          },
        };
      }
      case 'expand': {
        const evidence = params.evidenceHandle ?? extra.evidence_handle;
        if (!evidence) {
          return validationErrorResult(
            'recall_story',
            'expand',
            'missing-evidence-handle',
            'recall_story(mode="expand") 需要传入 search 命中返回的 evidenceHandle。如需通读整章请改用 read_chapters(mode="full_text")。',
          );
        }
        const mapped: Record<string, unknown> = {
          ...extra,
          action: 'expand',
          evidence_handle: evidence,
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.totalTokens !== undefined ? { total_tokens: params.totalTokens } : {}),
          ...(params.outputReserve !== undefined ? { output_reserve: params.outputReserve } : {}),
        };
        const out = await delegateUnderlyingTool('query_story', mapped, ctx);
        return forwardSingleDelegatedResult('recall_story', 'expand', out, {
          evidenceHandle: String(evidence),
          ...(params.query?.trim() ? { query: params.query.trim() } : {}),
        });
      }
      case 'catalog': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.entryType ? { entry_type: params.entryType } : {}),
          ...(params.status ? { status: params.status } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        const out = await delegateUnderlyingTool('catalog_entries', mapped, ctx);
        return forwardSingleDelegatedResult('recall_story', 'catalog', out, {
          ...(params.entryType ? { entryType: params.entryType } : {}),
          ...(params.status ? { status: params.status } : {}),
        });
      }
      case 'entry': {
        const entryId =
          params.entryId ?? (typeof extra.entry_id === 'string' ? extra.entry_id : undefined);
        if (!entryId) {
          return validationErrorResult(
            'recall_story',
            'entry',
            'missing-entry-id',
            'recall_story(mode="entry") 需要提供 entryId（来自 catalog 或 search 结果的 entryId）。',
          );
        }
        const out = await delegateUnderlyingTool('get_entry', { ...extra, entry_id: entryId }, ctx);
        return forwardSingleDelegatedResult('recall_story', 'entry', out, { entryId });
      }
      case 'entries': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const cap = Math.min(params.limit ?? 20, 50);
        let targetIds = Array.from(
          new Set([...(params.entryIds ?? []), ...(params.entryId ? [params.entryId] : [])]),
        )
          .map((id) => id.trim())
          .filter(Boolean)
          .slice(0, cap);

        let catalogTotal: number | undefined;
        let catalogOutcome: DelegatedOutcome | undefined;
        if (targetIds.length === 0) {
          const catalogParams: Record<string, unknown> = {
            ...extra,
            ...(params.entryType ? { entry_type: params.entryType } : {}),
            ...(params.status ? { status: params.status } : {}),
            ...(params.visibility ? { visibility: params.visibility } : {}),
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
            limit: cap,
          };
          catalogOutcome = await delegateUnderlyingTool('catalog_entries', catalogParams, ctx);
          if (!catalogOutcome.ok || outcomeHasSourceChanged(catalogOutcome)) {
            return forwardSingleDelegatedResult('recall_story', 'entries', catalogOutcome);
          }
          const rawTotal = catalogOutcome.result?.metadata?.total;
          if (typeof rawTotal === 'number') catalogTotal = rawTotal;
          targetIds = extractEntryIdsFromCatalogOutcome(catalogOutcome).slice(0, cap);
          if (targetIds.length === 0) {
            const allowAdult = readAuthoritativeAllowAdult(catalogOutcome.result);
            return {
              title: 'recall_story(entries): 0',
              output: sanitizeOutputForNativeReadContext(
                catalogOutcome.result?.output || '当前过滤条件下未找到设定卡条目。',
                effectiveCtx.readContext,
                allowAdult !== undefined ? { allowAdult } : undefined,
              ),
              metadata: {
                ok: true,
                facadeToolId: 'recall_story',
                mode: 'entries',
                delegatedToolIds: ['catalog_entries'],
                entryIds: [],
                count: 0,
                ...(catalogTotal !== undefined ? { total: catalogTotal } : {}),
              },
            };
          }
        }

        const outcomes = await Promise.all(
          targetIds.map((id) =>
            delegateUnderlyingTool('get_entry', { ...extra, entry_id: id }, ctx),
          ),
        );
        const sourceChangedHit = outcomes.find(outcomeHasSourceChanged);
        if (sourceChangedHit) {
          return forwardSingleDelegatedResult('recall_story', 'entries', sourceChangedHit);
        }

        const sections = outcomes.map((o, idx) => {
          const id = targetIds[idx]!;
          if (!o.result) {
            return `## 设定卡 ${id}（读取失败）\n${o.error ?? '读取失败'}`;
          }
          return o.result.output || `## 设定卡 ${id}\n（空返回）`;
        });
        const allOutcomes = catalogOutcome ? [catalogOutcome, ...outcomes] : outcomes;
        const okCount = outcomes.filter((o) => o.ok).length;
        const footer =
          catalogTotal !== undefined && catalogTotal > (params.offset ?? 0) + targetIds.length
            ? `\n\n_本批读取 ${okCount}/${targetIds.length} 张设定卡（共 ${catalogTotal} 条，可传 offset=${(params.offset ?? 0) + targetIds.length} 继续翻页）。_`
            : `\n\n_本批共读取 ${okCount}/${targetIds.length} 张设定卡。_`;
        const allowAdult = combineAuthoritativeAllowAdult(allOutcomes);
        const combined = sanitizeOutputForNativeReadContext(
          `${sections.join('\n\n---\n\n')}${footer}`,
          effectiveCtx.readContext,
          allowAdult !== undefined ? { allowAdult } : undefined,
        );
        return {
          title: `recall_story(entries): ${okCount}/${targetIds.length}`,
          output: combined,
          metadata: collectBundleMetadata('recall_story', 'entries', allOutcomes, {
            entryIds: targetIds,
            ...(params.entryType ? { entryType: params.entryType } : {}),
            count: okCount,
            ...(catalogTotal !== undefined ? { total: catalogTotal } : {}),
          }),
        };
      }
      case 'relations': {
        const seedId =
          params.entryId ??
          (typeof extra.seed_entry_id === 'string' ? extra.seed_entry_id : undefined);
        if (!seedId) {
          return validationErrorResult(
            'recall_story',
            'relations',
            'missing-seed-entry-id',
            'recall_story(mode="relations") 需要提供 entryId（起点角色/设定卡 ID）。',
          );
        }
        const mapped: Record<string, unknown> = {
          ...extra,
          seed_entry_id: seedId,
          ...(params.depth !== undefined ? { depth: params.depth } : {}),
          ...(params.budget !== undefined ? { budget: params.budget } : {}),
          ...(params.relationType ? { relation_type: params.relationType } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.totalTokens !== undefined ? { total_tokens: params.totalTokens } : {}),
          ...(params.outputReserve !== undefined ? { output_reserve: params.outputReserve } : {}),
        };
        const out = await delegateUnderlyingTool('query_relations', mapped, ctx);
        return forwardSingleDelegatedResult('recall_story', 'relations', out, {
          entryId: seedId,
          ...(params.relationType ? { relationType: params.relationType } : {}),
        });
      }
      case 'relationship_graph': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'recall_story',
          'relationship_graph',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const mapped: Record<string, unknown> = {
          ...extra,
          section: 'relationship_graph',
          ...(params.relationType ? { relationType: params.relationType } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        };
        const out = await delegateInternalShellRead(
          'project_structured_read',
          mapped,
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('recall_story', 'relationship_graph', out, {
          ...(params.relationType ? { relationType: params.relationType } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        });
      }
      case 'mentions': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.entryId ? { entry_id: params.entryId } : {}),
          ...(params.episodeId ? { episode_id: params.episodeId } : {}),
          ...(params.presence ? { presence: params.presence } : {}),
          ...(params.mentionsView ? { view: params.mentionsView } : {}),
          ...(params.gapThreshold !== undefined ? { gap_threshold: params.gapThreshold } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        const out = await delegateUnderlyingTool('query_mentions', mapped, ctx);
        return forwardSingleDelegatedResult('recall_story', 'mentions', out, {
          ...(params.entryId ? { entryId: params.entryId } : {}),
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          ...(params.mentionsView ? { mentionsView: params.mentionsView } : {}),
        });
      }
      case 'memory': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.query !== undefined ? { query: params.query } : {}),
        };
        const [out, hindsight] = await Promise.all([
          delegateUnderlyingTool('memory_query', mapped, ctx),
          fetchHindsightSummaryForFacade(ctx, effectiveCtx, {
            ...(params.query?.trim() ? { query: params.query.trim() } : {}),
            maxChars: 2400,
          }),
        ]);
        const forwarded = forwardSingleDelegatedResult('recall_story', 'memory', out, {
          ...(params.query?.trim() ? { query: params.query.trim() } : {}),
        });
        if (outcomeHasSourceChanged(out) || !hindsight?.text) {
          return forwarded;
        }
        return {
          ...forwarded,
          output: `${forwarded.output}\n\n## 作者创作记忆与演进账本（Hindsight）\n${hindsight.text}`,
          metadata: {
            ...forwarded.metadata,
            hindsightIncluded: true,
          },
        };
      }
      case 'materials': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'recall_story',
          'materials',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const safeCtx = stripNonDriftUnavailableReadContext(ctx);
        if (params.materialPath) {
          const rawPath = params.materialPath.trim();
          const isSpecialRef = /^(?:wiki:|url:|cache:|global[:/])/i.test(rawPath);
          const normalized = isSpecialRef ? rawPath : normalizeMaterialRelativePath(rawPath);
          if (!normalized) {
            return validationErrorResult(
              'recall_story',
              'materials',
              'invalid-material-path',
              `materialPath 必须是位于 research/、materials/ 或 references/ 目录下的合法相对路径（或考据缓存键 wiki:/url:、全局材料 global:），收到：${params.materialPath}`,
              { materialAction: 'read', materialPath: rawPath },
            );
          }
          const readLocator = { materialAction: 'read', materialPath: normalized };
          const libOut = await delegateInternalShellRead(
            'material_library_read',
            {
              ...extra,
              action: 'read',
              materialPath: normalized,
              ...(params.offset !== undefined ? { offset: params.offset } : {}),
              ...(params.offsetChar !== undefined ? { offsetChar: params.offsetChar } : {}),
              ...(params.limitChar !== undefined ? { limitChar: params.limitChar } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
              ...(params.focus ? { focus: params.focus } : {}),
            },
            safeCtx,
          );
          if (libOut.result !== undefined) {
            return forwardSingleDelegatedResult('recall_story', 'materials', libOut, readLocator);
          }
          if (!isSpecialRef) {
            const out = await delegateUnderlyingTool(
              'read_file',
              { ...extra, filePath: normalized },
              safeCtx,
            );
            return forwardSingleDelegatedResult('recall_story', 'materials', out, readLocator);
          }
          return forwardSingleDelegatedResult('recall_story', 'materials', libOut, readLocator);
        }

        const materialAction = params.query ? 'search' : 'list';
        const listLocator = {
          materialAction,
          ...(params.query?.trim() ? { query: params.query.trim() } : {}),
        };
        const libListOut = await delegateInternalShellRead(
          'material_library_read',
          {
            ...extra,
            action: materialAction,
            ...(params.query ? { query: params.query } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
          },
          safeCtx,
        );
        if (libListOut.result !== undefined && libListOut.ok) {
          return forwardSingleDelegatedResult('recall_story', 'materials', libListOut, listLocator);
        }

        const listOutcomes = await Promise.all(
          ALLOWED_MATERIAL_ROOTS.map((dir) =>
            delegateUnderlyingTool('list_files', { dirPath: dir, recursive: true }, safeCtx),
          ),
        );
        const sourceChangedHit = listOutcomes.find(outcomeHasSourceChanged);
        if (sourceChangedHit) {
          return forwardSingleDelegatedResult(
            'recall_story',
            'materials',
            sourceChangedHit,
            listLocator,
          );
        }
        const sections = ALLOWED_MATERIAL_ROOTS.map((dir, idx) => {
          const o = listOutcomes[idx]!;
          if (!o.result) return `### ${dir}/\n（目录不存在或不可读）`;
          const text = o.result.output.trim();
          return `### ${dir}/\n${text || '（暂无文件）'}`;
        });
        const allowAdult = combineAuthoritativeAllowAdult(listOutcomes);
        const output = sanitizeOutputForNativeReadContext(
          `## 作者考据与参考资料目录\n\n${sections.join('\n\n')}\n\n_传 materialPath（如 materials/xxx.md）可读取单篇参考资料正文。_`,
          effectiveCtx.readContext,
          allowAdult !== undefined ? { allowAdult } : undefined,
        );
        return {
          title: 'recall_story(materials)',
          output,
          metadata: collectBundleMetadata('recall_story', 'materials', listOutcomes, listLocator),
        };
      }
      case 'chapter_archive': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'recall_story',
          'chapter_archive',
          effectiveCtx,
        );
        if (gateRefusal) return gateRefusal;
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.offsetChar !== undefined ? { offsetChar: params.offsetChar } : {}),
          ...(params.limitChar !== undefined ? { limitChar: params.limitChar } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        const out = await delegateInternalShellRead('chapter_archive_read', mapped, ctx);
        return forwardSingleDelegatedResult('recall_story', 'chapter_archive', out, {
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        });
      }
      case 'sessions': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'recall_story',
          'sessions',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.sessionAction ? { sessionAction: params.sessionAction } : {}),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(params.sessionIds ? { sessionIds: params.sessionIds } : {}),
          ...(params.sessionView ? { sessionView: params.sessionView } : {}),
          ...(params.includeChildren !== undefined
            ? { includeChildren: params.includeChildren }
            : {}),
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.offset !== undefined ? { offset: params.offset } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        const out = await delegateInternalShellRead(
          'session_history_read',
          mapped,
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('recall_story', 'sessions', out, {
          ...(params.sessionAction ? { sessionAction: params.sessionAction } : {}),
          ...(params.sessionId ? { sessionId: params.sessionId } : {}),
          ...(params.sessionIds ? { sessionIds: params.sessionIds } : {}),
          ...(params.sessionView ? { sessionView: params.sessionView } : {}),
          ...(params.query?.trim() ? { query: params.query.trim() } : {}),
        });
      }
      default:
        return validationErrorResult(
          'recall_story',
          String(mode),
          'unsupported-mode',
          `recall_story 不支持的 mode="${String(mode)}"。可用 mode：search / expand / catalog / entry / entries / relations / relationship_graph / mentions / memory / materials / chapter_archive / sessions。`,
        );
    }
  },
});

function normalizeChapterListOutputIds(output: string): string {
  if (!output) return output;
  return output.replace(/^(\s*(?:[-*•]\s+)?)([^\s:：]+)\.md(?=\s*[:：])/gim, '$1$2');
}

// ── 2. read_chapters ─────────────────────────────────────────────────────────

export const readChaptersTool = defineTool<ReadChaptersInput>({
  id: 'read_chapters',
  description:
    'Unified read-only chapter reader for checking unlocked chapters, summaries, and full prose. ' +
    'Modes: list (list chapters and IDs), summaries (read chapter summaries and synopses), and ' +
    'full_text (read full text for chapterId or chapterIds, with optional offsetChar/limitChar or head/tail range slicing). ' +
    'Strictly enforces chapter horizon and spoiler isolation; unwritten or future chapters remain inaccessible.',
  parameters: readChaptersInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'full_text';
    switch (mode) {
      case 'list': {
        const out = await delegateUnderlyingTool('chapter_list', { ...extra }, ctx);
        const forwarded = forwardSingleDelegatedResult('read_chapters', 'list', out);
        return {
          ...forwarded,
          output: normalizeChapterListOutputIds(forwarded.output),
        };
      }
      case 'summaries': {
        const episodeIds =
          params.episodeIds && params.episodeIds.length > 0
            ? params.episodeIds
            : params.episodeId
              ? [params.episodeId]
              : undefined;
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(episodeIds ? { episodeIds } : {}),
          ...(params.fromIndex !== undefined ? { fromIndex: params.fromIndex } : {}),
          ...(params.toIndex !== undefined ? { toIndex: params.toIndex } : {}),
        };
        const out = await delegateUnderlyingTool('query_chapter_summary', mapped, ctx);
        return forwardSingleDelegatedResult('read_chapters', 'summaries', out, {
          ...(episodeIds ? { episodeIds } : {}),
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          ...(params.fromIndex !== undefined ? { fromIndex: params.fromIndex } : {}),
          ...(params.toIndex !== undefined ? { toIndex: params.toIndex } : {}),
        });
      }
      case 'full_text': {
        let targetIds = Array.from(
          new Set(
            [...(params.chapterIds ?? []), ...(params.chapterId ? [params.chapterId] : [])]
              .map((id) => normalizeChapterIdParam(id))
              .filter((id) => id.length > 0),
          ),
        );
        let resolvedFromEpisodeId: string | undefined;
        if (targetIds.length === 0) {
          const fallbackEpisodeIds = Array.from(
            new Set([
              ...(params.episodeIds ?? []),
              ...(params.episodeId ? [params.episodeId] : []),
            ]),
          ).filter((id) => id.trim().length > 0);
          if (fallbackEpisodeIds.length > 0) {
            targetIds = await resolveChapterIdsByEpisodeFromProject(
              ctx.projectPath,
              fallbackEpisodeIds,
            );
            if (targetIds.length > 0 && params.episodeId) {
              resolvedFromEpisodeId = params.episodeId;
            }
          }
        }
        if (targetIds.length === 0) {
          return validationErrorResult(
            'read_chapters',
            'full_text',
            'missing-chapter-id',
            'read_chapters(mode="full_text") 需要提供 chapterId / chapterIds 或可映射章节的 episodeId。若未知章节 ID，可先调 read_chapters(mode="list") 列出全书章节。',
          );
        }
        if (targetIds.length === 1) {
          const out = await delegateUnderlyingTool(
            'chapter_read',
            { ...extra, chapterId: targetIds[0]! },
            ctx,
          );
          const wrapped = forwardSingleDelegatedResult('read_chapters', 'full_text', out, {
            chapterId: targetIds[0],
            count: 1,
            ...(resolvedFromEpisodeId
              ? { resolvedFromEpisodeId, episodeId: resolvedFromEpisodeId }
              : {}),
          });
          if (wrapped.metadata?.ok !== false) {
            const sliced = sliceTextByCharRange(
              wrapped.output,
              params.offsetChar,
              params.limitChar,
            );
            return {
              ...wrapped,
              output: sliced.text,
              metadata: {
                ...wrapped.metadata,
                chapterId: targetIds[0],
                count: 1,
                ...(resolvedFromEpisodeId ? { resolvedFromEpisodeId } : {}),
                sliced: sliced.sliced,
                totalChars: sliced.totalChars,
                offsetChar: sliced.start,
                limitChar: params.limitChar,
              },
            };
          }
          return wrapped;
        }

        const outcomes = await Promise.all(
          targetIds.map((id) =>
            delegateUnderlyingTool('chapter_read', { ...extra, chapterId: id }, ctx),
          ),
        );
        const chapterSlices: Array<{
          chapterId: string;
          ok: boolean;
          sliced: boolean;
          totalChars?: number;
          offsetChar?: number;
          limitChar?: number;
        }> = [];
        const sections = outcomes.map((o, idx) => {
          const chId = targetIds[idx]!;
          const sourceChanged = outcomeHasSourceChanged(o);
          if (!o.result) {
            chapterSlices.push({ chapterId: chId, ok: false, sliced: false });
            const errText = o.error ?? '读取失败';
            return `## 章节 ${chId}（读取失败）\n${sourceChanged ? ensureSourceChangedGuidance(errText) : errText}`;
          }
          if (o.ok === false || sourceChanged) {
            chapterSlices.push({ chapterId: chId, ok: false, sliced: false });
            const errText = sourceChanged
              ? ensureSourceChangedGuidance(o.result.output)
              : o.result.output;
            return `## 章节 ${chId}（读取失败）\n${errText}`;
          }
          const sliced = sliceTextByCharRange(o.result.output, params.offsetChar, params.limitChar);
          chapterSlices.push({
            chapterId: chId,
            ok: o.ok,
            sliced: sliced.sliced,
            totalChars: sliced.totalChars,
            offsetChar: sliced.start,
            ...(params.limitChar !== undefined ? { limitChar: params.limitChar } : {}),
          });
          return `## 章节 ${chId}\n${sliced.text}`;
        });
        const anySliced = chapterSlices.some((s) => s.sliced);
        return {
          title: `read_chapters(full_text): ${targetIds.join(', ')}`,
          output: sections.join('\n\n'),
          metadata: collectBundleMetadata('read_chapters', 'full_text', outcomes, {
            chapterIds: targetIds,
            count: outcomes.filter((o) => o.ok).length,
            ...(resolvedFromEpisodeId ? { resolvedFromEpisodeId } : {}),
            ...(anySliced || params.offsetChar !== undefined || params.limitChar !== undefined
              ? {
                  sliced: anySliced,
                  ...(params.offsetChar !== undefined ? { offsetChar: params.offsetChar } : {}),
                  ...(params.limitChar !== undefined ? { limitChar: params.limitChar } : {}),
                  chapterSlices,
                }
              : {}),
          }),
        };
      }
      default:
        return validationErrorResult(
          'read_chapters',
          String(mode),
          'unsupported-mode',
          `read_chapters 不支持的 mode="${String(mode)}"。可用 mode：list / summaries / full_text。`,
        );
    }
  },
});

// ── 3. inspect_world ─────────────────────────────────────────────────────────

export const inspectWorldTool = defineTool<InspectWorldInput>({
  id: 'inspect_world',
  description:
    'Unified read-only inspection of world state, character cognition, writing rules, and world simulation. ' +
    'Modes: bundle (recommended combined fetch of world snapshot, cognition graph, subject states, character cognition boundaries, and optional info release plan), ' +
    'slice (state change slice), state (single-subject evidenced state), snapshot (world overview/cognition/presence projection), ' +
    'refs (reverse references), cognition (single-character knowledge boundary), cognition_graph (all-character cognition graph), ' +
    'info_release (information release plan), impacts (ripple-impact diagnosis), ' +
    'writing_rules (active writing rules, style confirmation status, style guide, world guardrails, chapter overrides, and world laws), and ' +
    'world_sim (background world simulation undercurrents and clock state).',
  parameters: inspectWorldInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'bundle';
    switch (mode) {
      case 'writing_rules': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'inspect_world',
          'writing_rules',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const [out, hindsight] = await Promise.all([
          delegateInternalShellRead(
            'project_structured_read',
            { ...extra, section: 'writing_rules' },
            stripNonDriftUnavailableReadContext(ctx),
          ),
          fetchHindsightSummaryForFacade(ctx, effectiveCtx, {
            domain: [
              'prose_style',
              'narrative_craft',
              'character_voice',
              'opening_hook',
              'global_habit',
            ],
            maxChars: 2400,
          }),
        ]);
        const forwarded = forwardSingleDelegatedResult('inspect_world', 'writing_rules', out);
        if (outcomeHasSourceChanged(out) || !hindsight?.text) {
          return forwarded;
        }
        return {
          ...forwarded,
          output: `${forwarded.output}\n\n## 作者创作记忆与已确认偏好（Hindsight）\n${hindsight.text}`,
          metadata: {
            ...forwarded.metadata,
            hindsightIncluded: true,
          },
        };
      }
      case 'world_sim': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'inspect_world',
          'world_sim',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        };
        const out = await delegateInternalShellRead(
          'world_sim_read',
          mapped,
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('inspect_world', 'world_sim', out, {
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        });
      }
      case 'slice': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.subjectIds ? { subjectIds: params.subjectIds } : {}),
          ...(params.type ? { type: params.type } : {}),
          ...(params.withPatches !== undefined ? { withPatches: params.withPatches } : {}),
          ...(params.at !== undefined ? { at: params.at } : {}),
        };
        const out = await delegateUnderlyingTool('query_world_slice', mapped, ctx);
        const forwarded = forwardSingleDelegatedResult('inspect_world', 'slice', out, {
          ...(params.subjectIds ? { subjectIds: params.subjectIds } : {}),
          ...(params.type ? { type: params.type } : {}),
          ...(params.at !== undefined ? { at: params.at } : {}),
        });
        if (
          forwarded.metadata?.ok === false &&
          (forwarded.output.includes('read-context-t-unknown') ||
            forwarded.metadata?.error === 'read-context-t-unknown')
        ) {
          return {
            ...forwarded,
            output: `${forwarded.output}\n（说明：当前阅读范围未绑定具体故事时间点 T，无法按时点裁剪动态世界切面；如需查写作规则/暗流请改用 inspect_world(mode="writing_rules"|"world_sim")，或在阅读范围中指定目标章/storyTime。）`,
          };
        }
        return forwarded;
      }
      case 'state': {
        const resolvedSubjectId =
          params.subjectId ?? (typeof extra.subjectId === 'string' ? extra.subjectId : undefined);
        if (!resolvedSubjectId) {
          return validationErrorResult(
            'inspect_world',
            'state',
            'missing-subject-id',
            'inspect_world(mode="state") 需要提供 subjectId。',
          );
        }
        const mapped: Record<string, unknown> = {
          ...extra,
          subjectId: resolvedSubjectId,
          ...(params.at !== undefined ? { at: params.at } : {}),
          ...(params.attrs ? { attrs: params.attrs } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'state',
          await delegateUnderlyingTool('query_world_state', mapped, ctx),
          {
            subjectId: resolvedSubjectId,
            entryId: resolvedSubjectId,
            ...(params.at !== undefined ? { at: params.at } : {}),
          },
        );
      }
      case 'snapshot': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.ats ? { ats: params.ats } : params.at !== undefined ? { at: params.at } : {}),
          ...(params.subjectCap !== undefined ? { subjectCap: params.subjectCap } : {}),
          ...(params.attrs ? { attrs: params.attrs } : {}),
          ...(params.projection ? { projection: params.projection } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'snapshot',
          await delegateUnderlyingTool('build_world_snapshot', mapped, ctx),
          {
            ...(params.projection ? { projection: params.projection } : {}),
            ...(params.at !== undefined ? { at: params.at } : {}),
          },
        );
      }
      case 'refs': {
        const resolvedSubjectId =
          params.subjectId ?? (typeof extra.subjectId === 'string' ? extra.subjectId : undefined);
        if (!resolvedSubjectId) {
          return validationErrorResult(
            'inspect_world',
            'refs',
            'missing-subject-id',
            'inspect_world(mode="refs") 需要提供 subjectId。',
          );
        }
        return forwardSingleDelegatedResult(
          'inspect_world',
          'refs',
          await delegateUnderlyingTool(
            'find_world_refs',
            { ...extra, subjectId: resolvedSubjectId },
            ctx,
          ),
          { subjectId: resolvedSubjectId, entryId: resolvedSubjectId },
        );
      }
      case 'cognition': {
        const charId =
          params.subjectId ??
          (typeof extra.characterSubjectId === 'string' ? extra.characterSubjectId : undefined);
        if (!charId) {
          return validationErrorResult(
            'inspect_world',
            'cognition',
            'missing-character-subject-id',
            'inspect_world(mode="cognition") 需要提供 subjectId（角色主体 ID）。',
          );
        }
        const mapped: Record<string, unknown> = {
          ...extra,
          characterSubjectId: charId,
          ...(params.at !== undefined ? { at: params.at } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'cognition',
          await delegateUnderlyingTool('query_cognition', mapped, ctx),
          {
            subjectId: charId,
            entryId: charId,
            ...(params.at !== undefined ? { at: params.at } : {}),
          },
        );
      }
      case 'cognition_graph': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.at !== undefined ? { at: params.at } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'cognition_graph',
          await delegateUnderlyingTool('query_cognition_graph', mapped, ctx),
          { ...(params.at !== undefined ? { at: params.at } : {}) },
        );
      }
      case 'info_release': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.sceneId ? { sceneId: params.sceneId } : {}),
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'info_release',
          await delegateUnderlyingTool('info_release_map_read', mapped, ctx),
          {
            ...(params.sceneId ? { sceneId: params.sceneId } : {}),
            ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          },
        );
      }
      case 'impacts': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.sourceChange ? { sourceChange: params.sourceChange } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_world',
          'impacts',
          await delegateUnderlyingTool('diagnose_impacts', mapped, ctx),
          { ...(params.sourceChange ? { sourceChange: params.sourceChange } : {}) },
        );
      }
      case 'bundle': {
        const batchIds = Array.from(
          new Set([
            ...(params.characterIds ?? []),
            ...(params.subjectIds ?? []),
            ...(params.subjectId ? [params.subjectId] : []),
          ]),
        )
          .filter((id) => id.trim().length > 0)
          .slice(0, 12);

        const tasks: Array<{ label: string; promise: Promise<DelegatedOutcome> }> = [
          {
            label: '5 轴世界快照',
            promise: delegateUnderlyingTool(
              'build_world_snapshot',
              {
                ...extra,
                ...(params.ats
                  ? { ats: params.ats }
                  : params.at !== undefined
                    ? { at: params.at }
                    : {}),
                ...(params.subjectCap !== undefined ? { subjectCap: params.subjectCap } : {}),
                ...(params.attrs ? { attrs: params.attrs } : {}),
              },
              ctx,
            ),
          },
          {
            label: '全角色认知图',
            promise: delegateUnderlyingTool(
              'query_cognition_graph',
              { ...extra, ...(params.at !== undefined ? { at: params.at } : {}) },
              ctx,
            ),
          },
        ];

        if (batchIds.length > 0) {
          tasks.push({
            label: `主体状态切面 (${batchIds.join(', ')})`,
            promise: delegateUnderlyingTool(
              'query_world_slice',
              {
                ...extra,
                subjectIds: batchIds,
                ...(params.type ? { type: params.type } : {}),
                withPatches: params.withPatches ?? true,
                ...(params.at !== undefined ? { at: params.at } : {}),
              },
              ctx,
            ),
          });
        }
        for (const id of batchIds) {
          tasks.push({
            label: `主体现态 [${id}]`,
            promise: delegateUnderlyingTool(
              'query_world_state',
              {
                ...extra,
                subjectId: id,
                ...(params.at !== undefined ? { at: params.at } : {}),
                ...(params.attrs ? { attrs: params.attrs } : {}),
              },
              ctx,
            ),
          });
          tasks.push({
            label: `角色认知边界 [${id}]`,
            promise: delegateUnderlyingTool(
              'query_cognition',
              {
                ...extra,
                characterSubjectId: id,
                ...(params.at !== undefined ? { at: params.at } : {}),
              },
              ctx,
            ),
          });
        }
        if (params.sceneId || params.episodeId) {
          tasks.push({
            label: '信息释放计划',
            promise: delegateUnderlyingTool(
              'info_release_map_read',
              {
                ...extra,
                ...(params.sceneId ? { sceneId: params.sceneId } : {}),
                ...(params.episodeId ? { episodeId: params.episodeId } : {}),
              },
              ctx,
            ),
          });
        }
        if (registry.get('query_world_tables') && extra.includeTables !== false) {
          tasks.push({
            label: '自定义世界状态表',
            promise: delegateUnderlyingTool(
              'query_world_tables',
              {
                ...extra,
                ...(params.at !== undefined ? { at: params.at } : {}),
              },
              ctx,
            ),
          });
        }

        const outcomes = await Promise.all(tasks.map((t) => t.promise));
        const output = tasks.map((t, i) => formatBundleSection(t.label, outcomes[i]!)).join('\n\n');
        return {
          title: `inspect_world(bundle)${batchIds.length > 0 ? `: ${batchIds.join(', ')}` : ''}`,
          output,
          metadata: collectBundleMetadata('inspect_world', 'bundle', outcomes, {
            characterIds: batchIds,
            ...(params.sceneId ? { sceneId: params.sceneId } : {}),
            ...(params.episodeId ? { episodeId: params.episodeId } : {}),
            count: outcomes.filter((o) => o.ok).length,
          }),
        };
      }
      default:
        return validationErrorResult(
          'inspect_world',
          String(mode),
          'unsupported-mode',
          `inspect_world 不支持的 mode="${String(mode)}"。可用 mode：bundle / slice / state / snapshot / refs / cognition / cognition_graph / info_release / impacts / writing_rules / world_sim。`,
        );
    }
  },
});

// ── 4. inspect_plot ──────────────────────────────────────────────────────────

export const inspectPlotTool = defineTool<InspectPlotInput>({
  id: 'inspect_plot',
  description:
    'Unified read-only inspection of plot structure, outlines, and narrative ledgers. ' +
    'Modes: overview (project overview, creative brief, genre tags, and world laws), outline (master outline and volume phases), ' +
    'episodes (episode outline plan), decisions (recorded story decisions), ' +
    'scene_graph (multi-line scene structure; reads the full graph in whole-book author mode and applies chapterTimeHorizon protection when chapter-bounded), ' +
    'promise (foreshadowing and promise ledger), arc (arc beat ledger), arc_summary (volume arc audit summaries), ' +
    'emotion_curve / growth_curve / pacing_curve (narrative curves), feedback_ledger (cross-chapter review feedback), and ' +
    'bundle (combined read of outline, scene graph, promises, and all three curves).',
  parameters: inspectPlotInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'scene_graph';
    switch (mode) {
      case 'overview': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'inspect_plot',
          'overview',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const out = await delegateInternalShellRead(
          'project_structured_read',
          { ...extra, section: 'overview' },
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('inspect_plot', 'overview', out);
      }
      case 'episodes': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'inspect_plot',
          'episodes',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const mapped: Record<string, unknown> = {
          ...extra,
          section: 'episodes',
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        };
        const out = await delegateInternalShellRead(
          'project_structured_read',
          mapped,
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('inspect_plot', 'episodes', out, {
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
        });
      }
      case 'decisions': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const gateRefusal = checkAuthorStructuredReadGate(
          'inspect_plot',
          'decisions',
          effectiveCtx,
          {
            allowColdStartStatic: true,
          },
        );
        if (gateRefusal) return gateRefusal;
        const out = await delegateInternalShellRead(
          'project_structured_read',
          { ...extra, section: 'decisions' },
          stripNonDriftUnavailableReadContext(ctx),
        );
        return forwardSingleDelegatedResult('inspect_plot', 'decisions', out);
      }
      case 'outline':
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'outline',
          await delegateUnderlyingTool('outline_read', { ...extra }, ctx),
        );
      case 'scene_graph': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const isChapterBounded = effectiveCtx.readContext?.h?.kind === 'chapter-bounded';
        const useAuthorPlans = params.authorPlans === true;
        const explicitHorizon =
          params.chapterTimeHorizon !== undefined
            ? params.chapterTimeHorizon
            : typeof extra.chapterTimeHorizon === 'boolean'
              ? extra.chapterTimeHorizon
              : undefined;
        const resolvedHorizon = explicitHorizon !== undefined ? explicitHorizon : isChapterBounded;
        const sanitizedExtra: Record<string, unknown> = { ...extra };
        if (useAuthorPlans) {
          delete sanitizedExtra.planPreview;
        } else if (
          sanitizedExtra.planPreview !== undefined &&
          (!asPlainObject(sanitizedExtra.planPreview) ||
            !asPlainObject(asPlainObject(sanitizedExtra.planPreview)?.expectedSource) ||
            !asPlainObject(asPlainObject(sanitizedExtra.planPreview)?.operation))
        ) {
          delete sanitizedExtra.planPreview;
        }
        const mapped: Record<string, unknown> = {
          ...sanitizedExtra,
          ...(params.timeQuery !== undefined ? { timeQuery: params.timeQuery } : {}),
          ...(useAuthorPlans
            ? { authorPlans: true }
            : resolvedHorizon
              ? { chapterTimeHorizon: true }
              : explicitHorizon === false
                ? { chapterTimeHorizon: false }
                : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'scene_graph',
          await delegateUnderlyingTool('scene_graph_read', mapped, ctx),
          { ...(useAuthorPlans ? { authorPlans: true } : {}) },
        );
      }
      case 'promise': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.sceneId ? { sceneId: params.sceneId } : {}),
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          ...(params.promiseProjection ? { projection: params.promiseProjection } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'promise',
          await delegateUnderlyingTool('query_promise', mapped, ctx),
          {
            ...(params.sceneId ? { sceneId: params.sceneId } : {}),
            ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          },
        );
      }
      case 'arc': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.episodeId ? { episodeId: params.episodeId } : {}),
          ...(params.arcRef ? { arcRef: params.arcRef } : {}),
          ...(params.arcProjection ? { projection: params.arcProjection } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'arc',
          await delegateUnderlyingTool('query_arc', mapped, ctx),
          {
            ...(params.episodeId ? { episodeId: params.episodeId } : {}),
            ...(params.arcRef ? { arcRef: params.arcRef } : {}),
          },
        );
      }
      case 'arc_summary': {
        const mapped: Record<string, unknown> = {
          ...extra,
          ...(params.arcRef ? { arcRef: params.arcRef } : {}),
        };
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'arc_summary',
          await delegateUnderlyingTool('query_arc_summary', mapped, ctx),
          { ...(params.arcRef ? { arcRef: params.arcRef } : {}) },
        );
      }
      case 'emotion_curve':
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'emotion_curve',
          await delegateUnderlyingTool(
            'emotion_curve_read',
            { ...extra, ...(params.sceneId ? { sceneId: params.sceneId } : {}) },
            ctx,
          ),
          { ...(params.sceneId ? { sceneId: params.sceneId } : {}) },
        );
      case 'growth_curve':
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'growth_curve',
          await delegateUnderlyingTool(
            'growth_curve_read',
            { ...extra, ...(params.characterId ? { characterId: params.characterId } : {}) },
            ctx,
          ),
          {
            ...(params.characterId
              ? { characterId: params.characterId, entryId: params.characterId }
              : {}),
          },
        );
      case 'pacing_curve':
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'pacing_curve',
          await delegateUnderlyingTool(
            'pacing_curve_read',
            { ...extra, ...(params.refId ? { refId: params.refId } : {}) },
            ctx,
          ),
          { ...(params.refId ? { refId: params.refId } : {}) },
        );
      case 'feedback_ledger': {
        const episodeId =
          params.episodeId ?? (typeof extra.episodeId === 'string' ? extra.episodeId : undefined);
        if (!episodeId) {
          return validationErrorResult(
            'inspect_plot',
            'feedback_ledger',
            'missing-episode-id',
            'inspect_plot(mode="feedback_ledger") 需要提供 episodeId。',
          );
        }
        return forwardSingleDelegatedResult(
          'inspect_plot',
          'feedback_ledger',
          await delegateUnderlyingTool(
            'feedback_ledger_read',
            {
              ...extra,
              episodeId,
              ...(params.artifactKey ? { artifactKey: params.artifactKey } : {}),
            },
            ctx,
          ),
          { episodeId, ...(params.artifactKey ? { artifactKey: params.artifactKey } : {}) },
        );
      }
      case 'bundle': {
        const effectiveCtx = resolveEffectiveContext(ctx);
        const isChapterBounded = effectiveCtx.readContext?.h?.kind === 'chapter-bounded';
        const resolvedBundleHorizon =
          params.chapterTimeHorizon !== undefined ? params.chapterTimeHorizon : isChapterBounded;
        const tasks: Array<{ label: string; promise: Promise<DelegatedOutcome> }> = [
          { label: '总大纲', promise: delegateUnderlyingTool('outline_read', {}, ctx) },
          {
            label: '多线场景结构',
            promise: delegateUnderlyingTool(
              'scene_graph_read',
              resolvedBundleHorizon
                ? { chapterTimeHorizon: true }
                : params.chapterTimeHorizon === false
                  ? { chapterTimeHorizon: false }
                  : {},
              ctx,
            ),
          },
          {
            label: '伏笔与承诺',
            promise: delegateUnderlyingTool(
              'query_promise',
              {
                ...(params.sceneId ? { sceneId: params.sceneId } : {}),
                ...(params.episodeId ? { episodeId: params.episodeId } : {}),
                ...(params.promiseProjection ? { projection: params.promiseProjection } : {}),
              },
              ctx,
            ),
          },
          {
            label: '情绪曲线',
            promise: delegateUnderlyingTool(
              'emotion_curve_read',
              params.sceneId ? { sceneId: params.sceneId } : {},
              ctx,
            ),
          },
          {
            label: '成长曲线',
            promise: delegateUnderlyingTool(
              'growth_curve_read',
              params.characterId ? { characterId: params.characterId } : {},
              ctx,
            ),
          },
          {
            label: '节奏曲线',
            promise: delegateUnderlyingTool(
              'pacing_curve_read',
              params.refId ? { refId: params.refId } : {},
              ctx,
            ),
          },
        ];
        if (params.episodeId) {
          tasks.push({
            label: '跨章反馈账本',
            promise: delegateUnderlyingTool(
              'feedback_ledger_read',
              {
                episodeId: params.episodeId,
                ...(params.artifactKey ? { artifactKey: params.artifactKey } : {}),
              },
              ctx,
            ),
          });
        }
        const outcomes = await Promise.all(tasks.map((t) => t.promise));
        return {
          title: 'inspect_plot(bundle)',
          output: tasks.map((t, i) => formatBundleSection(t.label, outcomes[i]!)).join('\n\n'),
          metadata: collectBundleMetadata('inspect_plot', 'bundle', outcomes, {
            ...(params.sceneId ? { sceneId: params.sceneId } : {}),
            ...(params.episodeId ? { episodeId: params.episodeId } : {}),
            ...(params.characterId ? { characterId: params.characterId } : {}),
            ...(params.refId ? { refId: params.refId } : {}),
            count: outcomes.filter((o) => o.ok).length,
          }),
        };
      }
      default:
        return validationErrorResult(
          'inspect_plot',
          String(mode),
          'unsupported-mode',
          `inspect_plot 不支持的 mode="${String(mode)}"。可用 mode：overview / outline / episodes / decisions / scene_graph / promise / arc / arc_summary / emotion_curve / growth_curve / pacing_curve / feedback_ledger / bundle。`,
        );
    }
  },
});

// ── 5. inspect_atlas ─────────────────────────────────────────────────────────

export const inspectAtlasTool = defineTool<InspectAtlasInput>({
  id: 'inspect_atlas',
  description:
    'Unified read-only spatial map inspection. ' +
    'Modes: capabilities (discover map capabilities and region overview), read (paginated read of maps, floors, objects, or connections by collection), ' +
    'scene_readback (read current scene layout, room paths, and spatial evidence before writing), ' +
    'route (compute route, distance, duration, or travel cost between two points), and check (read-only geometry consistency validation). ' +
    'Preserves pagination, unknown-state reporting, and perspective isolation.',
  parameters: inspectAtlasInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'scene_readback';
    const commonViewAndPage: Record<string, unknown> = {
      ...extra,
      ...(params?.view ? { view: params.view } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      ...(params?.cursor ? { cursor: params.cursor } : {}),
    };
    switch (mode) {
      case 'capabilities': {
        const capabilitiesCtx: ToolContext =
          ctx.readContext?.h?.kind === 'unavailable' ? { ...ctx, readContext: undefined } : ctx;
        return forwardSingleDelegatedResult(
          'inspect_atlas',
          'capabilities',
          await delegateUnderlyingTool('atlas_capabilities', commonViewAndPage, capabilitiesCtx),
        );
      }
      case 'read': {
        const collection =
          params.collection ??
          (typeof extra.collection === 'string' ? extra.collection : undefined);
        if (!collection) {
          return validationErrorResult(
            'inspect_atlas',
            'read',
            'missing-collection',
            'inspect_atlas(mode="read") 需要提供 collection（如 maps/floors/objects/connections）。',
          );
        }
        return forwardSingleDelegatedResult(
          'inspect_atlas',
          'read',
          await delegateUnderlyingTool('atlas_read', { ...commonViewAndPage, collection }, ctx),
          { collection },
        );
      }
      case 'scene_readback':
        return forwardSingleDelegatedResult(
          'inspect_atlas',
          'scene_readback',
          await delegateUnderlyingTool('atlas_scene_readback', commonViewAndPage, ctx),
        );
      case 'route': {
        const routeInput =
          params.routeInput ??
          (params.fromObjectId && params.toObjectId
            ? {
                fromObjectId: params.fromObjectId,
                toObjectId: params.toObjectId,
                metric: params.metric ?? 'duration',
              }
            : undefined);
        if (!routeInput) {
          return validationErrorResult(
            'inspect_atlas',
            'route',
            'missing-route-input',
            'inspect_atlas(mode="route") 需要提供 routeInput 或 fromObjectId + toObjectId。',
          );
        }
        return forwardSingleDelegatedResult(
          'inspect_atlas',
          'route',
          await delegateUnderlyingTool(
            'atlas_route',
            { ...extra, ...(params.view ? { view: params.view } : {}), input: routeInput },
            ctx,
          ),
          {
            ...(params.fromObjectId ? { fromObjectId: params.fromObjectId } : {}),
            ...(params.toObjectId ? { toObjectId: params.toObjectId } : {}),
          },
        );
      }
      case 'check': {
        let checkInput: Record<string, unknown> | undefined;
        if (params.checkInputJson) {
          try {
            const parsed = JSON.parse(params.checkInputJson);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              checkInput = parsed as Record<string, unknown>;
            }
          } catch {
            return validationErrorResult(
              'inspect_atlas',
              'check',
              'invalid-check-input-json',
              'inspect_atlas(mode="check") 的 checkInputJson 不是合法 JSON 对象。',
            );
          }
        } else {
          const fallbackInput = asPlainObject(asPlainObject(params.params)?.input);
          if (fallbackInput && Object.keys(fallbackInput).length > 0) {
            checkInput = fallbackInput;
          }
        }
        if (!checkInput) {
          return validationErrorResult(
            'inspect_atlas',
            'check',
            'missing-check-input',
            'inspect_atlas(mode="check") 需要提供 checkInputJson（含 kind="object-geometry", baseRevision, changes）。',
          );
        }
        return forwardSingleDelegatedResult(
          'inspect_atlas',
          'check',
          await delegateUnderlyingTool(
            'atlas_check',
            { ...extra, ...(params.view ? { view: params.view } : {}), input: checkInput },
            ctx,
          ),
        );
      }
      default:
        return validationErrorResult(
          'inspect_atlas',
          String(mode),
          'unsupported-mode',
          `inspect_atlas 不支持的 mode="${String(mode)}"。可用 mode：capabilities / read / scene_readback / route / check。`,
        );
    }
  },
});

// ── 6. search_craft ──────────────────────────────────────────────────────────

export const searchCraftTool = defineTool<SearchCraftInput>({
  id: 'search_craft',
  description:
    'Unified read-only search across 39 built-in craft guides (戏剧冲突/单场极性/同题三景/人物骨相/反转/爽点/题材 playbook), screenwriting & opening reference manuals (skillref:*), approved terminology, and canon notes. ' +
    'Modes: all (default combined lookup), craft (craft guides & skill references), terms (writing terminology), canon (fanfic/source canon analysis), catalog (list guides), ' +
    'and read (read full guide by docId or slug). Strictly respects project content rating isolation.',
  parameters: searchCraftInputSchema,
  async execute(params, ctx) {
    const extra = params?.params ?? {};
    const mode = params?.mode ?? 'all';
    const effectiveCtx = resolveEffectiveContext(ctx);
    const gateRefusal = checkAuthorStructuredReadGate('search_craft', mode, effectiveCtx, {
      allowColdStartStatic: true,
    });
    if (gateRefusal) return gateRefusal;
    const staticCraftCtx = stripNonDriftUnavailableReadContext(ctx);
    const craftParams: Record<string, unknown> = {
      ...extra,
      query: params.query ?? (typeof extra.query === 'string' ? extra.query : ''),
      ...(params.craftType ? { craft_type: params.craftType } : {}),
      ...(params.tags ? { tags: params.tags } : {}),
      ...(params.k !== undefined ? { k: params.k } : {}),
    };
    const termsParams: Record<string, unknown> = {
      ...extra,
      ...(params.query !== undefined ? { query: params.query } : {}),
      ...(params.category ? { category: params.category } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    };
    const canonParams: Record<string, unknown> = {
      ...extra,
      ...(params.projectId ? { projectId: params.projectId } : {}),
      ...(params.sourceId ? { sourceId: params.sourceId } : {}),
      ...(params.jobId ? { jobId: params.jobId } : {}),
      ...(params.domain ? { domain: params.domain } : {}),
      ...(params.reportKinds ? { reportKinds: params.reportKinds } : {}),
      ...(params.query !== undefined ? { query: params.query } : {}),
      ...(params.includeContent !== undefined ? { includeContent: params.includeContent } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    };
    switch (mode) {
      case 'catalog': {
        const catalogParams: Record<string, unknown> = {
          ...extra,
          ...(params.query !== undefined ? { query: params.query } : {}),
          ...(params.craftType ? { craftType: params.craftType } : {}),
          ...(params.tags ? { tags: params.tags } : {}),
          ...(params.locale ? { locale: params.locale } : {}),
          ...(params.limit !== undefined ? { limit: params.limit } : {}),
        };
        const [catalogOut, pinnedIds] = await Promise.all([
          delegateInternalShellRead('craft_catalog_read', catalogParams, staticCraftCtx),
          readPinnedCraftGuideIdsFromProject(ctx.projectPath),
        ]);
        const forwarded = forwardSingleDelegatedResult('search_craft', 'catalog', catalogOut, {
          ...(params.query?.trim() ? { query: params.query.trim() } : {}),
          ...(params.craftType ? { craftType: params.craftType } : {}),
        });
        return applyPinnedCraftGuideBoost(forwarded, pinnedIds, 'catalog');
      }
      case 'read': {
        const docId =
          params.docId ??
          (typeof extra.docId === 'string' ? extra.docId : undefined) ??
          (typeof extra.craftId === 'string' ? extra.craftId : undefined);
        const slug = params.slug ?? (typeof extra.slug === 'string' ? extra.slug : undefined);
        if (!docId && !slug) {
          return validationErrorResult(
            'search_craft',
            'read',
            'missing-craft-doc-selector',
            'search_craft(mode="read") 需要提供 docId 或 slug（可先调用 search_craft(mode="catalog") 查看可用指南清单）。',
          );
        }
        const readParams: Record<string, unknown> = {
          ...extra,
          ...(docId ? { docId } : {}),
          ...(slug ? { slug } : {}),
          ...(params.locale ? { locale: params.locale } : {}),
        };
        return forwardSingleDelegatedResult(
          'search_craft',
          'read',
          await delegateInternalShellRead('craft_doc_read', readParams, staticCraftCtx),
          { ...(docId ? { docId, entryId: docId } : {}), ...(slug ? { slug } : {}) },
        );
      }
      case 'craft': {
        const [craftOut, pinnedIds] = await Promise.all([
          delegateUnderlyingTool('query_craft', craftParams, staticCraftCtx),
          readPinnedCraftGuideIdsFromProject(ctx.projectPath),
        ]);
        const forwarded = forwardSingleDelegatedResult('search_craft', 'craft', craftOut, {
          ...(typeof craftParams.query === 'string' && craftParams.query.trim()
            ? { query: craftParams.query.trim() }
            : {}),
          ...(params.craftType ? { craftType: params.craftType } : {}),
        });
        return applyPinnedCraftGuideBoost(forwarded, pinnedIds, 'craft');
      }
      case 'terms':
        return forwardSingleDelegatedResult(
          'search_craft',
          'terms',
          await delegateUnderlyingTool('craft_terms_read', termsParams, ctx),
          {
            ...(params.query?.trim() ? { query: params.query.trim() } : {}),
            ...(params.category ? { category: params.category } : {}),
          },
        );
      case 'canon':
        return forwardSingleDelegatedResult(
          'search_craft',
          'canon',
          await delegateUnderlyingTool('decon_canon_read', canonParams, ctx),
          {
            ...(params.query?.trim() ? { query: params.query.trim() } : {}),
            ...(params.domain ? { domain: params.domain } : {}),
          },
        );
      case 'all': {
        const [craftOut, termsOut, canonOut, pinnedIds] = await Promise.all([
          delegateUnderlyingTool('query_craft', craftParams, staticCraftCtx),
          delegateUnderlyingTool('craft_terms_read', termsParams, ctx),
          delegateUnderlyingTool('decon_canon_read', canonParams, ctx),
          readPinnedCraftGuideIdsFromProject(ctx.projectPath),
        ]);
        const boostedCraftOut: DelegatedOutcome =
          pinnedIds.length > 0 && craftOut.result
            ? {
                ...craftOut,
                result: applyPinnedCraftGuideBoost(craftOut.result, pinnedIds, 'craft'),
              }
            : craftOut;
        const outcomes = [boostedCraftOut, termsOut, canonOut];
        const isZeroChapterColdStart = (o: DelegatedOutcome): boolean => {
          if (o.ok || outcomeHasSourceChanged(o)) return false;
          const cls = classifyColdStartOrScopePendingMeta(o.result?.metadata);
          return cls.matched && cls.coldStartNoChapters === true;
        };
        const formatProjectCraftSection = (label: string, o: DelegatedOutcome) =>
          isZeroChapterColdStart(o)
            ? `## ${label}（${o.toolId}：0 章冷启动静态降级）\n项目级${label}尚未绑定正文阅读范围，当前已优先返回内置手艺库与技能参考。`
            : formatBundleSection(label, o);
        const coldStartStaticDegraded = [termsOut, canonOut].some(isZeroChapterColdStart);
        const output = [
          formatBundleSection('手艺卡对照', boostedCraftOut),
          formatProjectCraftSection('写作术语解释', termsOut),
          formatProjectCraftSection('同人正史与拆书产物', canonOut),
        ].join('\n\n');
        return {
          title: `search_craft(all)${params.query ? `: ${params.query}` : ''}`,
          output,
          metadata: collectBundleMetadata('search_craft', 'all', outcomes, {
            ...(params.query?.trim() ? { query: params.query.trim() } : {}),
            ...(pinnedIds.length > 0 ? { pinnedCraftGuideIds: pinnedIds } : {}),
            ...(coldStartStaticDegraded ? { coldStartStaticDegraded: true } : {}),
            count: outcomes.filter((o) => o.ok).length,
          }),
        };
      }
      default:
        return validationErrorResult(
          'search_craft',
          String(mode),
          'unsupported-mode',
          `search_craft 不支持的 mode="${String(mode)}"。可用 mode：all / craft / terms / canon / catalog / read。`,
        );
    }
  },
});

export const unifiedRetrievalTools: readonly ToolDefinition[] = [
  wrapFacadeWithRangeAndCache(recallStoryTool),
  wrapFacadeWithRangeAndCache(readChaptersTool),
  wrapFacadeWithRangeAndCache(inspectWorldTool),
  wrapFacadeWithRangeAndCache(inspectPlotTool),
  wrapFacadeWithRangeAndCache(inspectAtlasTool),
  wrapFacadeWithRangeAndCache(searchCraftTool),
];
