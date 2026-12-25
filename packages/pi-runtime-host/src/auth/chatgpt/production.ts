import { lstat } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { openExternalUrlViaPort } from '@closure/shell-core/core/l3RuntimePorts';
import {
  PrivateAuthGuardError,
  createPrivateAuthDirectoryRoot,
  securePrivateAuthDirectoryRoot,
} from './privateDirectory';
import { getLogger } from '@closure/shell-core/logger';
import { createDesktopChatGPTService } from './desktop';
import { ChatGPTFault } from './errors';
import { installDesktopChatGPTService, type ChatGPTService } from './service';
import { createAuthProxyAwareFetch } from '../authProxyFetch';

function formatChatGptExternalOpenError(
  rawUrl: string,
  err: unknown,
): {
  readonly safeTarget: string;
  readonly message: string;
} {
  let safeTarget = rawUrl;
  try {
    const parsed = new URL(rawUrl);
    safeTarget = `${parsed.origin}${parsed.pathname}`;
  } catch {
    safeTarget = 'external-url';
  }
  const errnoCode = (err as NodeJS.ErrnoException | undefined)?.code;
  const rawMessage = err instanceof Error ? err.message : String(err ?? '');
  if (rawMessage.includes('[EXTERNAL_OPEN_')) {
    return { safeTarget, message: rawMessage };
  }
  if (process.platform === 'linux') {
    const isHeadless = !process.env.DISPLAY?.trim() && !process.env.WAYLAND_DISPLAY?.trim();
    const isMissingXdgOpen = errnoCode === 'ENOENT' || /\bENOENT\b/i.test(rawMessage);
    if (isHeadless) {
      return {
        safeTarget,
        message: `[EXTERNAL_OPEN_LINUX_HEADLESS] Cannot launch an external browser on Linux because no desktop session (DISPLAY / WAYLAND_DISPLAY) is active. Please open the ChatGPT sign-in URL (${safeTarget}) manually in your browser.`,
      };
    }
    if (isMissingXdgOpen) {
      return {
        safeTarget,
        message: `[EXTERNAL_OPEN_XDG_OPEN_MISSING] Cannot launch an external browser on Linux because "xdg-open" (xdg-utils) is missing. Install xdg-utils or open the ChatGPT sign-in URL (${safeTarget}) manually in your browser.`,
      };
    }
    return {
      safeTarget,
      message: `[EXTERNAL_OPEN_LINUX_FAILED] Failed to launch external browser on Linux for ${safeTarget}. Please open the authorization link manually in your browser.`,
    };
  }
  return {
    safeTarget,
    message: rawMessage || `Failed to open external browser for ${safeTarget}.`,
  };
}

/** Physical directory primitive only; this is not a Codex identity, token format or CLI flow. */
export function createProductionChatGPTAuth(instanceAcquired: boolean): {
  getService(): ChatGPTService;
  close(): Promise<void>;
} {
  let closing = false;
  let closed: Promise<void> | undefined;
  const lifecycle = new AbortController();
  const assertExclusive = () => {
    if (!instanceAcquired || closing) throw new ChatGPTFault('store-busy');
  };
  if (!instanceAcquired)
    return {
      getService() {
        throw new ChatGPTFault('store-busy');
      },
      close() {
        closing = true;
        return Promise.resolve();
      },
    };
  // Resolve only after privateProfile selection and host readiness. No directory is created here.
  const parent = realpathSync.native(resolveHostPathsPort().getUserDataDir());
  const directory = path.join(parent, 'chatgpt-auth');
  const ownership = {
    assertExclusive,
    async assertPrivateDirectory(actual: string) {
      assertExclusive();
      if (actual !== directory) throw new ChatGPTFault('storage-failed');
      const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(90_000)]);
      try {
        let present = true;
        try {
          await lstat(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          present = false;
        }
        assertExclusive();
        if (!present) {
          const created = await createPrivateAuthDirectoryRoot(parent, signal, 'chatgpt-auth');
          if (created !== directory) throw new ChatGPTFault('storage-failed');
        }
        assertExclusive();
        // Creation already verified the directory and marker ACLs; existing roots are verified without rewriting permissions.
        if (present) await securePrivateAuthDirectoryRoot(directory, 'root-directory', signal);
        assertExclusive();
      } catch (error) {
        if (error instanceof PrivateAuthGuardError) {
          const { stage, reason, elapsedMs, timeoutMs, timedOut } = error.guardDiagnostic;
          try {
            getLogger().warn(
              {
                phase: 'store-directory',
                code: 'storage-failed',
                stage,
                reason,
                elapsedMs,
                timeoutMs,
                timedOut,
              },
              'ChatGPT private directory check failed',
            );
          } catch {
            /* Diagnostics cannot replace the original directory failure. */
          }
        }
        throw error;
      }
    },
  };
  const service = createDesktopChatGPTService({
    directory,
    ownership,
    fetch: createAuthProxyAwareFetch(),
    openExternal: (url) =>
      openExternalUrlViaPort(url).catch((err: unknown) => {
        const formatted = formatChatGptExternalOpenError(url, err);
        try {
          getLogger().warn(
            {
              phase: 'oauth-browser',
              action: 'open-external',
              platform: process.platform,
              target: formatted.safeTarget,
              detail: formatted.message,
            },
            'ChatGPT action failed',
          );
        } catch {
          // Diagnostics cannot replace the original openExternal failure.
        }
        throw new Error(formatted.message);
      }),
  });
  installDesktopChatGPTService(service);
  return {
    getService() {
      assertExclusive();
      return service;
    },
    close() {
      if (!closed) {
        closing = true;
        lifecycle.abort();
        closed = service.close();
      }
      return closed;
    },
  };
}
