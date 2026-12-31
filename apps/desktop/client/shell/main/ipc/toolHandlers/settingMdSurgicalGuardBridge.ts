import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { readProjectDocumentRecordSync } from '@closure/storage-engine/sync/projectShardedReader';
import {
  applySettingMdActions,
  containsLockOrRestrictedMarker,
  hasBlindRefTokenReference,
  resolveEpisodeIdForChapter,
  validateAndApplySurgicalSettingMdActions,
  type BlindRefVaultHandle,
  type ReExtractChapterResult,
  type ReExtractSettingMdPatchFailure,
  type ReExtractSettingMdPatchProposal,
  type ResolvableChapter,
  type ResolvableEpisode,
  type SettingMdAction,
  type SurgicalGuardMode,
  type SurgicalGuardStats,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  isSettingWholeDocLocked,
  parseSettingMd,
  resolveSettingMdRatingScope,
} from '@closure/storage-engine/db/settingMd';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { isSafePath } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  resolveCanonMemoryPolicyForTarget,
  sanitizeValueForFactsOnlyCanon,
} from '../dualTrackShellHelpers';
import {
  hasRestrictedFrontmatterDocument,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  prepareSettingMdPatchesWithAuthorPreserve,
  recordStorySyncSettingMdBaseline,
} from './storySyncAuthorPreserve';

const ALLOWED_UPDATE_META_KEYS = new Set(['op', 'type', 'tags', 'linked_entities']);
const SAFE_SETTING_SLUG_RE = /^[\w\u4e00-\u9fff][\w\u4e00-\u9fff-]*$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ADULT_ONLY_STRIP_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
export const STORY_SYNC_GUARD_DEGRADED_NOTE_PREFIX = '设定文档补丁被段锁/护栏拦截';

export const PROTECTED_SETTING_MD_META_KEYS = Object.freeze([
  'locked',
  'ai_editable',
  'aiEditable',
  'author_only',
  'authorOnly',
  'visibility',
  'rating_scope',
  'ratingScope',
  'adult_only',
  'adultOnly',
  'content_rating',
  'contentRating',
] as const);

export type GuardedSettingMdApplyResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly appliedCount: number;
      readonly stats?: SurgicalGuardStats;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly reason: string;
      readonly failedIndex: number;
      readonly action?: SettingMdAction;
    };

export interface ApplySettingMdGuardedOptions {
  readonly settingId: string;
  readonly mode?: SurgicalGuardMode;
  readonly wholeDocLocked?: boolean;
  readonly existingHandle?: BlindRefVaultHandle;
}

export interface ApplyStorySyncSettingMdPatchesInput {
  readonly projectPath: string;
  readonly chapterId?: string;
  readonly settingMdPatches?: readonly ReExtractSettingMdPatchProposal[] | null;
  readonly rawSettingMdPatches?: unknown;
  readonly settingMdBaselines?: Readonly<Record<string, string>>;
  readonly existingFailures?: readonly ReExtractSettingMdPatchFailure[] | null;
  readonly allowAdult?: boolean;
  readonly mode?: SurgicalGuardMode;
  readonly nativeReceiptTargets?: unknown[];
}

export interface ApplyStorySyncSettingMdPatchesResult {
  readonly appliedSettingIds: string[];
  readonly failedSettingMdPatches: ReExtractSettingMdPatchFailure[];
  readonly uncertain?: boolean;
}

export interface SettleStorySyncSettingMdResult extends ApplyStorySyncSettingMdPatchesResult {
  readonly blocked: boolean;
  readonly detail: string;
}

/** Rejects protected frontmatter keys on raw `update_meta` actions before Zod strips them. */
export function findForbiddenUpdateMetaKey(
  rawActions: readonly unknown[],
): { readonly key: string; readonly index: number } | null {
  for (let i = 0; i < rawActions.length; i += 1) {
    const raw = rawActions[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (rec.op !== 'update_meta') continue;
    for (const key of Object.keys(rec)) {
      if (!ALLOWED_UPDATE_META_KEYS.has(key)) return { key, index: i };
    }
  }
  return null;
}

function isSafeStorySyncSettingSlug(input: string): boolean {
  const s = input.trim();
  if (!s || s !== input || s.length > 80) return false;
  if (s.startsWith('.') || s.includes('..') || WINDOWS_RESERVED_RE.test(s)) return false;
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return SAFE_SETTING_SLUG_RE.test(s);
}

function hasInlineAdultBlock(text: string): boolean {
  if (!text) return false;
  const normalized = text.replace(/\r\n/g, '\n');
  return (
    stripRestrictedTextBlocks(normalized, ADULT_ONLY_STRIP_OPTS) !==
    normalized.replace(/\n{3,}/g, '\n\n').trim()
  );
}

function failGuard(
  code: string,
  reason: string,
  failedIndex: number,
  action?: SettingMdAction,
): Extract<GuardedSettingMdApplyResult, { ok: false }> {
  return { ok: false, code, reason, failedIndex, ...(action ? { action } : {}) };
}

function checkCreatePayloadTokens(actions: readonly SettingMdAction[]) {
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i]!;
    const vals =
      action.op === 'create_file'
        ? [action.title, action.content, ...(action.tags ?? [])]
        : action.op === 'update_meta'
          ? [action.type ?? '', ...(action.tags ?? []), ...(action.linked_entities ?? [])]
          : [];
    if (vals.some(hasBlindRefTokenReference))
      return failGuard(
        'token_reference_forbidden',
        'Payload must not reference lock tokens',
        i,
        action,
      );
    if (action.op === 'update_meta' && vals.some(containsLockOrRestrictedMarker))
      return failGuard(
        'injected_lock_or_restricted_marker',
        'Metadata must not contain lock markers',
        i,
        action,
      );
  }
  return null;
}

/** Single-source guarded applier shared by `settingMdUpdateHandler` and accept replay. */
export function applySettingMdActionsGuarded(
  current: string | undefined,
  actions: readonly SettingMdAction[],
  options: ApplySettingMdGuardedOptions,
): GuardedSettingMdApplyResult {
  const forbidden = findForbiddenUpdateMetaKey(actions);
  if (forbidden)
    return failGuard(
      'frontmatter_span_forbidden',
      `update_meta cannot modify protected frontmatter key "${forbidden.key}"`,
      forbidden.index,
      actions[forbidden.index],
    );
  if (current !== undefined && current.trim().length > 0) {
    const g = validateAndApplySurgicalSettingMdActions(current, actions, {
      docId: options.settingId,
      mode: options.mode ?? 'strict',
      wholeDocLocked: options.wholeDocLocked,
      existingHandle: options.existingHandle,
    });
    if (!g.ok) {
      const idx = g.failedIndex ?? 0;
      return failGuard(g.code, g.reason, idx, actions[idx]);
    }
    return { ok: true, content: g.content, appliedCount: g.appliedCount, stats: g.stats };
  }
  const createErr = checkCreatePayloadTokens(actions);
  if (createErr) return createErr;
  const applied = applySettingMdActions(current, actions, { settingId: options.settingId });
  if (!applied.ok)
    return failGuard('apply_failed', applied.reason, applied.failedIndex, applied.action);
  return { ok: true, content: applied.content, appliedCount: applied.appliedCount };
}

export function describeGuardedSettingMdFailure(
  result: Extract<GuardedSettingMdApplyResult, { ok: false }>,
): string {
  const opSuffix = result.action ? `，op=${result.action.op}` : '';
  return `[${result.code}] ${result.reason}（第 ${result.failedIndex + 1} 项操作${opSuffix}）`;
}

/** Single-source guarded landing helper for verified story-sync `settingMdPatches`. */
export async function applyStorySyncSettingMdPatches(
  input: ApplyStorySyncSettingMdPatchesInput,
): Promise<ApplyStorySyncSettingMdPatchesResult> {
  const appliedSettingIds: string[] = [];
  const failedSettingMdPatches = [...(input.existingFailures ?? [])];
  let uncertain = false;
  const pushFail = (settingId: string, code: string, reason: string, failedIndex?: number) =>
    failedSettingMdPatches.push({
      settingId,
      code,
      reason,
      ...(failedIndex !== undefined ? { failedIndex } : {}),
    });
  const rawProposals = input.settingMdPatches ?? [];
  if (rawProposals.length === 0) return { appliedSettingIds, failedSettingMdPatches };
  if (isShowcaseSandboxTarget({ projectDir: input.projectPath })) {
    for (const p of rawProposals)
      pushFail(p.settingId, 'sandbox_readonly', 'Showcase sandbox is read-only');
    return { appliedSettingIds, failedSettingMdPatches };
  }
  const canonPolicy = resolveCanonMemoryPolicyForTarget(input.projectPath, input.chapterId);
  if (canonPolicy === 'isolated_if_branch') {
    return { appliedSettingIds, failedSettingMdPatches };
  }
  const proposals =
    canonPolicy === 'facts_only_sanitized'
      ? sanitizeValueForFactsOnlyCanon(rawProposals)
      : rawProposals;
  let allowAdult = canonPolicy === 'facts_only_sanitized' ? false : input.allowAdult;
  if (allowAdult === undefined) {
    try {
      allowAdult = resolveProjectEffectiveRatingTrack(input.projectPath).allowAdult;
    } catch {
      allowAdult = false;
    }
  }

  const [{ isProjectLockHeld, withProjectLock }, { registerSelfWrite }, { reindexSettingMd }] =
    await Promise.all([
      import('@closure/storage-engine/fs/projectWriteLock'),
      import('../../fs/projectWatcher'),
      import('../../db/settingMdIndexer'),
    ]);
  const nativeMods = input.nativeReceiptTargets
    ? await Promise.all([
        import('../../runtime/nativeChapterSourceReceipt'),
        import('@closure/storage-engine/fs/nativeConsumedFiles'),
      ])
    : null;

  const reindexPaths: string[] = [];
  const run = async (): Promise<void> => {
    const settingsDir = path.join(input.projectPath, 'settings');
    const rawIn = Array.isArray(input.rawSettingMdPatches) ? input.rawSettingMdPatches : null;
    const cleanProps: ReExtractSettingMdPatchProposal[] = [];
    const cleanRaw: unknown[] = [];
    for (let idx = 0; idx < proposals.length; idx += 1) {
      const p = proposals[idx]!;
      const rawActions = (rawIn?.[idx] as { actions?: unknown } | undefined)?.actions;
      const forbidden = Array.isArray(rawActions) ? findForbiddenUpdateMetaKey(rawActions) : null;
      if (forbidden) {
        pushFail(
          p.settingId,
          'frontmatter_span_forbidden',
          `update_meta cannot modify protected key "${forbidden.key}"`,
          forbidden.index,
        );
        continue;
      }
      cleanProps.push(p);
      if (rawIn) cleanRaw.push(rawIn[idx]);
    }
    const pre = prepareSettingMdPatchesWithAuthorPreserve(
      input.projectPath,
      cleanProps,
      input.settingMdBaselines ? { settingMdBaselines: input.settingMdBaselines } : undefined,
      allowAdult,
      rawIn ? cleanRaw : null,
    );
    failedSettingMdPatches.push(...pre.existingFailures);
    for (const { settingId, actions } of pre.settingMdPatches) {
      if (!isSafeStorySyncSettingSlug(settingId)) {
        pushFail(settingId, 'unsafe_setting_path', `Unsafe settingId "${settingId.slice(0, 40)}"`);
        continue;
      }
      const filePath = path.join(settingsDir, `${settingId}.md`);
      if (!isSafePath(settingsDir, filePath) || !existsSync(filePath)) {
        pushFail(
          settingId,
          isSafePath(settingsDir, filePath) ? 'setting_doc_unavailable' : 'unsafe_setting_path',
          `Setting "${settingId}" unavailable or outside settings dir`,
        );
        continue;
      }
      let current: string;
      try {
        current = readFileSync(filePath, 'utf8');
      } catch (err) {
        pushFail(
          settingId,
          'setting_doc_unreadable',
          err instanceof Error ? err.message : String(err),
        );
        continue;
      }
      const { frontmatter, body } = parseSettingMd(current);
      if (isSettingAuthorOnly(frontmatter) || hasDocumentAuthorOnlyFrontmatter(current)) {
        pushFail(settingId, 'author_only_forbidden', `Setting "${settingId}" is author_only`);
        continue;
      }
      if (!allowAdult) {
        const scope = hasDocumentAdultFrontmatter(current)
          ? 'adult_only'
          : resolveSettingMdRatingScope(frontmatter, body, filePath);
        if (scope === 'adult_only' || hasInlineAdultBlock(body)) {
          pushFail(
            settingId,
            'dual_track_adult_write_denied',
            `Setting "${settingId}" is adult-only`,
          );
          continue;
        }
      }
      const applied = applySettingMdActionsGuarded(current, actions, {
        settingId,
        mode: input.mode ?? 'strict',
        wholeDocLocked: isSettingWholeDocLocked(frontmatter),
      });
      if (!applied.ok) {
        pushFail(settingId, applied.code, applied.reason, applied.failedIndex);
        continue;
      }
      if (
        !allowAdult &&
        (hasRestrictedFrontmatterDocument(applied.content, ADULT_ONLY_STRIP_OPTS) ||
          hasInlineAdultBlock(applied.content))
      ) {
        pushFail(settingId, 'dual_track_adult_write_denied', 'Patched content is adult-restricted');
        continue;
      }
      let wrote = false;
      try {
        try {
          snapshotToLocalHistory(input.projectPath, filePath, applied.content);
        } catch {
          // Best-effort snapshot.
        }
        const rel = `settings/${settingId}.md`;
        const native = nativeMods
          ? await nativeMods[0].assertNativeChapterSourceCurrent(input.projectPath)
          : undefined;
        const before =
          native && nativeMods
            ? nativeMods[1].readNativeConsumedFile(filePath, input.projectPath).source
            : undefined;
        native?.markEffectStarted();
        registerSelfWrite(filePath);
        atomicWriteFileSync(filePath, applied.content, 'utf-8');
        recordStorySyncSettingMdBaseline(input.projectPath, settingId, applied.content);
        wrote = true;
        if (native && before && nativeMods && input.nativeReceiptTargets) {
          const after = nativeMods[1].readNativeConsumedFile(filePath, input.projectPath).source;
          const mut = nativeMods[0].nativeSettingFileMutation(settingId, rel, before, after);
          await native.recordSourceMutation(mut);
          input.nativeReceiptTargets.push(...mut.targets);
        }
        appliedSettingIds.push(settingId);
        reindexPaths.push(filePath);
      } catch (err) {
        if (wrote && nativeMods) uncertain = true;
        pushFail(
          settingId,
          'setting_md_write_failed',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  };

  if (isProjectLockHeld(input.projectPath)) await run();
  else await withProjectLock(input.projectPath, run);
  for (const fp of reindexPaths) {
    await reindexSettingMd(input.projectPath, fp).catch(() => undefined);
  }
  return { appliedSettingIds, failedSettingMdPatches, ...(uncertain ? { uncertain: true } : {}) };
}

async function recordGuardDegradedNoteBestEffort(
  projectPath: string,
  chapterId: string,
  failedCount: number,
): Promise<void> {
  if (!chapterId || isShowcaseSandboxTarget({ projectDir: projectPath })) return;
  try {
    const [{ getProject }, { getDb }] = await Promise.all([
      import('@closure/storage-engine/db/projectRepository'),
      import('@closure/storage-engine/db'),
    ]);
    const projectId = getProject(path.resolve(projectPath))?.projectId;
    const doc = projectId ? readProjectDocumentRecordSync(projectPath) : null;
    if (!projectId || !doc) return;
    const eps = ((doc?.episode_outlines as unknown[]) ?? []).filter(
      (e): e is ResolvableEpisode =>
        typeof (e as ResolvableEpisode)?.id === 'string' &&
        typeof (e as ResolvableEpisode)?.index === 'number',
    );
    const chs = ((doc?.novel as { chapters?: unknown[] } | undefined)?.chapters ?? []).filter(
      (c): c is ResolvableChapter => typeof (c as ResolvableChapter)?.id === 'string',
    );
    const episodeId = resolveEpisodeIdForChapter(eps, chs, chapterId);
    if (!episodeId) return;
    const db = getDb();
    const sel = 'SELECT summary FROM closure_chapter_summary WHERE project_id=? AND episode_id=?';
    const row = db.prepare(sel).get(projectId, episodeId) as
      | { summary?: string | null }
      | undefined;
    if (!row?.summary) return;
    const obj = JSON.parse(row.summary) as Record<string, unknown>;
    const prev = typeof obj.degradedNote === 'string' ? obj.degradedNote.trim() : '';
    if (prev.includes(STORY_SYNC_GUARD_DEGRADED_NOTE_PREFIX)) return;
    const note = `${STORY_SYNC_GUARD_DEGRADED_NOTE_PREFIX}（${Math.max(1, failedCount)} 项），待复核`;
    obj.degradedNote = prev ? `${prev}；${note}` : note;
    const upd = 'UPDATE closure_chapter_summary SET summary=? WHERE project_id=? AND episode_id=?';
    db.prepare(upd).run(JSON.stringify(obj), projectId, episodeId);
  } catch {
    // Best-effort degradedNote persistence.
  }
}

export async function settleStorySyncSettingMdPatches(
  projectPath: string,
  chapterId: string,
  result: Pick<ReExtractChapterResult, 'ok' | 'storySync'>,
): Promise<SettleStorySyncSettingMdResult> {
  const applied = await applyStorySyncSettingMdPatches({
    projectPath,
    chapterId,
    settingMdPatches: result.storySync?.settingMdPatches,
    existingFailures: result.storySync?.failedSettingMdPatches,
  });
  const failCount = applied.failedSettingMdPatches.length;
  if (result.storySync && failCount > 0)
    result.storySync.failedSettingMdPatches = applied.failedSettingMdPatches;
  const bridge = await import('./storySyncSurgicalBridge');
  if (!bridge.hasStorySyncWatermarkBlocker(result) && failCount === 0)
    return { ...applied, blocked: false, detail: 'ok' };
  bridge.preserveChapterStaleOnStorySyncBlocker(projectPath, chapterId);
  await recordGuardDegradedNoteBestEffort(projectPath, chapterId, failCount);
  return {
    ...applied,
    blocked: true,
    detail: `story-sync-guard-blocked (${failCount} setting_md patch(es) blocked)`,
  };
}
