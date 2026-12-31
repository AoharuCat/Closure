import {
  getSession,
  isNativeEphemeralSession,
  loadSession,
  registerSessionDeleteListener,
  sessionExistsOnDisk,
  updateSessionTitle,
} from '../../agent/session';
import {
  generateAiSessionTitle,
  isEligibleForAutoTitle,
  resolveConfiguredSessionTitleModel,
  sanitizeFallbackSessionTitle,
} from '../../agent/sessionAutoTitle';
import { logger } from '../../logger';
import type { generate } from '../../provider/ipc-provider';
import type { RuntimeStreamEvent } from '../../types';
import type { StreamMessageInput } from './types/sessionInputTypes';
import type { WorkflowRuntimeOptions } from './types/runtimeOptionsAndLeaderTypes';

export function isShowcaseSandboxProjectPath(projectPath: string): boolean {
  const normalized = projectPath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  return (
    segments.includes('00000') || normalized.includes('showcase-sandbox/magical-girl-rice-shower')
  );
}

export function createSessionAutoTitleController(args: {
  options: WorkflowRuntimeOptions;
  generateImpl: typeof generate;
  runtimeEventPump: ((sessionId: string, event: RuntimeStreamEvent) => void) | undefined;
}) {
  const { options, generateImpl, runtimeEventPump } = args;
  const inFlightAutoTitleControllers = new Map<string, AbortController>();

  const emitSessionTitleUpdated = (
    sessionId: string,
    title: string,
    titleSource: 'fallback' | 'auto' | 'manual',
    projectPath: string,
    fallbackSendEvent?: (event: RuntimeStreamEvent) => void,
  ): void => {
    const payload: RuntimeStreamEvent = {
      type: 'session-title-updated',
      data: { sessionId, title, titleSource, projectPath },
    };
    if (runtimeEventPump) runtimeEventPump(sessionId, payload);
    else fallbackSendEvent?.(payload);
  };

  const abortAutoTitle = (sessionId: string): void => {
    inFlightAutoTitleControllers.get(sessionId)?.abort();
    inFlightAutoTitleControllers.delete(sessionId);
  };

  const maybeTriggerSessionAutoTitle = (input: StreamMessageInput): void => {
    if (
      input.messageKind !== undefined ||
      input.resumeTurn !== undefined ||
      input.recoveredAuthorQuestion !== undefined ||
      input.childRoundTarget !== undefined
    ) {
      return;
    }
    const session = getSession(input.sessionId);
    if (!session || isNativeEphemeralSession(session)) return;
    if (!isEligibleForAutoTitle(session)) return;
    const fallbackTitle = sanitizeFallbackSessionTitle(input.content);
    if (!fallbackTitle) return;

    const sessionId = session.id;
    const projectPath = session.projectPath;
    const isSandbox = isShowcaseSandboxProjectPath(projectPath);
    try {
      const stage1 = updateSessionTitle(sessionId, fallbackTitle, 'fallback', {
        persist: !isSandbox,
      });
      if (!stage1.updated) return;
      emitSessionTitleUpdated(sessionId, stage1.title, 'fallback', projectPath, input.sendEvent);
    } catch (err) {
      logger.debug(
        { sessionId, err: err instanceof Error ? err.message : String(err) },
        'session auto-title stage 1 skipped',
      );
      return;
    }
    if (isSandbox) return;
    const resolveModelFn = options.resolveSessionTitleModel ?? resolveConfiguredSessionTitleModel;
    const candidate = resolveModelFn();
    if (!candidate) return;

    inFlightAutoTitleControllers.get(sessionId)?.abort();
    const controller = new AbortController();
    inFlightAutoTitleControllers.set(sessionId, controller);
    let deleted = false;
    const offDelete = registerSessionDeleteListener((deletedId) => {
      if (deletedId === sessionId) {
        deleted = true;
        controller.abort();
      }
    });
    void (async () => {
      try {
        const aiTitle = await generateAiSessionTitle({
          sessionId,
          rawUserContent: input.content,
          modelRef: candidate.ref,
          generateImpl,
          signal: controller.signal,
        });
        if (!aiTitle || deleted || controller.signal.aborted) return;
        let current = getSession(sessionId);
        if (!current) {
          if (!sessionExistsOnDisk(projectPath, sessionId)) return;
          current = loadSession(sessionId, projectPath);
        }
        if (!current || current.projectPath !== projectPath) return;
        if (current.titleSource === 'manual' || current.titleSource === 'auto') return;
        const stage2 = updateSessionTitle(sessionId, aiTitle, 'auto');
        if (stage2.updated) {
          emitSessionTitleUpdated(sessionId, stage2.title, 'auto', projectPath, input.sendEvent);
        }
      } catch (err) {
        logger.debug(
          { sessionId, err: err instanceof Error ? err.message : String(err) },
          'session auto-title stage 2 skipped',
        );
      } finally {
        offDelete();
        if (inFlightAutoTitleControllers.get(sessionId) === controller) {
          inFlightAutoTitleControllers.delete(sessionId);
        }
      }
    })();
  };

  return { emitSessionTitleUpdated, abortAutoTitle, maybeTriggerSessionAutoTitle };
}
