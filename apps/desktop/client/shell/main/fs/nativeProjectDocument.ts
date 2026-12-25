/**
 * Tier-1 bounded project.yaml reader for native source receipts & DB layer.
 * Extracted from `runtime/nativeChapterSourceReceipt.ts` so `db/` and `fs/`
 * can read `project.yaml` with SHA-256 without upward imports on `runtime/`.
 */
import type { PiNativeConsumedFileState } from '@closure/shared-contracts';
import {
  readNativeProjectDocumentCached,
  readNativeProjectDocumentFresh,
} from './nativeProjectDocumentCache';

export class NativeChapterSourceReceiptError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'NativeChapterSourceReceiptError';
  }
}

export interface NativeChapterProjectDocumentRead {
  readonly doc: Record<string, unknown>;
  readonly source: PiNativeConsumedFileState;
  readonly sha256: string;
}

const readProjectDoc = (p: string, cached: boolean): NativeChapterProjectDocumentRead => {
  try {
    return cached ? readNativeProjectDocumentCached(p) : readNativeProjectDocumentFresh(p);
  } catch {
    throw new NativeChapterSourceReceiptError('native-chapter-source-project-unreadable');
  }
};

/** 单读变体：一次有界读同时产出解析 doc 与原始字节指纹（doc/指纹同源，无 TOCTOU 窗口）。 */
export const readNativeChapterProjectDocumentWithSha = (
  p: string,
): NativeChapterProjectDocumentRead => readProjectDoc(p, false);

/** 只读缓存变体：stat+dirIno+nlink=1+非符号链接+100ms racy-write 保护 + 深冻结 LRU。 */
export const readNativeChapterProjectDocumentWithShaReadonly = (
  p: string,
): NativeChapterProjectDocumentRead => readProjectDoc(p, true);

export function readNativeChapterProjectDocument(projectPath: string): Record<string, unknown> {
  return readNativeChapterProjectDocumentWithSha(projectPath).doc;
}
