/**
 * Bounded project.yaml facts reader for read-context.
 * Moved to Tier-1 `fs/` so `db/` and `ipc/toolHandlers/` can consume it
 * without upward dependencies on `runtime/`.
 */
import { z } from 'zod';
import { deepFreezeValue, readNativeProjectDocumentCached } from './nativeProjectDocumentCache';

export const readContextProjectSchema = z.object({
  meta: z.object({ id: z.string().min(1) }).optional(),
  episode_outlines: z
    .array(
      z.object({
        id: z.string().min(1),
        index: z.number(),
        title: z.string().optional(),
        chapterId: z.string().optional(),
      }),
    )
    .optional(),
  novel: z
    .object({
      chapters: z
        .array(
          z.object({
            id: z.string().min(1),
            sort_order: z.number().optional(),
            episodeRefs: z.array(z.string()).optional(),
            episode_refs: z.array(z.string()).optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  asset_cards: z.array(z.object({ id: z.string().min(1), type: z.string() })).optional(),
});

export interface ReadContextProjectFacts {
  readonly workId?: string;
  readonly episodeOutlines:
    | ReadonlyArray<{ id: string; index: number; title?: string; chapterId?: string }>
    | undefined;
  readonly novelChapters:
    | ReadonlyArray<{ id: string; sort_order?: number; episodeRefs?: readonly string[] }>
    | undefined;
  readonly characterCardIds: readonly string[];
  readonly characterSubjects?: readonly { readonly cardId: string; readonly subjectId: string }[];
}

const resolvedEpisodeRefsFacts = new WeakSet<object>();

/** Returns true when `facts` was already projected with chapter `episodeRefs` preserved. */
export function hasResolvedEpisodeRefs(facts: object | undefined): boolean {
  return Boolean(facts && resolvedEpisodeRefsFacts.has(facts));
}

export function projectReadContextFacts(value: unknown): ReadContextProjectFacts {
  const parsed = readContextProjectSchema.parse(value);
  const novelChapters = parsed.novel?.chapters?.map((chapter) => {
    const refs = chapter.episodeRefs ?? chapter.episode_refs;
    return {
      id: chapter.id,
      ...(chapter.sort_order !== undefined ? { sort_order: chapter.sort_order } : {}),
      ...(refs !== undefined ? { episodeRefs: refs } : {}),
    };
  });
  const facts: ReadContextProjectFacts = {
    workId: parsed.meta?.id,
    episodeOutlines: parsed.episode_outlines,
    novelChapters,
    characterCardIds: (parsed.asset_cards ?? [])
      .filter((card) => card.type === 'character')
      .map((card) => card.id),
  };
  resolvedEpisodeRefsFacts.add(facts);
  return facts;
}

let readContextFactsByDoc = new WeakMap<Record<string, unknown>, ReadContextProjectFacts>();

export function invalidateReadContextProjectFactsCache(): void {
  readContextFactsByDoc = new WeakMap<Record<string, unknown>, ReadContextProjectFacts>();
}

export function readReadContextProjectFacts(
  projectPath: string,
): ReadContextProjectFacts | undefined {
  try {
    const read = readNativeProjectDocumentCached(projectPath, { requireSafePath: true });
    const cached = readContextFactsByDoc.get(read.doc);
    if (cached) return cached;
    const facts = deepFreezeValue(projectReadContextFacts(read.doc));
    readContextFactsByDoc.set(read.doc, facts);
    return facts;
  } catch {
    return undefined;
  }
}
