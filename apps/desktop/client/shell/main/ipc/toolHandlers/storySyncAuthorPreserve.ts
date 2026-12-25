import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { computeBoundedCharDiffHunks, preserveAuthorEditsOnRederive } from '@closure/native-core';
import {
  parseSettingMdLockedSegments,
  validateAndApplySurgicalSettingMdActions,
  type BlindRefVaultHandle,
  type MinimalOverlapConflictWindow,
  type SettingMdAction,
  type SurgicalGuardMode,
} from '@closure/shared-contracts';
import type {
  StorySyncSettingMdPatchFailure,
  StorySyncSettingMdPatchProposal,
} from '@closure/story-sync';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  isSettingWholeDocLocked,
  parseSettingMd,
} from '../../db/settingMd';
import {
  resolveLockedSpansForMarkdown,
  verifyMainLockedSegmentsPreserved,
} from '../../runtime/deepInquiry/branchTextMergeAdapter';

type ObjRec = Record<string, unknown>;
type ObjMergeRes = { ok: true; merged: ObjRec } | { ok: false; reason: string };

const SETTING_MD_BASELINE_SYM = Symbol.for('closure.storySync.settingMdBaselines.v1');
const PROJECT_DOC_BASELINES = new Map<string, ObjRec>();
const SAFE_SETTING_ID_RE = /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff-]*$/;
const normLf = (t: string) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t).replace(/\r\n/g, '\n');
const isObj = (v: unknown): v is ObjRec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const fail = (code: string, reason: string, failedIndex?: number) => ({
  ok: false as const,
  code,
  reason,
  ...(failedIndex !== undefined ? { failedIndex } : {}),
});

function getSettingMdBaselineMap(): Map<string, string> {
  const g = globalThis as Record<symbol, Map<string, string> | undefined>;
  if (!g[SETTING_MD_BASELINE_SYM]) g[SETTING_MD_BASELINE_SYM] = new Map<string, string>();
  return g[SETTING_MD_BASELINE_SYM]!;
}

function cloneObj(doc: ObjRec): ObjRec | undefined {
  try {
    return structuredClone(doc);
  } catch {
    try {
      return JSON.parse(JSON.stringify(doc)) as ObjRec;
    } catch {
      return undefined;
    }
  }
}

function deepEq(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEq(v, b[i]));
  }
  const [ka, kb] = [Object.keys(a as ObjRec), Object.keys(b as ObjRec)];
  return (
    ka.length === kb.length &&
    ka.every((k) => k in (b as ObjRec) && deepEq((a as ObjRec)[k], (b as ObjRec)[k]))
  );
}

function conflictReason(label: string, list: readonly MinimalOverlapConflictWindow[]): string {
  const w = list[0];
  if (!w) return `[CONFLICT_NEEDS_REVIEW] ${label} 与作者手改重叠，已保留作者现值待复核`;
  const pre = w.prefixContext.slice(-64).replace(/\s+/g, ' ');
  const suf = w.suffixContext.slice(0, 64).replace(/\s+/g, ' ');
  return `[CONFLICT_NEEDS_REVIEW] ${label} 与作者手改重叠（window ${w.windowBaseStart}..${w.windowBaseEnd}，前文="${pre}" | author="${w.mainExcerpt}" | rederived="${w.branchExcerpt}" | 后文="${suf}"），已保留作者现值待复核`;
}

function reanchor(nCur: string, nTarget: string, docId: string, mode: SurgicalGuardMode) {
  const acts: SettingMdAction[] = [];
  for (const h of computeBoundedCharDiffHunks(nCur, nTarget)) {
    const old = nCur.slice(h.baseStart, h.baseEnd);
    const l0 = nCur.lastIndexOf('\n', Math.max(0, h.baseStart - 1)) + 1;
    const nl = nCur.indexOf('\n', h.baseEnd);
    const pre = nCur.slice(Math.max(l0, h.baseStart - 24), h.baseStart);
    const suf = nCur.slice(h.baseEnd, Math.min(nl === -1 ? nCur.length : nl, h.baseEnd + 24));
    const anchor = { quote: old, ...(pre ? { prefix: pre } : {}), ...(suf ? { suffix: suf } : {}) };
    if (old && h.replacement) acts.push({ op: 'replace_span', anchor, replacement: h.replacement });
    else if (old) acts.push({ op: 'remove_span', anchor });
    else if (pre)
      acts.push({ op: 'insert_after', anchor: { quote: pre }, insertion: h.replacement });
    else return null;
  }
  if (!acts.length) return [];
  const opts = { docId, mode, wholeDocLocked: false };
  const chk = validateAndApplySurgicalSettingMdActions(nCur, acts, opts);
  return chk.ok && normLf(chk.content) === nTarget ? acts : null;
}

export function recordStorySyncSettingMdBaseline(dir: string, id: string, baseRaw: string): void {
  const map = getSettingMdBaselineMap();
  const k = `${path.resolve(dir)}::${id}`;
  map.delete(k);
  if (map.size >= 128) map.delete(map.keys().next().value!);
  map.set(k, baseRaw);
}

export const getRecordedStorySyncSettingMdBaseline = (dir: string, id: string) =>
  getSettingMdBaselineMap().get(`${path.resolve(dir)}::${id}`);

export function recordStorySyncProjectDocBaseline(projectPath: string, doc: unknown): void {
  if (!projectPath || !isObj(doc)) return;
  const snap = cloneObj(doc);
  if (!snap) return;
  const k = path.resolve(projectPath);
  PROJECT_DOC_BASELINES.delete(k);
  if (PROJECT_DOC_BASELINES.size >= 32) {
    PROJECT_DOC_BASELINES.delete(PROJECT_DOC_BASELINES.keys().next().value!);
  }
  PROJECT_DOC_BASELINES.set(k, snap);
}

export const getRecordedStorySyncProjectDocBaseline = (projectPath: string): ObjRec | undefined =>
  projectPath ? PROJECT_DOC_BASELINES.get(path.resolve(projectPath)) : undefined;

function scanSettingsDirReadOnly(rootDir: string, curDir: string, out: string[]): void {
  if (out.length >= 32) return;
  let ents: string[];
  try {
    ents = readdirSync(curDir).sort();
  } catch {
    return;
  }
  for (const name of ents) {
    if (out.length >= 32 || name.startsWith('.')) continue;
    const fp = path.join(curDir, name);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(fp);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) scanSettingsDirReadOnly(rootDir, fp, out);
    else if (st.isFile() && name.toLowerCase().endsWith('.md')) out.push(fp);
  }
}

/** Captures read-only project.yaml and settings/*.md baselines before story-sync/reExtract runs. */
export function captureStorySyncBaselinesFromDisk(
  projectPath: string | undefined,
  opts?: { readonly projectDoc?: boolean; readonly settingMd?: boolean },
): void {
  if (!projectPath) return;
  if (opts?.projectDoc !== false) {
    const yamlPath = path.join(projectPath, 'project.yaml');
    if (existsSync(yamlPath)) {
      try {
        const raw = readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '');
        recordStorySyncProjectDocBaseline(projectPath, yaml.parse(raw));
      } catch {
        /* best-effort baseline capture */
      }
    }
  }
  if (opts?.settingMd !== false) {
    const settingsDir = path.join(projectPath, 'settings');
    if (!existsSync(settingsDir)) return;
    const files: string[] = [];
    scanSettingsDirReadOnly(settingsDir, settingsDir, files);
    for (const fp of files) {
      try {
        const raw = readFileSync(fp, 'utf8');
        const fm = parseSettingMd(raw).frontmatter;
        if (isSettingAuthorOnly(fm) || hasDocumentAuthorOnlyFrontmatter(raw)) continue;
        const id =
          typeof fm.id === 'string' && fm.id.trim()
            ? fm.id.trim()
            : path.basename(fp).replace(/\.md$/i, '').trim();
        if (id) recordStorySyncSettingMdBaseline(projectPath, id, raw);
      } catch {
        /* ignore unreadable setting doc */
      }
    }
  }
}

export function mergeSettingMdPatchWithAuthorPreserve(
  p: Record<'settingId' | 'baseRaw' | 'currentDiskRaw', string> & {
    actions: readonly SettingMdAction[];
    wholeDocLocked?: boolean;
    existingHandle?: BlindRefVaultHandle;
    mode?: SurgicalGuardMode;
    allowAdult?: boolean;
  },
) {
  const [id, curRaw, mode] = [p.settingId, p.currentDiskRaw, p.mode ?? 'strict'];
  const [nBase, nCur] = [normLf(p.baseRaw), normLf(curRaw)];
  const fm = parseSettingMd(curRaw).frontmatter;
  const curWhole = Boolean(p.wholeDocLocked) || isSettingWholeDocLocked(fm);
  if (isSettingAuthorOnly(fm) || hasDocumentAuthorOnlyFrontmatter(curRaw))
    return fail('author_only_forbidden', `Setting "${id}" is author_only`);
  if (p.allowAdult === false && hasDocumentAdultFrontmatter(curRaw))
    return fail('dual_track_adult_write_denied', `Setting "${id}" is adult-only`);
  const run = (doc: string, wholeDocLocked?: boolean, existingHandle?: BlindRefVaultHandle) => {
    const o = { docId: id, mode, wholeDocLocked, existingHandle };
    return validateAndApplySurgicalSettingMdActions(doc, p.actions, o);
  };
  if (nCur === nBase) {
    const d = run(curRaw, curWhole, p.existingHandle);
    return d.ok
      ? { ok: true as const, status: 'direct' as const, content: d.content, actions: p.actions }
      : fail(d.code, d.reason, d.failedIndex);
  }
  const bRes = run(p.baseRaw, p.wholeDocLocked, p.existingHandle);
  if (!bRes.ok) return fail(bRes.code, bRes.reason, bRes.failedIndex);
  const lock = resolveLockedSpansForMarkdown(`settings/${id}.md`, p.baseRaw, curRaw);
  if (lock.wholeDocLocked || curWhole)
    return fail('locked_section_violation', `Setting "${id}" is locked`);
  const opts = { baseLockedSpans: lock.baseLockedSpans };
  const pr = preserveAuthorEditsOnRederive(nBase, nCur, normLf(bRes.content), opts);
  if (pr.status === 'conflict_needs_review') {
    const conflicts = pr.conflicts ?? [];
    const code = conflicts.some((c) => c.locked)
      ? 'locked_section_violation'
      : 'author_edit_conflict_needs_review';
    return fail(code, conflictReason(`settings/${id}.md`, conflicts));
  }
  const segOk =
    parseSettingMdLockedSegments(pr.mergedText).segments.length === lock.mainSegments.length;
  if (!segOk || !verifyMainLockedSegmentsPreserved(nCur, pr.mergedText)) {
    return fail('locked_section_violation', `Locked segment drift for "${id}"`);
  }
  const dCur = run(curRaw, false);
  const eff =
    dCur.ok && normLf(dCur.content) === pr.mergedText
      ? p.actions
      : reanchor(nCur, pr.mergedText, id, mode);
  if (!eff)
    return fail(
      'author_edit_conflict_needs_review',
      `[CONFLICT_NEEDS_REVIEW] settings/${id}.md 超出微创护栏边界`,
    );
  const content = curRaw.includes('\r\n') ? pr.mergedText.replace(/\n/g, '\r\n') : pr.mergedText;
  return { ok: true as const, status: 'preserved' as const, content, actions: eff };
}

export function prepareSettingMdPatchesWithAuthorPreserve(
  dir: string,
  proposals: readonly StorySyncSettingMdPatchProposal[],
  rawParams: unknown,
  allowAdult: boolean,
  rawList?: readonly unknown[] | null,
) {
  const rawExp = isObj(rawParams) ? rawParams.settingMdBaselines : undefined;
  const exp = isObj(rawExp) ? rawExp : undefined;
  const settingMdPatches: StorySyncSettingMdPatchProposal[] = [];
  const rawSettingMdPatches: unknown[] = [];
  const existingFailures: StorySyncSettingMdPatchFailure[] = [];
  for (let i = 0; i < proposals.length; i += 1) {
    const p = proposals[i]!;
    const id = p.settingId;
    const rawItem = rawList?.[i];
    const pBase = (p as { baseRaw?: unknown }).baseRaw;
    const inlineBase =
      typeof pBase === 'string'
        ? pBase
        : isObj(rawItem) && typeof rawItem.baseRaw === 'string'
          ? rawItem.baseRaw
          : undefined;
    const baseRaw =
      typeof exp?.[id] === 'string'
        ? exp[id]
        : (inlineBase ?? getRecordedStorySyncSettingMdBaseline(dir, id));
    const safeId = SAFE_SETTING_ID_RE.test(id) && !id.includes('..');
    const fp = safeId ? path.join(dir, 'settings', `${id}.md`) : '';
    let curRaw: string | undefined;
    if (baseRaw !== undefined && fp && existsSync(fp)) {
      try {
        curRaw = readFileSync(fp, 'utf8');
      } catch {}
    }
    if (baseRaw === undefined || curRaw === undefined) {
      settingMdPatches.push(p);
      if (rawList) rawSettingMdPatches.push(rawItem);
      continue;
    }
    const r = mergeSettingMdPatchWithAuthorPreserve({
      settingId: id,
      baseRaw,
      currentDiskRaw: curRaw,
      actions: p.actions,
      allowAdult,
    });
    if (r.ok) {
      if (r.status === 'preserved') recordStorySyncSettingMdBaseline(dir, id, curRaw);
      settingMdPatches.push({ ...p, actions: [...r.actions] });
      if (rawList) rawSettingMdPatches.push(rawItem);
    } else {
      const fi = r.failedIndex !== undefined ? { failedIndex: r.failedIndex } : {};
      existingFailures.push({ settingId: id, code: r.code, reason: r.reason, ...fi });
    }
  }
  return {
    settingMdPatches,
    existingFailures,
    ...(rawList ? { rawSettingMdPatches } : {}),
  };
}

const isEmptyIncomingVal = (v: unknown): boolean =>
  (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

const isNonEmptyExistingVal = (v: unknown): boolean =>
  (typeof v === 'string' && v.trim().length > 0) || (Array.isArray(v) && v.length > 0);

export interface StorySyncPreserveOptions {
  readonly explicitClearKeys?: ReadonlySet<string>;
}

function scopePreserveOptions(
  opts: StorySyncPreserveOptions | undefined,
  parentKey: string,
): StorySyncPreserveOptions | undefined {
  if (!opts?.explicitClearKeys || opts.explicitClearKeys.size === 0) return undefined;
  const prefix = `${parentKey}.`;
  const nested = new Set<string>();
  for (const entry of opts.explicitClearKeys) {
    if (entry.startsWith(prefix) && entry.length > prefix.length) {
      nested.add(entry.slice(prefix.length));
    }
  }
  return nested.size > 0 ? { explicitClearKeys: nested } : undefined;
}

export function mergeObjectStringsWithAuthorPreserve(
  label: string,
  base: ObjRec | undefined,
  cur: ObjRec | undefined,
  inc: ObjRec,
  patchOnly = false,
  opts?: StorySyncPreserveOptions,
): ObjMergeRes {
  const out: ObjRec = !patchOnly && cur ? { ...cur } : {};
  for (const [k, iv] of Object.entries(inc)) {
    const [cv, bv] = [cur?.[k], base?.[k]];
    const allowClear = opts?.explicitClearKeys?.has(k) === true;
    // Prevent silent empty-string/empty-array clobbering of existing non-empty fields unless explicitly cleared.
    if (!allowClear && isNonEmptyExistingVal(cv) && isEmptyIncomingVal(iv)) {
      out[k] = cv;
      continue;
    }
    if (base !== undefined) {
      if (deepEq(iv, bv) && !deepEq(cv, bv)) {
        out[k] = cv;
        continue;
      }
      const is3 = typeof bv === 'string' && typeof cv === 'string' && typeof iv === 'string';
      const diff = is3 && bv !== cv && bv !== iv && cv !== iv;
      if (diff && Math.max(bv.length, cv.length, iv.length) >= 16) {
        const r = preserveAuthorEditsOnRederive(bv, cv, iv);
        if (r.status === 'conflict_needs_review')
          return { ok: false, reason: conflictReason(`${label}.${k}`, r.conflicts ?? []) };
        out[k] = r.mergedText;
      } else if (isObj(cv) && isObj(iv)) {
        const n = mergeObjectStringsWithAuthorPreserve(
          `${label}.${k}`,
          isObj(bv) ? bv : undefined,
          cv,
          iv,
          false,
          scopePreserveOptions(opts, k),
        );
        if (!n.ok) return n;
        out[k] = n.merged;
      } else if (!deepEq(bv, cv) && !deepEq(bv, iv) && !deepEq(cv, iv)) {
        return {
          ok: false,
          reason: `[CONFLICT_NEEDS_REVIEW] ${label}.${k} 与作者手改存在非长文本冲突，已保留作者现值待复核`,
        };
      } else {
        out[k] = iv;
      }
    } else if (isObj(cv) && isObj(iv)) {
      const n = mergeObjectStringsWithAuthorPreserve(
        `${label}.${k}`,
        undefined,
        cv,
        iv,
        false,
        scopePreserveOptions(opts, k),
      );
      if (!n.ok) return n;
      out[k] = n.merged;
    } else {
      out[k] = iv;
    }
  }
  return { ok: true, merged: out };
}

export function preserveCardPatchWithBaseline(
  baseDoc: ObjRec | null | undefined,
  cur: ObjRec | undefined,
  id: string,
  data: ObjRec,
  versionDrifted = false,
  opts?: StorySyncPreserveOptions,
) {
  if (!cur) return { ok: true as const, data };
  const cards = Array.isArray(baseDoc?.asset_cards) ? baseDoc.asset_cards : [];
  const base = cards.find((c): c is ObjRec => isObj(c) && c.id === id);
  if (!base) {
    if (versionDrifted) {
      return {
        ok: false as const,
        reason: `[CONFLICT_NEEDS_REVIEW] asset_cards.${id} 在提取后被作者变更且无基线，已保留作者现值待复核`,
      };
    }
    const r = mergeObjectStringsWithAuthorPreserve(
      `asset_cards.${id}`,
      undefined,
      cur,
      data,
      true,
      opts,
    );
    return r.ok ? { ok: true as const, data: r.merged } : r;
  }
  const r = mergeObjectStringsWithAuthorPreserve(`asset_cards.${id}`, base, cur, data, true, opts);
  return r.ok ? { ok: true as const, data: r.merged } : r;
}

export function preserveFieldObjectWithBaseline(
  baseDoc: ObjRec | null | undefined,
  field: string,
  docKey: string,
  cur: ObjRec | undefined,
  inc: ObjRec,
  versionDrifted = false,
  opts?: StorySyncPreserveOptions,
) {
  if (!cur) return { ok: true as const, merged: { ...inc } };
  const base = isObj(baseDoc?.[docKey]) ? (baseDoc[docKey] as ObjRec) : undefined;
  if (!base) {
    if (versionDrifted) {
      return {
        ok: false as const,
        reason: `[CONFLICT_NEEDS_REVIEW] ${field} 在提取后被作者编辑且无基线，已保留作者现值待复核`,
      };
    }
    return mergeObjectStringsWithAuthorPreserve(field, undefined, cur, inc, false, opts);
  }
  return mergeObjectStringsWithAuthorPreserve(field, base, cur, inc, false, opts);
}
