import { isForbiddenProtoKey } from '@closure/shared-contracts';
import {
  parseNestedVarPath,
  readNestedPathFromJson,
  writeNestedPathToJson,
} from './macroExtensions';

export interface MacroDiagnostic {
  kind: 'forbidden_proto_key' | 'ejs_fragment_detected' | 'output_limit_exceeded';
  detail: string;
  sample?: string;
}

/** Isolated single-turn variable scope for SillyTavern macros (prototype-safe via `isForbiddenProtoKey`). */
export class MacroScope {
  private readonly vars = new Map<string, string>();
  private readonly globalVars = new Map<string, string>();
  private readonly xbVars = new Map<string, string>();
  private readonly overrides = new Map<string, string>();
  private readonly missingVars = new Set<string>();
  private readonly diagnostics: MacroDiagnostic[] = [];

  constructor(
    initialVars?: Record<string, string>,
    options?: {
      globalVars?: Record<string, string>;
      xbVars?: Record<string, string>;
      overrides?: Record<string, string>;
    },
  ) {
    if (initialVars) {
      for (const [key, value] of Object.entries(initialVars)) this.set(key, String(value));
    }
    if (options?.globalVars) {
      for (const [key, value] of Object.entries(options.globalVars))
        this.setGlobal(key, String(value));
    }
    if (options?.xbVars) {
      for (const [key, value] of Object.entries(options.xbVars)) this.setXbVar(key, String(value));
    }
    if (options?.overrides) {
      for (const [key, value] of Object.entries(options.overrides)) {
        const trimmed = key.trim();
        if (trimmed && !isForbiddenProtoKey(trimmed)) this.overrides.set(trimmed, String(value));
      }
    }
  }

  private guardKey(rawKey: string, op: string): string | null {
    const key = rawKey.trim();
    if (!key) return null;
    if (isForbiddenProtoKey(key)) {
      this.diagnostics.push({
        kind: 'forbidden_proto_key',
        detail: `Blocked ${op} on forbidden prototype key: ${key}`,
        sample: key,
      });
      return null;
    }
    return key;
  }

  set(rawKey: string, value: string): boolean {
    const key = this.guardKey(rawKey, 'setvar');
    if (!key) return false;
    this.vars.set(key, value);
    return true;
  }

  get(rawKey: string): string {
    const key = this.guardKey(rawKey, 'getvar');
    if (!key) return '';
    if (this.overrides.has(key)) return this.overrides.get(key)!;
    if (this.vars.has(key)) return this.vars.get(key)!;
    this.missingVars.add(key);
    return '';
  }

  setGlobal(rawKey: string, value: string): boolean {
    const key = this.guardKey(rawKey, 'setglobalvar');
    if (!key) return false;
    this.globalVars.set(key, value);
    return true;
  }

  getGlobal(rawKey: string): string {
    const key = this.guardKey(rawKey, 'getglobalvar');
    if (!key) return '';
    if (this.overrides.has(key)) return this.overrides.get(key)!;
    if (this.globalVars.has(key)) return this.globalVars.get(key)!;
    this.missingVars.add(key);
    return '';
  }

  setXbVar(rawPath: string, value: string): boolean {
    const parsed = parseNestedVarPath(rawPath);
    if (!parsed.ok) {
      if (parsed.forbiddenKey) this.guardKey(parsed.forbiddenKey, 'xbsetvar');
      return false;
    }
    const trimmed = rawPath.trim();
    const rootKey = String(parsed.segments[0]!);
    if (parsed.segments.length === 1) {
      this.overrides.delete(rootKey);
      this.xbVars.set(rootKey, value);
      return true;
    }
    const existingRoot =
      this.overrides.get(rootKey) ??
      this.xbVars.get(rootKey) ??
      this.vars.get(rootKey) ??
      this.globalVars.get(rootKey);
    const updatedJson = writeNestedPathToJson(existingRoot, parsed.segments.slice(1), value);
    this.overrides.delete(trimmed);
    this.overrides.delete(rootKey);
    this.xbVars.set(rootKey, updatedJson);
    return true;
  }

  getXbVar(rawPath: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed) return '';
    if (isForbiddenProtoKey(trimmed)) {
      this.guardKey(trimmed, 'xbgetvar');
      return '';
    }
    if (this.overrides.has(trimmed)) return this.overrides.get(trimmed)!;
    if (this.xbVars.has(trimmed)) return this.xbVars.get(trimmed)!;
    if (this.vars.has(trimmed)) return this.vars.get(trimmed)!;
    if (this.globalVars.has(trimmed)) return this.globalVars.get(trimmed)!;

    if (trimmed.includes('.') || trimmed.includes('[')) {
      const parsed = parseNestedVarPath(trimmed);
      if (!parsed.ok) {
        if (parsed.forbiddenKey) this.guardKey(parsed.forbiddenKey, 'xbgetvar');
        return '';
      }
      if (parsed.segments.length > 1) {
        const rootKey = String(parsed.segments[0]!);
        const rootRaw =
          this.overrides.get(rootKey) ??
          this.xbVars.get(rootKey) ??
          this.vars.get(rootKey) ??
          this.globalVars.get(rootKey);
        const res = readNestedPathFromJson(rootRaw, parsed.segments.slice(1));
        if (res.found) return res.value;
      }
    }
    this.missingVars.add(trimmed);
    return '';
  }

  private incrementIn(map: Map<string, string>, rawKey: string, delta: number, op: string): string {
    const key = this.guardKey(rawKey, op);
    if (!key) return '';
    const curRaw = this.overrides.get(key) ?? map.get(key);
    const curNum = curRaw !== undefined && curRaw.trim() !== '' ? Number(curRaw.trim()) : 0;
    const nextStr = String((Number.isFinite(curNum) ? curNum : 0) + delta);
    this.overrides.delete(key);
    map.set(key, nextStr);
    return nextStr;
  }

  private addIn(map: Map<string, string>, rawKey: string, rawInc: string, op: string): boolean {
    const key = this.guardKey(rawKey, op);
    if (!key) return false;
    const current = this.overrides.get(key) ?? map.get(key);
    const incTrimmed = rawInc.trim();
    const incNum = incTrimmed === '' ? Number.NaN : Number(incTrimmed);
    this.overrides.delete(key);
    if (current === undefined || current.trim() === '') {
      map.set(key, Number.isFinite(incNum) ? String(incNum) : rawInc);
      return true;
    }
    const curNum = Number(current.trim());
    map.set(
      key,
      Number.isFinite(curNum) && Number.isFinite(incNum)
        ? String(curNum + incNum)
        : current + rawInc,
    );
    return true;
  }

  increment(rawKey: string, delta: number): string {
    return this.incrementIn(this.vars, rawKey, delta, delta >= 0 ? 'incvar' : 'decvar');
  }

  incrementGlobal(rawKey: string, delta: number): string {
    return this.incrementIn(
      this.globalVars,
      rawKey,
      delta,
      delta >= 0 ? 'incglobalvar' : 'decglobalvar',
    );
  }

  add(rawKey: string, rawIncrement: string): boolean {
    return this.addIn(this.vars, rawKey, rawIncrement, 'addvar');
  }

  addGlobal(rawKey: string, rawIncrement: string): boolean {
    return this.addIn(this.globalVars, rawKey, rawIncrement, 'addglobalvar');
  }

  flush(rawKey: string): boolean {
    const key = this.guardKey(rawKey, 'flushvar');
    if (!key) return false;
    this.vars.delete(key);
    this.xbVars.delete(key);
    this.overrides.delete(key);
    return true;
  }

  flushGlobal(rawKey: string): boolean {
    const key = this.guardKey(rawKey, 'flushglobalvar');
    if (!key) return false;
    this.globalVars.delete(key);
    this.overrides.delete(key);
    return true;
  }

  has(rawKey: string): boolean {
    const key = rawKey.trim();
    if (!key || isForbiddenProtoKey(key)) return false;
    return this.vars.has(key);
  }

  getMissingVarKeys(): string[] {
    return [...this.missingVars];
  }

  /** Returns a null-prototype snapshot of current variables. */
  snapshot(): Record<string, string> {
    const out = Object.create(null) as Record<string, string>;
    for (const [k, v] of this.vars.entries()) {
      if (!isForbiddenProtoKey(k)) out[k] = v;
    }
    return out;
  }

  consumeDiagnostics(): MacroDiagnostic[] {
    if (this.diagnostics.length === 0) return [];
    return this.diagnostics.splice(0, this.diagnostics.length);
  }
}

export function createMacroScope(
  initialVars?: Record<string, string>,
  options?: {
    globalVars?: Record<string, string>;
    xbVars?: Record<string, string>;
    overrides?: Record<string, string>;
  },
): MacroScope {
  return new MacroScope(initialVars, options);
}
