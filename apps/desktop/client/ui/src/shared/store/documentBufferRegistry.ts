/**
 * External DocumentBufferRegistry (Wave 22C):
 * Stores active large document text buffers outside React/Zustand render cycles
 * with per-document versioned subscriptions and streaming chunk metadata, so
 * typing in 50k–500k+ char files triggers ZERO full-store re-renders.
 */
import { countLinesFast } from '../../workers/documentWorker';
import { canonicalProjectPath } from './canonicalProjectPath';
import { registerProjectReset } from './resetRegistry';

export const LARGE_DOC_SAFE_MODE_CHARS = 500_000;
export const HUGE_DOC_WINDOW_CHARS = 2_000_000;

export interface DocumentChunkMeta {
  readonly totalBytes: number;
  readonly loadedBytes: number;
  readonly nextOffset: number;
  readonly eof: boolean;
  readonly truncated: boolean;
  readonly chunkCount: number;
}

export interface DocumentBufferMeta {
  readonly path: string;
  readonly version: number;
  readonly charCount: number;
  readonly lineCount: number;
  readonly dirty: boolean;
  readonly largeMode: boolean;
  readonly hugeWindowMode: boolean;
  readonly chunkMeta: DocumentChunkMeta | null;
  readonly updatedAt: number;
}

export interface DocumentBufferSetOptions {
  readonly savedText?: string;
  readonly chunkMeta?: DocumentChunkMeta | null;
  readonly dirty?: boolean;
}

interface InternalEntry {
  text: string;
  savedText: string;
  version: number;
  meta: DocumentBufferMeta;
}

type BufferListener = () => void;

const normalizeBufferKey = (filePath: string): string =>
  canonicalProjectPath(filePath) || filePath.replace(/\\/g, '/');

function buildMeta(
  path: string,
  version: number,
  text: string,
  dirty: boolean,
  chunkMeta: DocumentChunkMeta | null,
): DocumentBufferMeta {
  const charCount = text.length;
  return Object.freeze({
    path,
    version,
    charCount,
    lineCount: countLinesFast(text),
    dirty,
    largeMode: charCount > LARGE_DOC_SAFE_MODE_CHARS,
    hugeWindowMode:
      charCount > HUGE_DOC_WINDOW_CHARS ||
      Boolean(chunkMeta && chunkMeta.totalBytes > HUGE_DOC_WINDOW_CHARS),
    chunkMeta,
    updatedAt: Date.now(),
  });
}

export class DocumentBufferRegistry {
  private readonly entries = new Map<string, InternalEntry>();
  private readonly pathListeners = new Map<string, Set<BufferListener>>();
  private readonly globalListeners = new Set<BufferListener>();

  private notify(key: string): void {
    const scoped = this.pathListeners.get(key);
    if (scoped) {
      for (const fn of [...scoped]) {
        try {
          fn();
        } catch {
          /* isolate subscriber errors */
        }
      }
    }
    if (this.globalListeners.size > 0) {
      for (const fn of [...this.globalListeners]) {
        try {
          fn();
        } catch {
          /* isolate subscriber errors */
        }
      }
    }
  }

  set(filePath: string, text: string, options?: DocumentBufferSetOptions): DocumentBufferMeta {
    const key = normalizeBufferKey(filePath);
    const prev = this.entries.get(key);
    const savedText = options?.savedText ?? text;
    const chunkMeta =
      options?.chunkMeta !== undefined ? options.chunkMeta : (prev?.meta.chunkMeta ?? null);
    const dirty = options?.dirty ?? text !== savedText;
    if (
      prev &&
      prev.text === text &&
      prev.savedText === savedText &&
      prev.meta.dirty === dirty &&
      prev.meta.chunkMeta === chunkMeta
    ) {
      return prev.meta;
    }
    const version = (prev?.version ?? 0) + 1;
    const meta = buildMeta(filePath, version, text, dirty, chunkMeta);
    this.entries.set(key, { text, savedText, version, meta });
    this.notify(key);
    return meta;
  }

  update(filePath: string, text: string): DocumentBufferMeta {
    const key = normalizeBufferKey(filePath);
    const prev = this.entries.get(key);
    if (!prev) return this.set(filePath, text, { savedText: '', dirty: true });
    if (prev.text === text) return prev.meta;
    const version = prev.version + 1;
    const meta = buildMeta(
      prev.meta.path,
      version,
      text,
      text !== prev.savedText,
      prev.meta.chunkMeta,
    );
    prev.text = text;
    prev.version = version;
    prev.meta = meta;
    this.notify(key);
    return meta;
  }

  appendChunk(
    filePath: string,
    chunkText: string,
    chunkMeta: DocumentChunkMeta,
  ): DocumentBufferMeta {
    const key = normalizeBufferKey(filePath);
    const prev = this.entries.get(key);
    if (!prev)
      return this.set(filePath, chunkText, { savedText: chunkText, chunkMeta, dirty: false });
    const nextText = prev.text + chunkText;
    const nextSaved = prev.meta.dirty ? prev.savedText : prev.savedText + chunkText;
    const version = prev.version + 1;
    const meta = buildMeta(prev.meta.path, version, nextText, nextText !== nextSaved, chunkMeta);
    prev.text = nextText;
    prev.savedText = nextSaved;
    prev.version = version;
    prev.meta = meta;
    this.notify(key);
    return meta;
  }

  markSaved(filePath: string, savedText?: string): DocumentBufferMeta | undefined {
    const key = normalizeBufferKey(filePath);
    const prev = this.entries.get(key);
    if (!prev) return undefined;
    const nextSaved = savedText ?? prev.text;
    const dirty = prev.text !== nextSaved;
    if (prev.savedText === nextSaved && prev.meta.dirty === dirty) return prev.meta;
    const version = prev.version + 1;
    const meta = buildMeta(prev.meta.path, version, prev.text, dirty, prev.meta.chunkMeta);
    prev.savedText = nextSaved;
    prev.version = version;
    prev.meta = meta;
    this.notify(key);
    return meta;
  }

  getText(filePath: string): string | undefined {
    return this.entries.get(normalizeBufferKey(filePath))?.text;
  }
  getSavedText(filePath: string): string | undefined {
    return this.entries.get(normalizeBufferKey(filePath))?.savedText;
  }
  getMeta(filePath: string): DocumentBufferMeta | undefined {
    return this.entries.get(normalizeBufferKey(filePath))?.meta;
  }
  getVersion(filePath: string): number {
    return this.entries.get(normalizeBufferKey(filePath))?.version ?? 0;
  }
  has(filePath: string): boolean {
    return this.entries.has(normalizeBufferKey(filePath));
  }

  delete(filePath: string): boolean {
    const key = normalizeBufferKey(filePath);
    const removed = this.entries.delete(key);
    if (removed) this.notify(key);
    return removed;
  }

  clear(): void {
    const keys = [...this.entries.keys()];
    this.entries.clear();
    for (const key of keys) this.notify(key);
  }

  subscribe(filePath: string, listener: BufferListener): () => void {
    const key = normalizeBufferKey(filePath);
    let set = this.pathListeners.get(key);
    if (!set) {
      set = new Set();
      this.pathListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.pathListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.pathListeners.delete(key);
    };
  }

  subscribeAll(listener: BufferListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  listPaths(): string[] {
    return [...this.entries.values()].map((e) => e.meta.path);
  }

  totalBufferedChars(): number {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.text.length;
    return total;
  }
}

export const documentBufferRegistry = new DocumentBufferRegistry();
registerProjectReset(() => {
  documentBufferRegistry.clear();
});
