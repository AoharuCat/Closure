import type { ImageAttachment, ResolveInboxAttachmentResult } from '@closure/shared-contracts';
import type { FileAttachment } from '../../types/attachment';
import {
  hasImportFileBuffersBridge,
  importFileBuffersToInbox,
  importFilesToInbox,
  MAX_INBOX_UPLOAD_FILE_BYTES,
  NON_UTF8_ATTACHMENT_ADVISORY,
  pathForUploadFile,
  resolveInboxAttachment,
} from '../../api/inboxAttachments';
import type { ImportFileBufferEntry } from '../../preload';
import {
  compressChatImage,
  imageFileStem,
  saveChatImage,
  sha256Hex,
  type ChatImageCompressResult,
} from '../../api/chatImages';
import { randomUUID } from '../../util/id';
import { syncSessionDraftAttachments } from '../agentBackgroundUnread';
import { backfillInboxDescription, matchImportedEntries } from './inboxUploadHelpers';
import type { AgentSessionCoordinator, AgentSessionSlice, InboxUploadEntry } from './types';

export function createInboxAndAttachmentActions(
  coord: AgentSessionCoordinator,
): Pick<
  AgentSessionSlice,
  | 'pendingAttachments'
  | 'addAttachment'
  | 'removeAttachment'
  | 'clearAttachments'
  | 'attachmentUploadStates'
  | 'uploadInboxFiles'
  | 'uploadInboxGrantedFiles'
  | 'uploadChatImages'
  | 'attachInboxMaterial'
  | 'removeAttachmentUpload'
> {
  const { set, get } = coord;
  let inboxDescriptionQueue: Promise<void> = Promise.resolve();

  const setUploadEntry = (uploadId: string, patch: Partial<InboxUploadEntry>) =>
    set((s) => {
      const prev = s.attachmentUploadStates[uploadId];
      if (!prev) return s;
      return {
        attachmentUploadStates: { ...s.attachmentUploadStates, [uploadId]: { ...prev, ...patch } },
      };
    });

  const deleteUploadEntry = (uploadId: string) =>
    set((s) => {
      if (!(uploadId in s.attachmentUploadStates)) return s;
      const next = { ...s.attachmentUploadStates };
      delete next[uploadId];
      return { attachmentUploadStates: next };
    });

  const resolveAndAttachInboxFile = async (args: {
    projectPath: string;
    epoch: number;
    uploadId: string | null;
    relPath: string;
    label: string;
  }): Promise<void> => {
    const { projectPath, epoch, uploadId, relPath, label } = args;
    if (uploadId) setUploadEntry(uploadId, { state: 'parsing' });
    let result: ResolveInboxAttachmentResult;
    try {
      result = await resolveInboxAttachment({ projectPath, filePath: relPath });
    } catch {
      if (uploadId && coord.isCurrentProjectScope(epoch, projectPath)) {
        setUploadEntry(uploadId, { state: 'error' });
      }
      return;
    }
    if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
    if (!result.ok) {
      if (uploadId) {
        setUploadEntry(uploadId, {
          state: 'error',
          errorKind: result.kind === 'scanned' ? 'scanned' : undefined,
        });
      }
      return;
    }
    if (uploadId && !(uploadId in get().attachmentUploadStates)) return;
    const attachment: FileAttachment = {
      type: 'file',
      id: result.derivedPath,
      label,
      preview:
        result.preview ||
        (result.notes && result.notes.length > 0 ? NON_UTF8_ATTACHMENT_ADVISORY : undefined),
      description: result.description,
      describedAt: result.describedAt,
      fileMtime: result.mtime,
    };
    get().addAttachment(attachment);
    if (uploadId) {
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        delete next[uploadId];
        next[result.derivedPath] = {
          state: 'ready',
          label,
          ...(result.notes && result.notes.length > 0 ? { note: result.notes[0] } : {}),
        };
        return { attachmentUploadStates: next };
      });
    }
    if (!result.description) {
      inboxDescriptionQueue = inboxDescriptionQueue
        .then(() =>
          backfillInboxDescription(coord, {
            projectPath,
            epoch,
            attachmentId: result.derivedPath,
            derivedPath: result.derivedPath,
            capturedMtime: result.mtime,
          }),
        )
        .catch(() => {});
    }
  };

  const finalizeInboxUploadBatch = async (args: {
    projectPath: string;
    epoch: number;
    entries: Array<{ uploadId: string; label: string }>;
    imported: string[];
    rejected: string[];
  }): Promise<void> => {
    const { projectPath, epoch, entries, imported, rejected } = args;
    if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
    const queue = matchImportedEntries(coord, entries, imported, rejected, setUploadEntry);
    for (const { uploadId, rel, label } of queue) {
      await resolveAndAttachInboxFile({ projectPath, epoch, uploadId, relPath: rel, label });
    }
  };

  return {
    pendingAttachments: [],
    addAttachment: (attachment) =>
      set((s) => {
        if (attachment.type === 'session' && (!attachment.id || attachment.id === s.agentSessionId))
          return s;
        if (s.pendingAttachments.some((a) => a.id === attachment.id && a.type === attachment.type))
          return s;
        const nextAttachments = [...s.pendingAttachments, attachment];
        return {
          pendingAttachments: nextAttachments,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            nextAttachments,
          ),
        };
      }),
    removeAttachment: (id) =>
      set((s) => {
        const nextStates = { ...s.attachmentUploadStates };
        delete nextStates[id];
        const nextAttachments = s.pendingAttachments.filter((a) => a.id !== id);
        return {
          pendingAttachments: nextAttachments,
          attachmentUploadStates: nextStates,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            nextAttachments,
          ),
        };
      }),
    clearAttachments: () =>
      set((s) => {
        const next: Record<string, InboxUploadEntry> = {};
        for (const [key, entry] of Object.entries(s.attachmentUploadStates)) {
          if (entry.state !== 'ready') next[key] = entry;
        }
        return {
          pendingAttachments: [],
          attachmentUploadStates: next,
          inputDraftsBySessionKey: syncSessionDraftAttachments(
            s.inputDraftsBySessionKey,
            s.currentProject?.path,
            s.agentSessionId,
            [],
          ),
        };
      }),
    attachmentUploadStates: {},
    async uploadInboxFiles(files) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || files.length === 0) return;
      const epoch = coord.projectEpoch;
      const entries = files.map((file) => ({
        uploadId: `upload-${randomUUID()}`,
        label: file.name,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries) next[e.uploadId] = { state: 'uploading', label: e.label };
        return { attachmentUploadStates: next };
      });
      let imported: string[] = [];
      let rejected: string[] = [];
      if (hasImportFileBuffersBridge()) {
        const payloads: ImportFileBufferEntry[] = [];
        for (let i = 0; i < files.length; i++) {
          const file = files[i]!;
          if (file.size > MAX_INBOX_UPLOAD_FILE_BYTES) {
            payloads.push({ name: file.name, bytes: new Uint8Array(0), declaredSize: file.size });
            continue;
          }
          try {
            const ab =
              typeof file.arrayBuffer === 'function'
                ? await file.arrayBuffer()
                : await new Response(file).arrayBuffer();
            payloads.push({
              name: file.name,
              bytes: new Uint8Array(ab),
              declaredSize: file.size,
            });
          } catch {
            setUploadEntry(entries[i]!.uploadId, { state: 'error' });
          }
        }
        if (payloads.length > 0) {
          try {
            ({ imported, rejected } = await importFileBuffersToInbox(projectPath, payloads));
          } catch {
            /* leftover handling marks failed entries as error */
          }
        }
      } else {
        const sourcePaths: string[] = [];
        files.forEach((file, i) => {
          const p = pathForUploadFile(file);
          if (p) sourcePaths.push(p);
          else setUploadEntry(entries[i]!.uploadId, { state: 'error' });
        });
        if (sourcePaths.length > 0) {
          try {
            ({ imported, rejected } = await importFilesToInbox(projectPath, sourcePaths));
          } catch {
            /* leftover handling marks failed entries as error */
          }
        }
      }
      await finalizeInboxUploadBatch({ projectPath, epoch, entries, imported, rejected });
    },
    async uploadInboxGrantedFiles(pickedFiles) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || pickedFiles.length === 0) return;
      const epoch = coord.projectEpoch;
      const entries = pickedFiles.map((item) => ({
        uploadId: `upload-${randomUUID()}`,
        label: item.name,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries) next[e.uploadId] = { state: 'uploading', label: e.label };
        return { attachmentUploadStates: next };
      });
      const grantTokens = pickedFiles.map((item) => item.grantId).filter(Boolean);
      let imported: string[] = [];
      let rejected: string[] = [];
      if (grantTokens.length > 0) {
        try {
          ({ imported, rejected } = await importFilesToInbox(projectPath, grantTokens));
        } catch {
          /* leftover handling marks failed entries as error */
        }
      }
      await finalizeInboxUploadBatch({ projectPath, epoch, entries, imported, rejected });
    },
    async uploadChatImages(files) {
      const projectPath = get().currentProject?.path;
      if (!projectPath || files.length === 0) return;
      const epoch = coord.projectEpoch;
      const entries = files.map((file) => ({
        uploadId: `upload-${randomUUID()}`,
        label: file.name || 'image',
        file,
      }));
      set((s) => {
        const next = { ...s.attachmentUploadStates };
        for (const e of entries) {
          next[e.uploadId] = { state: 'uploading', label: e.label, variant: 'image' };
        }
        return { attachmentUploadStates: next };
      });
      for (const e of entries) {
        let compressed: ChatImageCompressResult;
        try {
          compressed = await compressChatImage(e.file);
        } catch {
          compressed = { ok: false, reason: 'decode-failed' };
        }
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
        if (!(e.uploadId in get().attachmentUploadStates)) continue;
        if (!compressed.ok) {
          setUploadEntry(e.uploadId, { state: 'error', errorKind: compressed.reason });
          continue;
        }
        const image = compressed;
        setUploadEntry(e.uploadId, { thumbDataUrl: image.dataUrl });
        let b64hash: string;
        try {
          b64hash = await sha256Hex(image.bytes);
        } catch {
          if (
            coord.isCurrentProjectScope(epoch, projectPath) &&
            e.uploadId in get().attachmentUploadStates
          ) {
            setUploadEntry(e.uploadId, { state: 'error', errorKind: 'decode-failed' });
          }
          continue;
        }
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
        if (!(e.uploadId in get().attachmentUploadStates)) continue;
        let saved: Awaited<ReturnType<typeof saveChatImage>>;
        try {
          saved = await saveChatImage(
            projectPath,
            compressed.b64,
            compressed.mimeType,
            imageFileStem(e.label),
          );
        } catch {
          if (
            coord.isCurrentProjectScope(epoch, projectPath) &&
            e.uploadId in get().attachmentUploadStates
          ) {
            setUploadEntry(e.uploadId, { state: 'error' });
          }
          continue;
        }
        if (!coord.isCurrentProjectScope(epoch, projectPath)) return;
        if (!(e.uploadId in get().attachmentUploadStates)) continue;
        const attachment: ImageAttachment = {
          type: 'image',
          id: saved.relativePath,
          label: e.label,
          path: saved.relativePath,
          b64hash,
        };
        get().addAttachment(attachment);
        set((s) => {
          const next = { ...s.attachmentUploadStates };
          delete next[e.uploadId];
          next[saved.relativePath] = {
            state: 'ready',
            label: e.label,
            variant: 'image',
            thumbDataUrl: image.dataUrl,
          };
          return { attachmentUploadStates: next };
        });
      }
    },
    async attachInboxMaterial(relPath, displayName) {
      const projectPath = get().currentProject?.path;
      if (!projectPath) return;
      const epoch = coord.projectEpoch;
      const uploadId = `upload-${randomUUID()}`;
      set((s) => ({
        attachmentUploadStates: {
          ...s.attachmentUploadStates,
          [uploadId]: { state: 'parsing', label: displayName },
        },
      }));
      await resolveAndAttachInboxFile({
        projectPath,
        epoch,
        uploadId,
        relPath,
        label: displayName,
      });
    },
    removeAttachmentUpload: (uploadId) => {
      deleteUploadEntry(uploadId);
    },
  };
}
