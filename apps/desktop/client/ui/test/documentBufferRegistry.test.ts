import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import {
  DocumentBufferRegistry,
  HUGE_DOC_WINDOW_CHARS,
  LARGE_DOC_SAFE_MODE_CHARS,
} from '../src/shared/store/documentBufferRegistry';
import {
  computeCompactTextDiff,
  computeDocumentStats,
  executeDocumentWorkerRequest,
  extractDocumentHeadings,
  sliceDocumentWindow,
} from '../src/workers/documentWorker';
import {
  computeCompactTextDiffAsync,
  computeDocumentStatsAsync,
  disposeDocumentWorker,
  extractDocumentHeadingsAsync,
  sliceDocumentWindowAsync,
} from '../src/workers/documentWorkerClient';
import {
  createLazySerializationScheduler,
  isLargeDocumentSafeMode,
  TIPTAP_IDLE_FLUSH_MS,
  TIPTAP_LARGE_DOC_IDLE_FLUSH_MS,
} from '../src/features/editor/tiptapSerializationScheduler';
import { resolveEditorImageUrl } from '../src/features/editor/file-editor/ImagePreview';

describe('DocumentBufferRegistry', () => {
  it('stores active documents externally with isolated per-path versioned subscriptions', () => {
    const reg = new DocumentBufferRegistry();
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = reg.subscribe('/proj/chapters/ch1.md', listenerA);
    const unsubB = reg.subscribe('/proj/chapters/ch2.md', listenerB);

    const m1 = reg.set('/proj/chapters/ch1.md', '第一行\n第二行');
    expect(m1.version).toBe(1);
    expect(m1.lineCount).toBe(2);
    expect(m1.dirty).toBe(false);
    expect(m1.largeMode).toBe(false);
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).not.toHaveBeenCalled();

    // High-frequency typing updates trigger ONLY path A listeners
    const m2 = reg.update('/proj/chapters/ch1.md', '第一行\n第二行\n新增');
    expect(m2.version).toBe(2);
    expect(m2.lineCount).toBe(3);
    expect(m2.dirty).toBe(true);
    expect(reg.getText('/proj/chapters/ch1.md')).toBe('第一行\n第二行\n新增');
    expect(listenerA).toHaveBeenCalledTimes(2);
    expect(listenerB).not.toHaveBeenCalled();

    // Saving clears dirty flag
    const saved = reg.markSaved('/proj/chapters/ch1.md');
    expect(saved?.dirty).toBe(false);
    expect(listenerA).toHaveBeenCalledTimes(3);

    unsubA();
    unsubB();
    reg.update('/proj/chapters/ch1.md', '静默更新');
    expect(listenerA).toHaveBeenCalledTimes(3);
  });

  it('tracks large-doc (>500KB) and huge-window (>2MB / partial chunk) metadata accurately', () => {
    const reg = new DocumentBufferRegistry();
    const big = '字'.repeat(LARGE_DOC_SAFE_MODE_CHARS + 10);
    const metaBig = reg.set('/proj/chapters/big.md', big);
    expect(metaBig.largeMode).toBe(true);
    expect(metaBig.hugeWindowMode).toBe(false);

    // 512KB-2MB partial chunk keeps hugeWindowMode=false so TextFileEditor never flaps mid-stream
    const midPartial = reg.set('/proj/chapters/mid-stream.md', 'chunk-1', {
      savedText: 'chunk-1',
      chunkMeta: {
        totalBytes: 1_000_000,
        loadedBytes: 7,
        nextOffset: 7,
        eof: false,
        truncated: true,
        chunkCount: 1,
      },
    });
    expect(midPartial.hugeWindowMode).toBe(false);
    const midDone = reg.appendChunk('/proj/chapters/mid-stream.md', '-chunk-2', {
      totalBytes: 1_000_000,
      loadedBytes: 1_000_000,
      nextOffset: 1_000_000,
      eof: true,
      truncated: false,
      chunkCount: 2,
    });
    expect(reg.getText('/proj/chapters/mid-stream.md')).toBe('chunk-1-chunk-2');
    expect(midDone.dirty).toBe(false);
    expect(midDone.hugeWindowMode).toBe(false);

    // >2MB partial chunk enters hugeWindowMode immediately and stays stable after eof
    const hugePartial = reg.set('/proj/chapters/stream.md', 'chunk-1', {
      savedText: 'chunk-1',
      chunkMeta: {
        totalBytes: HUGE_DOC_WINDOW_CHARS + 1024,
        loadedBytes: 7,
        nextOffset: 7,
        eof: false,
        truncated: true,
        chunkCount: 1,
      },
    });
    expect(hugePartial.hugeWindowMode).toBe(true);
    const completed = reg.appendChunk('/proj/chapters/stream.md', '-chunk-2', {
      totalBytes: HUGE_DOC_WINDOW_CHARS + 1024,
      loadedBytes: HUGE_DOC_WINDOW_CHARS + 1024,
      nextOffset: HUGE_DOC_WINDOW_CHARS + 1024,
      eof: true,
      truncated: false,
      chunkCount: 2,
    });
    expect(completed.hugeWindowMode).toBe(true);

    const huge = 'a'.repeat(HUGE_DOC_WINDOW_CHARS + 1);
    expect(reg.set('/proj/chapters/huge.txt', huge).hugeWindowMode).toBe(true);
    expect(reg.totalBufferedChars()).toBeGreaterThan(HUGE_DOC_WINDOW_CHARS);
    reg.clear();
    expect(reg.listPaths()).toEqual([]);
  });
});

describe('documentWorker & documentWorkerClient synchronous fallback', () => {
  afterEach(() => {
    disposeDocumentWorker();
  });

  it('computes CJK + Latin stats, extracts headings with frontmatter offset, slices windows, and computes diffs', async () => {
    const md =
      '---\ntitle: 测试\n---\n# 第一章 开端\n\n星光落入 hello world 123。\n\n## 第一节\n第二段正文。';
    const stats = await computeDocumentStatsAsync(md);
    expect(stats.cjkChars).toBeGreaterThan(15);
    expect(stats.latinWords).toBe(3); // hello, world, 123
    expect(stats.words).toBe(stats.cjkChars + stats.latinWords);
    expect(stats.paragraphs).toBeGreaterThanOrEqual(3);

    const headings = await extractDocumentHeadingsAsync(md);
    expect(headings).toEqual([
      { level: 1, text: '第一章 开端', line: 3, index: 0 },
      { level: 2, text: '第一节', line: 7, index: 1 },
    ]);

    const linesDoc = Array.from({ length: 10 }, (_, i) => `line-${i + 1}`).join('\n');
    const win = await sliceDocumentWindowAsync(linesDoc, 3, 4);
    expect(win.sliceText).toBe('line-4\nline-5\nline-6\nline-7');
    expect(win.startLine).toBe(3);
    expect(win.endLine).toBe(7);
    expect(win.hasMoreBefore).toBe(true);
    expect(win.hasMoreAfter).toBe(true);

    const diff = await computeCompactTextDiffAsync('hello world', 'hello closure world');
    expect(diff).toEqual({ pos: 6, del: '', ins: 'closure ' });
    expect(computeCompactTextDiff('same', 'same')).toBeNull();

    const resp = executeDocumentWorkerRequest({ id: 7, op: 'stats', text: '测试 abc' });
    expect(resp).toMatchObject({ id: 7, ok: true });
    expect(computeDocumentStats('测试 abc').words).toBe(3);
    expect(extractDocumentHeadings('# A\n## B').length).toBe(2);
    expect(sliceDocumentWindow('a\nb\nc', 0, 2).sliceText).toBe('a\nb');
  });
});

describe('Tiptap lazy serialization scheduler & large-doc safe mode', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('defers serialization >= 1200ms (2000ms for >500KB safe mode) and flushes synchronously on demand', () => {
    expect(TIPTAP_IDLE_FLUSH_MS).toBeGreaterThanOrEqual(1200);
    expect(isLargeDocumentSafeMode(LARGE_DOC_SAFE_MODE_CHARS)).toBe(false);
    expect(isLargeDocumentSafeMode(LARGE_DOC_SAFE_MODE_CHARS + 1)).toBe(true);

    const scheduler = createLazySerializationScheduler();
    const run = vi.fn();
    scheduler.schedule(run, false);
    expect(scheduler.isDirty()).toBe(true);

    // At 200ms (old debounce) and 1100ms, serialization must NOT have fired yet
    vi.advanceTimersByTime(1100);
    expect(run).not.toHaveBeenCalled();

    // Immediate flush (blur / Cmd+S / save) executes synchronously once
    scheduler.flushNow();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.isDirty()).toBe(false);

    // Large-doc safe mode uses extended >= 2000ms idle debounce
    const runLarge = vi.fn();
    scheduler.schedule(runLarge, true);
    vi.advanceTimersByTime(TIPTAP_IDLE_FLUSH_MS + 200);
    expect(runLarge).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TIPTAP_LARGE_DOC_IDLE_FLUSH_MS);
    expect(runLarge).toHaveBeenCalledTimes(1);

    // External reload cancels pending flush cleanly
    const runCancelled = vi.fn();
    scheduler.schedule(runCancelled, false);
    scheduler.cancel();
    vi.advanceTimersByTime(TIPTAP_LARGE_DOC_IDLE_FLUSH_MS);
    expect(runCancelled).not.toHaveBeenCalled();
  });
});

describe('resolveEditorImageUrl (closure-file:// protocol upgrade)', () => {
  it('uses closure-file:/// URL for safe local raster images and falls back to dataUrl for SVG/internal paths', () => {
    expect(resolveEditorImageUrl('C:\\Books\\My Book\\assets\\cover #1%.png')).toBe(
      'closure-file:///C:/Books/My%20Book/assets/cover%20%231%25.png',
    );
    expect(resolveEditorImageUrl('/proj/images/hero.webp', 'data:image/webp;base64,AAA')).toBe(
      'closure-file:///proj/images/hero.webp',
    );
    // Rejects forbidden internal paths & traversal, falling back cleanly
    expect(resolveEditorImageUrl('/proj/.git/hook.png', 'data:image/png;base64,FALLBACK')).toBe(
      'data:image/png;base64,FALLBACK',
    );
    expect(resolveEditorImageUrl('/proj/assets/../secret.png')).toBeNull();
    // Non-raster SVG keeps dataUrl
    expect(
      resolveEditorImageUrl('/proj/assets/diagram.svg', 'data:image/svg+xml;base64,PHN2Zz4='),
    ).toBe('data:image/svg+xml;base64,PHN2Zz4=');
  });
});
