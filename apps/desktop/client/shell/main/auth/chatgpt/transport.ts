import { ChatGPTFault, checkAbort } from './errors';
import { classifyChatGPTPlanFailure } from '../../runtime/chatgptPlan/errors';

export async function fetchChatGPT(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit & { signal: AbortSignal },
): Promise<Response> {
  try {
    checkAbort(init.signal);
    return await fetchImpl(url, { ...init, redirect: 'error' });
  } catch (error) {
    checkAbort(init.signal);
    throw error instanceof ChatGPTFault ? error : new ChatGPTFault('network');
  }
}

export async function readChatGPTJSON(
  response: Response,
  signal: AbortSignal,
  maxBytes = 256 * 1024,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ChatGPTFault('invalid-response');
  const parts: Uint8Array[] = [];
  let length = 0;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      checkAbort(signal);
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > maxBytes) throw new ChatGPTFault('invalid-response');
      parts.push(next.value);
    }
    checkAbort(signal);
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    checkAbort(signal);
    throw error instanceof ChatGPTFault ? error : new ChatGPTFault('invalid-response');
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
}

/** Only finite recovery categories escape HTTP/OAuth boundaries. */
export function responseError(status: number, code?: string): ChatGPTFault {
  return new ChatGPTFault(classifyChatGPTPlanFailure(status, code));
}
