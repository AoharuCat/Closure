/**
 * `@closure/shared-contracts/utils/text`
 *
 * Cross-package pure text, chapter ID/title, frontmatter, token estimation,
 * semantic chunking, chapter splitting, and safe filename normalization utilities.
 *
 * Serves as the W2 single-source anchor for unified chapter ID / title / token /
 * chunking helpers across `ui`, `shell`, `agent`, and `local-bff`.
 *
 * Boundary invariant: zero Node.js built-ins (`node:*`).
 */

// ── Basic text & chapter ID / title normalization (zero external deps) ──

export {
  stripUtf8Bom,
  normalizeLineEndings,
  normalizeChapterId,
  normalizeChapterTitle,
  formatChapterLabel,
  TOKEN_ESTIMATE_CHARS_PER_TOKEN,
  estimateTextTokens,
} from './textNormalize';

export {
  MODEL_CJK_TOKENS_PER_CHAR,
  TOKEN_ESTIMATE_LRU_CAPACITY,
  TOKEN_FINGERPRINT_SAMPLE_THRESHOLD,
  resolveTokenModelFamily,
  utf8ByteLength,
  estimateTokensUpperBound,
  fitsTokenBudgetFast,
  doubleFnv1aFingerprint,
  estimateTokensAccurate,
  clearTokenEstimateCache,
  getTokenEstimateCacheStats,
  alignUtf8ByteBoundary,
  alignUtf16SafeBoundary,
  truncateTextUtf8Safe,
  chunkTextUtf8Safe,
  type TokenModelFamily,
  type AccurateTokenEstimateOptions,
  type TokenEstimateCacheStats,
  type Utf8SafeChunkOptions,
  type Utf8SafeChunk,
  type Utf8SafeTruncateOptions,
} from './textTokenAndChunk';

// ── Re-exports of existing single-source pure text & chapter helpers ──

export {
  splitChapterFrontmatter,
  chapterFrontmatterInner,
  type ChapterFrontmatterSplit,
} from '../contracts/chapter-frontmatter';

export {
  parseChapterFrontmatterOrder,
  sortChapterOrderingEntries,
  landingIndexOfChapter,
  wouldChapterLandAtOrder,
  type ChapterOrderingEntry,
} from '../contracts/chapter-ordering';

export {
  chunkChapter,
  buildChunkIndexText,
  type ChapterChunkOptions,
} from '../contracts/chapter-chunking';

export {
  CHAPTER_HEADING_PATTERNS,
  SPLIT_HIGH_MIN_HITS,
  SPLIT_HIGH_COVERAGE,
  SPLIT_HIGH_CV_MAX,
  SPLIT_DRIFT_RATIO,
  HEADING_CANDIDATE_MAX_CHARS,
  splitChapters,
  extractHeadingCandidates,
  serializeChapterMarkers,
  parseChapterMarkers,
  type ChapterHeadingPattern,
  type SplitConfidence,
  type SplitChapterSpan,
  type SplitChaptersResult,
  type HeadingCandidate,
  type ChapterMarker,
  type ParsedChapterMarker,
} from '../contracts/chapter-splitting';

export {
  DEFAULT_DISK_NAME_MAX_LENGTH,
  PROJECT_NAME_MAX_LENGTH,
  WINDOWS_RESERVED_NAMES,
  findDiskNameViolation,
  DiskNameViolationError,
  assertSafeDiskName,
  sanitizeDiskName,
  type DiskNameViolationReason,
  type DiskNameOptions,
} from '../fs/naming';

export {
  stripYamlQuotes,
  toPosixPath,
  normalizeComparePath,
  safeJsonParse,
  isPlainRecord,
  asPlainRecord,
  toPlainRecord,
  type NormalizeComparePathOptions,
} from './pureHelpers';
