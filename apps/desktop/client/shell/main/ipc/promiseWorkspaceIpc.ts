import type { BrowserWindow } from 'electron';
import {
  type PromiseWorkspaceReadResult,
  type PromiseAuthorCommitResult,
  type PromiseWorkspaceOpenSourceResult,
} from '@closure/shared-contracts';
import {
  promiseAuthorCommitInputSchema,
  promiseWorkspaceReadInputSchema,
  promiseWorkspaceOpenSourceInputSchema,
} from '@closure/shared-contracts/server';
import { createDomainActionRegistrar } from '../security/domainAction';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { createSceneAuthorCapture } from './sceneAuthorContext';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxReadonlyError,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  commitPromiseAuthorChange,
  readPromiseWorkspace,
  openPromiseOccurrenceSource,
} from '../foreshadow/promiseWorkspaceService';

/** Actual main-frame/project capture only. No model-tool occurrence or renderer permission flag. */
export function registerPromiseWorkspaceIpc(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): void {
  const capture = createSceneAuthorCapture(getMainWindow, rendererDocumentUrl);
  const reg = createDomainActionRegistrar({ frame: 'main', auth: 'optional-project-bound' });
  reg.action<[unknown], PromiseWorkspaceOpenSourceResult>({
    channel: 'promise-workspace:open-source',
    sandboxWrite: 'allow',
    onGuardRejected: (error) => ({
      ok: false,
      code: 'source-open-refused',
      message: error.message,
      effect: 'none',
    }),
    handler: async ({ event }, raw: unknown): Promise<PromiseWorkspaceOpenSourceResult> => {
      const input = promiseWorkspaceOpenSourceInputSchema.safeParse(raw);
      if (!input.success)
        return { ok: false, code: 'invalid-input', message: input.error.message, effect: 'none' };
      let captured: ReturnType<typeof capture> | undefined;
      try {
        captured = capture(event, input.data.projectDir);
        const result = await openPromiseOccurrenceSource(
          { ...input.data, projectDir: captured.projectPath },
          { source: 'user', ...captured },
        );
        await captured.assertCurrent();
        return result;
      } catch (error) {
        return {
          ok: false,
          code: 'source-open-refused',
          message: error instanceof Error ? error.message : String(error),
          effect: 'none',
        };
      } finally {
        captured?.dispose();
      }
    },
  });
  reg.action<[unknown], PromiseWorkspaceReadResult>({
    channel: 'promise-workspace:read',
    sandboxWrite: 'allow',
    onGuardRejected: (error) => ({
      ok: false,
      code: 'author-read-refused',
      message: error.message,
      effect: 'none',
    }),
    handler: async ({ event }, raw: unknown): Promise<PromiseWorkspaceReadResult> => {
      const input = promiseWorkspaceReadInputSchema.safeParse(raw);
      if (!input.success)
        return { ok: false, code: 'invalid-input', message: input.error.message, effect: 'none' };
      let captured: ReturnType<typeof capture> | undefined;
      try {
        captured = capture(event, input.data.projectDir);
        const result = await readPromiseWorkspace(
          { ...input.data, projectDir: captured.projectPath },
          { source: 'user', ...captured },
        );
        await captured.assertCurrent();
        return result;
      } catch (error) {
        return {
          ok: false,
          code: 'author-read-refused',
          message: error instanceof Error ? error.message : String(error),
          effect: 'none',
        };
      } finally {
        captured?.dispose();
      }
    },
  });
  reg.action({
    channel: 'promise-workspace:commit',
    sandboxWrite: 'write',
    handler: async ({ event }, raw: unknown): Promise<PromiseAuthorCommitResult> => {
      const input = promiseAuthorCommitInputSchema.safeParse(raw);
      if (!input.success)
        return { ok: false, code: 'invalid-input', message: input.error.message, effect: 'none' };
      let captured: ReturnType<typeof capture> | undefined;
      let effect: 'none' | 'unknown' = 'none';
      try {
        captured = capture(event, input.data.projectDir);
        assertNotShowcaseSandboxWrite({ projectPath: captured.projectPath, event });
        assertWritableSafePath(captured.projectPath);
        const result = await commitPromiseAuthorChange(
          { ...input.data, projectDir: captured.projectPath },
          { source: 'user', ...captured },
        );
        effect = result.ok ? 'unknown' : result.effect;
        await captured.assertCurrent();
        return result;
      } catch (error) {
        if (isShowcaseSandboxReadonlyError(error)) throw error;
        return {
          ok: false,
          code: 'author-change-refused',
          message: error instanceof Error ? error.message : String(error),
          effect,
        };
      } finally {
        captured?.dispose();
      }
    },
  });
}
