import path from 'node:path';
import {
  projectGrowthCurvesForReadContext,
  projectPacingCurveForReadContext,
  type CurveProjectionResult,
  type EpisodeOutline,
  type GrowthCurve,
  type NativeReadContext,
  type PacingCurve,
  type SceneGraph,
} from '@closure/shared-contracts';
import {
  createEmptyAtlas,
  idFields,
  readAtlasDocument,
  stableStringify,
  type AtlasDocumentRead,
  type AtlasWorkspace,
  type CollectionName,
} from '@closure/shared-contracts/atlas';
import { atlasAgentReadSchemas } from '@closure/desktop-agent';
import {
  hasAdultRestrictedTextContent,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { detectShardedProjectOnDisk, loadProjectReadonly } from '../../sync';
import { resolveSessionTrackScope } from '../dualTrackShellHelpers';
import type { ToolExecuteResponse, ToolHandlerContext } from './types';

const ADULT_PRUNE_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

export const COLD_START_STATIC_PREP_PREFIX =
  '_冷启动静态筹备参考（0 章节筹备态）；当前项目尚无已写章节，仅读取静态规划/设定域。_\n';

/** Single-source allowlist of static preparation read tools permitted without chapter readContext on 0-chapter projects. */
export const COLD_START_STATIC_PREP_READ_TOOLS: ReadonlySet<string> = new Set([
  'catalog_entries',
  'get_entry',
  'outline_read',
  'scene_graph_read',
  'query_promise',
  'query_arc',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'info_release_map_read',
  'atlas_read',
]);

export function isColdStartStaticPrepReadTool(toolId: string): boolean {
  return COLD_START_STATIC_PREP_READ_TOOLS.has(toolId);
}

/** Single-source Fail-Closed detector for 0-chapter cold-start projects (single-file & sharded v2). */
export function isColdStartZeroChapterProject(dir: string): boolean {
  const facts = readReadContextProjectFacts(dir);
  if (facts === undefined || (facts.novelChapters?.length ?? 0) > 0) return false;
  try {
    const doc = loadProjectReadonly(dir);
    return !((doc?.novel?.chapters?.length ?? 0) > 0 || (!doc && detectShardedProjectOnDisk(dir)));
  } catch {
    return false;
  }
}

export function resolveColdStartAllowAdult(projectDir: string, sessionId?: string): boolean {
  if (isShowcaseSandboxTarget({ projectDir })) return false;
  const { trackScope: sessionTrackScope } = resolveSessionTrackScope(projectDir, sessionId);
  return resolveProjectEffectiveRatingTrack(
    projectDir,
    sessionTrackScope ? { sessionTrackScope } : undefined,
  ).allowAdult;
}

export function buildColdStartSceneGraphResponse(projectedGraph: unknown): ToolExecuteResponse {
  return {
    title: 'scene_graph_read',
    output: JSON.stringify(projectedGraph, null, 2),
    metadata: { ok: true, domain: 'cold-start-static-reference', coldStartNoChapters: true },
  };
}

export function wrapColdStartStaticPrepResponse(
  res: ToolExecuteResponse,
  allowAdult: boolean,
): ToolExecuteResponse {
  const meta = {
    ...res.metadata,
    domain: 'cold-start-static-reference',
    coldStartNoChapters: true,
    historicalQualification: 'unverified',
    semanticVerification: 'unverified',
    allowAdult,
  };
  return {
    ...res,
    output:
      res.metadata?.ok === true ? `${COLD_START_STATIC_PREP_PREFIX}${res.output}` : res.output,
    metadata: meta,
  };
}

/**
 * Single-source Fail-Closed Atlas document reader: validates against the authoritative registry
 * `projectId` (or `meta.project_id`) first, and only on `project-mismatch` retries with the
 * project's own legacy `meta.id` UUID. Foreign project IDs remain strictly rejected.
 */
export function readAtlasDocumentForProject(
  raw: string,
  primaryProjectId: string,
  legacyMetaId?: string,
): AtlasDocumentRead {
  const primary = readAtlasDocument(raw, primaryProjectId);
  const trimmedLegacyId = typeof legacyMetaId === 'string' ? legacyMetaId.trim() : '';
  if (
    primary.status === 'project-mismatch' &&
    trimmedLegacyId.length > 0 &&
    trimmedLegacyId !== primaryProjectId
  ) {
    return readAtlasDocument(raw, trimmedLegacyId);
  }
  return primary;
}

export function readAtlasWorkspaceForProjectFile(
  projectPath: string,
  primaryProjectId: string,
  legacyMetaId?: string,
): { readonly atlasFilePresent: boolean; readonly atlasWorkspace?: AtlasWorkspace } {
  const consumed = readNativeConsumedFile(
    path.join(projectPath, 'maps', 'atlas.json'),
    projectPath,
  );
  if (consumed.bytes === null) return { atlasFilePresent: false };
  const parsed = readAtlasDocumentForProject(
    consumed.bytes.toString('utf8'),
    primaryProjectId,
    legacyMetaId,
  );
  return {
    atlasFilePresent: true,
    ...(parsed.status === 'ok' ? { atlasWorkspace: parsed.workspace } : {}),
  };
}

export function projectGrowthCurvesOrColdStart(
  curves: readonly GrowthCurve[],
  options: {
    projectDir: string;
    readContext?: NativeReadContext;
    episodes?: readonly EpisodeOutline[];
    characterId?: string;
  },
): CurveProjectionResult<GrowthCurve[]> {
  if (!options.readContext && isColdStartZeroChapterProject(options.projectDir)) {
    const data = options.characterId
      ? curves.filter((c) => c.character_id === options.characterId)
      : [...curves];
    return {
      ok: true,
      clipped: false,
      horizonKind: 'whole-book-author-plan',
      povKind: 'author',
      data,
    };
  }
  return projectGrowthCurvesForReadContext(curves, options);
}

export function projectPacingCurveOrColdStart(
  curve: PacingCurve,
  options: {
    projectDir: string;
    readContext?: NativeReadContext;
    episodes?: readonly EpisodeOutline[];
    sceneGraph?: SceneGraph;
    refId?: string;
  },
): CurveProjectionResult<PacingCurve> {
  if (!options.readContext && isColdStartZeroChapterProject(options.projectDir)) {
    const points = options.refId
      ? curve.points.filter((p) => p.refId === options.refId)
      : [...curve.points];
    return {
      ok: true,
      clipped: false,
      horizonKind: 'whole-book-author-plan',
      povKind: 'author',
      data: { ...curve, points },
    };
  }
  return projectPacingCurveForReadContext(curve, options);
}

function decodeColdStartCursor(cursor: string | undefined, revision: number): string | undefined {
  if (!cursor) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(cursor)) as {
      revision?: unknown;
      afterId?: unknown;
    };
    if (parsed.revision === revision && typeof parsed.afterId === 'string') return parsed.afterId;
  } catch {
    /* ignore malformed cursor and fail closed to start */
  }
  return undefined;
}

function readWorkspaceCollection(
  workspace: AtlasWorkspace,
  collection: CollectionName,
): readonly Record<string, unknown>[] {
  const raw = (workspace as unknown as Record<string, unknown>)[collection];
  const values = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object'
      ? Object.values(raw as Record<string, unknown>)
      : [];
  return values.filter(
    (v): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v),
  );
}

/** Pure-read 0-chapter static `atlas_read` handler (zero DB side effects, Fail-Closed dual-track). */
export async function handleColdStartStaticAtlasRead(
  ctx: ToolHandlerContext,
): Promise<ToolExecuteResponse> {
  ctx.abort.throwIfAborted();
  const parsed = atlasAgentReadSchemas.atlas_read.safeParse(ctx.params ?? {});
  if (!parsed.success) {
    return {
      title: 'atlas_read',
      output: `参数无效：${parsed.error.issues.map((i) => i.message).join('; ')}`,
      metadata: { ok: false, reason: 'invalid-params', coldStartNoChapters: true },
    };
  }
  const p = parsed.data;
  const view = p.view ?? {};
  const allowAdult = resolveColdStartAllowAdult(ctx.projectDir, ctx.sessionId);
  let registryId: string | undefined;
  try {
    const { resolveProjectWorkIdentity } = await import('../../fs/sourceObserver');
    const work = resolveProjectWorkIdentity(ctx.projectDir);
    if (work.ok) registryId = work.identity.registryId;
  } catch {
    /* optional registry lookup */
  }
  let metaId: string | undefined;
  let metaProjectId: string | undefined;
  try {
    const doc = loadProjectReadonly(ctx.projectDir) as {
      meta?: { id?: string; project_id?: string };
    } | null;
    metaId = doc?.meta?.id;
    metaProjectId = doc?.meta?.project_id;
  } catch {
    /* optional legacy meta lookup */
  }
  const primaryId = registryId ?? metaProjectId ?? metaId ?? 'cold-start';
  const atlasPath = path.join(ctx.projectDir, 'maps', 'atlas.json');
  const consumed = readNativeConsumedFile(atlasPath, ctx.projectDir);
  const stored =
    consumed.bytes === null
      ? { status: 'ok' as const, workspace: createEmptyAtlas(primaryId) }
      : readAtlasDocumentForProject(consumed.bytes.toString('utf8'), primaryId, metaId);
  if (stored.status !== 'ok') {
    return {
      title: 'atlas_read',
      output: `空间地图无法读取（maps/atlas.json 状态：${stored.status}）。`,
      metadata: { ok: false, reason: `atlas-${stored.status}`, coldStartNoChapters: true },
    };
  }
  const workspace = stored.workspace;
  const idField = idFields[p.collection];
  const afterId = decodeColdStartCursor(p.cursor, workspace.revision);
  const limit = Math.max(1, Math.min(200, p.limit ?? 50));

  let records = readWorkspaceCollection(workspace, p.collection).filter((item) => {
    const adoption = item.adoption;
    if (adoption === 'candidate' && !view.includeCandidates) return false;
    if (adoption === 'plan' && !view.includePlans) return false;
    if (view.domainId && typeof item.domainId === 'string' && item.domainId !== view.domainId)
      return false;
    if (view.mapId && typeof item.mapId === 'string' && item.mapId !== view.mapId) return false;
    if (view.floorId && typeof item.floorId === 'string' && item.floorId !== view.floorId)
      return false;
    if (
      !allowAdult &&
      (isRestrictedJsonRecord(item, ADULT_PRUNE_OPTS) ||
        hasAdultRestrictedTextContent(JSON.stringify(item)))
    )
      return false;
    return true;
  });
  if (!allowAdult) {
    records = records.map((item) => pruneRestrictedJsonValue(item, ADULT_PRUNE_OPTS));
  }
  records.sort((a, b) => String(a[idField] ?? '').localeCompare(String(b[idField] ?? '')));
  if (afterId !== undefined) {
    records = records.filter((item) => String(item[idField] ?? '').localeCompare(afterId) > 0);
  }
  const hasMore = records.length > limit;
  const pageItems = records.slice(0, limit);
  const lastId =
    pageItems.length > 0 ? String(pageItems[pageItems.length - 1]![idField] ?? '') : '';
  const page = {
    revision: workspace.revision,
    evaluatedScope: { projectId: workspace.projectId, ...view },
    items: pageItems,
    ...(hasMore
      ? {
          nextCursor: encodeURIComponent(
            stableStringify({ revision: workspace.revision, afterId: lastId }),
          ),
        }
      : {}),
    completeness: hasMore ? ('incomplete' as const) : ('complete' as const),
    diagnostics: [],
    sourceVersions: [],
  };
  const output = JSON.stringify(page);
  if (output.length > 262_144) {
    return {
      title: 'atlas_read',
      output:
        'atlas-agent-result-too-large: narrow the view or reduce limit and read every nextCursor',
      metadata: { ok: false, reason: 'result-too-large', coldStartNoChapters: true },
    };
  }
  return {
    title: 'atlas_read',
    output,
    metadata: {
      ok: true,
      type: 'atlas-read',
      value: page,
      domain: 'cold-start-static-reference',
      coldStartNoChapters: true,
      historicalQualification: 'unverified',
      semanticVerification: 'unverified',
      allowAdult,
    },
  };
}
