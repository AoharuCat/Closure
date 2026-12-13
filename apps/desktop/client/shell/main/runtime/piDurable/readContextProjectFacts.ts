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
import { realpathSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { z } from 'zod';
import { assertSafePath, assertWithinProject } from '../../ipc/pathGuard';
import { readNativeConsumedFile } from '../nativeConsumedFiles';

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

/**
 * bounded 直读 project facts；文件缺席/字段畸形 → undefined。character 身份全集 =
 * type==='character' 卡 id（buildNativeReadContext 的稳定身份匹配输入）。
 */
export function readReadContextProjectFacts(
  projectPath: string,
): ReadContextProjectFacts | undefined {
  try {
    assertSafePath(projectPath);
    const physical = realpathSync.native(path.resolve(projectPath));
    const projectFile = path.join(physical, 'project.yaml');
    assertWithinProject(physical, projectFile);
    // The existing source reader owns the same-descriptor 16 MiB byte window,
    // regular-file/link/identity checks and strict UTF-8 decoding. Never repair.
    const read = readNativeConsumedFile(projectFile, physical);
    if (read.bytes === null) return undefined;
    // The project directory itself must not have redirected while the descriptor
    // was open. A transported path or an earlier directory check is no authority.
    if (
      realpathSync.native(path.resolve(projectPath)) !== physical ||
      realpathSync.native(physical) !== physical
    )
      return undefined;
    assertSafePath(projectPath);
    assertWithinProject(physical, projectFile);
    return projectReadContextFacts(yaml.parse(read.bytes.toString('utf8')));
  } catch {
    return undefined;
  }
}
