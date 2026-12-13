import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { resolveClosureConfigDir } from '../../bootstrap/closureUserDirs';
import { getLogger } from '../../logger';
import type { ToolHandler } from './types';
import { effectApplied } from './effectEvidence';
import { withProjectLock } from '../../fs/projectWriteLock';
import { readNativeConsumedFile } from '../../runtime/nativeConsumedFiles';
import { nativeAuthorProfileSourceMutation } from '../../runtime/nativeChapterSourceReceipt';

let authorProfilePathOverride: string | null = null;

/** Test override for the author-profile file path（mirror _setCraftKbUserDirForTest）。 */
export function _setAuthorProfilePathForTest(filePath: string | null): void {
  authorProfilePathOverride = filePath;
}

/** 作者档案文件：`<configDir>/author_profile.md`（Win/Mac `~/.closure/author_profile.md`，Linux `$XDG_CONFIG_HOME/closure/author_profile.md`）。 */
export function getAuthorProfilePath(): string {
  return authorProfilePathOverride ?? path.join(resolveClosureConfigDir(), 'author_profile.md');
}

/**
 * Entry 文本：`## YYYY-MM-DD HH:mm\n<note>\n`（本地时间，分钟粒度——同分钟多条是合法的）。
 */
export function formatAuthorProfileEntry(note: string, at: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return `## ${stamp}\n${note}\n`;
}

/**
 * 读档案当前内容（result-object，mirror readSettingMdFile CR-08-16-110）：`ok:true` 且
 * `content` 缺省 = 文件不存在（合法空起步）；`ok:false` = 文件存在但读不了（EACCES/EISDIR）
 * ——调用方不可把读不了当不存在。
 */
type ReadAuthorProfileResult = { ok: true; content?: string } | { ok: false; reason: string };
function readAuthorProfileFile(filePath: string): ReadAuthorProfileResult {
  try {
    if (!existsSync(filePath)) return { ok: true };
    return { ok: true, content: readFileSync(filePath, 'utf-8') };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, filePath }, '[author_profile] profile read failed');
    return { ok: false, reason };
  }
}

/**
 * 现档案尾部末 1 条 entry（最后一个 `## ` 段；无任何 entry 形态内容则空串）——suggest 档
 * envelope 的 before 面与 after 预览的上下文。
 */
export function extractLastEntry(content: string): string {
  if (!content) return '';
  const idx = content.lastIndexOf('\n## ');
  if (idx >= 0) return content.slice(idx + 1).trim();
  // 无换行引导的 `## `：唯一 entry 恰在文件头。
  return content.trim().startsWith('## ') ? content.trim() : '';
}

/** Entry 间分隔（保证 entry 间至少一个空行，至多两个——纯排版，无语义）。 */
function entrySeparator(previous: string): string {
  if (previous.length === 0) return '';
  return previous.endsWith('\n') ? '\n' : '\n\n';
}

/**
 * CR-012（8.6 BMad CR）：note 行首 `#`（含缩进后 `#`，markdown 标题形态）转义——note 里混入
 * `## ` 行会伪造 entry 分段头，extractLastEntry（lastIndexOf('\n## ')）会误截到 note 内部而非
 * 真实末条 entry，破坏「一条 note = 一个 `## ` 段」不变式。逐行把行首 `#` 串转义为 `\#`（渲染时
 * 还原为字面 #，观察内容不丢）；幂等（转义后行首是 `\`，再跑不重复转义）。
 */
export function sanitizeProfileNoteLines(note: string): string {
  return note
    .split('\n')
    .map((line) =>
      line.replace(
        /^(\s*)(#+)/,
        (_m, ws: string, hashes: string) =>
          ws +
          hashes
            .split('')
            .map((h) => `\\${h}`)
            .join(''),
      ),
    )
    .join('\n');
}

/** 追加后尾部预览（suggest 档 after 面）：before entry + 新 entry（display-only，非载荷）。 */
function previewTail(lastEntry: string, newEntry: string): string {
  const trimmedNew = newEntry.trim();
  return lastEntry ? `${lastEntry}\n\n${trimmedNew}` : trimmedNew;
}

/**
 * Persist core（native auto leaf 与 author Apply 共用）：mkdir → 读当前 → 追加 dated entry（缺文件 = 合法空起步
 * 首条创建）。appendFileSync 真·追加——绝不重写既有内容（防覆盖作者手改）。永不 throw
 * （失败返 `{ok:false, reason}`）。
 */
export function appendAuthorProfileNote(
  note: string,
  at: Date = new Date(),
  beforeWrite?: () => void,
): { ok: true; filePath: string } | { ok: false; reason: string; effectUncertain?: true } {
  const trimmed = sanitizeProfileNoteLines(note.trim());
  if (!trimmed || trimmed.length > 4000)
    return { ok: false, reason: 'note 必须是 1–4000 字符的观察笔记' };

  const filePath = getAuthorProfilePath();
  let attempted = false;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const entry = formatAuthorProfileEntry(trimmed, at);
    if (!existsSync(filePath)) {
      beforeWrite?.();
      attempted = true;
      atomicWriteFileSync(filePath, entry, 'utf-8');
      return { ok: true, filePath };
    }
    const read = readAuthorProfileFile(filePath);
    if (!read.ok) {
      return {
        ok: false,
        reason: `无法读取当前档案（${read.reason}）——请检查文件权限，或确认它是常规文件`,
      };
    }
    beforeWrite?.();
    attempted = true;
    appendFileSync(filePath, `${entrySeparator(read.content ?? '')}${entry}`, 'utf-8');
    return { ok: true, filePath };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: reason, filePath }, '[author_profile] append failed');
    return { ok: false, reason, ...(attempted ? { effectUncertain: true as const } : {}) };
  }
}

/**
 * author_profile_update：把一条作者观察追加进作者档案（dated entry，append-only）。
 * suggest 档输出说人话：默认会先呈现给作者，由作者决定是否采纳。
 */
export const authorProfileUpdateHandler: ToolHandler = async ({
  params,
  projectDir,
  sessionId,
  nativeTurnReference,
  abort,
}) => {
  const p = (params ?? {}) as { note?: unknown; autoApply?: unknown };
  const autoApply = p.autoApply === true;
  const note = typeof p.note === 'string' ? p.note.trim() : '';

  if (!note || sanitizeProfileNoteLines(note).length > 4000) {
    return {
      title: 'author_profile_update',
      output:
        '作者档案更新已跳过：note 缺失或为空。请提供 note（要记录的作者观察——保持一句话即可）。',
    };
  }

  // The HOME exclusion encloses queued admission, append and durable settlement.
  if (autoApply) {
    let effectAttempted = false;
    try {
      const {
        captureAuthorProfileTarget,
        qualifyAuthorProfileTarget,
        withAuthorProfileScope,
        AuthorProfileScopeRefusal,
      } = await import('../../runtime/researchAuthor/authorProfileScope');
      const { nativeDialoguePorts } = await import('../../runtime/piDurable/dialogueHostRegistry');
      const { currentNativeToolOccurrence } = await import(
        '../../runtime/piDurable/nativeOperationTool'
      );
      const { withWorkbenchWriteGuard } = await import(
        '../../runtime/piDurable/workbenchWriteGuard'
      );
      const target = captureAuthorProfileTarget();
      const profileLockPath = foldPathForDenyOrKey(path.resolve(target.profilePath));
      const qualifyProfileGrant = async () => {
        abort.throwIfAborted();
        qualifyAuthorProfileTarget(target);
        if (
          !nativeTurnReference?.toolOccurrence ||
          !nativeDialoguePorts.assertNativeWorkbenchEffect
        )
          throw new AuthorProfileScopeRefusal('author-profile-current-grant-required');
        await nativeDialoguePorts.assertNativeWorkbenchEffect({
          projectPath: projectDir,
          sessionId,
          originalRequestId: nativeTurnReference.originalRequestId,
          effect: {
            taskId: nativeTurnReference.originalRequestId,
            toolId: 'author_profile_update',
            targets: [{ domain: 'profile', id: 'author' }],
          },
        });
      };
      return await withProjectLock(projectDir, () =>
        withWorkbenchWriteGuard(profileLockPath, qualifyProfileGrant, () =>
          withAuthorProfileScope(
            target,
            async () => {
              if (
                !nativeTurnReference?.toolOccurrence ||
                !nativeTurnReference.originalRequestId ||
                nativeTurnReference.sessionId !== sessionId
              )
                throw new AuthorProfileScopeRefusal('author-profile-original-live-source-required');
              if (!nativeDialoguePorts.qualifyNativeAuthorProfileTool)
                throw new AuthorProfileScopeRefusal(
                  'author-profile-native-qualification-unavailable',
                );
              return nativeDialoguePorts.qualifyNativeAuthorProfileTool({
                projectPath: projectDir,
                sessionId,
                originalRequestId: nativeTurnReference.originalRequestId,
                toolOccurrence: nativeTurnReference.toolOccurrence,
                params,
              });
            },
            async () => {
              if (!nativeDialoguePorts.runNativeOperationTool)
                throw new AuthorProfileScopeRefusal(
                  'author-profile-native-effect-adapter-unavailable',
                );
              return nativeDialoguePorts.runNativeOperationTool(
                {
                  role: 'author-profile-auto',
                  operation: {
                    projectPath: projectDir,
                    sessionId,
                    originalRequestId: nativeTurnReference!.originalRequestId,
                  },
                  toolOccurrence: nativeTurnReference!.toolOccurrence!,
                  params,
                },
                async (context) => {
                  const refused = (error: string, uncertain: boolean) => ({
                    title: 'author_profile_update',
                    output: uncertain
                      ? '本次笔记的写入结果尚未确认，请检查档案状态，不要重复追加。'
                      : `作者档案未写入：${error}。请确认当前来源后再操作。`,
                    metadata: {
                      ok: false,
                      error,
                      profileEffect: uncertain ? 'unknown' : 'not-started',
                      nativeLeafDisposition: { status: uncertain ? 'unknown' : 'failed-no-effect' },
                    },
                  });
                  try {
                    const operand = context.authorProfileAuto;
                    if (!operand) throw new Error('native-profile-auto-operand-unavailable');
                    await context.assertCurrent();
                    abort.throwIfAborted();
                    qualifyAuthorProfileTarget(operand.target);
                    const revisions =
                      await nativeDialoguePorts.readNativeOperationSourceRevisions?.({
                        operation: context.operation,
                      });
                    const basis = revisions?.native_chapter_source_basis
                      ? (JSON.parse(revisions.native_chapter_source_basis) as {
                          document?: unknown;
                          profile?: { target?: unknown };
                        })
                      : undefined;
                    if (
                      revisions?.['closure.operation-source-validation'] !== 'required' ||
                      !basis?.document ||
                      !basis.profile ||
                      JSON.stringify(basis.profile.target) !== JSON.stringify(operand.target)
                    )
                      throw new Error('native-profile-complete-original-source-required');
                    await context.assertCurrent();
                    const before = readNativeConsumedFile(operand.target.profilePath);
                    const occurrence = currentNativeToolOccurrence();
                    if (!occurrence || occurrence.occurrenceKey !== context.occurrenceKey)
                      throw new Error('native-profile-auto-occurrence-unavailable');
                    const applied = appendAuthorProfileNote(
                      operand.note,
                      new Date(operand.atMs),
                      () => {
                        abort.throwIfAborted();
                        qualifyAuthorProfileTarget(operand.target);
                        if (
                          JSON.stringify(
                            readNativeConsumedFile(operand.target.profilePath).source,
                          ) !== JSON.stringify(before.source)
                        )
                          throw new Error('native-profile-before-append-drift');
                        occurrence.markEffectStarted();
                        effectAttempted = true;
                      },
                    );
                    if (!applied.ok)
                      return refused(applied.reason, applied.effectUncertain === true);
                    const after = readNativeConsumedFile(applied.filePath);
                    const previous = before.bytes?.toString('utf8') ?? '';
                    const expected = Buffer.concat([
                      before.bytes ?? Buffer.alloc(0),
                      Buffer.from(
                        `${entrySeparator(previous)}${formatAuthorProfileEntry(operand.note, new Date(operand.atMs))}`,
                        'utf8',
                      ),
                    ]);
                    if (after.bytes === null || !after.bytes.equals(expected))
                      throw new Error('native-profile-append-prefix-or-entry-mismatch');
                    const profileReceipt = {
                      writer: 'appendAuthorProfileNote',
                      filePath: applied.filePath,
                      target: operand.target,
                      acceptedAtMs: operand.atMs,
                      noteHash: createHash('sha256').update(operand.note).digest('hex'),
                      beforeFileHash: before.source.sha256,
                      postFileHash: after.source.sha256,
                      sourceMutation: nativeAuthorProfileSourceMutation(
                        operand.target,
                        before.source,
                        after.source,
                      ),
                    };
                    return {
                      title: 'author_profile_update',
                      output:
                        '已记入作者档案（一条带日期的观察笔记，档案随互动持续积累）。作者档案位于用户目录，项目 Git 检查点不包含此文件。',
                      metadata: {
                        ok: true,
                        applied: true,
                        filePath: applied.filePath,
                        summary: 'author_profile · 1 条观察已记录（自动应用）',
                        profileReceipt,
                        nativeLeafDisposition: { status: 'confirmed' },
                      },
                      ...effectApplied('author_profile_update:autoApply'),
                    };
                  } catch (error) {
                    return refused(
                      error instanceof Error ? error.message : String(error),
                      effectAttempted,
                    );
                  }
                },
              );
            },
          ),
        ),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        title: 'author_profile_update',
        output: '本次作者档案结果尚未确认，请保留笔记并确认档案状态。',
        metadata: {
          ok: false,
          error: reason,
          profileEffect:
            effectAttempted || /unresolved|unknown/.test(reason) ? 'unknown' : 'not-started',
        },
      };
    }
  }

  // ── suggest 路径（默认）：只读 + 预览，返专用 envelope（author_profile_patch，非 field_patch）──
  const filePath = getAuthorProfilePath();
  const read = readAuthorProfileFile(filePath);
  if (!read.ok) {
    // CR-08-16-110 mirror：绝不把「读不了」当「不存在」，也不抛穿 never-throws。
    return {
      title: 'author_profile_update',
      output: `作者档案更新被拒：无法读取当前档案（${read.reason}）。请检查文件权限后重试。`,
    };
  }
  // CR-012：envelope note 载荷与 after 预览同样走 sanitize（与 autoApply/accept 落盘路径同一形态——
  // accept 重放 note 时 appendAuthorProfileNote 会再 sanitize 一道，幂等不变形）。
  const sanitizedNote = sanitizeProfileNoteLines(note);
  const before = extractLastEntry(read.content ?? '');
  const after = previewTail(before, formatAuthorProfileEntry(sanitizedNote));

  return {
    title: 'author_profile_update',
    output:
      '作者档案笔记已备好——将追加一条带日期的观察记录，默认会先呈现给作者，由作者决定是否采纳。',
    metadata: {
      type: 'author_profile_patch',
      note: sanitizedNote,
      before,
      after,
      filePath,
    },
  };
};
