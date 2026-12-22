/**
 * Bounded project.yaml facts reader for read-context（2026-10-22 backend macro）。
 *
 * 从 nativeReadContext 拆出的纯模块（interface-contracts「单源」纪律 + queryStoryHandler
 * plain-vitest 零 ABI 面）：本文件只依赖轻量 fs/yaml/zod/pathGuard/source-reader——不 import durable 机器
 * （nativeManualChapterRead 的 better-sqlite3 值导入），IPC toolHandlers 侧消费不拉重边。
 * nativeReadContext re-export 本模块，dialogueHost 等重侧消费面不变。
 *
 * mirror currentChapterReview :215 纪律——bounded 直读 project.yaml，不用 loadProject，
 * 永不 quarantine/repair；字段缺席/畸形 → undefined（调用方以 witness-undefined 语义
 * 走 unknown-episode，不猜顺序、不修文件）。
 */
import { z } from 'zod';
import {
  deepFreezeValue,
  NATIVE_DOC_CACHE_MAX,
  readNativeProjectDocumentCached,
  sameBigIntFileStat,
  verifyProjectYamlStatForCache,
} from '../nativeProjectDocumentCache';

/** bounded project.yaml 字段抽取（只取 read-context 所需三块；非字段一律忽略，永不修复文件）。 */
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

/**
 * bounded 直读 project facts；文件缺席/字段畸形 → undefined。character 身份全集 =
 * type==='character' 卡 id（buildNativeReadContext 的稳定身份匹配输入）。
 * 启用 stat+realpath+dirIno+nlink=1+100ms racy-guard 深冻结 LRU 缓存；未命中或 100ms 热写窗内
 * 均走 `readNativeConsumedFile` 16 MiB 同描述符有界直读，永不修复文件。
 */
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
