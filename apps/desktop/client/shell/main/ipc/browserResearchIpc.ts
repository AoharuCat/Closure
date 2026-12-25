import {
  browserResearchListRequestSchema,
  browserResearchControlRequestSchema,
} from '@closure/shared-contracts/contracts/browser-research-ui';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { captureAuthorizedNativeProject } from '../core/nativeProjectAuthority';
import { browserResearchHost, type BrowserResearchHost } from '../research/browserHost';

/** UI-only control: a model cannot obtain owner/parent credentials or invoke takeover. */
export function registerBrowserResearchIpc(host: BrowserResearchHost = browserResearchHost): void {
  const domain = defineGuardedIpcDomain({ domain: 'research', idempotent: false });
  domain.handle('browser-research:list', async (event, raw: unknown) => {
    const input = browserResearchListRequestSchema.parse(raw);
    const capture = captureAuthorizedNativeProject(event, input.projectPath);
    const sessions = host.list(capture.projectPath);
    capture.assertCurrent();
    return { sessions };
  });
  domain.handle('browser-research:control', async (event, raw: unknown) => {
    const input = browserResearchControlRequestSchema.parse(raw);
    const capture = captureAuthorizedNativeProject(event, input.projectPath);
    const result = await host.control(
      { ...input, projectPath: capture.projectPath },
      capture.assertCurrent,
    );
    capture.assertCurrent();
    return result;
  });
}
