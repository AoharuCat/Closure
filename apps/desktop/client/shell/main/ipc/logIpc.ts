import { shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { mkdirSync } from 'node:fs';
import { getLogger, getLogsDirPath } from '@closure/shell-core/logger';
import { LOCAL_LOG_EVENT_NAMES } from '@closure/shared-contracts/logging/eventNames';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { canonicalDocumentUrl, normalizeWinFileUrl } from './rendererDocumentUrl';

type RendererLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const VALID_LEVELS: Set<RendererLogLevel> = new Set(['debug', 'info', 'warn', 'error', 'fatal']);
const REGISTERED_EVENTS = new Set(LOCAL_LOG_EVENT_NAMES);

function rendererError(meta: Record<string, unknown>, documentUrl: string) {
  const frames: string[] = [];
  let root: URL;
  try {
    root = normalizeWinFileUrl(new URL('.', documentUrl));
  } catch {
    return { type: 'Error', stack: frames };
  }
  // A file-system root is not an application code directory.
  if (root.protocol === 'file:' && /^(?:\/|\/[a-z]:\/)$/i.test(root.pathname))
    return { type: 'Error', stack: frames };
  for (const stack of [meta.stack, meta.componentStack]) {
    if (typeof stack !== 'string' || stack.length > 65_536) continue;
    for (const line of stack.split('\n').slice(1, 41)) {
      const match = /((?:https?|file):\/\/[^\r\n]+?):(\d+):(\d+)\)?$/.exec(line);
      if (!match) continue;
      let location: URL;
      try {
        location = normalizeWinFileUrl(new URL(match[1]));
      } catch {
        continue;
      }
      if (
        location.protocol !== root.protocol ||
        location.host !== root.host ||
        !location.pathname.startsWith(root.pathname)
      )
        continue;
      const relative = location.pathname.slice(root.pathname.length);
      if (
        !/^[A-Za-z0-9_./-]+\.(?:[cm]?js|tsx?)$/.test(relative) ||
        relative.split('/').some((part) => ['', '.', '..', 'node_modules', 'vendor'].includes(part))
      )
        continue;
      const row = Number(match[2]);
      const column = Number(match[3]);
      if (row < 1 || row > 1_000_000 || column < 1 || column > 1_000_000) continue;
      // URL query/fragment and all function labels are deliberately absent.
      frames.push(`at <app>/renderer/${relative}:${row}:${column}`);
      if (frames.length === 40) break;
    }
    if (frames.length === 40) break;
  }
  const type =
    typeof meta.stack === 'string'
      ? /^(TypeError|RangeError|ReferenceError|SyntaxError|URIError|EvalError|AggregateError|AbortError|TimeoutError):/.exec(
          meta.stack,
        )?.[1]
      : undefined;
  return { type: type ?? 'Error', stack: frames };
}

export function registerLogIpc(
  getMainWindow?: () => BrowserWindow | null,
  rendererDocumentUrl?: string,
) {
  const logger = getLogger().child({ source: 'renderer' });
  const documentUrl = canonicalDocumentUrl;
  const assertSender = (event: IpcMainInvokeEvent) => {
    if (!getMainWindow || !rendererDocumentUrl) throw new Error('log/untrusted-sender');
    const window = getMainWindow();
    if (
      !window ||
      window.isDestroyed() ||
      event.sender !== window.webContents ||
      event.sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== event.sender.mainFrame ||
      documentUrl(event.senderFrame.url) !== documentUrl(rendererDocumentUrl) ||
      documentUrl(event.sender.getURL()) !== documentUrl(rendererDocumentUrl)
    )
      throw new Error('log/untrusted-sender');
  };

  const domain = defineGuardedIpcDomain({
    domain: 'observability-logging',
    idempotent: false,
    assertSender,
  });

  domain.handle('log:open-dir', async () => {
    const dir = getLogsDirPath();
    try {
      mkdirSync(dir, { recursive: true });
      return await shell.openPath(dir);
    } catch {
      logger.warn({ code: 'log-directory-unavailable' }, 'log directory unavailable');
      return 'log-directory-unavailable';
    }
  });

  domain.handle(
    'log:write',
    async (_event, payload: { level: string; message: string; meta?: Record<string, unknown> }) => {
      if (
        !payload ||
        typeof payload.message !== 'string' ||
        payload.message.length > 8192 ||
        typeof payload.level !== 'string' ||
        (payload.meta !== undefined &&
          (typeof payload.meta !== 'object' ||
            payload.meta === null ||
            Array.isArray(payload.meta)))
      ) {
        logger.warn({ code: 'invalid-renderer-log' }, 'renderer log rejected');
        return;
      }
      const level = (
        VALID_LEVELS.has(payload.level as RendererLogLevel) ? payload.level : 'info'
      ) as RendererLogLevel;
      if (
        payload.meta &&
        (typeof payload.meta.stack === 'string' || typeof payload.meta.componentStack === 'string')
      ) {
        logger[level](
          { err: rendererError(payload.meta, rendererDocumentUrl!) },
          REGISTERED_EVENTS.has(payload.message) ? payload.message : 'Unhandled renderer error',
        );
      } else logger[level]({}, payload.message);
    },
  );
}
