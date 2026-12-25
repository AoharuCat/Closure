import { z } from 'zod';
import type { GatewayBlockedClaimDto } from '@closure/shared-contracts';
import { createDomainActionRegistrar } from '../security/domainAction';
import { assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveSenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  listBlockedGatewayClaimsForProject,
  releaseBlockedGatewayClaimForProject,
} from '../runtime/gatewayClaimsService';

const releaseGatewayClaimInputSchema = z
  .object({
    resourceId: z.string(),
    reason: z.string().max(500).optional(),
  })
  .strict();

export function registerGatewayClaimsIpc(): () => void {
  const domain = createDomainActionRegistrar({
    frame: 'main',
    idempotent: true,
    auth: 'frame-only',
  });

  domain.action<[], GatewayBlockedClaimDto[]>({
    channel: 'agent:list-gateway-claims',
    sandboxWrite: 'allow',
    handler: ({ event }) => {
      const scope = resolveSenderActiveProjectScope(event);
      if (
        !scope ||
        !scope.watchedDir ||
        scope.isShowcase ||
        isShowcaseSandboxTarget({
          projectDir: scope.watchedDir,
          projectId: scope.projectId ?? undefined,
          event,
        })
      ) {
        return [];
      }
      return listBlockedGatewayClaimsForProject(scope.watchedDir);
    },
  });

  domain.action<[unknown], { ok: boolean; releasedCount: number; error?: string }>({
    channel: 'agent:release-gateway-claim',
    sandboxWrite: 'write',
    handler: ({ event }, rawInput: unknown) => {
      assertNotShowcaseSandboxWrite({ event });
      const parsed = releaseGatewayClaimInputSchema.safeParse(rawInput);
      if (!parsed.success || !parsed.data.resourceId.trim()) {
        return { ok: false, releasedCount: 0, error: 'resource-id-required' };
      }
      const scope = resolveSenderActiveProjectScope(event);
      if (!scope || !scope.watchedDir) {
        return { ok: false, releasedCount: 0, error: 'no-active-project' };
      }
      assertNotShowcaseSandboxWrite({
        projectDir: scope.watchedDir,
        projectId: scope.projectId ?? undefined,
        event,
      });
      assertSenderBoundToProject(event, {
        projectDir: scope.watchedDir,
        channel: 'agent:release-gateway-claim',
      });
      assertWritableSafePath(scope.watchedDir);
      return releaseBlockedGatewayClaimForProject(scope.watchedDir, {
        resourceId: parsed.data.resourceId.trim(),
        reason: parsed.data.reason,
        actor: 'author-ui',
        expectedProjectId: scope.projectId,
      });
    },
  });

  return () => domain.dispose();
}
