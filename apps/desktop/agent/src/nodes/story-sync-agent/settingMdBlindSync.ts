import { existsSync, readFileSync, type Dirent } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import * as yaml from 'yaml';
import { computeBoundedCharDiffHunks, preserveAuthorEditsOnRederive } from '@closure/native-core';
import {
  detectConservativeRatingScope,
  hasExplicitR18Tag,
  parseSettingMdLockedSegments,
  sealSettingMdLockedSections,
  validateAndApplySurgicalSettingMdActions,
  type BlindRefVaultHandle,
  type CharTextSpan,
  type NovelStorySyncPayload,
  type RatingScope,
  type ReExtractChapterResult,
  type SettingMdAction,
} from '@closure/shared-contracts';
import type {
  StorySyncSettingMdPatchFailure,
  StorySyncSettingMdPatchProposal,
} from '@closure/story-sync';
import { isShowcaseSandboxPath } from '../../runtime/drawVariants';
import { doesSettingMdProposalContainAdultText } from '../postWriteDualTrackPolicy';

export interface BlindSettingDocForPrompt {
  readonly settingId: string;
  readonly type?: string;
  readonly tags?: readonly string[];
  readonly linkedEntities?: readonly string[];
  readonly lockedTokenCount: number;
  readonly writableCharCount: number;
  readonly content: string;
}

export interface PreparedBlindSettingDocs {
  readonly docs: readonly BlindSettingDocForPrompt[];
  readonly handles: ReadonlyMap<string, BlindRefVaultHandle>;
  readonly wholeDocLockedIds: ReadonlySet<string>;
}

export interface VerifiedStorySyncSettingMdPatches {
  readonly settingMdPatches: StorySyncSettingMdPatchProposal[];
  readonly failedSettingMdPatches: StorySyncSettingMdPatchFailure[];
}

type RawEntry = Record<'raw' | 'filePath' | 'relPath' | 'projectPath', string> & {
  readonly allowAdult: boolean;
};

const RAW_DOC_VAULT = new WeakMap<PreparedBlindSettingDocs, ReadonlyMap<string, RawEntry>>();
const BASELINE_SYM = Symbol.for('closure.storySync.settingMdBaselines.v1');
const BOM_CHAR_CODE = 0xfeff;
const normLf = (t: string) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t).replace(/\r\n/g, '\n');
const driftFail = (code: string, reason: string) => ({ ok: false as const, code, reason });

function recordSharedBaseline(dir: string, id: string, raw: string): void {
  const g = globalThis as Record<symbol, Map<string, string> | undefined>;
  const m = (g[BASELINE_SYM] ??= new Map<string, string>());
  const k = `${path.resolve(dir)}::${id}`;
  m.delete(k);
  if (m.size >= 128) m.delete(m.keys().next().value!);
  m.set(k, raw);
}

function reanchorAgent(nCur: string, nTarget: string, docId: string) {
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
  const o = { docId, mode: 'strict' as const, wholeDocLocked: false };
  const chk = validateAndApplySurgicalSettingMdActions(nCur, acts, o);
  return chk.ok && normLf(chk.content) === nTarget ? acts : null;
}

function preserveAgentDrift(
  id: string,
  e: RawEntry,
  red: string,
  acts: readonly SettingMdAction[],
) {
  let curRaw = e.raw;
  if (existsSync(e.filePath)) {
    try {
      curRaw = readFileSync(e.filePath, 'utf8');
    } catch {}
  }
  const [nBase, nCur, nRed] = [normLf(e.raw), normLf(curRaw), normLf(red)];
  if (nCur === nBase) {
    recordSharedBaseline(e.projectPath, id, e.raw);
    return { ok: true as const, actions: [...acts] };
  }
  const h = parseSettingHeaderFailClosed(curRaw, e.relPath);
  if (h.authorOnly) return driftFail('author_only_forbidden', `Setting "${id}" is author_only`);
  if (!e.allowAdult && h.adultOnly)
    return driftFail('dual_track_adult_write_denied', `Setting "${id}" is adult-only`);
  if (h.wholeDocLocked) return driftFail('locked_section_violation', `Setting "${id}" is locked`);
  const [bS, cS] = [parseSettingMdLockedSegments(nBase), parseSettingMdLockedSegments(nCur)];
  const spans: CharTextSpan[] = bS.segments.map((s) => ({
    start: s.start,
    end: s.end,
    label: s.kind,
  }));
  for (const s of cS.segments) {
    const i = s.rawText ? nBase.indexOf(s.rawText) : -1;
    if (i !== -1 && !spans.some((x) => x.start <= i && x.end >= i + s.rawText.length))
      spans.push({ start: i, end: i + s.rawText.length, label: s.kind });
  }
  const pr = preserveAuthorEditsOnRederive(nBase, nCur, nRed, { baseLockedSpans: spans });
  if (pr.status === 'conflict_needs_review') {
    const c = pr.conflicts?.some((x) => x.locked)
      ? 'locked_section_violation'
      : 'author_edit_conflict_needs_review';
    return driftFail(c, `[CONFLICT_NEEDS_REVIEW] settings/${id}.md 与作者手改重叠，已保留现值`);
  }
  const gS = parseSettingMdLockedSegments(pr.mergedText).segments;
  let m = 0;
  for (const s of gS)
    if (cS.segments[m]?.kind === s.kind && cS.segments[m]?.rawText === s.rawText) m += 1;
  if (gS.length !== cS.segments.length || m !== cS.segments.length)
    return driftFail('locked_section_violation', `Locked segment drift for "${id}"`);
  const d = validateAndApplySurgicalSettingMdActions(curRaw, acts, {
    docId: id,
    mode: 'strict',
    wholeDocLocked: false,
  });
  const eff =
    d.ok && normLf(d.content) === pr.mergedText
      ? [...acts]
      : reanchorAgent(nCur, pr.mergedText, id);
  if (!eff)
    return driftFail(
      'author_edit_conflict_needs_review',
      `[CONFLICT_NEEDS_REVIEW] settings/${id}.md 超出微创护栏边界`,
    );
  recordSharedBaseline(e.projectPath, id, curRaw);
  return { ok: true as const, actions: eff };
}
const ALLOWED_META_KEYS = new Set(['op', 'type', 'tags', 'linked_entities']);
const ADULT_SCOPE_RE =
  /^(?:adult_only|adult|r18|nsfw|18\+|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)$/i;
const ADULT_REL_PATH_RE = /(?:^|\/)(?:r18|nsfw|adult[_-]?only|explicit[_-]?adult|18\+)(?:\/|$|\.)/i;
const INLINE_ADULT_TAG_RE =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*ADULT_ONLY\s*\]/i;
const FM_OPEN_RE = /^\s*---[ \t]*\r?\n/;
const FM_CLOSE_RE = /^---[ \t]*(?:\r?\n|$)/m;
const MALFORMED_AUTHOR_RE =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*true\b)/i;
const MALFORMED_ADULT_RE =
  /(?:^|\n)[ \t]*(?:rating_scope|ratingScope|content_rating|contentRating|distribution_mode|distributionMode)\s*:\s*['"]?(?:adult_only|adult|r18|nsfw|18\+|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?|(?:^|\n)[ \t]*(?:adult_only|adultOnly|explicit_adult|explicitAdult|r18)\s*:\s*true\b|(?:^|\n)[ \t]*tags\s*:[^\n]*(?:\br18\b|\bnsfw\b|\badult_only\b|18\+|成人向|限制级)/i;
const MALFORMED_LOCKED_RE =
  /(?:^|\n)[ \t]*(?:locked[ \t]*:[ \t]*['"]?true['"]?|(?:ai_editable|aiEditable)[ \t]*:[ \t]*['"]?false['"]?)/i;

function normalizeStringList(value: unknown): string[] | undefined {
  const arr = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === 'string')
    : typeof value === 'string'
      ? value.split(/[，,]/)
      : [];
  const out = arr.map((v) => v.trim()).filter(Boolean);
  return out.length > 0 ? out : undefined;
}

function parseBoolFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const n = value.trim().toLowerCase();
  return n === 'true' ? true : n === 'false' ? false : undefined;
}

function parseSettingHeaderFailClosed(rawContent: string, relPath: string) {
  const text = rawContent.charCodeAt(0) === BOM_CHAR_CODE ? rawContent.slice(1) : rawContent;
  const pathAdult = ADULT_REL_PATH_RE.test(relPath.replace(/\\/g, '/'));
  const open = text.match(FM_OPEN_RE);
  if (!open) {
    const scope = detectConservativeRatingScope({ filePath: relPath, text });
    const adultOnly = pathAdult || scope === 'adult_only' || INLINE_ADULT_TAG_RE.test(text);
    return { authorOnly: false, adultOnly, wholeDocLocked: false, body: text };
  }
  const rest = text.slice(open[0].length);
  const close = FM_CLOSE_RE.exec(rest);
  if (!close) {
    const h = rest.slice(0, 4096);
    const adultOnly = pathAdult || MALFORMED_ADULT_RE.test(h) || INLINE_ADULT_TAG_RE.test(text);
    return {
      authorOnly: MALFORMED_AUTHOR_RE.test(h),
      adultOnly,
      wholeDocLocked: MALFORMED_LOCKED_RE.test(h),
      body: text,
    };
  }
  const [fmRaw, body] = [rest.slice(0, close.index), rest.slice(close.index + close[0].length)];
  let fmObj: Record<string, unknown> | null = null;
  try {
    const p = yaml.parse(fmRaw);
    if (p && typeof p === 'object' && !Array.isArray(p)) fmObj = p as Record<string, unknown>;
  } catch {}
  if (!fmObj) {
    const scope = detectConservativeRatingScope({ filePath: relPath, text: body });
    const adultOnly =
      pathAdult ||
      MALFORMED_ADULT_RE.test(fmRaw) ||
      scope === 'adult_only' ||
      INLINE_ADULT_TAG_RE.test(body);
    return {
      authorOnly: MALFORMED_AUTHOR_RE.test(fmRaw),
      adultOnly,
      wholeDocLocked: MALFORMED_LOCKED_RE.test(fmRaw),
      body,
    };
  }
  const authorOnly =
    parseBoolFlag(fmObj.author_only ?? fmObj.authorOnly) === true ||
    (typeof fmObj.visibility === 'string' &&
      fmObj.visibility.trim().toLowerCase() === 'author_only');
  const tags = normalizeStringList(fmObj.tags);
  const linkedEntities = normalizeStringList(fmObj.linked_entities ?? fmObj.linkedEntities);
  const rawScope = fmObj.rating_scope ?? fmObj.ratingScope;
  const ns = typeof rawScope === 'string' ? rawScope.trim().toLowerCase() : '';
  const explicitScope: RatingScope | undefined =
    parseBoolFlag(fmObj.adult_only ?? fmObj.adultOnly) === true || ADULT_SCOPE_RE.test(ns)
      ? 'adult_only'
      : ns === 'general'
        ? 'general'
        : undefined;
  const cr = fmObj.content_rating ?? fmObj.contentRating;
  const contentRating = typeof cr === 'string' ? cr.trim() : undefined;
  const tagAdult =
    tags !== undefined && (hasExplicitR18Tag(tags) || tags.some((t) => ADULT_SCOPE_RE.test(t)));
  const cScope = detectConservativeRatingScope({
    explicitScope,
    tags,
    contentRating,
    filePath: relPath,
    text: body,
  });
  const adultOnly =
    pathAdult ||
    explicitScope === 'adult_only' ||
    tagAdult ||
    cScope === 'adult_only' ||
    INLINE_ADULT_TAG_RE.test(body);
  const wholeDocLocked =
    parseBoolFlag(fmObj.locked) === true ||
    parseBoolFlag(fmObj.ai_editable ?? fmObj.aiEditable) === false;
  const id = typeof fmObj.id === 'string' ? fmObj.id.trim() : '';
  const type = typeof fmObj.type === 'string' ? fmObj.type.trim() : '';
  return {
    ...(id ? { id } : {}),
    ...(type ? { type } : {}),
    ...(tags ? { tags } : {}),
    ...(linkedEntities ? { linkedEntities } : {}),
    authorOnly,
    adultOnly,
    wholeDocLocked,
    body,
  };
}

async function collectSettingMdPaths(rootDir: string, currentDir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const fp = path.join(currentDir, entry.name);
    const stat = await lstat(fp).catch(() => null);
    if (!stat || stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) files.push(...(await collectSettingMdPaths(rootDir, fp)));
    else if (stat.isFile() && entry.name.toLowerCase().endsWith('.md')) files.push(fp);
  }
  return files;
}

/** Scans `<projectPath>/settings/*.md` fail-closed (`AUTHOR_ONLY`/`!allowAdult` before `LOCKED`). */
export async function prepareBlindSettingDocsForStorySync(
  projectPath: string | undefined,
  allowAdult: boolean,
  options?: { readonly maxDocs?: number; readonly maxTotalChars?: number },
): Promise<PreparedBlindSettingDocs> {
  const handles = new Map<string, BlindRefVaultHandle>();
  const rawDocs = new Map<string, RawEntry>();
  const wholeDocLockedIds = new Set<string>();
  const docs: BlindSettingDocForPrompt[] = [];
  const finalize = (): PreparedBlindSettingDocs => {
    const prepared: PreparedBlindSettingDocs = { docs, handles, wholeDocLockedIds };
    RAW_DOC_VAULT.set(prepared, rawDocs);
    return prepared;
  };
  if (!projectPath || isShowcaseSandboxPath(projectPath)) return finalize();
  const settingsDir = path.join(projectPath, 'settings');
  const filePaths = await collectSettingMdPaths(settingsDir, settingsDir);
  if (!filePaths.length) return finalize();
  const [maxDocs, maxTotalChars] = [options?.maxDocs ?? 12, options?.maxTotalChars ?? 24_000];
  let totalChars = 0;
  for (const filePath of filePaths) {
    if (docs.length >= maxDocs) break;
    const raw = await readFile(filePath, 'utf8').catch(() => null);
    if (raw === null) continue;
    const relPath = path.relative(settingsDir, filePath).replace(/\\/g, '/');
    const h = parseSettingHeaderFailClosed(raw, relPath);
    if (h.authorOnly || (!allowAdult && h.adultOnly)) continue;
    const settingId = h.id ?? path.basename(filePath).replace(/\.md$/i, '').trim();
    if (!settingId || handles.has(settingId)) continue;
    const handle = sealSettingMdLockedSections(raw, {
      docId: settingId,
      wholeDocLocked: h.wholeDocLocked,
    });
    if (totalChars + handle.maskedDocument.length > maxTotalChars && docs.length > 0) break;
    totalChars += handle.maskedDocument.length;
    handles.set(settingId, handle);
    rawDocs.set(settingId, { raw, filePath, relPath, allowAdult, projectPath });
    recordSharedBaseline(projectPath, settingId, raw);
    if (h.wholeDocLocked) wholeDocLockedIds.add(settingId);
    docs.push({
      settingId,
      ...(h.type ? { type: h.type } : {}),
      ...(h.tags ? { tags: h.tags } : {}),
      ...(h.linkedEntities ? { linkedEntities: h.linkedEntities } : {}),
      lockedTokenCount: handle.tokenCount,
      writableCharCount: handle.writableCharCount,
      content: handle.maskedDocument,
    });
  }
  return finalize();
}

export function verifyStorySyncSettingMdPatches(
  prepared: PreparedBlindSettingDocs,
  proposals: readonly StorySyncSettingMdPatchProposal[] | undefined,
  priorFailures?: readonly StorySyncSettingMdPatchFailure[],
  options?: { sanitizeForFactsOnly?: boolean },
): VerifiedStorySyncSettingMdPatches {
  const settingMdPatches: StorySyncSettingMdPatchProposal[] = [];
  const failedSettingMdPatches: StorySyncSettingMdPatchFailure[] = [...(priorFailures ?? [])];
  if (!proposals?.length) return { settingMdPatches, failedSettingMdPatches };
  const pushFail = (settingId: string, code: string, reason: string, failedIndex?: number) =>
    failedSettingMdPatches.push({
      settingId,
      code,
      reason,
      ...(failedIndex !== undefined ? { failedIndex } : {}),
    });

  const rawDocs = RAW_DOC_VAULT.get(prepared);
  for (const proposal of proposals) {
    const id = proposal.settingId;
    const [handle, entry] = [prepared.handles.get(id), rawDocs?.get(id)];
    if (!handle || !entry) {
      pushFail(
        id,
        'setting_doc_unavailable',
        `Target setting document "${id}" is not available in this sync context`,
      );
      continue;
    }
    let badIdx = -1;
    let badKey = '';
    for (let i = 0; i < proposal.actions.length; i += 1) {
      const a = proposal.actions[i];
      if (a?.op === 'update_meta') {
        const k = Object.keys(a).find((x) => !ALLOWED_META_KEYS.has(x));
        if (k) {
          [badIdx, badKey] = [i, k];
          break;
        }
      }
    }
    if (badIdx >= 0) {
      pushFail(
        id,
        'frontmatter_span_forbidden',
        `update_meta cannot modify protected frontmatter key "${badKey}"`,
        badIdx,
      );
      continue;
    }
    if (
      options?.sanitizeForFactsOnly &&
      !parseSettingHeaderFailClosed(entry.raw, entry.relPath).adultOnly &&
      doesSettingMdProposalContainAdultText(proposal.actions)
    ) {
      pushFail(
        id,
        'dual_track_adult_write_denied',
        `facts_only_sanitized blocks explicit adult details in public setting "${id}"`,
      );
      continue;
    }
    const g = validateAndApplySurgicalSettingMdActions(entry.raw, proposal.actions, {
      docId: id,
      mode: 'strict',
      wholeDocLocked: prepared.wholeDocLockedIds.has(id),
      existingHandle: handle,
    });
    if (!g.ok) {
      pushFail(id, g.code, g.reason, g.failedIndex);
      continue;
    }
    const pr = preserveAgentDrift(id, entry, g.content, proposal.actions);
    if (!pr.ok) {
      pushFail(id, pr.code, pr.reason);
      continue;
    }
    settingMdPatches.push({ ...proposal, actions: pr.actions });
  }
  return { settingMdPatches, failedSettingMdPatches };
}

/**
 * Projects a raw `story.sync` chain artifact onto `ReExtractChapterResult['storySync']`,
 * preserving `settingMdPatches` and `failedSettingMdPatches` even when `patches` is empty so
 * downstream watermark conservation never clears chapter stale markers on blocked setting patches.
 */
export function projectStorySyncArtifactForReExtract(
  storySyncRaw: unknown,
  fallbackRunId: string,
  chapterId: string,
): ReExtractChapterResult['storySync'] {
  if (!storySyncRaw || typeof storySyncRaw !== 'object' || Array.isArray(storySyncRaw))
    return undefined;
  type ReSync = NonNullable<ReExtractChapterResult['storySync']>;
  const rec = storySyncRaw as Record<string, unknown>;
  const patches = Array.isArray(rec.patches)
    ? (rec.patches as NovelStorySyncPayload['patches'])
    : [];
  const settingMdPatches = Array.isArray(rec.settingMdPatches)
    ? (rec.settingMdPatches as NonNullable<ReSync['settingMdPatches']>)
    : [];
  const failedSettingMdPatches = Array.isArray(rec.failedSettingMdPatches)
    ? (rec.failedSettingMdPatches as NonNullable<ReSync['failedSettingMdPatches']>)
    : [];
  const rawSummary = typeof rec.summary === 'string' ? rec.summary : '';
  const hasSettingMd = settingMdPatches.length > 0 || failedSettingMdPatches.length > 0;
  if (patches.length === 0 && !hasSettingMd) return undefined;
  if (patches.length > 0 && !hasSettingMd && rawSummary.length === 0) return undefined;
  return {
    runId: typeof rec.runId === 'string' && rec.runId.length > 0 ? rec.runId : fallbackRunId,
    chapterId,
    summary: rawSummary.length > 0 ? rawSummary : 'story-sync setting_md patches',
    patches,
    ...(settingMdPatches.length > 0 ? { settingMdPatches } : {}),
    ...(failedSettingMdPatches.length > 0 ? { failedSettingMdPatches } : {}),
  };
}

export function settleChapterOpSettingMdPatches<
  T extends { output: string; metadata?: Record<string, unknown> },
>(input: { readonly saved: Record<string, unknown>; readonly baseRes: T }): T {
  const prior = Array.isArray(input.saved.failedSettingMdPatches)
    ? (input.saved.failedSettingMdPatches as StorySyncSettingMdPatchFailure[])
    : [];
  const runtime = Array.isArray(input.baseRes.metadata?.failedSettingMdPatches)
    ? (input.baseRes.metadata.failedSettingMdPatches as StorySyncSettingMdPatchFailure[])
    : [];
  const merged: StorySyncSettingMdPatchFailure[] = [];
  const seen = new Set<string>();
  for (const item of [...prior, ...runtime]) {
    const key = `${item.settingId}|${item.code}|${item.failedIndex ?? ''}`;
    if (!seen.has(key)) [seen.add(key), merged.push(item)];
  }
  const blocked = merged.length > 0 || input.baseRes.metadata?.watermarkBlocked === true;
  if (merged.length > 0) input.saved.failedSettingMdPatches = merged;
  if (!blocked) return input.baseRes;
  const note = `设定文档微创补丁有 ${merged.length} 项被段锁/护栏拦截。`;
  const out = input.baseRes.output;
  const output = out.includes('段锁/护栏拦截') ? out : out ? `${out}\n${note}` : note;
  return {
    ...input.baseRes,
    output,
    metadata: {
      ...(input.baseRes.metadata ?? {}),
      ...(merged.length > 0 ? { failedSettingMdPatches: merged } : {}),
      watermarkBlocked: true,
    },
  };
}
