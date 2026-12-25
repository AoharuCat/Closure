/**
 * Chapter chunking contract types and pure index-text prefix helper.
 * Runtime semantic chunking (`chunkChapterNative`) lives exclusively in `@closure/native-core` (Rust).
 */

export interface ChapterChunkOptions {
  synopsis?: string;
}

/**
 * Contextual prefix builder for chunk indexing (Anthropic contextual retrieval, zero LLM cost):
 * - non-blank synopsis -> `[梗概：{synopsis}]\n{chunkText}`
 * - missing/blank synopsis -> `chunkText` unchanged
 */
export function buildChunkIndexText(chunkText: string, synopsis?: string): string {
  const trimmed = synopsis === undefined ? '' : synopsis.trim();
  if (!trimmed) return chunkText;
  return `[梗概：${trimmed}]\n${chunkText}`;
}
