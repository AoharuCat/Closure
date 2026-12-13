/**
 * setting_md_update tool handler and accept-IPC persist core for `<project>/settings/*.md`.
 * Enforces safe slug/path boundaries, dual-track adult isolation, section-lock blind references,
 * and surgical span guards across suggest, autoApply, and `closure:accept-setting-md` replay.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  hasExplicitR18Tag,
  settingMdUpdateRequestSchema,
  type AcceptSettingMdResult,
  type SettingMdAction,
  type SurgicalGuardMode,
} from '@closure/shared-contracts';
import {
  applySettingMdActionsGuarded,
  describeGuardedSettingMdFailure,
  findForbiddenUpdateMetaKey,
} from './settingMdSurgicalGuardBridge';
import { isSafePath } from '../pathGuard';
import { resolveProjectEffectiveRatingTrack } from '../showcaseExecutionPolicy';
import { getDb } from '../../db/index';
import { getProject, listProjects } from '../../db/projectRepository';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  stripRestrictedTextBlocks,
} from './restrictedBlockSanitizer';
import { getLogger } from '../../logger';
import { listSettingMdFiles } from '../../db/settingMdPaths';
import { reindexSettingMd } from '../../db/settingMdIndexer';
import { isNativeSummaryControlError } from '../../db/docSummary';
import type { ToolHandler } from './types';
import { readNativeConsumedFile } from '../../runtime/nativeConsumedFiles';
import { nativeSettingFileMutation } from '../../runtime/nativeChapterSourceReceipt';
import { applyNativeFormalSource } from './nativeFormalSourceApply';
import { isProjectLockHeld, withProjectLock } from '../../fs/projectWriteLock';
import { snapshotToLocalHistory } from '../../fs/localHistory';
import { registerSelfWrite } from '../../fs/projectWatcher';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../../graphRag/applicationProduction';
import { notifyUI } from '../toolNotify';
import type { DocSummaryNativeContext } from '../../db/docSummaryNativeRoute';

/** Slug length cap (Windows MAX_PATH headroom for <project>/settings/<slug>.md). */
const SETTING_SLUG_MAX_LEN = 80;

/** Max -2/-3/… conflict suffix attempts before falling back to a timestamped slug. */
const MAX_CONFLICT_ATTEMPTS = 100;

/** Windows reserved device names — a bare reserved slug would fail/unlink weirdly on win32. */
const WINDOWS_RESERVED = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

/**
 * Strict whitelist slugify for DERIVED slugs (title → filename): ASCII letters
 * / digits / `_` / `-` + CJK unified ideographs. Everything else collapses to
 * '-' so no path separator / traversal can survive (mirror slugifyCraftDoc,
 * Story 3.6 lesson). Empty result falls back to 'untitled'; Windows reserved
 * names get a suffix.
 */
export function slugifySettingDoc(input: string): string {
  const stem = input.replace(/\.md$/i, '');
  let slug = stem
    .replace(/[^\w一-鿿-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SETTING_SLUG_MAX_LEN)
    .replace(/^-+|-+$/g, '');
  if (!slug) slug = 'untitled';
  if (WINDOWS_RESERVED.has(slug.toLowerCase())) slug = `${slug}-doc`;
  return slug;
}

/**
 * Validate an EXPLICIT settingId against the safe charset (reject, never
 * mangle — a mangled id would silently miss the existing target doc). Blocks
 * path separators, traversal ('..'), control chars + NUL (Story 3.6 lesson),
 * leading dots (hidden files), Windows reserved names, over-length slugs.
 */
export function isSafeSettingSlug(input: string): boolean {
  const s = input.trim();
  if (!s || s.length > SETTING_SLUG_MAX_LEN) return false;
  if (s !== input) return false; // surrounding whitespace → let the caller trim + retry
  if (s.startsWith('.')) return false;
  if (s.includes('..')) return false;
  // Control chars + NUL (Story 3.6 lesson). Code-point loop, not a regex with unicode
  // escapes (a literal NUL byte in source makes git treat the file as binary).
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return false;
  }
  if (WINDOWS_RESERVED.has(s.toLowerCase())) return false;
  // CR-08-16-013：'.' 不在白名单——派生 slugify 把 '.' 折成 '-'（slugifySettingDoc），显式 id 若
  // 放行 '.' 同一 settingId 会经两路径落到不同文件（magic.system.md vs magic-system.md），身份空间
  // 分叉。两处字符集保持一致（注释「same safe charset」如今为真）。
  return /^[\w一-鿿][\w一-鿿-]*$/.test(s);
}

/**
 * Pick a conflict-free slug for create_file (never overwrite — mirror
 * pickConflictFreeSlug two faces): (a) same settingId anywhere under
 * settings/ (listSettingMdFiles resolves frontmatter ids + subfolders — a
 * same-id doc in settings/magic/ would shadow the new flat file), (b) an
 * existing file at the target path (catches unparseable docs the scan
 * skipped). Suffix -2/-3/… up to MAX, then a timestamped fallback.
 */
export function pickConflictFreeSettingSlug(projectDir: string, baseSlug: string): string {
  let existingIds: Set<string>;
  try {
    existingIds = new Set(listSettingMdFiles(projectDir).map((f) => f.settingId));
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectDir },
      '[setting_md] settings scan failed — falling back to file-existence conflict check',
    );
    existingIds = new Set();
  }
  const settingsDir = path.join(projectDir, 'settings');
  const taken = (slug: string): boolean =>
    existingIds.has(slug) || existsSync(path.join(settingsDir, `${slug}.md`));
  if (!taken(baseSlug)) return baseSlug;
  for (let n = 2; n <= MAX_CONFLICT_ATTEMPTS; n += 1) {
    const candidate = `${baseSlug}-${n}`;
    if (!taken(candidate)) return candidate;
  }
  return `${baseSlug}-${Date.now()}`;
}

/** Same concrete target algorithm for the native grant boundary and held-lock writer. */
export function resolveSettingMdTarget(
  projectDir: string,
  params: Record<string, unknown>,
): string {
  const parsed = settingMdUpdateRequestSchema.parse(params);
  if (parsed.settingId !== undefined) {
    if (!isSafeSettingSlug(parsed.settingId)) throw new Error('workbench-setting-id-invalid');
    const expectedPath = path.resolve(projectDir, 'settings', `${parsed.settingId}.md`);
    if (
      listSettingMdFiles(projectDir).some(
        (file) =>
          file.settingId === parsed.settingId && path.resolve(file.filePath) !== expectedPath,
      )
    )
      throw new Error('workbench-setting-id-path-conflict');
    return parsed.settingId;
  }
  const create = parsed.actions.find((action) => action.op === 'create_file');
  if (!create || create.op !== 'create_file') throw new Error('workbench-setting-target-required');
  return pickConflictFreeSettingSlug(projectDir, slugifySettingDoc(create.title));
}

/**
 * Read the current doc text. Result-object (CR-08-16-110) — `ok:true` with
 * `content` undefined = the file does not exist (create_file legal); `ok:false`
 * = the file EXISTS but cannot be read (EACCES / EISDIR / lock) — callers must
 * NOT treat that as "doesn't exist" (create_file would then overwrite through
 * a read error). Never throws (mirror the handler never-throws contract).
 */
type ReadSettingMdResult =
  | { ok: true; content?: string; byteSha256?: string }
  | { ok: false; reason: string };
function readSettingMdFile(filePath: string): ReadSettingMdResult {
  try {
    if (!existsSync(filePath)) return { ok: true };
    const bytes = readFileSync(filePath);
    return {
      ok: true,
      content: bytes.toString('utf8'),
      byteSha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, filePath }, '[setting_md] settings doc read failed');
    return { ok: false, reason };
  }
}

/** Human-readable op-count summary for the envelope / outputs. */
function summarizeActions(actions: readonly SettingMdAction[]): string {
  const counts = new Map<string, number>();
  for (const a of actions) counts.set(a.op, (counts.get(a.op) ?? 0) + 1);
  return [...counts.entries()].map(([op, n]) => `${op}×${n}`).join(' · ');
}

/** Format an applySettingMdActions failure for an LLM-facing output line. */
export function describeApplyFailure(result: {
  reason: string;
  failedIndex: number;
  action: SettingMdAction;
}): string {
  return `${result.reason}（第 ${result.failedIndex + 1} 项操作，op=${result.action.op}）`;
}

/**
 * Persist core shared by the autoApply tool path and the accept IPC: read the
 * CURRENT file fresh → apply → mkdir → atomicWrite → direct reindex (best
 * effort — a reindex failure NEVER un-saves the doc; the settingMdWatcher /
 * manual rebuild recovers it, mirror save_craft_doc). Callers wrap in
 * withProjectLock so read-modify-write is atomic against concurrent edits.
 */
const SETTING_ADULT_STRIP_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const SETTING_ADULT_TAG_TOKENS = new Set([
  'adult_only',
  'adult',
  'internal_unlocked',
  'nsfw',
  'r18',
  '18+',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
]);

function hasAdultSettingTag(tags: readonly unknown[]): boolean {
  const strTags = tags.filter((t): t is string => typeof t === 'string');
  return (
    hasExplicitR18Tag(strTags) ||
    strTags.some((t) => SETTING_ADULT_TAG_TOKENS.has(t.trim().toLowerCase()))
  );
}

function hasInlineAdultRestrictedBlock(text: string): boolean {
  if (!text) return false;
  const normalized = text.replace(/\r\n/g, '\n');
  const baseline = normalized.replace(/\n{3,}/g, '\n\n').trim();
  return stripRestrictedTextBlocks(normalized, SETTING_ADULT_STRIP_OPTS) !== baseline;
}

export async function applyAndPersistSettingMd(
  projectDir: string,
  settingId: string,
  actions: readonly SettingMdAction[],
  hooks?: {
    beforeWrite?: () => Promise<void>;
    afterWrite?: () => Promise<void>;
    nativeSummaryContext?: DocSummaryNativeContext;
    allowAdult?: boolean;
    guardMode?: SurgicalGuardMode;
  },
): Promise<AcceptSettingMdResult> {
  const persist = async (): Promise<AcceptSettingMdResult> => {
    const settingsDir = path.join(projectDir, 'settings');
    const filePath = path.join(settingsDir, `${settingId}.md`);
    if (!isSafePath(settingsDir, filePath)) {
      return { ok: false, reason: `目标路径越出了设定文档目录（${filePath}）` };
    }

    const read = readSettingMdFile(filePath);
    if (!read.ok) {
      return {
        ok: false,
        reason: `无法读取当前文档（${read.reason}）——请检查文件权限，或确认它是常规文件`,
      };
    }
    const current = read.content;
    const result = applySettingMdActionsGuarded(current, actions, {
      settingId,
      mode: hooks?.guardMode,
    });
    if (!result.ok) {
      return {
        ok: false,
        reason: `${describeGuardedSettingMdFailure(result)}——文档可能与提议时已发生变化；请重新读取后再重新提议`,
      };
    }

    const effectiveAllowAdult =
      hooks?.allowAdult ?? resolveProjectEffectiveRatingTrack(projectDir).allowAdult;
    if (
      !effectiveAllowAdult &&
      (hasRestrictedFrontmatterDocument(result.content, SETTING_ADULT_STRIP_OPTS) ||
        hasInlineAdultRestrictedBlock(result.content))
    ) {
      return {
        ok: false,
        reason:
          'dual-track-adult-write-denied: 目标设定文档包含限制级内容，当前全龄/公开轨道禁止写入',
      };
    }

    mkdirSync(settingsDir, { recursive: true });
    await hooks?.beforeWrite?.();
    snapshotToLocalHistory(projectDir, filePath, result.content);
    registerSelfWrite(filePath);
    atomicWriteFileSync(filePath, result.content, 'utf-8');
    await hooks?.afterWrite?.();

    // CR-08-16-108：reindexSettingMd 返 boolean（false = 项目未注册跳过索引等非 throw 路径）——
    // 必须消费返回值，否则 indexed:true 谎称「query_story 现在可检回」。
    let indexed: boolean;
    try {
      indexed = await reindexSettingMd(projectDir, filePath, {
        nativeSummaryContext: hooks?.nativeSummaryContext,
      });
    } catch (err) {
      if (
        hooks?.nativeSummaryContext?.enhancedArmed ||
        hooks?.nativeSummaryContext?.abortSignal.aborted ||
        isNativeSummaryControlError(err)
      )
        throw err;
      indexed = false;
      getLogger().warn(
        { err: err instanceof Error ? err.message : String(err), filePath },
        '[setting_md] direct reindex failed — file saved, watcher will recover the index',
      );
    }
    try {
      const { publishDerivedSourceFileBestEffort } = await import('../projectFileIpc');
      await publishDerivedSourceFileBestEffort(projectDir, filePath, result.content);
    } catch {
      /* Best-effort derived bus publication */
    }
    const relSettingPath = path.relative(projectDir, filePath).replace(/\\/g, '/');
    try {
      notifyUI({ type: 'file:changed', projectPath: projectDir, path: relSettingPath });
    } catch {
      // non-fatal when running headless without Electron BrowserWindow
    }
    try {
      scheduleBestEffortSdkNwmPostWriteRefresh({
        projectPath: projectDir,
        reason: 'setting_md_update',
      });
    } catch {
      // best-effort
    }
    return { ok: true, settingId, filePath, appliedCount: result.appliedCount, indexed };
  };

  return isProjectLockHeld(projectDir) ? persist() : withProjectLock(projectDir, persist);
}

function isSettingTargetAdultRestricted(
  projectDir: string,
  filePath: string,
  settingId: string,
  actions: readonly SettingMdAction[],
): boolean {
  const resolveReal = (p: string): string => {
    const abs = path.resolve(p);
    if (!existsSync(abs)) return abs;
    try {
      return typeof realpathSync.native === 'function'
        ? realpathSync.native(abs)
        : realpathSync(abs);
    } catch {
      return abs;
    }
  };
  const projectRoot = resolveReal(projectDir);
  let matKeys: ReadonlySet<string> | undefined;
  let visKeys: ReadonlySet<string> | undefined;
  const deps = { getDb, getProject, listProjects };
  const checkPath = (candidatePath: string): boolean =>
    isProjectFileAdultRestricted({
      projectDir,
      projectRoot,
      fullPath: candidatePath,
      resolvedPath: resolveReal(candidatePath),
      getAdultMaterialKeys: () =>
        (matKeys ??= collectProjectAdultMaterialRelKeys(projectDir, projectRoot, deps)),
      getAdultVisualKeys: () =>
        (visKeys ??= collectProjectAdultVisualAssetRelKeys(projectDir, projectRoot, deps)),
    });
  if (checkPath(filePath)) return true;
  try {
    for (const entry of listSettingMdFiles(projectDir)) {
      if (entry.settingId === settingId && checkPath(entry.filePath)) return true;
    }
  } catch {
    /* ignore settings dir scan errors */
  }
  for (const a of actions) {
    if ('tags' in a && Array.isArray(a.tags) && hasAdultSettingTag(a.tags)) return true;
    if (
      'content' in a &&
      typeof a.content === 'string' &&
      (hasRestrictedFrontmatterDocument(a.content, SETTING_ADULT_STRIP_OPTS) ||
        hasInlineAdultRestrictedBlock(a.content))
    ) {
      return true;
    }
    if (
      'replacement' in a &&
      typeof a.replacement === 'string' &&
      (hasRestrictedFrontmatterDocument(a.replacement, SETTING_ADULT_STRIP_OPTS) ||
        hasInlineAdultRestrictedBlock(a.replacement))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * setting_md_update：bounded span 编辑 → 双档落盘（见文件头）。suggest 档产
 * setting_md_patch envelope（before/after 全文由 handler 读当前文件 + 纯代码投影算出），
 * 不写盘——accept 时 shell 重放 actions（见 applyAndPersistSettingMd 注释）。
 */
export const settingMdUpdateHandler: ToolHandler = async (ctx) => {
  const { params, projectDir } = ctx;
  const rawActions = Array.isArray((params as Record<string, unknown>)?.actions)
    ? ((params as Record<string, unknown>).actions as unknown[])
    : [];
  const forbiddenMeta = findForbiddenUpdateMetaKey(rawActions);
  if (forbiddenMeta) {
    return {
      title: 'setting_md_update',
      output: `设定文档更新被拒：[frontmatter_span_forbidden] update_meta 禁止修改受保护元数据键 "${forbiddenMeta.key}"（第 ${forbiddenMeta.index + 1} 项操作）。`,
    };
  }
  const parsed = settingMdUpdateRequestSchema.safeParse(params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      title: 'setting_md_update',
      output:
        `设定文档更新被拒：请求格式无效（${issue?.path.join('.') ?? '?'}：${issue?.message ?? '未知'}）。` +
        '请提供 settingId（区间编辑 / update_meta 必填；create_file 会从标题派生）+ 非空 actions 数组' +
        '（操作：create_file / replace_span / insert_after / remove_span / update_meta）。',
    };
  }
  const rawSettingId = parsed.data.settingId;
  const actions = parsed.data.actions;
  const autoApply = parsed.data.autoApply === true;

  // ── resolve the target settingId ──
  const hasCreate = actions.some((a) => a.op === 'create_file');
  let settingId: string;
  if (rawSettingId !== undefined) {
    if (!isSafeSettingSlug(rawSettingId)) {
      return {
        title: 'setting_md_update',
        output:
          `设定文档更新被拒：settingId "${rawSettingId.slice(0, 40)}" 不是安全的标识符` +
          '（路径分隔符 / ".." / 控制字符 / 前导点 / Windows 保留名会被拒绝）。' +
          '请使用简单标识符，如 "magic-system"（字母 / 数字 / 中文 / "-" / "_"）。',
      };
    }
    // Explicit id honored verbatim (create_file with an explicit id does NOT
    // get a -2 suffix — silently renaming an explicitly requested id would
    // contradict the request; a collision fails the apply loudly instead).
    settingId = rawSettingId;
  } else if (hasCreate) {
    const create = actions.find(
      (a): a is Extract<SettingMdAction, { op: 'create_file' }> => a.op === 'create_file',
    );
    if (!create) {
      // Unreachable (hasCreate just matched) — defensive, mirror the projector
      // backstop convention: fail friendly instead of crashing on undefined.
      return {
        title: 'setting_md_update',
        output: '设定文档更新被拒：解析标识符时缺少 create_file 操作。',
      };
    }
    settingId = pickConflictFreeSettingSlug(projectDir, slugifySettingDoc(create.title));
  } else {
    return {
      title: 'setting_md_update',
      output:
        '设定文档更新被拒：区间编辑和 update_meta 必须提供 settingId' +
        '（只有 create_file 可以从标题派生）。请传入目标文档 id，如 "magic-system"。',
    };
  }

  const settingsDir = path.join(projectDir, 'settings');
  const filePath = path.join(settingsDir, `${settingId}.md`);
  if (!isSafePath(settingsDir, filePath)) {
    getLogger().warn({ filePath }, '[setting_md] resolved path escaped settings root — refusing');
    return {
      title: 'setting_md_update',
      output: `设定文档更新被拒：目标路径越出了设定文档目录（${filePath}）。`,
    };
  }

  const ratingTrack = resolveProjectEffectiveRatingTrack(projectDir, {
    readContext: ctx.readContext,
  });
  if (
    !ratingTrack.allowAdult &&
    isSettingTargetAdultRestricted(projectDir, filePath, settingId, actions)
  ) {
    return {
      title: 'setting_md_update',
      output: `设定文档更新被拒：目标设定文档 "${settingId}" 属于限制级轨道内容，当前全龄/公开轨道禁止写入或提议修改。`,
      metadata: { ok: false, applied: false, reason: 'dual-track-adult-write-denied', settingId },
    };
  }

  // ── autoApply path: direct persist under the project lock ──
  if (autoApply) {
    return applyNativeFormalSource(
      ctx,
      'setting_md_update',
      [{ domain: 'setting', id: settingId }],
      async (writer) => {
        if (resolveSettingMdTarget(projectDir, params) !== settingId)
          throw new Error('workbench-setting-target-drift');
        const before = readNativeConsumedFile(filePath, projectDir);
        if (
          !ratingTrack.allowAdult &&
          before.bytes &&
          hasRestrictedFrontmatterDocument(before.bytes.toString('utf8'), {
            stripAuthorOnly: false,
            stripAdultOnly: true,
          })
        ) {
          throw new Error('dual-track-adult-write-denied');
        }
        const { prepareNativeDocSummaryContextForProject } = await import(
          '../../runtime/piDurable/dialogueHostRegistry'
        );
        const nativeSummaryContext = await prepareNativeDocSummaryContextForProject({
          context: ctx,
          toolId: 'setting_md_update',
          filePath,
        });
        const result = await applyAndPersistSettingMd(projectDir, settingId, actions, {
          nativeSummaryContext,
          allowAdult: ratingTrack.allowAdult,
          beforeWrite: async () => {
            await writer.assertCurrent();
            const fresh = readNativeConsumedFile(filePath, projectDir);
            if (JSON.stringify(fresh.source) !== JSON.stringify(before.source))
              throw new Error('workbench-setting-before-write-drift');
            writer.markEffectStarted();
          },
          afterWrite: async () => {
            const after = readNativeConsumedFile(filePath, projectDir);
            await writer.recordMutation(
              nativeSettingFileMutation(
                settingId,
                `settings/${settingId}.md`,
                before.source,
                after.source,
              ),
            );
          },
        });
        if (!result.ok) {
          const denied = result.reason.startsWith('dual-track-adult-write-denied');
          return {
            output: `设定文档更新被拒：${result.reason}。`,
            noEffect: true,
            metadata: {
              ok: false,
              ...(denied ? { reason: 'dual-track-adult-write-denied', settingId } : {}),
            },
          };
        }
        return {
          output: `设定文档已保存（${summarizeActions(actions)}）→ ${result.filePath}。${result.indexed ? '检索已更新。' : '检索尚未更新，请使用现有重建入口修复索引。'}`,
          metadata: {
            settingId,
            filePath: result.filePath,
            appliedCount: result.appliedCount,
            indexed: result.indexed,
            summary: `settings/${settingId}.md · ${summarizeActions(actions)}`,
          },
        };
      },
    );
  }

  // ── suggest path (default): project only, never write ──
  const read = readSettingMdFile(filePath);
  if (!read.ok) {
    // CR-08-16-110：suggest 路径无外层 catch（autoApply 有），读失败在此友好拒——绝不抛穿
    // never-throws 契约，也绝不把「读不了」当「不存在」（create_file 语义保护）。
    return {
      title: 'setting_md_update',
      output:
        `设定文档更新被拒：无法读取 ${filePath} 的当前内容（${read.reason}）。` +
        '请检查文件权限、确认它是常规文件后重试。',
    };
  }
  const current = read.content;
  const result = applySettingMdActionsGuarded(current, actions, { settingId });
  if (!result.ok) {
    return {
      title: 'setting_md_update',
      output: `设定文档更新被拒：${describeGuardedSettingMdFailure(result)}。未暂存任何改动——请修正操作（重新读取文档、引用精确原文）后重试。`,
    };
  }
  if (
    !ratingTrack.allowAdult &&
    (hasRestrictedFrontmatterDocument(result.content, SETTING_ADULT_STRIP_OPTS) ||
      hasInlineAdultRestrictedBlock(result.content))
  ) {
    return {
      title: 'setting_md_update',
      output: `设定文档更新被拒：目标设定文档 "${settingId}" 属于限制级轨道内容，当前全龄/公开轨道禁止写入或提议修改。`,
      metadata: { ok: false, applied: false, reason: 'dual-track-adult-write-denied', settingId },
    };
  }
  const created = current === undefined;
  return {
    title: `setting_md_update: ${settingId}`,
    output:
      `设定文档更新已备好（${created ? '新建文档' : '编辑'}：${summarizeActions(actions)}）。` +
      '请在对话内的对照卡审阅——确认后写入 settings/' +
      `${settingId}.md 并同步更新检索。`,
    metadata: {
      type: 'setting_md_patch',
      settingId,
      filePath,
      actions,
      // Display-only projection of the CURRENT file; accept re-applies from
      // disk (see file header) so these are the diff faces, not the payload.
      before: current ?? '',
      after: result.content,
      created,
      ...(read.byteSha256 === undefined ? {} : { baselineByteSha256: read.byteSha256 }),
      summary: `settings/${settingId}.md · ${created ? '新建' : '编辑'} · ${summarizeActions(actions)}`,
    },
  };
};
