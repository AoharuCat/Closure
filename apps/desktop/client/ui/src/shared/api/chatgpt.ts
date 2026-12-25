import { chatGPTActionResultSchema } from '@closure/shared-contracts/contracts/chatgpt';
import type {
  ChatGPTActionResult,
  ChatGPTDesktopApi,
} from '@closure/shared-contracts/contracts/chatgpt';
import { getDesktopNamespace } from './callDesktop';

async function invoke<K extends keyof ChatGPTDesktopApi>(
  method: K,
  ...args: Parameters<ChatGPTDesktopApi[K]>
): Promise<ChatGPTActionResult> {
  const api = getDesktopNamespace('models');
  if (!api?.[method]) return { ok: false, error: 'integration-unavailable' };
  try {
    const call = api[method] as (...input: Parameters<ChatGPTDesktopApi[K]>) => Promise<unknown>;
    const parsed = chatGPTActionResultSchema.safeParse(await call(...args));
    if (!parsed.success) {
      console.warn('ChatGPT action failed', {
        phase: 'renderer-response',
        code: 'invalid-response',
      });
      return { ok: false, error: 'invalid-response' };
    }
    return parsed.data;
  } catch {
    // Electron and provider errors may contain private diagnostic data.
    console.warn('ChatGPT action failed', { phase: 'renderer-invoke', code: 'operation-failed' });
    return { ok: false, error: 'operation-failed' };
  }
}

export const chatGPTApi: ChatGPTDesktopApi = {
  getChatGPTSnapshot: () => invoke('getChatGPTSnapshot'),
  startChatGPTLogin: (input) => invoke('startChatGPTLogin', input),
  cancelChatGPTLogin: (input) => invoke('cancelChatGPTLogin', input),
  selectChatGPTConnection: (input) => invoke('selectChatGPTConnection', input),
  disconnectChatGPTConnection: (input) => invoke('disconnectChatGPTConnection', input),
  deleteChatGPTConnection: (input) => invoke('deleteChatGPTConnection', input),
  refreshChatGPTModels: () => invoke('refreshChatGPTModels'),
  openChatGPTUsage: () => invoke('openChatGPTUsage'),
  acknowledgeChatGPTPlanNotice: () => invoke('acknowledgeChatGPTPlanNotice'),
};
