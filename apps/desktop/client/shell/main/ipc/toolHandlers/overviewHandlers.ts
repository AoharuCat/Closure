import { requireProjectDocumentLenient } from '@closure/shared-contracts';
import { OVERVIEW_META_KEYS } from '@closure/pi-runtime-host/runtime/researchAuthor/authorApplicationState';
import {
  nativeFormalProjectMutation,
  readNativeChapterProjectDocumentWithSha,
} from '../../runtime/nativeChapterSourceReceipt';
import { checkCreativeFieldWriteAllowedForTrack } from './creativeFieldDualTrackGuard';
import { applyNativeFormalSource } from './nativeFormalSourceApply';
import type { ToolHandler } from './types';

/** The existing six overview keys and saveProject machinery; no bootstrap or identity edits. */
export const overviewUpdateHandler: ToolHandler = async (ctx) => {
  const data = Object.fromEntries(
    OVERVIEW_META_KEYS.flatMap((key) =>
      typeof ctx.params[key] === 'string' && ctx.params[key].trim() ? [[key, ctx.params[key]]] : [],
    ),
  );
  if (!Object.keys(data).length)
    return {
      title: 'overview_update',
      output: '未提供任何总览字段，没有可更新的内容。',
      metadata: {
        ok: false,
        applied: false,
        reason: 'no_change',
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
    };
  const trackGuard = checkCreativeFieldWriteAllowedForTrack({
    projectDir: ctx.projectDir,
    doc: null,
    payload: data,
    readContext: ctx.readContext,
    checkPayloadReferencedIds: false,
    fieldLabel: 'overview_update',
  });
  if (!trackGuard.allowed) {
    return {
      title: 'overview_update',
      output: trackGuard.message!,
      isError: true,
      metadata: {
        ok: false,
        applied: false,
        reason: trackGuard.reason,
        nativeLeafDisposition: { status: 'failed-no-effect' },
      },
    };
  }
  return applyNativeFormalSource(
    ctx,
    'overview_update',
    [{ domain: 'field', id: 'overview' }],
    async (writer) => {
      const next = requireProjectDocumentLenient(
        structuredClone(writer.before.doc),
        'overviewUpdateHandler',
      );
      if (
        Object.entries(data).every(
          ([key, value]) => (next.meta as unknown as Record<string, unknown>)[key] === value,
        )
      )
        return { output: '总览内容已是最新，无需写入。', noEffect: true };
      Object.assign(next.meta, data);
      next.meta.version += 1;
      next.meta.updated_at = new Date().toISOString();
      const sync = await import('../../sync');
      await writer.assertCurrent();
      const prepareProjectSave =
        'prepareProjectSave' in sync && typeof sync.prepareProjectSave === 'function'
          ? sync.prepareProjectSave
          : undefined;
      if (prepareProjectSave) {
        const prepared = prepareProjectSave(ctx.projectDir, next);
        writer.markEffectStarted();
        prepared.commit();
      } else {
        writer.markEffectStarted();
        sync.saveProject(ctx.projectDir, next);
      }
      const after = readNativeChapterProjectDocumentWithSha(ctx.projectDir);
      await writer.recordMutation(
        nativeFormalProjectMutation('project-meta', { before: writer.before, after }),
      );
      return {
        output: `总览已保存（${Object.keys(data).join('、')}）。`,
        metadata: { changedKeys: Object.keys(data) },
      };
    },
  );
};
