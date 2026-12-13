import { describe, expect, it } from 'vitest';
import {
  applyDeltaPatch,
  computeDeltaPatch,
  DeltaHistoryStack,
  invertDeltaPatch,
} from '../src/features/editor/file-editor/deltaHistory';
import { caretAfterSwap } from '../src/features/editor/file-editor/CodeEditor';

describe('DeltaHistoryStack (compact delta-patch undo/redo)', () => {
  it('computes minimal { pos, del, ins } patches and round-trips undo/redo with exact caret positions', () => {
    const patch = computeDeltaPatch('hello world', 'hello Xworld');
    expect(patch).toEqual({ pos: 6, del: '', ins: 'X' });
    expect(applyDeltaPatch('hello world', patch!)).toBe('hello Xworld');
    expect(applyDeltaPatch('hello Xworld', invertDeltaPatch(patch!))).toBe('hello world');

    const stack = new DeltaHistoryStack({ coalesceMs: 400 });
    let doc = '第一段正文。\n第二段正文。';

    // Edit 1 (t=1000): insert characters
    const doc1 = '第一段新正文。\n第二段正文。';
    expect(stack.record(doc, doc1, 1000)).toBe(true);
    doc = doc1;

    // Edit 2 (t=2000, past coalesce): replace word
    const doc2 = '第一段新正文。\n第二段修改正文。';
    expect(stack.record(doc, doc2, 2000)).toBe(true);
    doc = doc2;

    expect(stack.canUndo()).toBe(true);
    expect(stack.canRedo()).toBe(false);

    const u1 = stack.undo(doc)!;
    expect(u1.text).toBe(doc1);
    expect(u1.caret).toBe(caretAfterSwap(doc2, doc1));
    doc = u1.text;

    const u2 = stack.undo(doc)!;
    expect(u2.text).toBe('第一段正文。\n第二段正文。');
    expect(u2.caret).toBe(caretAfterSwap(doc1, u2.text));
    doc = u2.text;

    expect(stack.undo(doc)).toBeNull();

    const r1 = stack.redo(doc)!;
    expect(r1.text).toBe(doc1);
    expect(r1.caret).toBe(caretAfterSwap(doc, doc1));
  });

  it('coalesces rapid sequential typing and backspace bursts into single steps', () => {
    const stack = new DeltaHistoryStack({ coalesceMs: 400 });
    let doc = 'abc';
    stack.record(doc, 'abcd', 100);
    doc = 'abcd';
    stack.record(doc, 'abcde', 200);
    doc = 'abcde';
    stack.record(doc, 'abcdef', 300);
    doc = 'abcdef';
    expect(stack.stats().undoDepth).toBe(1);

    const undone = stack.undo(doc)!;
    expect(undone.text).toBe('abc');
    expect(undone.caret).toBe(3);

    // Backspace burst coalescing
    let d2 = 'hello!';
    stack.clear();
    stack.record(d2, 'hello', 1000);
    d2 = 'hello';
    stack.record(d2, 'hell', 1100);
    d2 = 'hell';
    stack.record(d2, 'hel', 1200);
    d2 = 'hel';
    expect(stack.stats().undoDepth).toBe(1);
    expect(stack.undo(d2)?.text).toBe('hello!');
  });

  it('keeps memory strictly bounded on 200 edits of a 500KB document instead of storing 100MB of snapshots', () => {
    const stack = new DeltaHistoryStack({
      maxEntries: 200,
      maxPayloadChars: 64 * 1024,
      coalesceMs: 0,
    });
    let doc = '长篇小说正文'.repeat(85_000); // ~510k chars (~1 MB UTF-16)
    expect(doc.length).toBeGreaterThan(500_000);

    for (let i = 0; i < 200; i += 1) {
      const next = `${doc}字`;
      stack.record(doc, next, i * 1000, false);
      doc = next;
    }

    const stats = stack.stats();
    expect(stats.undoDepth).toBe(200);
    // 200 single-char edits consume exactly 200 chars — NOT 200 * 510,000 = 102,000,000 chars!
    expect(stats.payloadChars).toBe(200);

    // Evicts oldest entries when maxPayloadChars cap is exceeded
    const capped = new DeltaHistoryStack({ maxEntries: 200, maxPayloadChars: 2048, coalesceMs: 0 });
    let big = 'start';
    for (let i = 0; i < 10; i += 1) {
      const next = big + String(i).repeat(500);
      capped.record(big, next, i * 1000, false);
      big = next;
    }
    expect(capped.stats().payloadChars).toBeLessThanOrEqual(2048);
    expect(capped.stats().undoDepth).toBeLessThan(10);
  });
});
