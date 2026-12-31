import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  _setAuthorProfilePathForTest,
  getAuthorProfilePath,
  sanitizeProfileNoteLines,
} from '@closure/shell-core/core/authorProfilePure';
export { _setAuthorProfilePathForTest, getAuthorProfilePath, sanitizeProfileNoteLines };
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { getLogger } from '@closure/shell-core/logger';
import type { ToolHandler } from './types';
import { effectApplied } from './effectEvidence';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeAuthorProfileSourceMutation } from '../../runtime/nativeChapterSourceReceipt';

import {
  appendAuthorProfileNote,
  entrySeparator,
  extractLastEntry,
  formatAuthorProfileEntry,
  readAuthorProfileFile,
} from '@closure/storage-engine/fs/authorProfileStore';
export { appendAuthorProfileNote, extractLastEntry, formatAuthorProfileEntry };

/** 追加后尾部预览（suggest 档 after 面）：before entry + 新 entry（display-only，非载荷）。 */
function previewTail(lastEntry: string, newEntry: string): string {
  const trimmedNew = newEntry.trim();
  return lastEntry ? `${lastEntry}\n\n${trimmedNew}` : trimmedNew;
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
      } = await import('@closure/pi-runtime-host/runtime/researchAuthor/authorProfileScope');
      const { nativeDialoguePorts } = await import('../../runtime/piDurable/dialogueHostRegistry');
      const { currentNativeToolOccurrence } = await import(
        '../../runtime/piDurable/nativeOperationTool'
      );
      const { withWorkbenchWriteGuard } = await import(
        '@closure/shell-core/core/workbenchWriteGuard'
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
