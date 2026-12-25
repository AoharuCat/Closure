/**
 * Dedicated Shell IPC registration for the non-blocking `AtlasSyncConflictInbox`
 * (`atlas:sync-conflicts-list`, `atlas:sync-conflicts-resolve`, `atlas:sync-conflicts-clear`).
 *
 * Kept separate from `registerAtlasWorkspaceIpc` so the strict `AtlasWorkspaceApi`
 * channel parity contract remains intact while any page (Writing / Overview / Atlas)
 * can query and resolve sync conflicts without opening a full Atlas workspace session.
 */
import { app, type BrowserWindow } from 'electron';
import { z } from 'zod';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { createSceneAuthorCapture } from '../ipc/sceneAuthorContext';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import {
  atlasSyncConflictStatusSchema,
  clearAtlasSyncConflicts,
  readAtlasSyncConflictInbox,
  resolveAtlasSyncConflict,
} from '@closure/creative-domains/atlas/syncConflictInbox';

const id = z.string().min(1).max(256);
const call = z.object({ projectPath: z.string().min(1).max(32768), requestId: id }).strict();

export function registerAtlasSyncConflictInboxIpc(options: {
  getMainWindow(): BrowserWindow | null;
  rendererDocumentUrl: string;
}): () => void {
  const capture = createSceneAuthorCapture(options.getMainWindow, options.rendererDocumentUrl);
  const domain = defineGuardedIpcDomain({ domain: 'atlas', idempotent: false });
  let closed = false;

  domain.handle('atlas:sync-conflicts-list', async (event, raw: unknown) => {
    const input = call
      .extend({ status: z.union([atlasSyncConflictStatusSchema, z.literal('all')]).optional() })
      .parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      return readAtlasSyncConflictInbox(authorization.projectPath, { status: input.status });
    } finally {
      request.dispose();
    }
  });

  domain.handle('atlas:sync-conflicts-resolve', async (event, raw: unknown) => {
    const input = call
      .extend({
        conflictId: id,
        resolution: z.enum(['resolved', 'dismissed']),
        note: z.string().max(1024).optional(),
      })
      .parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      return await resolveAtlasSyncConflict(authorization.projectPath, {
        conflictId: input.conflictId,
        resolution: input.resolution,
        note: input.note,
      });
    } finally {
      request.dispose();
    }
  });

  domain.handle('atlas:sync-conflicts-clear', async (event, raw: unknown) => {
    const input = call.extend({ onlyClosed: z.boolean().optional() }).parse(raw);
    const authorization = captureAuthorizedNativeProject(event, input.projectPath);
    const request = capture(event, authorization.projectPath);
    try {
      await request.assertCurrent();
      authorization.assertCurrent();
      return await clearAtlasSyncConflicts(authorization.projectPath, {
        onlyClosed: input.onlyClosed,
      });
    } finally {
      request.dispose();
    }
  });

  const dispose = (): void => {
    if (closed) return;
    closed = true;
    app.removeListener('will-quit', dispose);
    domain.dispose();
  };
  app.once('will-quit', dispose);
  return dispose;
}
