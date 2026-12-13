/**
 * Compact delta-patch undo/redo history engine for `CodeEditor`.
 *
 * Stores minimal `{ pos, del, ins }` edits instead of full-document snapshots,
 * preventing 2–4 GB RAM leaks on large manuscripts (500KB–10MB+) while keeping
 * both entry count and cumulative payload bytes strictly bounded.
 */

export interface DeltaPatch {
  readonly pos: number;
  readonly del: string;
  readonly ins: string;
}

export interface DeltaHistoryOptions {
  readonly maxEntries?: number;
  readonly maxPayloadChars?: number;
  readonly coalesceMs?: number;
}

export interface DeltaHistoryStats {
  readonly undoDepth: number;
  readonly redoDepth: number;
  readonly payloadChars: number;
}

export const DEFAULT_DELTA_MAX_ENTRIES = 200;
export const DEFAULT_DELTA_MAX_PAYLOAD_CHARS = 2 * 1024 * 1024;
export const DEFAULT_DELTA_COALESCE_MS = 400;

export function patchPayloadChars(patch: DeltaPatch): number {
  return patch.del.length + patch.ins.length;
}

export function computeDeltaPatch(prev: string, next: string): DeltaPatch | null {
  if (prev === next) return null;
  let pre = 0;
  const maxPre = Math.min(prev.length, next.length);
  while (pre < maxPre && prev.charCodeAt(pre) === next.charCodeAt(pre)) pre += 1;

  let suf = 0;
  const maxSuf = Math.min(prev.length - pre, next.length - pre);
  while (
    suf < maxSuf &&
    prev.charCodeAt(prev.length - 1 - suf) === next.charCodeAt(next.length - 1 - suf)
  ) {
    suf += 1;
  }

  return {
    pos: pre,
    del: prev.slice(pre, prev.length - suf),
    ins: next.slice(pre, next.length - suf),
  };
}

export function applyDeltaPatch(text: string, patch: DeltaPatch): string {
  const safePos = Math.max(0, Math.min(patch.pos, text.length));
  const safeEnd = Math.min(text.length, safePos + patch.del.length);
  return text.slice(0, safePos) + patch.ins + text.slice(safeEnd);
}

export function invertDeltaPatch(patch: DeltaPatch): DeltaPatch {
  return { pos: patch.pos, del: patch.ins, ins: patch.del };
}

export function tryCoalesceDeltaPatch(prev: DeltaPatch, next: DeltaPatch): DeltaPatch | null {
  // Contiguous typing append: "a" -> "ab"
  if (prev.del.length === 0 && next.del.length === 0 && next.pos === prev.pos + prev.ins.length) {
    return { pos: prev.pos, del: '', ins: prev.ins + next.ins };
  }
  // Contiguous backspace delete: deleting leftward
  if (prev.ins.length === 0 && next.ins.length === 0 && next.pos + next.del.length === prev.pos) {
    return { pos: next.pos, del: next.del + prev.del, ins: '' };
  }
  // Contiguous forward delete: deleting rightward at same position
  if (prev.ins.length === 0 && next.ins.length === 0 && next.pos === prev.pos) {
    return { pos: prev.pos, del: prev.del + next.del, ins: '' };
  }
  return null;
}

export class DeltaHistoryStack {
  private readonly undoEntries: DeltaPatch[] = [];
  private readonly redoEntries: DeltaPatch[] = [];
  private readonly maxEntries: number;
  private readonly maxPayloadChars: number;
  private readonly coalesceMs: number;
  private undoPayloadChars = 0;
  private redoPayloadChars = 0;
  private lastRecordAt = 0;

  constructor(options?: DeltaHistoryOptions) {
    this.maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_DELTA_MAX_ENTRIES);
    this.maxPayloadChars = Math.max(
      1024,
      options?.maxPayloadChars ?? DEFAULT_DELTA_MAX_PAYLOAD_CHARS,
    );
    this.coalesceMs = Math.max(0, options?.coalesceMs ?? DEFAULT_DELTA_COALESCE_MS);
  }

  private evictOverflow(): void {
    while (
      this.undoEntries.length > this.maxEntries ||
      (this.undoEntries.length > 1 && this.undoPayloadChars > this.maxPayloadChars)
    ) {
      const dropped = this.undoEntries.shift();
      if (dropped) this.undoPayloadChars -= patchPayloadChars(dropped);
    }
    while (
      this.redoEntries.length > this.maxEntries ||
      (this.redoEntries.length > 1 && this.redoPayloadChars > this.maxPayloadChars)
    ) {
      const dropped = this.redoEntries.shift();
      if (dropped) this.redoPayloadChars -= patchPayloadChars(dropped);
    }
  }

  record(prev: string, next: string, now = Date.now(), allowCoalesce = true): boolean {
    const patch = computeDeltaPatch(prev, next);
    if (!patch) return false;
    this.redoEntries.length = 0;
    this.redoPayloadChars = 0;

    const canCoalesce =
      allowCoalesce && this.undoEntries.length > 0 && now - this.lastRecordAt <= this.coalesceMs;
    if (canCoalesce) {
      const top = this.undoEntries[this.undoEntries.length - 1]!;
      const merged = tryCoalesceDeltaPatch(top, patch);
      if (merged) {
        this.undoPayloadChars += patchPayloadChars(merged) - patchPayloadChars(top);
        this.undoEntries[this.undoEntries.length - 1] = merged;
        this.lastRecordAt = now;
        this.evictOverflow();
        return true;
      }
    }

    this.undoEntries.push(patch);
    this.undoPayloadChars += patchPayloadChars(patch);
    this.lastRecordAt = now;
    this.evictOverflow();
    return true;
  }

  undo(current: string): { text: string; caret: number } | null {
    const patch = this.undoEntries.pop();
    if (!patch) return null;
    this.undoPayloadChars -= patchPayloadChars(patch);
    const inverse = invertDeltaPatch(patch);
    const restored = applyDeltaPatch(current, inverse);
    this.redoEntries.push(patch);
    this.redoPayloadChars += patchPayloadChars(patch);
    this.lastRecordAt = 0;
    this.evictOverflow();
    return { text: restored, caret: Math.min(restored.length, patch.pos + patch.del.length) };
  }

  redo(current: string): { text: string; caret: number } | null {
    const patch = this.redoEntries.pop();
    if (!patch) return null;
    this.redoPayloadChars -= patchPayloadChars(patch);
    const restored = applyDeltaPatch(current, patch);
    this.undoEntries.push(patch);
    this.undoPayloadChars += patchPayloadChars(patch);
    this.lastRecordAt = 0;
    this.evictOverflow();
    return { text: restored, caret: Math.min(restored.length, patch.pos + patch.ins.length) };
  }

  clear(): void {
    this.undoEntries.length = 0;
    this.redoEntries.length = 0;
    this.undoPayloadChars = 0;
    this.redoPayloadChars = 0;
    this.lastRecordAt = 0;
  }

  canUndo(): boolean {
    return this.undoEntries.length > 0;
  }

  canRedo(): boolean {
    return this.redoEntries.length > 0;
  }

  stats(): DeltaHistoryStats {
    return {
      undoDepth: this.undoEntries.length,
      redoDepth: this.redoEntries.length,
      payloadChars: this.undoPayloadChars + this.redoPayloadChars,
    };
  }
}
