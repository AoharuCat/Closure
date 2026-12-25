import { chunkChapterNative } from '@closure/native-core';
import type { ChapterChunk, MaterialChunkStrategy } from '@closure/shared-contracts';

export function chunkChapter(text: string): ChapterChunk[] {
  return chunkChapterNative(text);
}

/**
 * Runtime material chunking strategy registry backed by Rust `@closure/native-core`.
 * Kept in shell main process so `@closure/shared-contracts` stays pure TS with zero native deps.
 */
export const MATERIAL_CHUNK_STRATEGIES: Readonly<Record<string, MaterialChunkStrategy>> = {
  prose: chunkChapter,
};
