/**
 * Bounded project.yaml facts reader for read-context.
 * Moved to Tier-1 `fs/` so `db/` and `ipc/toolHandlers/` can consume it
 * without upward dependencies on `runtime/`.
 */
import { z } from 'zod';
import {
  deepFreezeValue,
  NATIVE_DOC_CACHE_MAX,
  readNativeProjectDocumentCached,
  sameBigIntFileStat,
  verifyProjectYamlStatForCache,
} from './nativeProjectDocumentCache';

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
  return {
    workId: parsed.meta?.id,
    episodeOutlines: parsed.episode_outlines,
    novelChapters,
    characterCardIds: (parsed.asset_cards ?? [])
      .filter((card) => card.type === 'character')
      .map((card) => card.id),
  };
}

interface ReadContextFactsCacheEntry {
  readonly dirDev: bigint;
  readonly dirIno: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly facts: ReadContextProjectFacts;
}

const readContextFactsCache = new Map<string, ReadContextFactsCacheEntry>();

export function invalidateReadContextProjectFactsCache(): void {
  readContextFactsCache.clear();
}

export function readReadContextProjectFacts(
  projectPath: string,
): ReadContextProjectFacts | undefined {
  try {
    const verified = verifyProjectYamlStatForCache(projectPath, true);
    if (verified) {
      const cached = readContextFactsCache.get(verified.cacheKey);
      if (cached) {
        if (
          cached.dirDev === verified.dirStat.dev &&
          cached.dirIno === verified.dirStat.ino &&
          sameBigIntFileStat(verified.fileStat, cached)
        ) {
          readContextFactsCache.delete(verified.cacheKey);
          readContextFactsCache.set(verified.cacheKey, cached);
          return cached.facts;
        }
        readContextFactsCache.delete(verified.cacheKey);
      }
    }
    const read = readNativeProjectDocumentCached(projectPath, { requireSafePath: true });
    const facts = deepFreezeValue(projectReadContextFacts(read.doc));
    const fp = read.source.fingerprint;
    if (fp) {
      const postVerified = verifyProjectYamlStatForCache(projectPath, true);
      if (
        postVerified &&
        sameBigIntFileStat(postVerified.fileStat, {
          dev: BigInt(fp.dev),
          ino: BigInt(fp.ino),
          size: BigInt(fp.size),
          mtimeNs: BigInt(fp.mtimeNs),
          ctimeNs: BigInt(fp.ctimeNs),
        })
      ) {
        readContextFactsCache.delete(postVerified.cacheKey);
        if (readContextFactsCache.size >= NATIVE_DOC_CACHE_MAX) {
          const oldest = readContextFactsCache.keys().next().value;
          if (oldest !== undefined) readContextFactsCache.delete(oldest);
        }
        readContextFactsCache.set(postVerified.cacheKey, {
          dirDev: postVerified.dirStat.dev,
          dirIno: postVerified.dirStat.ino,
          dev: postVerified.fileStat.dev,
          ino: postVerified.fileStat.ino,
          size: postVerified.fileStat.size,
          mtimeNs: postVerified.fileStat.mtimeNs,
          ctimeNs: postVerified.fileStat.ctimeNs,
          facts,
        });
      }
    }
    return facts;
  } catch {
    return undefined;
  }
}
