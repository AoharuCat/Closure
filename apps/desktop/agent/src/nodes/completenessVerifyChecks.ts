import {
  nativeReadContextSchema,
  resolveChapterIdForEpisode,
  type EmotionCurve,
  type NativeReadContext,
  type PromiseRegistry,
  type ProjectThemeInput,
  type ResolvableChapter,
  type ResolvableEpisode,
  type SceneGraph,
} from '@closure/shared-contracts';
import { currentNativeChapterOperation } from './native-chapter-operation';

export function readEmotionCurve(raw: unknown): EmotionCurve | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const c = raw as { points?: unknown };
  if (!Array.isArray(c.points) || !c.points.every((p) => p !== null && typeof p === 'object')) {
    return undefined;
  }
  return raw as EmotionCurve;
}

export function isValidPromiseRegistry(v: unknown): v is PromiseRegistry {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as { promises?: unknown; beats?: unknown };
  return Array.isArray(r.promises) && Array.isArray(r.beats);
}

export function readProjectTheme(raw: unknown): ProjectThemeInput | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const t = raw as { declaredThemes?: unknown; themeMappings?: unknown };
  const hasThemes = Array.isArray(t.declaredThemes);
  const hasMappings = Array.isArray(t.themeMappings);
  if (!hasThemes && !hasMappings) return undefined;
  if (hasThemes && !(t.declaredThemes as unknown[]).every((x) => typeof x === 'string'))
    return undefined;
  if (
    hasMappings &&
    !(t.themeMappings as unknown[]).every(
      (m) => m !== null && typeof m === 'object' && !Array.isArray(m),
    )
  ) {
    return undefined;
  }
  return raw as ProjectThemeInput;
}

export function trimText(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

export function deriveWrittenEpisodeIds(
  episodeOutlines: unknown,
  currentEpisodeId: string | undefined,
): {
  ids: string[];
  reason?: 'no-outlines' | 'no-current' | 'no-current-index';
  indexById: Map<string, number>;
} {
  if (!Array.isArray(episodeOutlines)) {
    return { ids: [], reason: 'no-outlines', indexById: new Map() };
  }
  const parsed: Array<{ id: string; index: number }> = [];
  for (const ep of episodeOutlines) {
    if (!ep || typeof ep !== 'object') continue;
    const e = ep as { id?: unknown; index?: unknown };
    if (
      typeof e.id === 'string' &&
      e.id &&
      typeof e.index === 'number' &&
      Number.isFinite(e.index)
    ) {
      parsed.push({ id: e.id, index: e.index });
    }
  }
  const indexById = new Map(parsed.map((p) => [p.id, p.index]));
  if (!currentEpisodeId) return { ids: [], reason: 'no-current', indexById };
  const currentIdx = indexById.get(currentEpisodeId);
  if (currentIdx === undefined) return { ids: [], reason: 'no-current-index', indexById };
  return { ids: parsed.filter((p) => p.index <= currentIdx).map((p) => p.id), indexById };
}

export function readCompletenessReadContext(
  artifacts: Record<string, unknown>,
): NativeReadContext | undefined {
  const raw = artifacts['read_context'];
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw) && 'context' in raw
      ? (raw as { context?: unknown }).context
      : raw;
  const parsed = nativeReadContextSchema.safeParse(candidate);
  if (parsed.success) return parsed.data;
  try {
    return currentNativeChapterOperation()?.readToolContext()?.readContext;
  } catch {
    return undefined;
  }
}

function collectMaterializedEpisodeIds(
  artifacts: Record<string, unknown>,
  episodeOutlines: unknown,
): Set<string> | undefined {
  const explicit = artifacts['published_episode_ids'] ?? artifacts['written_episode_ids'];
  if (Array.isArray(explicit)) {
    return new Set(explicit.filter((id): id is string => typeof id === 'string' && id.length > 0));
  }
  const basis = artifacts['native_chapter_source_basis'] as
    | { project?: { novel?: { chapters?: unknown } } }
    | undefined;
  const rawChapters = Array.isArray(artifacts['novel_chapters'])
    ? (artifacts['novel_chapters'] as unknown[])
    : Array.isArray(basis?.project?.novel?.chapters)
      ? (basis!.project!.novel!.chapters as unknown[])
      : undefined;
  if (!rawChapters) return undefined;
  const chapters = rawChapters as Array<
    ResolvableChapter & { episodeId?: unknown; status?: unknown; sections?: unknown[] }
  >;
  const chapterById = new Map(
    chapters.filter((ch) => ch && typeof ch.id === 'string').map((ch) => [ch.id, ch]),
  );
  const isWritten = (ch: { status?: unknown; sections?: unknown[] }): boolean => {
    const st = typeof ch.status === 'string' ? ch.status : undefined;
    if (st === 'planned') return false;
    return (
      (Array.isArray(ch.sections) && ch.sections.length > 0) ||
      st === 'published' ||
      st === 'accepted' ||
      st === 'final'
    );
  };
  const out = new Set<string>();
  if (Array.isArray(episodeOutlines)) {
    for (const ep of episodeOutlines as Array<Partial<ResolvableEpisode>>) {
      if (!ep?.id) continue;
      const chId = resolveChapterIdForEpisode(
        episodeOutlines as ResolvableEpisode[],
        chapters,
        ep.id,
      );
      const matched = chId ? chapterById.get(chId) : undefined;
      if (matched && isWritten(matched)) out.add(ep.id);
    }
    return out;
  }
  for (const ch of chapters) {
    if (typeof ch.episodeId === 'string' && ch.episodeId && isWritten(ch)) out.add(ch.episodeId);
  }
  return out;
}

export function resolveQualifiedWrittenEpisodes(params: {
  artifacts: Record<string, unknown>;
  episodeOutlines: unknown;
  writtenEpisodes: ReturnType<typeof deriveWrittenEpisodeIds>;
  readContext: NativeReadContext | undefined;
}) {
  const { artifacts, episodeOutlines, writtenEpisodes, readContext } = params;
  const materialized = collectMaterializedEpisodeIds(artifacts, episodeOutlines);
  const planned = new Set<string>(
    Array.isArray(episodeOutlines)
      ? episodeOutlines
          .filter(
            (ep) =>
              ep && typeof ep === 'object' && (ep as { status?: unknown }).status === 'planned',
          )
          .map((ep) => (ep as { id?: unknown }).id)
          .filter((id): id is string => typeof id === 'string')
      : [],
  );
  if (readContext) {
    if (readContext.h.kind === 'unavailable') {
      return {
        writtenEpisodeIds: [] as string[],
        horizonEpisodeIds: [] as string[],
        writtenChapterCoverage: { status: 'unavailable', reason: readContext.h.reason },
      };
    }
    if (readContext.h.kind === 'chapter-bounded') {
      const targetOrdinal = readContext.h.targetOrdinal;
      const inc = readContext.h.includeTargetPublished === true;
      const eligible = readContext.presentationOrder.orderedEpisodeIds.filter(
        (_, ord) => ord < targetOrdinal || (ord === targetOrdinal && inc),
      );
      const writtenEpisodeIds = materialized ? eligible.filter((id) => materialized.has(id)) : [];
      return {
        writtenEpisodeIds,
        horizonEpisodeIds: eligible,
        writtenChapterCoverage: materialized
          ? {
              status: 'qualified',
              basis: 'read-context-h',
              targetOrdinal,
              count: writtenEpisodeIds.length,
            }
          : {
              status: 'unavailable',
              basis: 'read-context-h',
              reason: 'written-chapter-source-coverage-unavailable',
              targetOrdinal,
              count: 0,
            },
      };
    }
    const orderedSet = new Set(readContext.presentationOrder.orderedEpisodeIds);
    const baseIds = writtenEpisodes.ids.filter((id) => orderedSet.has(id) && !planned.has(id));
    const writtenEpisodeIds = materialized ? baseIds.filter((id) => materialized.has(id)) : [];
    return {
      writtenEpisodeIds,
      horizonEpisodeIds: baseIds,
      writtenChapterCoverage: materialized
        ? { status: 'qualified', basis: 'whole-book-author-plan', count: writtenEpisodeIds.length }
        : {
            status: 'unavailable',
            basis: 'whole-book-author-plan',
            reason: 'written-chapter-source-coverage-unavailable',
            count: 0,
          },
    };
  }
  const writtenEpisodeIds = materialized
    ? writtenEpisodes.ids.filter((id) => materialized.has(id))
    : writtenEpisodes.ids.filter((id) => !planned.has(id));
  return {
    writtenEpisodeIds,
    horizonEpisodeIds: writtenEpisodeIds,
    writtenChapterCoverage:
      writtenEpisodeIds.length > 0
        ? { status: 'derived-from-outlines', count: writtenEpisodeIds.length }
        : {
            status: 'unavailable',
            reason: writtenEpisodes.reason ?? 'written-chapter-source-coverage-unavailable',
          },
  };
}

export function filterPromiseRegistryForCompleteness(params: {
  promiseRegistry: PromiseRegistry | undefined;
  sceneGraph: SceneGraph | undefined;
  currentEpisodeId: string | undefined;
  writtenEpisodeIds: readonly string[];
  horizonEpisodeIds?: readonly string[];
  readContext: NativeReadContext | undefined;
}): PromiseRegistry | undefined {
  const {
    promiseRegistry,
    sceneGraph,
    currentEpisodeId,
    writtenEpisodeIds,
    horizonEpisodeIds,
    readContext,
  } = params;
  if (!promiseRegistry || readContext?.h.kind === 'unavailable') return undefined;
  const allowedEps = new Set<string>(horizonEpisodeIds ?? writtenEpisodeIds);
  if (currentEpisodeId) allowedEps.add(currentEpisodeId);
  const allowedScenes = new Set<string>();
  const sceneEpMap = new Map<string, string>();
  for (const node of sceneGraph?.nodes ?? []) {
    if (!node?.id) continue;
    if (typeof node.episodeId === 'string') {
      sceneEpMap.set(node.id, node.episodeId);
      if (allowedEps.has(node.episodeId)) allowedScenes.add(node.id);
    }
    for (const span of node.presentationSpans ?? []) {
      if (typeof span?.episodeId === 'string' && allowedEps.has(span.episodeId))
        allowedScenes.add(node.id);
    }
  }
  const beats = promiseRegistry.beats.filter((b) => {
    if (b.episodeId !== undefined) return allowedEps.has(b.episodeId);
    if (allowedScenes.has(b.sceneRef)) return true;
    const mapped = sceneEpMap.get(b.sceneRef);
    return mapped !== undefined && allowedEps.has(mapped);
  });
  const stripNotes =
    readContext?.h.kind === 'chapter-bounded' && !readContext.h.includeTargetPreEdit;
  const visibleIds = new Set(beats.map((b) => b.promiseId));
  const promises = promiseRegistry.promises
    .filter(
      (p) =>
        visibleIds.has(p.id) ||
        (p.deadlineEpisodeId !== undefined && allowedEps.has(p.deadlineEpisodeId)) ||
        readContext?.h.kind === 'whole-book-author-plan' ||
        allowedEps.size === 0,
    )
    .map((p) => {
      if (!stripNotes) return p;
      const { payoffExpectation: _pe, notes: _n, ...safe } = p;
      return safe;
    });
  const arrangements = Array.isArray(promiseRegistry.arrangements)
    ? promiseRegistry.arrangements.filter((a) => !stripNotes && allowedEps.has(a.episodeId))
    : undefined;
  return { ...promiseRegistry, promises, beats, ...(arrangements ? { arrangements } : {}) };
}

export function readCreativeBrief(
  artifacts: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const direct = artifacts['creative_brief'];
  if (direct && typeof direct === 'object' && !Array.isArray(direct))
    return direct as Record<string, unknown>;
  const basis = (
    artifacts['native_chapter_source_basis'] as
      | { project?: { creative_brief?: unknown } }
      | undefined
  )?.project?.creative_brief;
  return basis && typeof basis === 'object' && !Array.isArray(basis)
    ? (basis as Record<string, unknown>)
    : undefined;
}
