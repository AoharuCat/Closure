import type { BrowserContext, CDPSession, Page } from 'playwright-core';
import {
  fulfillResearchRoute,
  type BrowserNetworkOptions,
  type ResearchBrowserRoute,
} from './routeFulfill';

interface Client {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (event: Record<string, unknown>) => void): void;
}
interface PausedRequest {
  requestId: string;
  networkId?: string;
  request: {
    url: string;
    method: string;
    headers: Record<string, string>;
    postData?: string;
    hasPostData?: boolean;
    postDataEntries?: { bytes?: string }[];
  };
}
export interface BrowserPageNetwork {
  attachPage(page: Page): Promise<void>;
}

/** PW1.64 deliberately continues redirected requests outside context.route. Use
 * public CDP Fetch at EVERY request stage instead; HTTP still has exactly one
 * transport, netFetch. OOPIF targets get their own interception before resume. */
export function createCdpBrowserNetwork(
  context: BrowserContext,
  options: BrowserNetworkOptions,
): BrowserPageNetwork {
  const attached = new WeakMap<Page, Promise<void>>();
  const configure = async (client: Client): Promise<void> => {
    const children = new Map<string, ChildSession>();
    client.on('Target.receivedMessageFromTarget', (event) => {
      children.get(String(event.sessionId))?.receive(String(event.message));
    });
    client.on('Target.detachedFromTarget', (event) => {
      const id = String(event.sessionId);
      children.get(id)?.close();
      children.delete(id);
    });
    client.on('Target.attachedToTarget', (event) => {
      const id = String(event.sessionId),
        child = new ChildSession(client, id, options.signal);
      children.set(id, child);
      // A failed child initialization NEVER resumes unguarded remote requests.
      void configure(child)
        .then(() => child.send('Runtime.runIfWaitingForDebugger'))
        .catch((error) => {
          if (options.issues.length < 64)
            options.issues.push({
              url: 'iframe',
              reason: `OOPIF network interception unavailable: ${String(error)}`,
            });
          child.close();
          void client
            .send('Target.closeTarget', {
              targetId: (event.targetInfo as { targetId: string }).targetId,
            })
            .catch(() => undefined);
        });
    });
    client.on('Fetch.requestPaused', (raw) => {
      const event = raw as unknown as PausedRequest;
      const request = event.request;
      const adapter: ResearchBrowserRoute = {
        request: () => ({
          url: () => request.url,
          method: () => request.method,
          allHeaders: async () => request.headers,
          postDataBuffer: () => {
            if (request.postDataEntries?.length) {
              if (request.postDataEntries.some((entry) => !entry.bytes))
                throw new Error('CDP request body contains unqualified file data');
              return Buffer.concat(
                request.postDataEntries.map((entry) => Buffer.from(entry.bytes!, 'base64')),
              );
            }
            if (request.postData !== undefined) return Buffer.from(request.postData, 'utf8');
            if (request.hasPostData)
              throw new Error('CDP request body is unavailable; refusing unqualified write');
            return null;
          },
        }),
        async fulfill(response) {
          const responseHeaders = Object.entries(response.headers).flatMap(([name, value]) =>
            name.toLowerCase() === 'set-cookie'
              ? value.split('\n').map((cookie) => ({ name, value: cookie }))
              : [{ name, value }],
          );
          await client.send('Fetch.fulfillRequest', {
            requestId: event.requestId,
            responseCode: response.status,
            responseHeaders,
            body: response.body.toString('base64'),
          });
        },
        async abort() {
          await client.send('Fetch.failRequest', {
            requestId: event.requestId,
            errorReason: 'BlockedByClient',
          });
        },
      };
      void fulfillResearchRoute(adapter, options).catch((error) => {
        // The bridge normally returns its own typed failure; retain unexpected protocol failures.
        if (options.issues.length < 64)
          options.issues.push({ url: request.url, reason: String(error) });
      });
    });
    await client.send('Network.enable');
    await client.send('Network.setCacheDisabled', { cacheDisabled: true });
    await client.send('Network.setBypassServiceWorker', { bypass: true });
    await client.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    await client.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: false,
      filter: [{ type: 'iframe', exclude: false }, { exclude: true }],
    });
  };
  return {
    attachPage(page) {
      let ready = attached.get(page);
      if (!ready) {
        ready = (async () => {
          options.signal.throwIfAborted();
          const session: CDPSession = await context.newCDPSession(page);
          await configure(session as unknown as Client);
        })();
        attached.set(page, ready);
      }
      return ready;
    },
  };
}

/** Tiny adapter for public non-flattened CDP iframe sessions. No HTTP or browser
 * implementation is duplicated here; only Target.sendMessageToTarget envelopes. */
class ChildSession implements Client {
  private sequence = 0;
  private readonly pending = new Map<
    number,
    {
      resolve(value: Record<string, unknown>): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Map<string, ((event: Record<string, unknown>) => void)[]>();
  private closed = false;
  constructor(
    private readonly parent: Client,
    private readonly id: string,
    signal: AbortSignal,
  ) {
    if (signal.aborted) this.close();
    else signal.addEventListener('abort', () => this.close(), { once: true });
  }
  on(event: string, listener: (event: Record<string, unknown>) => void): void {
    const listeners = this.listeners.get(event) ?? [];
    listeners.push(listener);
    this.listeners.set(event, listeners);
  }
  async send(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('CDP iframe session closed');
    const id = ++this.sequence;
    const answer = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP iframe deadline: ${method}`));
      }, 10000);
      this.pending.set(id, { resolve, reject, timer });
    });
    void this.parent
      .send('Target.sendMessageToTarget', {
        sessionId: this.id,
        message: JSON.stringify({ id, method, params }),
      })
      .catch((error) => {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    return answer;
  }
  receive(raw: string): void {
    const message = JSON.parse(raw) as {
      id?: number;
      result?: Record<string, unknown>;
      error?: { message: string };
      method?: string;
      params?: Record<string, unknown>;
    };
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result ?? {});
    } else if (message.method)
      for (const listener of this.listeners.get(message.method) ?? [])
        listener(message.params ?? {});
  }
  close(): void {
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('CDP iframe session closed'));
    }
    this.pending.clear();
    this.listeners.clear();
  }
}
