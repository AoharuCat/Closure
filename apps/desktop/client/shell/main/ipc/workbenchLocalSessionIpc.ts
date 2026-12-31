import type { WorkflowRuntime } from '@closure/desktop-agent';
import {
  workbenchLocalSessionInputSchema,
  workbenchLocalSessionResultSchema,
} from '@closure/shared-contracts';
import { defineDomainAction } from '../security/domainAction';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { ensureWorkbenchLocalSessionConversation } from '../runtime/piDurable/dialogueHostRegistry';

/** Explicit local author action only. This initializes no turn or reading authority. */
export function registerWorkbenchLocalSessionIpc(deps: {
  runtime(): Pick<WorkflowRuntime, 'getSession'>;
}): void {
  defineDomainAction<[unknown]>({
    channel: 'agent:ensure-workbench-local-session',
    frame: 'main',
    auth: 'optional-project-bound',
    sandboxWrite: 'allow',
    idempotent: false,
    handler: async ({ event }, raw: unknown) => {
      const input = workbenchLocalSessionInputSchema.parse(raw);
      const authorization = captureAuthorizedNativeProject(event, input.projectPath);
      const runtime = deps.runtime();
      const validate = (): void => {
        authorization.assertCurrent();
        const session = runtime.getSession(input.sessionId, authorization.projectPath);
        if (
          !session ||
          session.id !== input.sessionId ||
          normalizeProjectKey(session.projectPath) !==
            normalizeProjectKey(authorization.projectPath) ||
          (session.sessionRole !== undefined && session.sessionRole !== 'primary') ||
          session.parentId !== undefined ||
          session.agentName !== 'writer'
        ) {
          throw new Error('workbench-local-session-invalid');
        }
      };
      validate();
      const result = await ensureWorkbenchLocalSessionConversation(
        { ...input, projectPath: authorization.projectPath },
        validate,
      );
      validate();
      return workbenchLocalSessionResultSchema.parse(result);
    },
  });
}
