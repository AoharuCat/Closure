import type { IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { z } from 'zod';
import {
  documentParseActionSchema,
  documentParseTargetSchema,
  foldPathForDenyOrKey,
  type DocumentParseTarget,
} from '@closure/shared-contracts';
import {
  getDocumentParseState,
  runDocumentParseAction,
  getDocumentParseAsset,
} from '../research/documentParseService';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { requireCurrentMainFrame } from './nativeMainFrame';
import { getSenderWatchedProjectDir } from '@closure/shell-core/core/watchedProjectRegistry';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  captureProjectDocumentParserStateRead,
  ensureDocumentParserOwnerForProject,
} from '../runtime/piDurable/dialogueHostRegistry';

const foldProjectPath = (value: string): string => foldPathForDenyOrKey(path.resolve(value));

function targetFor(event: IpcMainInvokeEvent, value: unknown): DocumentParseTarget {
  requireCurrentMainFrame(event);
  const target = documentParseTargetSchema.parse(value);
  if (target.scope === 'project') {
    assertSafePath(target.projectPath);
    const watched = getSenderWatchedProjectDir(event.sender.id);
    if (
      !watched ||
      !watched.trim() ||
      foldProjectPath(watched) !== foldProjectPath(target.projectPath)
    )
      throw new Error('mineru-project-frame-mismatch');
  }
  return target;
}
export type ActivateGlobalDocumentParser = (event: IpcMainInvokeEvent) => Promise<() => void>;

/** Registered once by the existing research-config registrar. Reads have no execution effect. */
export function registerDocumentParseIpc(activateGlobal?: ActivateGlobalDocumentParser): void {
  const domain = defineGuardedIpcDomain({ domain: 'research', idempotent: false });
  domain.handle('research:document-parse-state', async (event, target) => {
    const parsed = targetFor(event, target);
    if (parsed.scope !== 'project') return getDocumentParseState(parsed);
    const assertCurrent = await captureProjectDocumentParserStateRead(parsed.projectPath, () => {
      targetFor(event, parsed);
    });
    targetFor(event, parsed);
    const state = await getDocumentParseState(parsed);
    targetFor(event, parsed);
    assertCurrent?.();
    return state;
  });
  domain.handle<[unknown]>('research:document-parse-action', {
    extractSandboxTarget: (raw) => {
      const rec =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : undefined;
      const target =
        rec?.target && typeof rec.target === 'object' && !Array.isArray(rec.target)
          ? (rec.target as Record<string, unknown>)
          : undefined;
      return target?.scope === 'project' && typeof target.projectPath === 'string'
        ? { projectPath: target.projectPath }
        : undefined;
    },
    handler: async (event, input) => {
      const parsed = documentParseActionSchema.parse(input);
      targetFor(event, parsed.target);
      let assertGlobalCurrent: (() => void) | undefined;
      if (parsed.target.scope === 'project')
        await ensureDocumentParserOwnerForProject(parsed.target.projectPath, () => {
          targetFor(event, parsed.target);
        });
      else {
        if (!activateGlobal) throw new Error('mineru-global-owner-activation-unavailable');
        assertGlobalCurrent = await activateGlobal(event);
      }
      targetFor(event, parsed.target);
      assertGlobalCurrent?.();
      return runDocumentParseAction(parsed, event);
    },
  });
  domain.handle<[unknown, unknown, unknown]>('research:document-parse-asset', {
    syncPrecheck: true,
    handler: (event, target, jobId, token) =>
      getDocumentParseAsset(
        targetFor(event, target),
        z.string().uuid().parse(jobId),
        z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .parse(token),
      ),
  });
}
