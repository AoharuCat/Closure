import { researchArchiveRead } from './researchArchiveRead';
import path from 'node:path';
import { NarrativeReadScope } from '../../db/narrativeReadQualification';
import {
  assertMentionSnapshotCurrent,
  qualifyMentionEpisode,
  MentionValidationRequest,
  MentionScanWorkLimitError,
  type MentionSourceQualification,
} from '../../db/mentionSourceQualification';
import { readMentionBasisJson } from '@closure/storage-engine/db/mentionLedgerRepository';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { getDb } from '@closure/storage-engine/db';
import { queryMentionLedger } from '@closure/storage-engine/db/mentionLedgerRepository';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { ToolHandler } from './types';

/** Preserve the tool's original detail text, then label its qualification. */
export function appendMentionQualificationOutput(
  original: string,
  qualifications: readonly MentionSourceQualification[],
  view: unknown,
): string {
  const labels = qualifications.map(
    (value) =>
      `${value.episodeId}: ${value.byteAssembly === 'current' ? '当前字节扫描（历史未核实）' : value.byteAssembly === 'stale' ? '来源已变化，账目过时' : '缺少原始生产证明，未核实'}`,
  );
  const notes: string[] = [];
  if (labels.length) notes.push(`_出场账资格：${labels.join('；')}。_`);
  if (view === 'signals')
    notes.push(
      '申报、计划与世界通道尚缺原始完成证明；信号仅供作者全览参考。空信号不表示申报与正文一致。',
    );
  return notes.length ? `${original}\n\n${notes.join('\n')}` : original;
}

/** Add source status around the existing authorReferenceRead gate. Current byte
 * assembly never converts this reference view into historical or event-time fact. */
export function mentionReferenceRead(read: ToolHandler): ToolHandler {
  return async (ctx) => {
    ctx.abort.throwIfAborted();
    const projectId = getProject(path.resolve(ctx.projectDir))?.projectId;
    if (!projectId) return read(ctx);
    let scope: NarrativeReadScope;
    try {
      scope = await NarrativeReadScope.open(projectId, ctx);
      if ((!scope.planning && !scope.boundedAuthor) || ctx.params.view === 'gap_stats')
        return read(ctx);
    } catch {
      ctx.abort.throwIfAborted();
      return read(ctx); // The original author gate owns its typed refusal.
    }
    const result = await read(ctx);
    ctx.abort.throwIfAborted();
    if (result.metadata?.ok !== true) return result;
    const rows = (Array.isArray(result.metadata.rows) ? result.metadata.rows : []) as {
      episodeId?: unknown;
    }[];
    const episodes = (Array.isArray(result.metadata.episodes) ? result.metadata.episodes : []) as {
      episodeId?: unknown;
    }[];
    const allowedBoundedEpisodes = scope.boundedAuthor
      ? new Set(
          scope.context.presentationOrder.orderedEpisodeIds.slice(
            0,
            scope.context.h.kind === 'chapter-bounded' ? scope.context.h.targetOrdinal + 1 : 0,
          ),
        )
      : undefined;
    const ids = [
      ...new Set(
        [...rows, ...episodes]
          .map((row) => row.episodeId)
          .filter(
            (id): id is string =>
              typeof id === 'string' && (!allowedBoundedEpisodes || allowedBoundedEpisodes.has(id)),
          ),
      ),
    ];
    // An explicit zero scan still has an episode witness; an absent row is not evidence of success.
    if (
      ctx.params.view !== 'signals' &&
      typeof ctx.params.episode_id === 'string' &&
      (!allowedBoundedEpisodes || allowedBoundedEpisodes.has(ctx.params.episode_id)) &&
      !ids.includes(ctx.params.episode_id)
    )
      ids.push(ctx.params.episode_id);
    try {
      // The inner gate's actual document witness also governs legacy/stale/empty
      // responses. Carry it through the outer async work, rather than only the host scope.
      if (!(await scope.qualifyRefs([result.metadata.sourceRef])))
        throw new Error('mention-reference-source-unavailable');
      if (ids.length > 256) throw new MentionScanWorkLimitError('episodes');
      const request = new MentionValidationRequest();
      const qualifications: MentionSourceQualification[] = [];
      const snapshots = new Map<string, string | null>();
      for (const episodeId of ids) {
        ctx.abort.throwIfAborted();
        snapshots.set(episodeId, readMentionBasisJson(projectId, episodeId));
        qualifications.push(
          await qualifyMentionEpisode(projectId, ctx.projectDir, episodeId, ctx.abort, request),
        );
      }
      await scope.revalidate();
      ctx.abort.throwIfAborted();
      for (const qualification of qualifications.filter(
        (value) => value.byteAssembly === 'current',
      )) {
        const raw = snapshots.get(qualification.episodeId);
        if (!raw) throw new Error('mention-read-generation-changed');
        assertMentionSnapshotCurrent(
          projectId,
          ctx.projectDir,
          qualification.episodeId,
          raw,
          ctx.abort,
          qualification.nativeReceipt,
          request,
        );
        // Validate the actual earlier response payload, not only a newly read product.
        if (result.metadata?.view === 'ledger') {
          const currentRows = queryMentionLedger(projectId, {
            episodeId: qualification.episodeId,
            ...(typeof ctx.params.entry_id === 'string' ? { entryId: ctx.params.entry_id } : {}),
            ...(ctx.params.presence === 'present' || ctx.params.presence === 'mentioned'
              ? { presence: ctx.params.presence }
              : {}),
          });
          const returnedRows = rows.filter((row) => row.episodeId === qualification.episodeId);
          const sorted = (values: readonly unknown[]) =>
            [...values].sort((a, b) =>
              nativeSourceHash(a) < nativeSourceHash(b)
                ? -1
                : nativeSourceHash(a) > nativeSourceHash(b)
                  ? 1
                  : 0,
            );
          if (nativeSourceHash(sorted(currentRows)) !== nativeSourceHash(sorted(returnedRows)))
            throw new Error('mention-response-generation-changed');
        } else if (result.metadata?.view === 'signals') {
          const current = getDb()
            .prepare(
              'SELECT signals FROM closure_mention_signals WHERE project_id = ? AND episode_id = ?',
            )
            .get(projectId, qualification.episodeId) as { signals: string } | undefined;
          const returned = episodes.find((row) => row.episodeId === qualification.episodeId) as
            | { signals?: unknown }
            | undefined;
          if (
            !current ||
            nativeSourceHash(JSON.parse(current.signals)) !==
              nativeSourceHash(returned?.signals ?? null)
          )
            throw new Error('mention-response-generation-changed');
        }
      }
      const output = appendMentionQualificationOutput(
        result.output,
        qualifications,
        result.metadata?.view,
      );
      // The actual returned products were compared above. Recheck their original
      // receipts/products/files after that work; the request memo avoids rescanning.
      for (const qualification of qualifications.filter(
        (value) => value.byteAssembly === 'current',
      )) {
        assertMentionSnapshotCurrent(
          projectId,
          ctx.projectDir,
          qualification.episodeId,
          snapshots.get(qualification.episodeId)!,
          ctx.abort,
          qualification.nativeReceipt,
          request,
        );
      }
      scope.assertSourcesCurrent();
      const previousDelivery = ctx.assertSourceOccurrenceDelivery;
      ctx.assertSourceOccurrenceDelivery = () => {
        previousDelivery?.();
        scope.assertSourcesCurrent();
      };
      const response = {
        ...result,
        output,
        metadata: {
          ...result.metadata,
          mentionSourceQualifications: qualifications,
          historicalQualification: 'unverified',
          semanticVerification: 'unverified',
          nativeCompletion:
            qualifications.length > 0 &&
            qualifications.every((value) => value.nativeCompletion === 'confirmed')
              ? 'confirmed'
              : 'unverified',
        },
      };
      if (
        result.metadata?.view !== 'ledger' ||
        qualifications.some((value) => value.byteAssembly !== 'current')
      )
        return response;
      // The selector includes newly inserted matching rows, beyond the episodes
      // already returned; a missing episode scan remains an honest refusal.
      const selector: Parameters<typeof queryMentionLedger>[1] = {
        ...(typeof ctx.params.episode_id === 'string' ? { episodeId: ctx.params.episode_id } : {}),
        ...(typeof ctx.params.entry_id === 'string' ? { entryId: ctx.params.entry_id } : {}),
        ...(ctx.params.presence === 'present' || ctx.params.presence === 'mentioned'
          ? { presence: ctx.params.presence }
          : {}),
      };
      const selection = queryMentionLedger(projectId, selector);
      if (!qualifications.length) return response;
      return researchArchiveRead(
        ctx,
        'query_mentions',
        response,
        'native-mention-ledger-selection:v1',
        // The live scope still pins the actual current full document through
        // delivery. Reuse compares the receipt-bound scan inputs/selection rather
        // than presenting that document revision as a scan dependency.
        {
          context: scope.archiveReadBasis().context,
          selection,
          snapshots: [...snapshots],
          qualifications,
        },
        () => {
          scope.assertArchiveSourcesCurrent();
          if (
            nativeSourceHash(queryMentionLedger(projectId, selector)) !==
            nativeSourceHash(selection)
          )
            throw new Error('archive-mention-selection-changed');
          for (const qualification of qualifications)
            assertMentionSnapshotCurrent(
              projectId,
              ctx.projectDir,
              qualification.episodeId,
              snapshots.get(qualification.episodeId)!,
              ctx.abort,
              qualification.nativeReceipt,
              request,
            );
        },
      );
    } catch (error) {
      ctx.abort.throwIfAborted();
      return {
        title: 'query_mentions',
        output: '出场账在读取期间发生变化，暂不能提供本次记录。',
        metadata: {
          ok: false,
          reason: 'mention-read-source-changed',
          historicalQualification: 'unverified',
          gap: error instanceof Error ? error.message : 'mention-source-check-failed',
        },
      };
    }
  };
}
