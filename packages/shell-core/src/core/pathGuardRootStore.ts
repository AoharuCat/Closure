import { realpathSync } from 'node:fs';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { normalizeForCompare, prefixWithSep, realResolve } from './pathGuardGrantsAndSafety';

interface CanonicalRootEntry {
  readonly raw: string;
  platform: NodeJS.Platform;
  normBase: string;
  prefix: string;
  existed: boolean;
}

/**
 * Pre-canonicalized directory root set for `pathGuard`.
 * Canonicalizes each root once on registration (and refreshes if `process.platform`
 * changes in tests or a previously non-existent root later appears on disk).
 */
export class CanonicalRootStore {
  private readonly map = new Map<string, CanonicalRootEntry>();
  private listCache: CanonicalRootEntry[] | null = null;

  constructor(initial: readonly string[]) {
    for (const root of initial) this.add(root);
  }

  private build(raw: string): CanonicalRootEntry {
    let existed = false;
    let resolved: string;
    try {
      // sync-fs-allow: moved-security-guard
      resolved = realpathSync.native(raw);
      existed = true;
    } catch {
      resolved = realResolve(raw, 0, { bypassFlightMemo: true });
    }
    const normBase = normalizeForCompare(resolved);
    return {
      raw,
      platform: process.platform,
      normBase,
      prefix: prefixWithSep(normBase),
      existed,
    };
  }

  add(raw: string): void {
    const existing = this.map.get(raw);
    if (existing && existing.existed && existing.platform === process.platform) return;
    this.map.set(raw, this.build(raw));
    this.listCache = null;
  }

  delete(raw: string): boolean {
    const deleted = this.map.delete(raw);
    if (deleted) this.listCache = null;
    return deleted;
  }

  deleteMatching(resolved: string): void {
    let changed = this.map.delete(resolved);
    const foldedTarget = foldPathForDenyOrKey(resolved);
    for (const key of this.map.keys()) {
      if (foldPathForDenyOrKey(key) === foldedTarget) {
        this.map.delete(key);
        changed = true;
      }
    }
    if (changed) this.listCache = null;
  }

  keys(): string[] {
    return [...this.map.keys()];
  }

  matches(normResolvedTarget: string): boolean {
    const list = (this.listCache ??= [...this.map.values()]);
    const platform = process.platform;
    let hasNonExistent = false;
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i]!;
      if (entry.platform !== platform) {
        const refreshed = this.build(entry.raw);
        entry.platform = refreshed.platform;
        entry.normBase = refreshed.normBase;
        entry.prefix = refreshed.prefix;
        entry.existed = refreshed.existed;
      }
      if (!entry.existed) hasNonExistent = true;
      if (normResolvedTarget === entry.normBase || normResolvedTarget.startsWith(entry.prefix)) {
        return true;
      }
    }
    if (hasNonExistent) {
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i]!;
        if (entry.existed) continue;
        const refreshed = this.build(entry.raw);
        if (!refreshed.existed) continue;
        entry.platform = refreshed.platform;
        entry.normBase = refreshed.normBase;
        entry.prefix = refreshed.prefix;
        entry.existed = true;
        if (normResolvedTarget === entry.normBase || normResolvedTarget.startsWith(entry.prefix)) {
          return true;
        }
      }
    }
    return false;
  }
}
