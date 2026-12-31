import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import {
  chatGPTActionResultSchema,
  chatGPTCancelInputSchema,
  chatGPTConnectionInputSchema,
  chatGPTLoginInputSchema,
} from '@closure/shared-contracts/contracts/chatgpt';
import type {
  ChatGPTActionResult,
  ChatGPTDesktopApi,
} from '@closure/shared-contracts/contracts/chatgpt';
import { getDesktopChatGPTService, type ChatGPTService } from '@closure/pi-runtime-host/auth/chatgpt/service';
import {
  publicError,
  reportChatGPTFailure,
  type ChatGPTFailurePhase,
} from '@closure/pi-runtime-host/auth/chatgpt/errors';
import { defineGuardedIpcDomain } from '../security/guardedIpc';
import { canonicalDocumentUrl as documentUrl } from './rendererDocumentUrl';

let registered = false;
/** Same trusted-document guard as embedding settings; no renderer paths, URLs or credentials. */
export function registerChatGPTIpc(
  getMainWindow: () => BrowserWindow | null,
  rendererDocumentUrl: string,
  getService: () => ChatGPTService = getDesktopChatGPTService,
): () => void {
  if (registered) return () => undefined;
  registered = true;
  const trustedDocument = documentUrl(rendererDocumentUrl);
  const owners = new Map<WebContents, () => void>();
  function ownerFor(event: IpcMainInvokeEvent): string {
    const window = getMainWindow();
    const sender = event.sender;
    if (
      !window ||
      window.isDestroyed() ||
      window.webContents !== sender ||
      sender.isDestroyed() ||
      !event.senderFrame ||
      event.senderFrame !== sender.mainFrame ||
      !trustedDocument ||
      documentUrl(event.senderFrame.url) !== trustedDocument ||
      documentUrl(sender.getURL()) !== trustedDocument
    ) {
      throw new Error('chatgpt-untrusted-sender');
    }
    const owner = String(sender.id);
    if (!owners.has(sender)) {
      const cancel = () => {
        try {
          getService().cancelOwner(owner);
        } catch {
          /* No installed service means no owned attempt. */
        }
      };
      const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
        if (mainFrame && !inPlace) cancel();
      };
      sender.on('did-start-navigation', navigate);
      sender.on('render-process-gone', cancel);
      sender.on('destroyed', cancel);
      owners.set(sender, () => {
        cancel();
        sender.removeListener('did-start-navigation', navigate);
        sender.removeListener('render-process-gone', cancel);
        sender.removeListener('destroyed', cancel);
      });
    }
    return owner;
  }
  const domain = defineGuardedIpcDomain({
    domain: 'auth-oauth',
    idempotent: false,
    assertSender(event) {
      try {
        ownerFor(event);
      } catch (error) {
        reportChatGPTFailure('ipc-trust', 'operation-failed');
        throw error;
      }
    },
  });
  const handle = (
    channel: string,
    action: (api: ChatGPTDesktopApi, raw: unknown) => Promise<ChatGPTActionResult>,
  ) => {
    domain.handle(channel, async (event, raw: unknown): Promise<ChatGPTActionResult> => {
      const owner = ownerFor(event);
      let phase: ChatGPTFailurePhase = 'ipc-service';
      try {
        const api = getService().forOwner(owner);
        phase = 'ipc-action';
        const result = await action(api, raw);
        const parsed = chatGPTActionResultSchema.safeParse(result);
        if (!parsed.success) {
          reportChatGPTFailure('ipc-response', 'invalid-response');
          return { ok: false, error: 'invalid-response' };
        }
        if (!parsed.data.ok) reportChatGPTFailure('ipc-action', parsed.data.error);
        return parsed.data;
      } catch (error) {
        // Only a finite code may cross IPC, never endpoint messages or Zod details.
        const code = publicError(error);
        reportChatGPTFailure(phase, code);
        return { ok: false, error: code };
      }
    });
  };
  handle('chatgpt:snapshot', (api) => api.getChatGPTSnapshot());
  handle('chatgpt:login', (api, raw) => {
    const input = chatGPTLoginInputSchema.safeParse(raw ?? {});
    return input.success
      ? api.startChatGPTLogin(input.data)
      : Promise.resolve({ ok: false, error: 'invalid-input' });
  });
  handle('chatgpt:cancel-login', (api, raw) => {
    const input = chatGPTCancelInputSchema.safeParse(raw);
    return input.success
      ? api.cancelChatGPTLogin(input.data)
      : Promise.resolve({ ok: false, error: 'invalid-input' });
  });
  for (const [channel, method] of [
    ['chatgpt:select', 'selectChatGPTConnection'],
    ['chatgpt:disconnect', 'disconnectChatGPTConnection'],
    ['chatgpt:delete', 'deleteChatGPTConnection'],
  ] as const)
    handle(channel, (api, raw) => {
      const input = chatGPTConnectionInputSchema.safeParse(raw);
      return input.success
        ? api[method](input.data)
        : Promise.resolve({ ok: false, error: 'invalid-input' });
    });
  handle('chatgpt:models', (api) => api.refreshChatGPTModels());
  handle('chatgpt:usage', (api) => api.openChatGPTUsage());
  handle('chatgpt:acknowledge-plan-notice', (api) => api.acknowledgeChatGPTPlanNotice());
  return () => {
    for (const close of owners.values()) close();
    owners.clear();
    domain.dispose();
    registered = false;
  };
}
