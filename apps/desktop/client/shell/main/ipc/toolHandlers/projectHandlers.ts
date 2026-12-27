import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
/**
 * Project tool handlers — project_meta, project_structured_read, memory_query, memory_update, skill
 */
import { existsSync, lstatSync, promises as fsPromises, readFileSync } from 'node:fs';
import {
  atomicWriteFileAsync,
  existsAsync,
  readTextOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import * as yaml from 'yaml';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import type { ToolHandler } from './types';
import { effectApplied, effectNoOp } from './effectEvidence';
import {
  buildNativeProjectWriteResponse,
  runWithNativeProjectDocumentReceipt,
} from './nativeProjectDocumentReceipt';
import {
  creativeFieldKeys,
  clearStaleFields,
  creativeFieldKeySchema,
  isAdultOnlyAssetCard,
  isWritingStyleEstablished,
  projectStructuredReadInputSchema,
  writingRulesConfigSchema,
  type CreativeFieldKey,
  type NativeReadContext,
} from '@closure/shared-contracts';
import { loadProject, saveProject } from '../../sync';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import {
  assertProjectLockHeld,
  isProjectLockHeld,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveBoundedAuthorConstraint } from './authorReferenceRead';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  collectProjectAdultIsolationScope,
  valueContainsAdultSignal,
} from './creativeFieldDualTrackGuard';

/**
 * M-P0-09 写锁不变量守卫保存入口：
 * 生产路径强制要求调用链已持有 `withProjectLock(projectDir, ...)`（漏锁即抛
 * `project-write-lock-not-held`），避免读改写 `project.yaml` 并发丢更新；
 * 仅允许显式传入 `{ allowUnlockedForTest: true }` 兼容纯隔离单测。
 */
export function saveProjectWithLockGuard(
  projectDir: string,
  doc: Parameters<typeof saveProject>[1],
  opts?: { allowUnlockedForTest?: boolean },
): void {
  if (opts?.allowUnlockedForTest !== true) {
    assertProjectLockHeld(projectDir);
  }
  saveProject(projectDir, doc);
}

export const projectMetaHandler: ToolHandler = async ({ projectDir, readContext }) => {
  if (readContext?.pov.kind === 'character') {
    return {
      title: 'project_meta',
      output: '当前视角为角色视角，无权读取作者全知维度的项目主档案（project.yaml）。',
      metadata: {
        ok: false,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }
  const metaPath = path.join(projectDir, 'project.yaml');
  const rawContent = await readTextOrNullAsync(metaPath);
  if (rawContent === null) return { title: 'project_meta', output: '未找到项目设定文件。' };
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const allowedEpisodeIds = readContext
    ? boundedAllowedEpisodeIdsForReadContext(readContext)
    : null;
  const bounded = allowedEpisodeIds !== null;

  if (allowAdult && !bounded) {
    return {
      title: 'project_meta',
      output: rawContent,
      metadata: { ok: true, allowAdult: true, clipped: false },
    };
  }

  try {
    const parsed = yaml.parse(rawContent.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sanitized: Record<string, unknown> = structuredClone(parsed);
      const adultScope = !allowAdult
        ? collectProjectAdultIsolationScope(projectDir, sanitized)
        : null;
      const constraint = bounded ? resolveBoundedAuthorConstraint(projectDir, readContext) : null;
      const maxEpIdx = constraint?.bounded ? constraint.maxEpisodeIndex : undefined;

      if (adultScope) {
        if (Array.isArray(sanitized.asset_cards)) {
          sanitized.asset_cards = sanitized.asset_cards.filter((c) => {
            if (!c || typeof c !== 'object') return false;
            const id =
              typeof (c as { id?: unknown }).id === 'string'
                ? String((c as { id: string }).id).trim()
                : '';
            return !(id && adultScope.adultCardIds.has(id));
          });
        }
        if (Array.isArray(sanitized.episode_outlines)) {
          sanitized.episode_outlines = sanitized.episode_outlines.filter((ep) => {
            if (!ep || typeof ep !== 'object') return false;
            const id =
              typeof (ep as { id?: unknown }).id === 'string'
                ? String((ep as { id: string }).id).trim()
                : '';
            return !(id && adultScope.adultEpisodeIds.has(id));
          });
        }
        if (
          sanitized.novel &&
          typeof sanitized.novel === 'object' &&
          !Array.isArray(sanitized.novel)
        ) {
          const novel = sanitized.novel as Record<string, unknown>;
          if (Array.isArray(novel.chapters)) {
            novel.chapters = novel.chapters.filter((ch) => {
              if (!ch || typeof ch !== 'object') return false;
              const id =
                typeof (ch as { id?: unknown }).id === 'string'
                  ? String((ch as { id: string }).id).trim()
                  : '';
              return !(id && adultScope.adultChapterIds.has(id));
            });
          }
          if (Array.isArray(novel.story_decisions)) {
            novel.story_decisions = novel.story_decisions.filter((d) => {
              if (!d || typeof d !== 'object') return false;
              const id =
                typeof (d as { id?: unknown }).id === 'string'
                  ? String((d as { id: string }).id).trim()
                  : '';
              return !(id && adultScope.adultDecisionIds.has(id));
            });
          }
        }
        if (
          sanitized.scene_graph &&
          typeof sanitized.scene_graph === 'object' &&
          !Array.isArray(sanitized.scene_graph)
        ) {
          const sg = sanitized.scene_graph as Record<string, unknown>;
          if (Array.isArray(sg.nodes)) {
            sg.nodes = sg.nodes.filter((n) => {
              if (!n || typeof n !== 'object') return false;
              const id =
                typeof (n as { id?: unknown }).id === 'string'
                  ? String((n as { id: string }).id).trim()
                  : '';
              return !(id && adultScope.adultSceneIds.has(id));
            });
          }
          if (Array.isArray(sg.edges)) {
            sg.edges = sg.edges.filter((e) => {
              if (!e || typeof e !== 'object') return false;
              const rec = e as Record<string, unknown>;
              return !(
                (typeof rec.from === 'string' && adultScope.adultSceneIds.has(rec.from)) ||
                (typeof rec.to === 'string' && adultScope.adultSceneIds.has(rec.to))
              );
            });
          }
        }
        if (
          sanitized.relationship_graph &&
          typeof sanitized.relationship_graph === 'object' &&
          !Array.isArray(sanitized.relationship_graph)
        ) {
          const rg = sanitized.relationship_graph as Record<string, unknown>;
          const removedNodeIds = new Set<string>();
          if (Array.isArray(rg.nodes)) {
            rg.nodes = rg.nodes.filter((n) => {
              if (!n || typeof n !== 'object') return false;
              const rec = n as Record<string, unknown>;
              const cardId = typeof rec.assetCardId === 'string' ? rec.assetCardId.trim() : '';
              if (cardId && adultScope.adultCardIds.has(cardId)) {
                if (typeof rec.id === 'string') removedNodeIds.add(rec.id);
                return false;
              }
              return true;
            });
          }
          if (Array.isArray(rg.edges)) {
            rg.edges = rg.edges.filter((e) => {
              if (!e || typeof e !== 'object') return false;
              const rec = e as Record<string, unknown>;
              return !(
                (typeof rec.from === 'string' &&
                  (removedNodeIds.has(rec.from) || adultScope.adultCardIds.has(rec.from))) ||
                (typeof rec.to === 'string' &&
                  (removedNodeIds.has(rec.to) || adultScope.adultCardIds.has(rec.to)))
              );
            });
          }
        }
        if (
          sanitized.promise_registry &&
          typeof sanitized.promise_registry === 'object' &&
          !Array.isArray(sanitized.promise_registry)
        ) {
          const pr = sanitized.promise_registry as Record<string, unknown>;
          if (Array.isArray(pr.promises)) {
            pr.promises = pr.promises.filter((p) => {
              if (!p || typeof p !== 'object') return false;
              const id =
                typeof (p as { id?: unknown }).id === 'string'
                  ? String((p as { id: string }).id).trim()
                  : '';
              return !(id && adultScope.adultPromiseIds.has(id));
            });
          }
          if (Array.isArray(pr.beats)) {
            pr.beats = pr.beats.filter((b) => {
              if (!b || typeof b !== 'object') return false;
              const rec = b as Record<string, unknown>;
              return !(
                (typeof rec.promiseId === 'string' &&
                  adultScope.adultPromiseIds.has(rec.promiseId)) ||
                (typeof rec.episodeId === 'string' &&
                  adultScope.adultEpisodeIds.has(rec.episodeId)) ||
                (typeof rec.sceneRef === 'string' && adultScope.adultSceneIds.has(rec.sceneRef))
              );
            });
          }
        }
        if (
          sanitized.outline_v2 &&
          typeof sanitized.outline_v2 === 'object' &&
          !Array.isArray(sanitized.outline_v2)
        ) {
          const ov = sanitized.outline_v2 as Record<string, unknown>;
          if (Array.isArray(ov.phases)) {
            ov.phases = ov.phases.filter((p) => {
              if (!p || typeof p !== 'object') return false;
              const id =
                typeof (p as { id?: unknown }).id === 'string'
                  ? String((p as { id: string }).id).trim()
                  : '';
              return (
                !(id && adultScope.adultPhaseIds.has(id)) &&
                !valueContainsAdultSignal(p, adultScope.adultCustomCategoryIds)
              );
            });
          }
        }
        if (Array.isArray(sanitized.growth_curve)) {
          sanitized.growth_curve = sanitized.growth_curve.filter((gc) => {
            if (!gc || typeof gc !== 'object') return false;
            const cid =
              typeof (gc as { character_id?: unknown }).character_id === 'string'
                ? String((gc as { character_id: string }).character_id).trim()
                : '';
            return !(cid && adultScope.adultCardIds.has(cid));
          });
        }
      }

      if (bounded && allowedEpisodeIds !== null) {
        if (Array.isArray(sanitized.episode_outlines)) {
          sanitized.episode_outlines = sanitized.episode_outlines.filter((ep) => {
            if (!ep || typeof ep !== 'object') return false;
            const id =
              typeof (ep as { id?: unknown }).id === 'string'
                ? String((ep as { id: string }).id).trim()
                : '';
            return id ? allowedEpisodeIds.has(id) : false;
          });
        }
        if (
          sanitized.novel &&
          typeof sanitized.novel === 'object' &&
          !Array.isArray(sanitized.novel)
        ) {
          const novel = sanitized.novel as Record<string, unknown>;
          if (Array.isArray(novel.chapters)) {
            novel.chapters = novel.chapters.filter((ch) => {
              if (!ch || typeof ch !== 'object') return false;
              const rec = ch as Record<string, unknown>;
              const refs = Array.isArray(rec.episodeRefs)
                ? rec.episodeRefs.filter((r): r is string => typeof r === 'string')
                : [];
              if (refs.length > 0) return refs.some((r) => allowedEpisodeIds.has(r));
              if (maxEpIdx !== undefined && typeof rec.sort_order === 'number')
                return rec.sort_order <= maxEpIdx;
              return true;
            });
          }
        }
        if (
          sanitized.scene_graph &&
          typeof sanitized.scene_graph === 'object' &&
          !Array.isArray(sanitized.scene_graph)
        ) {
          const sg = sanitized.scene_graph as Record<string, unknown>;
          if (Array.isArray(sg.nodes)) {
            sg.nodes = sg.nodes.filter((n) => {
              if (!n || typeof n !== 'object') return false;
              const epId =
                typeof (n as { episodeId?: unknown }).episodeId === 'string'
                  ? String((n as { episodeId: string }).episodeId).trim()
                  : '';
              return !epId || allowedEpisodeIds.has(epId);
            });
          }
        }
        if (
          sanitized.outline_v2 &&
          typeof sanitized.outline_v2 === 'object' &&
          !Array.isArray(sanitized.outline_v2)
        ) {
          const ov = sanitized.outline_v2 as Record<string, unknown>;
          delete ov.ending_anchor;
          delete ov.ending_direction;
        }
      }

      const finalDoc = !allowAdult
        ? pruneRestrictedJsonValue(sanitized, { stripAuthorOnly: false, stripAdultOnly: true })
        : sanitized;
      return {
        title: 'project_meta',
        output: yaml.stringify(finalDoc),
        metadata: { ok: true, allowAdult, clipped: bounded },
      };
    }
  } catch {
    // Fall back to text block sanitizer below
  }

  const fallbackText = !allowAdult
    ? stripRestrictedTextBlocks(rawContent, { stripAuthorOnly: false, stripAdultOnly: true })
    : rawContent;
  return {
    title: 'project_meta',
    output: fallbackText,
    metadata: { ok: true, allowAdult, clipped: bounded },
  };
};

function readProjectSafeTextFile(projectDir: string, relativePath: string): string | null {
  try {
    const absPath = path.resolve(projectDir, relativePath);
    assertWithinProject(projectDir, absPath);
    if (!existsSync(absPath)) return null;
    const st = lstatSync(absPath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    return readFileSync(absPath, 'utf-8');
  } catch {
    return null;
  }
}

function boundedAllowedEpisodeIdsForReadContext(
  readContext: NativeReadContext,
): Set<string> | null {
  if (readContext.h.kind !== 'chapter-bounded') return null;
  const ordered = readContext.presentationOrder?.orderedEpisodeIds;
  // Fail-Closed: empty ordered episode list in chapter-bounded mode permits ZERO episodes (never returns null).
  if (!Array.isArray(ordered) || ordered.length === 0) {
    return new Set<string>();
  }
  const targetOrdinal =
    typeof readContext.h.targetOrdinal === 'number' && Number.isFinite(readContext.h.targetOrdinal)
      ? Math.max(0, Math.floor(readContext.h.targetOrdinal))
      : -1;
  if (targetOrdinal < 0) return new Set<string>();
  return new Set(
    ordered
      .slice(0, targetOrdinal + 1)
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
  );
}

/**
 * Internal Shell read-only handler for unified retrieval structured project sections
 * (`overview` / `episodes` / `decisions` / `relationship_graph` / `writing_rules`).
 * Never exposed to the LLM top-level tool surface; enforces qualified author `readContext`,
 * bounded chapter horizon clipping, and Fail-Closed `EffectiveRatingTrack` ADULT_ONLY stripping.
 */
export const projectStructuredReadHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const parsed = projectStructuredReadInputSchema.safeParse(params ?? {});
  if (!parsed.success) {
    return {
      title: 'project_structured_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params' },
    };
  }
  const { section, episodeId, relationType, visibility } = parsed.data;
  const isStaticNonSpoilerSection =
    section === 'overview' ||
    section === 'writing_rules' ||
    section === 'relationship_graph' ||
    section === 'decisions';

  let doc: Record<string, any> | null = null;
  try {
    doc = loadProject(projectDir) as Record<string, any> | null;
  } catch {
    doc = null;
  }
  const hasWrittenChapters = Array.isArray(doc?.novel?.chapters) && doc.novel.chapters.length > 0;
  const isColdStartEpisodes = section === 'episodes' && !hasWrittenChapters;

  if (readContext?.h.kind === 'unavailable') {
    const rawReason = readContext.h.reason ?? 'unknown';
    const isSourceChanged = rawReason.includes('source-changed');
    // Wave 6B: 已绑定会话发生 source-changed 漂移时仍按 WS-1 契约透明透传重绑指引；
    // 冷启动无 readContext / 非漂移 unavailable 时，对无剧透静态域与 0 章 episodes 直接放行。
    if (isSourceChanged || (!isStaticNonSpoilerSection && !isColdStartEpisodes)) {
      return {
        title: `project_structured_read:${section}`,
        output: isSourceChanged
          ? '项目元数据已更新，当前旧会话的阅读范围已作废；请勿继续并行重试其他读工具，立即调用 ask_author（传 readContextChoices）重新确认阅读范围。'
          : `当前阅读范围不可用（${rawReason}）。请通过 ask_author 确认阅读范围后再查询。`,
        metadata: {
          ok: false,
          section,
          reason: isSourceChanged
            ? 'read-context-unavailable:source-changed'
            : `read-context-unavailable:${rawReason}`,
          readContextStatus: 'unavailable',
        },
      };
    }
  } else if (!readContext) {
    if (!isStaticNonSpoilerSection && !isColdStartEpisodes) {
      return {
        title: `project_structured_read:${section}`,
        output: '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。',
        metadata: {
          ok: false,
          section,
          reason: 'read-context-missing',
          readContextStatus: 'unavailable',
        },
      };
    }
  }
  if (readContext && readContext.h.kind !== 'unavailable' && readContext.pov.kind !== 'author') {
    return {
      title: `project_structured_read:${section}`,
      output: `当前视角为「${readContext.pov.kind}」，无权读取作者全知维度的项目结构化信息（${section}）。请通过 ask_author 切换至作者视角后再试。`,
      metadata: {
        ok: false,
        section,
        reason: 'author-plan-scope-required',
        readContextStatus: 'unavailable',
      },
    };
  }

  const effectiveReadContext =
    readContext && readContext.h.kind !== 'unavailable' ? readContext : undefined;
  const allowedEpisodeIds = effectiveReadContext
    ? boundedAllowedEpisodeIdsForReadContext(effectiveReadContext)
    : null;
  if (episodeId && allowedEpisodeIds !== null && !allowedEpisodeIds.has(episodeId)) {
    return {
      title: `project_structured_read:${section}`,
      output: `当前有界阅读范围不允许读取未来章节 ${episodeId} 的结构化信息。`,
      metadata: {
        ok: false,
        section,
        episodeId,
        reason: 'chapter-not-eligible',
        readContextStatus: 'unavailable',
      },
    };
  }

  const sessionTrack = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: effectiveReadContext,
  });
  const targetTrack = episodeId
    ? resolveProjectEffectiveRatingTrack(projectDir, {
        targetEpisodeId: episodeId,
        readContext: effectiveReadContext,
      })
    : sessionTrack;
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) && sessionTrack.allowAdult && targetTrack.allowAdult;
  const stripAdultOnly = !allowAdult;
  const sanitizeOpts = { stripAuthorOnly: false, stripAdultOnly } as const;
  const adultEpisodeIds = stripAdultOnly
    ? collectAdultProjectEpisodeIds(projectDir)
    : new Set<string>();

  if (!doc && section !== 'writing_rules') {
    return {
      title: `project_structured_read:${section}`,
      output: '无法读取项目设定文件（project.yaml）。',
      metadata: { ok: false, section, reason: 'project-doc-unavailable' },
    };
  }

  const finalize = (rawMarkdown: string, extraMeta: Record<string, unknown>) => {
    const safeOutput = stripAdultOnly
      ? stripRestrictedTextBlocks(rawMarkdown, sanitizeOpts)
      : rawMarkdown;
    return {
      title: `project_structured_read:${section}`,
      output: safeOutput,
      metadata: {
        ok: true,
        section,
        allowAdult,
        ...extraMeta,
      },
    };
  };

  if (section === 'overview') {
    const rawOverview = {
      meta: doc?.meta ?? {},
      overview: doc?.overview ?? null,
      creative_brief: doc?.creative_brief ?? null,
      creative_philosophy: doc?.creative_brief?.creative_philosophy ?? null,
      creative_preferences: doc?.creative_preferences ?? null,
      genre_tags: doc?.creative_brief?.genre_tags ?? doc?.meta?.tags ?? [],
      commitments: doc?.creative_brief?.commitments ?? [],
    };
    const sanitized = stripAdultOnly
      ? pruneRestrictedJsonValue(rawOverview, sanitizeOpts)
      : rawOverview;
    const mdLines: string[] = [`# 项目总览：${String(sanitized.meta?.name ?? '未命名项目')}`];
    if (sanitized.meta?.type) mdLines.push(`- 类型：${String(sanitized.meta.type)}`);
    if (sanitized.meta?.description) mdLines.push(`- 简介：${String(sanitized.meta.description)}`);
    if (Array.isArray(sanitized.genre_tags) && sanitized.genre_tags.length > 0) {
      mdLines.push(`- 题材标签：${sanitized.genre_tags.map(String).join('、')}`);
    }
    if (sanitized.overview) {
      mdLines.push(
        `## Overview\n\`\`\`json\n${JSON.stringify(sanitized.overview, null, 2)}\n\`\`\``,
      );
    }
    if (sanitized.creative_brief) {
      mdLines.push(
        `## Creative Brief\n\`\`\`json\n${JSON.stringify(sanitized.creative_brief, null, 2)}\n\`\`\``,
      );
    }
    if (sanitized.creative_preferences) {
      mdLines.push(
        `## Creative Preferences\n\`\`\`json\n${JSON.stringify(sanitized.creative_preferences, null, 2)}\n\`\`\``,
      );
    }
    return finalize(mdLines.join('\n\n'), { overview: sanitized });
  }

  if (section === 'episodes') {
    const rawEpisodes: unknown[] = Array.isArray(doc?.episode_outlines) ? doc.episode_outlines : [];
    const filtered: Record<string, unknown>[] = [];
    for (const rawEp of rawEpisodes) {
      if (!rawEp || typeof rawEp !== 'object' || Array.isArray(rawEp)) continue;
      const ep = rawEp as Record<string, unknown>;
      const epId = typeof ep.id === 'string' ? ep.id.trim() : '';
      // Fail-Closed: in chapter-bounded mode, never admit episodes missing an id or outside allowedEpisodeIds.
      if (allowedEpisodeIds !== null) {
        if (!epId || !allowedEpisodeIds.has(epId)) continue;
      }
      if (episodeId && epId !== episodeId) continue;
      if (
        stripAdultOnly &&
        ((epId && adultEpisodeIds.has(epId)) || isRestrictedJsonRecord(ep, sanitizeOpts))
      )
        continue;
      filtered.push(stripAdultOnly ? pruneRestrictedJsonValue(ep, sanitizeOpts) : ep);
    }
    const formatEpisodeMd = (ep: Record<string, unknown>): string => {
      const idStr = typeof ep.id === 'string' ? ep.id : 'unknown';
      const idxStr = typeof ep.index === 'number' ? `#${ep.index}` : '';
      const titleStr =
        typeof ep.title === 'string' && ep.title.trim() ? `《${ep.title.trim()}》` : '';
      const lines: string[] = [`## ${idStr} ${idxStr} ${titleStr}`.trim()];
      const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : '');
      const list = (v: unknown) =>
        Array.isArray(v)
          ? v
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => x.trim())
          : [];
      if (str(ep.summary)) lines.push(`- 摘要：${str(ep.summary)}`);
      if (str(ep.purpose)) lines.push(`- 写作目的：${str(ep.purpose)}`);
      if (str(ep.core_event)) lines.push(`- 核心事件：${str(ep.core_event)}`);
      const unitInfo = [
        str(ep.unit_ref) ? `unit=${str(ep.unit_ref)}` : '',
        str(ep.unit_phase) ? `phase=${str(ep.unit_phase)}` : '',
      ]
        .filter(Boolean)
        .join(' / ');
      if (unitInfo) lines.push(`- 单元坐标：${unitInfo}`);
      if (str(ep.dramaticBudget)) lines.push(`- 戏剧预算：${str(ep.dramaticBudget)}`);
      const sceneRefs = list(ep.sceneRefs);
      if (sceneRefs.length > 0) lines.push(`- 关联场次：${sceneRefs.join('、')}`);
      if (
        ep.conflict_chain &&
        typeof ep.conflict_chain === 'object' &&
        !Array.isArray(ep.conflict_chain)
      ) {
        const cc = ep.conflict_chain as Record<string, unknown>;
        const parts = [
          str(cc.inciting_cause) ? `起因=${str(cc.inciting_cause)}` : '',
          str(cc.trigger_fuse) ? `导火索=${str(cc.trigger_fuse)}` : '',
          str(cc.obstacle_escalation) ? `阻力升级=${str(cc.obstacle_escalation)}` : '',
          str(cc.solution_means) ? `破局手段=${str(cc.solution_means)}` : '',
          str(cc.twist_type) ? `反转=${str(cc.twist_type)}` : '',
          str(cc.payoff_settlement) ? `结算=${str(cc.payoff_settlement)}` : '',
        ].filter(Boolean);
        if (parts.length > 0) lines.push(`- 冲突链：${parts.join(' → ')}`);
      }
      if (
        ep.climax_stakes_card &&
        typeof ep.climax_stakes_card === 'object' &&
        !Array.isArray(ep.climax_stakes_card)
      ) {
        const cs = ep.climax_stakes_card as Record<string, unknown>;
        const stakeParts = [
          str(cs.build_mode) ? `蓄势=${str(cs.build_mode)}` : '',
          str(cs.protagonist_at_stake) ? `赌注=${str(cs.protagonist_at_stake)}` : '',
          str(cs.target_reward) ? `回报=${str(cs.target_reward)}` : '',
        ].filter(Boolean);
        if (stakeParts.length > 0) lines.push(`- 高潮筹码卡：${stakeParts.join('；')}`);
        if (
          cs.payoff_settlement &&
          typeof cs.payoff_settlement === 'object' &&
          !Array.isArray(cs.payoff_settlement)
        ) {
          const ps = cs.payoff_settlement as Record<string, unknown>;
          const psParts = [
            str(ps.direct_gain) ? `直接收益=${str(ps.direct_gain)}` : '',
            str(ps.psychological_release) ? `心理释放=${str(ps.psychological_release)}` : '',
            str(ps.layered_reactions) ? `分层反应=${str(ps.layered_reactions)}` : '',
            str(ps.next_hook) ? `续钩=${str(ps.next_hook)}` : '',
          ].filter(Boolean);
          if (psParts.length > 0) lines.push(`- 高潮结算：${psParts.join('；')}`);
        }
      }
      const emoBeats = list(ep.emotional_beats);
      if (emoBeats.length > 0) lines.push(`- 情绪拍点：${emoBeats.join(' → ')}`);
      const paceBeats = list(ep.pacing_beats);
      if (paceBeats.length > 0) lines.push(`- 节奏拍点：${paceBeats.join(' → ')}`);
      if (str(ep.hook)) lines.push(`- 章末钩子：${str(ep.hook)}`);
      const foreshadowing = list(ep.foreshadowing);
      if (foreshadowing.length > 0) lines.push(`- 伏笔：${foreshadowing.join('；')}`);
      const payoffs = list(ep.payoffs);
      if (payoffs.length > 0) lines.push(`- 回收兑现：${payoffs.join('；')}`);
      return lines.join('\n');
    };
    const md =
      filtered.length === 0
        ? '当前阅读范围内暂无符合条件的集大纲（episode_outlines）。'
        : [`# 集大纲（共 ${filtered.length} 集）`, ...filtered.map(formatEpisodeMd)].join('\n\n');
    return finalize(md, { count: filtered.length, episodes: filtered });
  }

  if (section === 'decisions') {
    const rawDecisions: unknown[] = Array.isArray(doc?.novel?.story_decisions)
      ? doc.novel.story_decisions
      : Array.isArray(doc?.story_decisions)
        ? doc.story_decisions
        : [];
    const filtered: Record<string, unknown>[] = [];
    for (const rawDec of rawDecisions) {
      if (!rawDec || typeof rawDec !== 'object' || Array.isArray(rawDec)) continue;
      const dec = rawDec as Record<string, unknown>;
      const decEp =
        (typeof dec.relatedEpisodeId === 'string' && dec.relatedEpisodeId.trim()) ||
        (typeof dec.related_episode_id === 'string' && dec.related_episode_id.trim()) ||
        (typeof dec.episodeId === 'string' && dec.episodeId.trim()) ||
        (typeof dec.episode_id === 'string' && dec.episode_id.trim()) ||
        '';
      if (allowedEpisodeIds !== null && decEp && !allowedEpisodeIds.has(decEp)) continue;
      if (episodeId && decEp && decEp !== episodeId) continue;
      if (
        stripAdultOnly &&
        ((decEp && adultEpisodeIds.has(decEp)) || isRestrictedJsonRecord(dec, sanitizeOpts))
      )
        continue;
      filtered.push(stripAdultOnly ? pruneRestrictedJsonValue(dec, sanitizeOpts) : dec);
    }
    const md =
      filtered.length === 0
        ? '当前暂无已记录的创作决策（story_decisions）。'
        : `# 创作决策（共 ${filtered.length} 条）\n\n\`\`\`json\n${JSON.stringify(filtered, null, 2)}\n\`\`\``;
    return finalize(md, { count: filtered.length, decisions: filtered });
  }

  if (section === 'relationship_graph') {
    const rawGraph =
      doc?.relationship_graph && typeof doc.relationship_graph === 'object'
        ? (doc.relationship_graph as { nodes?: unknown[]; edges?: unknown[] })
        : { nodes: [], edges: [] };
    const cardSchema = stripAdultOnly
      ? (() => {
          try {
            return readCardSchemaOptionalSync(projectDir);
          } catch {
            return null;
          }
        })()
      : null;
    const adultCardIds = new Set<string>();
    if (stripAdultOnly && Array.isArray(doc?.asset_cards)) {
      for (const rawCard of doc.asset_cards) {
        if (!rawCard || typeof rawCard !== 'object' || Array.isArray(rawCard)) continue;
        const cardRec = rawCard as Record<string, unknown>;
        const cid = typeof cardRec.id === 'string' ? cardRec.id.trim() : '';
        if (
          cid &&
          (isAdultOnlyAssetCard(cardRec, cardSchema) ||
            isRestrictedJsonRecord(cardRec, sanitizeOpts))
        ) {
          adultCardIds.add(cid);
        }
      }
    }
    const nodeToCardId = new Map<string, string>();
    const adultNodeIds = new Set<string>();
    const nodes: Record<string, unknown>[] = [];
    for (const rawNode of Array.isArray(rawGraph.nodes) ? rawGraph.nodes : []) {
      if (!rawNode || typeof rawNode !== 'object' || Array.isArray(rawNode)) continue;
      const n = rawNode as Record<string, unknown>;
      const nid = typeof n.id === 'string' ? n.id.trim() : '';
      const cid = typeof n.assetCardId === 'string' ? n.assetCardId.trim() : '';
      if (nid && cid) nodeToCardId.set(nid, cid);
      if (
        stripAdultOnly &&
        ((cid && adultCardIds.has(cid)) ||
          isAdultOnlyAssetCard(n, cardSchema) ||
          isRestrictedJsonRecord(n, sanitizeOpts) ||
          (typeof n.label === 'string' &&
            stripRestrictedTextBlocks(n.label, sanitizeOpts) !== n.label))
      ) {
        if (nid) adultNodeIds.add(nid);
        if (cid) adultCardIds.add(cid);
        continue;
      }
      nodes.push(stripAdultOnly ? pruneRestrictedJsonValue(n, sanitizeOpts) : n);
    }
    let edges = (Array.isArray(rawGraph.edges) ? rawGraph.edges : [])
      .filter((e): e is Record<string, unknown> =>
        Boolean(e && typeof e === 'object' && !Array.isArray(e)),
      )
      .filter((e) => {
        if (!stripAdultOnly) return true;
        const from = typeof e.from === 'string' ? e.from.trim() : '';
        const to = typeof e.to === 'string' ? e.to.trim() : '';
        const fromCard = nodeToCardId.get(from) ?? from;
        const toCard = nodeToCardId.get(to) ?? to;
        const pCard = typeof e.perspectiveCardId === 'string' ? e.perspectiveCardId.trim() : '';
        return !(
          adultNodeIds.has(from) ||
          adultNodeIds.has(to) ||
          adultCardIds.has(from) ||
          adultCardIds.has(to) ||
          adultCardIds.has(fromCard) ||
          adultCardIds.has(toCard) ||
          (pCard && adultCardIds.has(pCard)) ||
          isAdultOnlyAssetCard(e, cardSchema) ||
          isRestrictedJsonRecord(e, sanitizeOpts) ||
          e.visibility === 'adult_only' ||
          (typeof e.label === 'string' &&
            stripRestrictedTextBlocks(e.label, sanitizeOpts) !== e.label)
        );
      })
      .map((e) => (stripAdultOnly ? pruneRestrictedJsonValue(e, sanitizeOpts) : e));
    if (relationType && relationType.trim()) {
      const needle = relationType.trim().toLowerCase();
      edges = edges.filter((e) => {
        const rel = String(
          e.relationType ?? e.relation_type ?? e.label ?? e.type ?? '',
        ).toLowerCase();
        return rel.includes(needle);
      });
    }
    if (visibility && visibility.trim()) {
      const vis = visibility.trim().toLowerCase();
      edges = edges.filter((e) => String(e.visibility ?? '').toLowerCase() === vis);
    }
    const graph = { nodes, edges };
    const md =
      nodes.length === 0 && edges.length === 0
        ? '当前项目人物关系图为空（0 节点，0 关系边）。'
        : `# 人物关系图（${nodes.length} 节点 / ${edges.length} 关系边）\n\n\`\`\`json\n${JSON.stringify(graph, null, 2)}\n\`\`\``;
    return finalize(md, { nodeCount: nodes.length, edgeCount: edges.length, graph });
  }

  // section === 'writing_rules'
  const rulesRaw =
    readProjectSafeTextFile(projectDir, 'settings/writing-rules.json') ??
    readProjectSafeTextFile(projectDir, `${WORKSPACE_DIRECTORY_NAME}/writing-rules.json`);
  let writingRulesParsed: unknown = null;
  if (rulesRaw) {
    try {
      const json = JSON.parse(rulesRaw) as unknown;
      writingRulesParsed = stripAdultOnly ? pruneRestrictedJsonValue(json, sanitizeOpts) : json;
    } catch {
      writingRulesParsed = stripAdultOnly
        ? stripRestrictedTextBlocks(rulesRaw, sanitizeOpts)
        : rulesRaw;
    }
  }
  const styleMdRaw = readProjectSafeTextFile(projectDir, 'settings/style.md');
  const styleMd = styleMdRaw
    ? stripAdultOnly
      ? stripRestrictedTextBlocks(styleMdRaw, sanitizeOpts)
      : styleMdRaw
    : null;
  const chapterRuleOverridesRaw = readProjectSafeTextFile(
    projectDir,
    'settings/chapter-rule-overrides.json',
  );
  let chapterRuleOverrides: Record<string, unknown> | null = null;
  if (chapterRuleOverridesRaw) {
    try {
      const parsedOverrides = JSON.parse(chapterRuleOverridesRaw) as unknown;
      if (
        parsedOverrides &&
        typeof parsedOverrides === 'object' &&
        !Array.isArray(parsedOverrides)
      ) {
        chapterRuleOverrides = (
          stripAdultOnly ? pruneRestrictedJsonValue(parsedOverrides, sanitizeOpts) : parsedOverrides
        ) as Record<string, unknown>;
      }
    } catch {
      chapterRuleOverrides = null;
    }
  }
  const worldConstitutionRaw =
    doc?.world_setting?.world_constitution ?? doc?.world_setting?.constitution ?? null;
  const worldConstitution = worldConstitutionRaw
    ? stripAdultOnly
      ? pruneRestrictedJsonValue(worldConstitutionRaw, sanitizeOpts)
      : worldConstitutionRaw
    : null;
  const worldGuardrailsRaw = doc?.world_setting?.world_guardrails ?? null;
  const worldGuardrails = worldGuardrailsRaw
    ? stripAdultOnly
      ? pruneRestrictedJsonValue(worldGuardrailsRaw, sanitizeOpts)
      : worldGuardrailsRaw
    : null;
  const commitmentsRaw = doc?.creative_brief?.commitments ?? null;
  const commitments = commitmentsRaw
    ? stripAdultOnly
      ? pruneRestrictedJsonValue(commitmentsRaw, sanitizeOpts)
      : commitmentsRaw
    : null;
  const taboosRaw = doc?.creative_brief?.taboos ?? null;
  const taboos = taboosRaw
    ? stripAdultOnly
      ? pruneRestrictedJsonValue(taboosRaw, sanitizeOpts)
      : taboosRaw
    : null;

  const parsedRulesForCheck =
    writingRulesParsed &&
    typeof writingRulesParsed === 'object' &&
    !Array.isArray(writingRulesParsed)
      ? writingRulesConfigSchema.safeParse(writingRulesParsed)
      : null;
  const styleConfirmed: boolean | undefined =
    writingRulesParsed &&
    typeof writingRulesParsed === 'object' &&
    !Array.isArray(writingRulesParsed) &&
    typeof (writingRulesParsed as Record<string, unknown>).styleConfirmed === 'boolean'
      ? ((writingRulesParsed as Record<string, unknown>).styleConfirmed as boolean)
      : undefined;
  const writingStyleEstablished = isWritingStyleEstablished(
    parsedRulesForCheck?.success ? parsedRulesForCheck.data : null,
    styleMd ?? undefined,
  );

  const mdParts: string[] = [
    '# 写作规范与文风约束',
    `- 文风确立状态：styleConfirmed=${styleConfirmed === undefined ? '未显式标记（按存量规则兼容推导）' : String(styleConfirmed)}，writingStyleEstablished=${String(writingStyleEstablished)}`,
  ];
  if (writingRulesParsed !== null) {
    mdParts.push(
      `## writing-rules.json\n\`\`\`json\n${typeof writingRulesParsed === 'string' ? writingRulesParsed : JSON.stringify(writingRulesParsed, null, 2)}\n\`\`\``,
    );
  }
  if (chapterRuleOverrides !== null) {
    mdParts.push(
      `## 单章规则覆写（chapter_rule_overrides）\n\`\`\`json\n${JSON.stringify(chapterRuleOverrides, null, 2)}\n\`\`\``,
    );
  }
  if (styleMd) {
    mdParts.push(`## style.md\n${styleMd}`);
  }
  if (worldGuardrails) {
    mdParts.push(
      `## 六大防写崩护栏（world_guardrails）\n\`\`\`json\n${JSON.stringify(worldGuardrails, null, 2)}\n\`\`\``,
    );
  }
  if (worldConstitution) {
    mdParts.push(
      `## 世界宪法（world_constitution）\n${typeof worldConstitution === 'string' ? worldConstitution : JSON.stringify(worldConstitution, null, 2)}`,
    );
  }
  if (commitments) {
    mdParts.push(`## 创作承诺（commitments）\n${JSON.stringify(commitments, null, 2)}`);
  }
  if (taboos) {
    mdParts.push(`## 禁区与忌讳（taboos）\n${JSON.stringify(taboos, null, 2)}`);
  }
  if (mdParts.length === 2) {
    mdParts.push(
      '当前项目尚未配置 writing-rules.json、style.md、world_guardrails 或 world_constitution。',
    );
  }
  return finalize(mdParts.join('\n\n'), {
    hasWritingRules: writingRulesParsed !== null,
    hasStyleMd: styleMd !== null,
    styleConfirmed: styleConfirmed ?? null,
    writingStyleEstablished,
    writingRules: writingRulesParsed,
    styleMd,
    chapterRuleOverrides,
    chapter_rule_overrides: chapterRuleOverrides,
    worldGuardrails,
    world_guardrails: worldGuardrails,
    worldConstitution,
    commitments,
    taboos,
  });
};

export const listStaleFieldsHandler: ToolHandler = async ({ projectDir }) => {
  let doc: ReturnType<typeof loadProject>;
  try {
    doc = loadProject(projectDir);
  } catch {
    return {
      title: 'list_stale_fields',
      output: '无法读取项目设定文件，暂无 stale 字段候选。',
      metadata: { ok: false, reason: 'project_load_failed', staleFields: [] as CreativeFieldKey[] },
    };
  }
  if (!doc) {
    return {
      title: 'list_stale_fields',
      output: '项目尚未初始化或项目设定文件损坏，暂无 stale 字段候选。',
      metadata: { ok: false, reason: 'project_missing', staleFields: [] as CreativeFieldKey[] },
    };
  }
  const meta = doc.field_metadata ?? {};
  const staleFields: CreativeFieldKey[] = creativeFieldKeys.filter(
    (key) => meta[key]?.stale === true,
  );
  const output =
    staleFields.length > 0
      ? `stale 字段候选（${staleFields.length}）：${staleFields.join(', ')}`
      : '当前无 stale 字段（所有创作字段均为最新）。';
  return { title: 'list_stale_fields', output, metadata: { ok: true, staleFields } };
};

const dismissFail = (output: string, reason: string) =>
  buildNativeProjectWriteResponse({
    toolId: 'dismiss_stale_fields',
    output,
    ok: false,
    applied: false,
    noOpReason: reason,
    metadata: { reason, dismissed: [] as CreativeFieldKey[], skipped: [] as CreativeFieldKey[] },
  });

export const dismissStaleFieldsHandler: ToolHandler = async ({ params, projectDir }) => {
  const rawFields = (params as { fields?: unknown }).fields;
  if (!Array.isArray(rawFields) || rawFields.length === 0)
    return dismissFail('入参 fields 须为非空 CreativeFieldKey[] 数组。', 'invalid_fields_param');
  const parsedFields: CreativeFieldKey[] = [];
  for (const f of rawFields) {
    const parse = creativeFieldKeySchema.safeParse(f);
    if (parse.success) parsedFields.push(parse.data);
  }
  if (parsedFields.length === 0)
    return dismissFail('入参 fields 无合法 CreativeFieldKey（全部畸形）。', 'invalid_fields_param');

  const executeLocked = async () => {
    let doc: ReturnType<typeof loadProject>;
    try {
      doc = loadProject(projectDir);
    } catch {
      return {
        result: dismissFail('无法读取项目设定文件，dismiss 失败。', 'project_load_failed'),
        saved: false,
      };
    }
    if (!doc)
      return {
        result: dismissFail('项目尚未初始化或项目设定文件损坏，dismiss 失败。', 'project_missing'),
        saved: false,
      };
    const meta = doc.field_metadata ?? {};
    const lockedSkipped: CreativeFieldKey[] = [];
    const dismissible = parsedFields.filter((f) => {
      if (meta[f]?.locked === true) {
        lockedSkipped.push(f);
        return false;
      }
      return true;
    });
    const currentStale = creativeFieldKeys.filter((key) => meta[key]?.stale === true);
    const dismissibleSet = new Set(dismissible);
    const dismissedActual = currentStale.filter((f) => dismissibleSet.has(f));
    const remainingStale = clearStaleFields(currentStale, dismissible);

    if (dismissedActual.length === 0) {
      const outputLines = [
        lockedSkipped.length > 0
          ? `入参字段全被作者锁定，未 dismiss（需作者先解锁）：${lockedSkipped.join(', ')}。`
          : '入参字段均非 stale（无需 dismiss，幂等无效果）。',
        remainingStale.length > 0
          ? `剩余 stale 字段（${remainingStale.length}）：${remainingStale.join(', ')}。`
          : '现在所有字段均为最新（无 stale）。',
      ];
      return {
        result: buildNativeProjectWriteResponse({
          toolId: 'dismiss_stale_fields',
          output: outputLines.join('\n'),
          ok: true,
          applied: false,
          noOpReason: lockedSkipped.length > 0 ? 'all_fields_locked' : 'no_stale_fields',
          metadata: { dismissed: [] as CreativeFieldKey[], skipped: lockedSkipped, remainingStale },
        }),
        saved: false,
      };
    }

    const metaNext = { ...meta };
    for (const f of dismissedActual) {
      const existing = metaNext[f] ?? {
        version: 0,
        source: 'user' as const,
        locked: false,
        stale: false,
        dependsOn: [],
      };
      metaNext[f] = { ...existing, stale: false };
    }
    doc.field_metadata = metaNext;
    const prevMeta = (doc.meta && typeof doc.meta === 'object' ? doc.meta : {}) as Record<
      string,
      unknown
    >;
    const prevVersion =
      typeof prevMeta.version === 'number' && Number.isFinite(prevMeta.version)
        ? prevMeta.version
        : 0;
    doc.meta = {
      ...prevMeta,
      version: prevVersion + 1,
      updated_at: new Date().toISOString(),
    } as typeof doc.meta;

    let nativeChapterSourceMutation: unknown;
    try {
      nativeChapterSourceMutation = (
        await runWithNativeProjectDocumentReceipt(projectDir, [], () =>
          saveProjectWithLockGuard(projectDir, doc),
        )
      ).mutation;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        result: buildNativeProjectWriteResponse({
          toolId: 'dismiss_stale_fields',
          output: `落盘失败（saveProject 抛错：${reason}），dismiss 未生效。`,
          ok: false,
          applied: false,
          writerStarted: Boolean(
            (err as { nativeWriteStarted?: boolean } | null)?.nativeWriteStarted,
          ),
          noOpReason: 'save_failed',
          metadata: {
            reason: 'save_failed',
            dismissed: [] as CreativeFieldKey[],
            skipped: lockedSkipped,
            remainingStale,
          },
        }),
        saved: false,
      };
    }

    const outputLines = [
      `已清除 ${dismissedActual.length} 个字段的 stale 标记：${dismissedActual.join(', ')}。`,
      ...(lockedSkipped.length > 0
        ? [
            `⚠️ ${lockedSkipped.length} 个字段被作者锁定，未清除 stale（需作者先解锁）：${lockedSkipped.join(', ')}。`,
          ]
        : []),
      remainingStale.length > 0
        ? `剩余 stale 字段（${remainingStale.length}）：${remainingStale.join(', ')}。`
        : '现在所有字段均为最新（无 stale）。',
    ];
    return {
      result: {
        title: 'dismiss_stale_fields',
        output: outputLines.join('\n'),
        metadata: {
          ok: true,
          applied: true,
          dismissed: dismissedActual,
          skipped: lockedSkipped,
          remainingStale,
          ...(nativeChapterSourceMutation !== undefined ? { nativeChapterSourceMutation } : {}),
        },
        ...effectApplied('dismiss_stale_fields'),
      },
      saved: true,
    };
  };

  let lockedOutcome: Awaited<ReturnType<typeof executeLocked>>;
  try {
    lockedOutcome = isProjectLockHeld(projectDir)
      ? await executeLocked()
      : await withProjectLock(projectDir, executeLocked);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return dismissFail(`落盘失败（项目写锁不可用：${reason}），dismiss 未生效。`, 'save_failed');
  }
  if (lockedOutcome.saved)
    notifyUI({ type: 'file:changed', projectPath: projectDir, path: 'project.yaml' });
  return lockedOutcome.result;
};

function escapeTokenRegex(id: string): string {
  return id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectRecordEpisodeRefs(rec: Record<string, unknown>): string[] {
  const refs: string[] = [];
  for (const key of [
    'episodeId',
    'episode_id',
    'chapterId',
    'chapter_id',
    'chapter',
    'episode',
    'sourceEpisodeId',
    'relatedEpisodeId',
    'related_episode_id',
  ]) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) refs.push(val.trim());
  }
  for (const key of ['episodeRefs', 'episode_refs', 'chapterIds', 'chapter_ids']) {
    const arr = rec[key];
    if (Array.isArray(arr)) {
      for (const v of arr) if (typeof v === 'string' && v.trim()) refs.push(v.trim());
    }
  }
  return refs;
}

function filterMemoryTree(
  value: unknown,
  opts: {
    stripAdultOnly: boolean;
    adultEpisodeIds: ReadonlySet<string>;
    allowedEpisodeIds: ReadonlySet<string> | null;
    disallowedEpisodeIds?: ReadonlySet<string>;
    chapterOrdinalById: ReadonlyMap<string, number>;
    targetOrdinal?: number;
    maxEpisodeIndex?: number;
  },
): unknown {
  const sanitizeOpts = { stripAuthorOnly: false, stripAdultOnly: opts.stripAdultOnly } as const;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const next = filterMemoryTree(item, opts);
      if (next !== undefined) out.push(next);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (opts.stripAdultOnly && isRestrictedJsonRecord(rec, sanitizeOpts)) return undefined;
    const refs = collectRecordEpisodeRefs(rec);
    if (opts.stripAdultOnly && refs.some((r) => opts.adultEpisodeIds.has(r))) return undefined;
    if (opts.allowedEpisodeIds !== null) {
      for (const r of refs) {
        const chOrd = opts.chapterOrdinalById.get(r);
        const permitted =
          opts.allowedEpisodeIds.has(r) ||
          (chOrd !== undefined && opts.targetOrdinal !== undefined && chOrd <= opts.targetOrdinal);
        if (!permitted) return undefined;
      }
      const rawIdx = rec.episodeIndex ?? rec.episode_index ?? rec.chapterIndex ?? rec.chapter_index;
      if (
        typeof rawIdx === 'number' &&
        Number.isFinite(rawIdx) &&
        opts.maxEpisodeIndex !== undefined &&
        rawIdx > opts.maxEpisodeIndex
      ) {
        return undefined;
      }
    }
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      if (opts.stripAdultOnly && opts.adultEpisodeIds.has(k)) continue;
      if (opts.disallowedEpisodeIds?.has(k)) continue;
      if (opts.allowedEpisodeIds !== null) {
        const keyOrd = opts.chapterOrdinalById.get(k);
        if (keyOrd !== undefined && opts.targetOrdinal !== undefined && keyOrd > opts.targetOrdinal)
          continue;
      }
      const child = filterMemoryTree(v, opts);
      if (child !== undefined) next[k] = child;
    }
    return next;
  }
  if (typeof value === 'string') {
    return opts.stripAdultOnly ? stripRestrictedTextBlocks(value, sanitizeOpts) : value;
  }
  return value;
}

export const memoryQueryHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      const rawReason = readContext.h.reason ?? 'unknown';
      const isSourceChanged = rawReason.includes('source-changed');
      return {
        title: 'memory_query',
        output: isSourceChanged
          ? '项目元数据已更新，当前阅读范围已作废；请调用 ask_author 重新确认阅读范围。'
          : `当前阅读范围不可用（${rawReason}）。请确认阅读范围后再查询故事记忆。`,
        metadata: {
          ok: false,
          reason: isSourceChanged
            ? 'read-context-unavailable:source-changed'
            : `read-context-unavailable:${rawReason}`,
          readContextStatus: 'unavailable',
        },
      };
    }
    if (readContext.pov.kind !== 'author') {
      return {
        title: 'memory_query',
        output: `当前视角为「${readContext.pov.kind}」，无权读取作者全知维度的故事记忆（story-memory.yaml）。`,
        metadata: {
          ok: false,
          reason: 'author-plan-scope-required',
          readContextStatus: 'unavailable',
        },
      };
    }
  }

  const { query } = (params ?? {}) as { query?: string };
  const memPath = path.join(projectDir, 'story-memory.yaml');
  assertWithinProject(projectDir, memPath);
  const rawContent = await readTextOrNullAsync(memPath);
  if (rawContent === null)
    return { title: 'memory_query', output: '未找到故事记忆文件（story-memory.yaml）。' };

  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;
  const stripAdultOnly = !allowAdult;
  const adultEpisodeIds = stripAdultOnly
    ? collectAdultProjectEpisodeIds(projectDir)
    : new Set<string>();
  const allowedEpisodeIds = readContext
    ? boundedAllowedEpisodeIdsForReadContext(readContext)
    : null;
  const constraint = resolveBoundedAuthorConstraint(projectDir, readContext);
  const chapterOrdinalById = constraint.bounded
    ? constraint.chapterOrdinalById
    : new Map<string, number>();
  const targetOrdinal =
    readContext?.h.kind === 'chapter-bounded' ? readContext.h.targetOrdinal : undefined;
  const maxEpisodeIndex = constraint.bounded ? constraint.maxEpisodeIndex : undefined;

  let content = rawContent;
  const blockedTokenIds = new Set<string>(adultEpisodeIds);
  const disallowedEpisodeIds = new Set<string>();
  if (allowedEpisodeIds !== null && readContext?.h.kind === 'chapter-bounded') {
    for (const epId of readContext.presentationOrder.orderedEpisodeIds) {
      if (!allowedEpisodeIds.has(epId)) {
        disallowedEpisodeIds.add(epId);
        blockedTokenIds.add(epId);
      }
    }
    for (const [chId, ord] of chapterOrdinalById.entries()) {
      if (targetOrdinal === undefined || ord > targetOrdinal) {
        disallowedEpisodeIds.add(chId);
        blockedTokenIds.add(chId);
      }
    }
  }

  if (stripAdultOnly || allowedEpisodeIds !== null) {
    let handledYaml = false;
    try {
      const parsedYaml = yaml.parse(rawContent);
      if (parsedYaml && typeof parsedYaml === 'object') {
        const filtered = filterMemoryTree(parsedYaml, {
          stripAdultOnly,
          adultEpisodeIds,
          allowedEpisodeIds,
          disallowedEpisodeIds,
          chapterOrdinalById,
          targetOrdinal,
          maxEpisodeIndex,
        });
        content = filtered === undefined ? '' : yaml.stringify(filtered);
        handledYaml = true;
      }
    } catch {
      // Fallback to text/line filtering below.
    }
    if (!handledYaml) {
      if (stripAdultOnly) {
        content = stripRestrictedTextBlocks(content, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        });
      }
    }
    if (blockedTokenIds.size > 0 && content) {
      const tokenPattern = new RegExp(
        `(?:^|[^A-Za-z0-9_-])(?:${[...blockedTokenIds].map(escapeTokenRegex).join('|')})(?=$|[^A-Za-z0-9_-])`,
      );
      content = content
        .split('\n')
        .filter((line) => !tokenPattern.test(line))
        .join('\n');
    }
  }

  if (!query) {
    return {
      title: 'memory_query',
      output: content,
      metadata: { ok: true, allowAdult, clipped: allowedEpisodeIds !== null },
    };
  }

  const lines = content.split('\n');
  const matched = lines.filter((l) => l.toLowerCase().includes(query.toLowerCase()));
  return {
    title: `memory_query: ${query}`,
    output: matched.length > 0 ? matched.join('\n') : `未找到与「${query}」相关的记忆条目。`,
    metadata: { ok: true, count: matched.length, allowAdult, clipped: allowedEpisodeIds !== null },
  };
};

function isMemoryEntryAdultRestricted(
  item: unknown,
  adultEpisodeIds: ReadonlySet<string>,
): boolean {
  if (typeof item === 'string') {
    if (hasAdultRestrictedTextContent(item) || valueContainsAdultSignal(item)) return true;
    for (const epId of adultEpisodeIds) {
      if (item.includes(epId)) return true;
    }
    return false;
  }
  if (!item || typeof item !== 'object') return false;
  const rec = item as Record<string, unknown>;
  if (isRestrictedJsonRecord(rec, { stripAuthorOnly: false, stripAdultOnly: true })) return true;
  if (valueContainsAdultSignal(rec)) return true;
  for (const key of ['episodeId', 'episode_id', 'chapterId', 'chapter_id', 'ref']) {
    const v = rec[key];
    if (typeof v === 'string' && adultEpisodeIds.has(v.trim())) return true;
  }
  return false;
}

function mergePreservedAdultMemoryTree(
  existing: unknown,
  incoming: unknown,
  adultEpisodeIds: ReadonlySet<string>,
): unknown {
  if (Array.isArray(existing) && Array.isArray(incoming)) {
    const hiddenItems = existing.filter((item) =>
      isMemoryEntryAdultRestricted(item, adultEpisodeIds),
    );
    if (hiddenItems.length === 0) return incoming;
    return [...incoming, ...hiddenItems];
  }
  if (
    existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    incoming &&
    typeof incoming === 'object' &&
    !Array.isArray(incoming)
  ) {
    const existObj = existing as Record<string, unknown>;
    const nextObj: Record<string, unknown> = { ...(incoming as Record<string, unknown>) };
    for (const [k, existVal] of Object.entries(existObj)) {
      if (k in nextObj) {
        nextObj[k] = mergePreservedAdultMemoryTree(existVal, nextObj[k], adultEpisodeIds);
      } else if (isMemoryEntryAdultRestricted(existVal, adultEpisodeIds)) {
        nextObj[k] = existVal;
      }
    }
    return nextObj;
  }
  return incoming;
}

export const memoryUpdateHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const { content } = params as { content: string };
  const allowAdult =
    !isShowcaseSandboxTarget({ projectDir }) &&
    resolveProjectEffectiveRatingTrack(projectDir, { readContext }).allowAdult;

  if (
    !allowAdult &&
    (hasAdultRestrictedTextContent(content) || valueContainsAdultSignal(content))
  ) {
    return {
      title: 'memory_update',
      output:
        '故事记忆更新被双轨安全策略拒绝：当前处于全龄/公开轨，禁止写入成人向/R18受限记忆内容。',
      isError: true,
      metadata: { ok: false, applied: false, reason: 'dual-track-isolated' },
      ...effectNoOp('memory_update', 'dual-track-isolated'),
    };
  }

  let finalContent = content;
  const writeLocked = async () => {
    assertWritableSafePath(projectDir);
    const memPath = path.join(projectDir, 'story-memory.yaml');
    assertWithinProject(projectDir, memPath);
    assertWritableSafePath(memPath);

    if (!allowAdult) {
      const existingRaw = await readTextOrNullAsync(memPath);
      if (existingRaw !== null) {
        try {
          const adultEpisodeIds = collectAdultProjectEpisodeIds(projectDir);
          const existingParsed = yaml.parse(existingRaw);
          const incomingParsed = yaml.parse(content);
          if (
            existingParsed &&
            incomingParsed &&
            typeof existingParsed === 'object' &&
            typeof incomingParsed === 'object'
          ) {
            const merged = mergePreservedAdultMemoryTree(
              existingParsed,
              incomingParsed,
              adultEpisodeIds,
            );
            finalContent = yaml.stringify(merged);
          }
        } catch {
          // Non-YAML or unparseable memory file: keep validated content (already verified free of adult markers).
        }
      }
    }

    snapshotToLocalHistory(projectDir, memPath, finalContent);
    registerSelfWrite(memPath);
    await atomicWriteFileAsync(memPath, finalContent, 'utf-8');
  };
  if (isProjectLockHeld(projectDir)) await writeLocked();
  else await withProjectLock(projectDir, writeLocked);

  notifyUI({ type: 'memory:changed', projectPath: projectDir });
  notifyUI({ type: 'file:changed', projectPath: projectDir, path: 'story-memory.yaml' });
  return {
    title: 'memory_update',
    output: `故事记忆已更新（${finalContent.length} 字符）。`,
    ...effectApplied('memory_update'),
  };
};

export const skillHandler: ToolHandler = async ({ params, projectDir }) => {
  const { name } = params as { name: string };
  const skillsDir = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'skills');
  assertWithinProject(projectDir, skillsDir);

  if (!(await existsAsync(skillsDir)))
    return { title: 'skill', output: `未找到技能「${name}」。当前没有可用技能。` };

  const files = (await fsPromises.readdir(skillsDir)).filter((f) => f.endsWith('.md'));
  const match = files.find((f) => f.replace('.md', '') === name);
  if (!match) {
    const available = files.map((f) => f.replace('.md', '')).join(', ');
    return { title: 'skill', output: `未找到技能「${name}」。可用技能：${available || '无'}` };
  }

  const content = (await readTextOrNullAsync(path.join(skillsDir, match))) ?? '';
  return { title: `skill: ${name}`, output: content };
};
