/**
 * Tool handler for promoting a project research cache pool entry into a
 * durable project material under `<project>/materials/online/` + material index.
 *
 * Never throws (mirror research handlers): missing project, `00000` sandbox,
 * invalid params, or missing cache entries all return polite structured responses.
 */
import path from 'node:path';
import { getAgentSession } from '@closure/desktop-agent';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import {
  buildUrlCacheKey,
  buildWikiCacheKey,
  getResearchCacheEntry,
  listResearchCacheEntries,
  promoteResearchCacheToMaterial,
  searchResearchCachePool,
} from '../../research/researchCachePool';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { effectApplied } from './effectEvidence';
import type { ToolHandler } from './types';

function checkSessionAllowsResearchPromotion(
  sessionId: string,
  projectDir: string,
): { allowed: true } | { allowed: false; mode: string } {
  const trimmedSession = sessionId.trim();
  if (!trimmedSession) return { allowed: true };
  try {
    const session = getAgentSession(trimmedSession);
    if (!session) return { allowed: true };
    if (session.projectPath) {
      const a = foldPathForDenyOrKey(path.resolve(session.projectPath));
      const b = foldPathForDenyOrKey(path.resolve(projectDir));
      if (a !== b) return { allowed: false, mode: 'cross-project' };
    }
    if ((session as { capabilityMode?: unknown }).capabilityMode === 'readonly') {
      return { allowed: false, mode: 'readonly' };
    }
    const mode = session.permissionMode;
    if (mode && mode !== 'execution' && mode !== 'auto') {
      return { allowed: false, mode };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

type PromoteCategory = 'community-wiki' | 'criticism' | 'author-interview' | 'other';

const VALID_CATEGORIES: ReadonlySet<string> = new Set<PromoteCategory>([
  'community-wiki',
  'criticism',
  'author-interview',
  'other',
]);

function coerceCategory(raw: unknown): PromoteCategory | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return VALID_CATEGORIES.has(trimmed) ? (trimmed as PromoteCategory) : undefined;
}

function resolveTargetCacheKey(
  projectPath: string,
  params: Record<string, unknown>,
  allowAdult: boolean,
): { cacheKey: string; matchedBy: 'cacheKey' | 'url' | 'wiki-title' | 'title-search' } | null {
  const explicitKey = typeof params.cacheKey === 'string' ? params.cacheKey.trim() : '';
  if (explicitKey) {
    return { cacheKey: explicitKey, matchedBy: 'cacheKey' };
  }

  const url = typeof params.url === 'string' ? params.url.trim() : '';
  if (url) {
    const urlKey = buildUrlCacheKey(url);
    const direct = getResearchCacheEntry({
      projectPath,
      cacheKey: urlKey,
      maxAgeMs: Number.POSITIVE_INFINITY,
      allowAdult,
    });
    if (direct) return { cacheKey: direct.cacheKey, matchedBy: 'url' };
    const entries = listResearchCacheEntries({ projectPath, limit: 200, allowAdult });
    const byUrl = entries.find(
      (e) => e.url === url || e.finalUrl === url || buildUrlCacheKey(e.finalUrl) === urlKey,
    );
    if (byUrl) return { cacheKey: byUrl.cacheKey, matchedBy: 'url' };
    return { cacheKey: urlKey, matchedBy: 'url' };
  }

  const title = typeof params.title === 'string' ? params.title.trim() : '';
  const siteId = typeof params.siteId === 'string' ? params.siteId.trim() : '';
  if (title) {
    if (siteId) {
      const wikiKey = buildWikiCacheKey(siteId, title);
      const direct = getResearchCacheEntry({
        projectPath,
        cacheKey: wikiKey,
        maxAgeMs: Number.POSITIVE_INFINITY,
        allowAdult,
      });
      if (direct) return { cacheKey: direct.cacheKey, matchedBy: 'wiki-title' };
    }
    const entries = listResearchCacheEntries({ projectPath, limit: 200, allowAdult });
    const exactTitle = entries.find((e) => e.title.trim().toLowerCase() === title.toLowerCase());
    if (exactTitle) return { cacheKey: exactTitle.cacheKey, matchedBy: 'title-search' };
    const hits = searchResearchCachePool({ projectPath, query: title, limit: 5, allowAdult });
    if (hits.length > 0) {
      return { cacheKey: hits[0]!.cacheKey, matchedBy: 'title-search' };
    }
  }

  return null;
}

export function createPromoteResearchCacheHandler(): ToolHandler {
  return async ({ params, projectDir, sessionId, readContext }) => {
    const trimmedProject = projectDir?.trim() ?? '';
    if (!trimmedProject) {
      return {
        title: 'promote_research_cache',
        output: '当前未打开具体作品项目，无法将考据缓存转正为项目材料。请先打开目标项目后再试。',
        metadata: { ok: false, error: 'no-project' },
      };
    }

    if (isShowcaseSandboxTarget(trimmedProject)) {
      return {
        title: 'promote_research_cache',
        output:
          '当前处于 00000 示范书只读沙盒，禁止向项目材料库写入文件（已保护示范书目录不被修改）。',
        metadata: { ok: false, error: 'showcase-sandbox-readonly' },
      };
    }

    const perm = checkSessionAllowsResearchPromotion(sessionId, trimmedProject);
    if (!perm.allowed) {
      return {
        title: 'promote_research_cache',
        output: `当前会话处于 ${perm.mode} 模式，禁止直接将考据缓存转正落盘至项目材料库。请切回执行模式后再试。`,
        metadata: { ok: false, error: 'permission-mode-forbidden', mode: perm.mode },
      };
    }

    const allowAdult = resolveProjectEffectiveRatingTrack(trimmedProject, {
      readContext,
    }).allowAdult;
    const resolved = resolveTargetCacheKey(trimmedProject, params, allowAdult);
    if (!resolved) {
      return {
        title: 'promote_research_cache',
        output: '参数不足或在考据缓存池中未找到匹配条目：请提供 cacheKey、url 或已抓取的 title。',
        metadata: { ok: false, error: 'not-found' },
      };
    }

    const category = coerceCategory(params.category);
    const result = await promoteResearchCacheToMaterial({
      projectPath: trimmedProject,
      cacheKey: resolved.cacheKey,
      ...(category ? { category } : {}),
      allowAdult,
      ...(readContext !== undefined ? { readContext } : {}),
    });

    if (!result.ok) {
      return {
        title: 'promote_research_cache',
        output: `转正失败：${result.error}`,
        metadata: { ok: false, cacheKey: resolved.cacheKey, error: result.error },
      };
    }

    return {
      title: `promote_research_cache: ${result.title.slice(0, 40)}`,
      output: [
        `已将考据缓存条目「${result.title}」转正保存为项目材料：`,
        `- 文件路径：${result.relPath}`,
        `- 材料 ID：${result.materialId}`,
        `- 缓存键：${resolved.cacheKey}`,
        '后续可直接通过 recall_story(mode="materials") 或 parse_document 检索与引用。',
      ].join('\n'),
      metadata: {
        ok: true,
        cacheKey: resolved.cacheKey,
        matchedBy: resolved.matchedBy,
        materialId: result.materialId,
        relPath: result.relPath,
        title: result.title,
        ...(category ? { category } : {}),
      },
      ...effectApplied('promote_research_cache'),
    };
  };
}

export const promoteResearchCacheHandler: ToolHandler = createPromoteResearchCacheHandler();
