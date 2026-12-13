import { Readable, Writable } from 'node:stream';

type Hook = (details: any, callback: (result: any) => void) => void;
let beforeSend: Hook | undefined,
  headersReceived: Hook | undefined,
  nextId = 0;
export const singleHopWebRequest = {
  onBeforeSendHeaders(listener: Hook) {
    beforeSend = listener;
  },
  onHeadersReceived(listener: Hook) {
    headersReceived = listener;
  },
};

/** Event-shaped Electron transport double. Actual Session qualification is separate. */
export function requestFromFetch(fetch: (url: string, init: RequestInit) => Promise<Response>) {
  return (options: Electron.ClientRequestConstructorOptions) => {
    const id = ++nextId;
    const controller = new AbortController();
    let incoming: Readable | undefined;
    const chunks: Buffer[] = [];
    const request = new Writable({
      autoDestroy: false,
      write(chunk, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
      final(done) {
        done();
        let outgoing = options.headers;
        beforeSend?.({ id, url: options.url, requestHeaders: options.headers }, (result) => {
          outgoing = result.requestHeaders;
        });
        void fetch(options.url!, {
          method: options.method,
          headers: outgoing as HeadersInit,
          credentials: options.credentials,
          redirect: 'manual',
          signal: controller.signal,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
        })
          .then((response) => {
            if (controller.signal.aborted) {
              void response.body?.cancel();
              return;
            }
            if (response.status === 0) throw new Error('Opaque transport response');
            const raw: Record<string, string[]> = {};
            response.headers.forEach((value, name) => {
              if (name !== 'set-cookie') raw[name] = [value];
            });
            const cookies = response.headers.getSetCookie();
            if (cookies.length) raw['set-cookie'] = cookies;
            headersReceived?.({ id, url: options.url, responseHeaders: raw }, () => undefined);
            if ([301, 302, 303, 307, 308].includes(response.status)) {
              const filtered = { ...raw };
              delete filtered['set-cookie'];
              request.emit(
                'redirect',
                response.status,
                options.method,
                response.headers.get('location'),
                filtered,
              );
            } else {
              incoming = response.body
                ? Readable.fromWeb(
                    response.body as import('node:stream/web').ReadableStream<Uint8Array>,
                  )
                : Readable.from([]);
              Object.assign(incoming, {
                statusCode: response.status,
                statusMessage: response.statusText,
                rawHeaders: Object.entries(raw).flatMap(([key, values]) =>
                  values.flatMap((value) => [key, value]),
                ),
              });
              request.emit('response', incoming);
            }
          })
          .catch((error) => request.emit('error', error));
      },
    });
    return Object.assign(request, {
      abort() {
        controller.abort();
        incoming?.destroy();
        request.destroy();
      },
    });
  };
}
