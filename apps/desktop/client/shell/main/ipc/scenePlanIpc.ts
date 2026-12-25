import type { BrowserWindow } from 'electron';
import {
  readScenePlanDocumentInputSchema,
  scenePlanChangeInputSchema,
  type ReadScenePlanDocumentResult,
  type ScenePlanChangeResult,
  type ScenePlanUiFailure,
} from '@closure/shared-contracts';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { createSceneAuthorCapture } from './sceneAuthorContext';
import { changeScenePlans, readScenePlanDocument } from '../narrativeTime/scenePlanService';
import { getLogger } from '@closure/shell-core/logger';

function failure(
  code: string,
  message: string,
  effect: 'none' | 'unknown' = 'none',
): ScenePlanUiFailure {
  return {
    ok: false,
    status: code === 'conflict' ? 'conflict' : code === 'cancelled' ? 'cancelled' : 'failed',
    code,
    message,
    effect,
  };
}

/** Fixed author-action ports. No tool execution, permission flag or alternate grant store. */
export function registerScenePlanIpc(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
): void {
  const capture = createSceneAuthorCapture(getMainWindow, rendererDocumentUrl);
  const domain = defineGuardedIpcDomain({ domain: 'fields-scene', idempotent: false });

  domain.handle<[unknown], ReadScenePlanDocumentResult>('scene-plan:read', {
    onGuardRejected: (error) => failure('author-read-refused', error.message),
    handler: async (event, raw: unknown): Promise<ReadScenePlanDocumentResult> => {
      const input = readScenePlanDocumentInputSchema.safeParse(raw);
      if (!input.success) return failure('invalid-input', input.error.message);
      let captured: ReturnType<typeof capture> | undefined;
      try {
        captured = capture(event, input.data.projectDir);
        const result = await readScenePlanDocument(captured.projectPath, {
          source: 'user',
          ...captured,
        });
        await captured.assertCurrent();
        return result.ok ? result : failure(result.code, result.message, result.effect);
      } catch (error) {
        getLogger().warn({ err: error }, 'Scene plan author read refused');
        return failure(
          captured?.signal.aborted ? 'cancelled' : 'author-read-refused',
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        captured?.dispose();
      }
    },
  });

  for (const mode of ['preview', 'commit'] as const) {
    domain.handle<[unknown], ScenePlanChangeResult>(`scene-plan:${mode}`, {
      onGuardRejected: (error) => failure('author-change-refused', error.message),
      handler: async (event, raw: unknown): Promise<ScenePlanChangeResult> => {
        const input = scenePlanChangeInputSchema.safeParse(raw);
        if (!input.success) return failure('invalid-input', input.error.message);
        let captured: ReturnType<typeof capture> | undefined;
        let effect: 'none' | 'unknown' = 'none';
        try {
          captured = capture(event, input.data.projectDir);
          const result = await changeScenePlans(captured.projectPath, input.data.change, mode, {
            source: 'user',
            ...captured,
          });
          effect = result.ok ? (result.status === 'committed' ? 'unknown' : 'none') : result.effect;
          await captured.assertCurrent();
          if (!result.ok) return failure(result.code, result.message, result.effect);
          // Keep internal native mutation evidence off the renderer DTO.
          return {
            ok: true,
            status: result.status,
            source: result.source,
            graph: result.graph,
            ...(result.episodeOutlines !== undefined
              ? { episodeOutlines: result.episodeOutlines }
              : {}),
            ...(result.promiseRegistry !== undefined
              ? { promiseRegistry: result.promiseRegistry }
              : {}),
            ...(result.receipt ? { receipt: result.receipt } : {}),
          };
        } catch (error) {
          getLogger().warn({ err: error, mode, effect }, 'Scene plan author change refused');
          return failure(
            captured?.signal.aborted ? 'cancelled' : 'author-change-refused',
            error instanceof Error ? error.message : String(error),
            effect,
          );
        } finally {
          captured?.dispose();
        }
      },
    });
  }
}
