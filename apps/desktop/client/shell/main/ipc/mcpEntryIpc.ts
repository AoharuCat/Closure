import type { ExternalMcpConfigSource, McpEntryServerView } from '@closure/shared-contracts';
import { discoverExternalMcpConfigs } from '@closure/pi-runtime-host/mcp/externalConfigDiscovery';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { authorizedNativeProject } from '../core/nativeProjectAuthority';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { ensureDialogueHost } from '../runtime/piDurable/dialogueHostRegistry';

export function registerMcpEntryIpc(): void {
  const domain = defineGuardedIpcDomain({ domain: 'mcp', idempotent: false });

  domain.handle(
    'mcp:servers',
    async (_event, projectPath: string): Promise<McpEntryServerView[]> => {
      const authorized = authorizedNativeProject(_event, projectPath);
      if (isShowcaseSandboxTarget({ projectDir: authorized, event: _event })) return [];
      const host = await ensureDialogueHost(authorized);
      return host.mcp.listServers();
    },
  );

  domain.handle('mcp:discover-external-configs', async (): Promise<ExternalMcpConfigSource[]> => {
    return discoverExternalMcpConfigs();
  });
}
