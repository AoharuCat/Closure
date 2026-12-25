import type { ModelConfig } from '@closure/shared-contracts';
import {
  classifyImportRejections,
  dialogueModelRefFromConfig,
  generateAttachmentDescription,
  readInboxMaterialText,
  shouldSkipAttachmentDescription,
  storeAttachmentDescription,
} from '../../api/inboxAttachments';
import { useToastStore } from '../toastStore';
import { translate } from '../../i18n/useI18n';
import type { AgentSessionCoordinator, InboxUploadEntry } from './types';

export async function backfillInboxDescription(
  coord: AgentSessionCoordinator,
  args: {
    projectPath: string;
    epoch: number;
    attachmentId: string;
    derivedPath: string;
    capturedMtime?: number;
  },
): Promise<void> {
  const { projectPath, epoch, attachmentId, derivedPath, capturedMtime } = args;
  try {
    const content = await readInboxMaterialText(projectPath, derivedPath);
    if (!content || !coord.isCurrentProjectScope(epoch, projectPath)) return;
    if (shouldSkipAttachmentDescription(content)) return;
    const modelConfig = (coord.get() as unknown as { modelConfig?: ModelConfig }).modelConfig;
    const description = await generateAttachmentDescription({
      modelRef: dialogueModelRefFromConfig(modelConfig),
      content,
    });
    if (description === null) return;
    if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
    if (!coord.get().pendingAttachments.some((a) => a.id === attachmentId)) return;
    const describedAt = Date.now();
    coord.set((s) => ({
      pendingAttachments: s.pendingAttachments.map((a) =>
        a.id === attachmentId && a.type === 'file' ? { ...a, description, describedAt } : a,
      ),
    }));
    void storeAttachmentDescription({
      projectPath,
      filePath: derivedPath,
      description,
      capturedMtime,
    }).catch(() => {});
  } catch {
    /* never-throws */
  }
}

export function matchImportedEntries(
  coord: AgentSessionCoordinator,
  entries: Array<{ uploadId: string; label: string }>,
  imported: string[],
  rejected: string[],
  setUploadEntry: (uploadId: string, patch: Partial<InboxUploadEntry>) => void,
): Array<{ uploadId: string | null; rel: string; label: string }> {
  const rejectTiers = classifyImportRejections(rejected);
  if (rejected.length > 0) {
    const locale =
      (coord.get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
    const segments: string[] = [];
    if (rejectTiers.format.length > 0) {
      segments.push(
        translate(locale, 'agent.uploadRejectedFormat', {
          names: rejectTiers.format.slice(0, 5).join('、'),
        }),
      );
    }
    if (rejectTiers.tooLarge.length > 0) {
      segments.push(
        translate(locale, 'agent.uploadRejectedTooLarge', {
          names: rejectTiers.tooLarge.slice(0, 5).join('、'),
        }),
      );
    }
    if (rejectTiers.batchLimit.length > 0) {
      segments.push(
        translate(locale, 'agent.uploadRejectedBatchLimit', {
          names: rejectTiers.batchLimit.slice(0, 5).join('、'),
        }),
      );
    }
    if (segments.length > 0) {
      useToastStore.getState().showToast(segments.join('；'), 'warning', 5000);
    }
  }
  const used = new Set<string>();
  const resolveQueue: Array<{ uploadId: string | null; rel: string }> = [];
  const unmatched: string[] = [];
  for (const rel of imported) {
    const base = rel.split('/').pop() ?? rel;
    const hit = entries.find((e) => !used.has(e.uploadId) && e.label === base);
    if (hit) {
      used.add(hit.uploadId);
      resolveQueue.push({ uploadId: hit.uploadId, rel });
    } else {
      unmatched.push(rel);
    }
  }
  for (const rel of unmatched) {
    const free = entries.find((e) => !used.has(e.uploadId));
    if (free) used.add(free.uploadId);
    resolveQueue.push({ uploadId: free ? free.uploadId : null, rel });
  }
  const rejectKindByBase = new Map<string, NonNullable<InboxUploadEntry['errorKind']>>();
  for (const n of rejectTiers.format) rejectKindByBase.set(n, 'rejected-format');
  for (const n of rejectTiers.tooLarge) rejectKindByBase.set(n, 'rejected-size');
  for (const n of rejectTiers.batchLimit) rejectKindByBase.set(n, 'rejected-batch');
  for (const e of entries) {
    if (!used.has(e.uploadId)) {
      setUploadEntry(e.uploadId, { state: 'error', errorKind: rejectKindByBase.get(e.label) });
    }
  }
  return resolveQueue.map(({ uploadId, rel }) => ({
    uploadId,
    rel,
    label: entries.find((e) => e.uploadId === uploadId)?.label ?? rel.split('/').pop() ?? rel,
  }));
}
