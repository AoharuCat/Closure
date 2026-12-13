import { createHash, createHmac } from 'node:crypto';
import type { ObservationFiles } from './files';
import type { ObservationRepository, QueuedObject } from './repository';

export class TransportFault extends Error {
  constructor(
    readonly reason: string,
    readonly retryable: boolean,
    readonly retryAfterMs = 0,
  ) {
    super(reason);
  }
}
export type ObservationFetch = (url: string, init: RequestInit) => Promise<Response>;

/** Destination is main-owned explicit configuration; responses cannot redirect it. */
export function observationEndpoint(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    )
      return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

export class ObservationTransport {
  constructor(
    readonly endpoint: string | undefined,
    private fetch: ObservationFetch,
    private readonly ingestKey?: string,
    private readonly now: () => number = Date.now,
  ) {}
  private async request(
    route: string,
    capability: string,
    signal: AbortSignal,
    method = 'GET',
    body?: string | Uint8Array,
    extraHeaders: Record<string, string> = {},
  ): Promise<Record<string, unknown>> {
    if (!this.endpoint) throw new TransportFault('unconfigured', true);
    const normalizedMethod = method.toUpperCase();
    const trimmedKey = this.ingestKey?.trim();
    const authHeaders: Record<string, string> = {};
    if (trimmedKey && (normalizedMethod === 'POST' || normalizedMethod === 'PUT')) {
      const pathname = new URL(this.endpoint + route).pathname;
      const bodyBytes =
        body === undefined
          ? Buffer.alloc(0)
          : typeof body === 'string'
            ? Buffer.from(body, 'utf8')
            : body;
      const bodySha256 = createHash('sha256').update(bodyBytes).digest('hex');
      const timestamp = String(Math.floor(this.now() / 1000));
      const signature = createHmac('sha256', Buffer.from(trimmedKey, 'utf8'))
        .update(`${normalizedMethod}\n${pathname}\n${timestamp}\n${bodySha256}`, 'utf8')
        .digest('hex');
      authHeaders['X-Closure-Client-Timestamp'] = timestamp;
      authHeaders['X-Closure-Client-Signature'] = signature;
    }
    let response: Response;
    try {
      response = await this.fetch(this.endpoint + route, {
        method,
        signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        credentials: 'omit',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${capability}`,
          ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}),
          ...authHeaders,
          ...extraHeaders,
        },
        body: body as BodyInit | undefined,
      });
    } catch {
      throw new TransportFault(
        signal.aborted ? 'cancelled' : 'network-unavailable',
        !signal.aborted,
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      const retry = [408, 429, 500, 502, 503, 504].includes(response.status);
      const after = response.headers.get('Retry-After');
      const wait = after && /^\d+$/.test(after) ? Number(after) * 1000 : 0;
      throw new TransportFault(`http-${response.status}`, retry, Math.min(86400_000, wait));
    }
    if (response.status === 204) return {};
    const reader = response.body?.getReader();
    if (!reader) throw new TransportFault('invalid-response', false);
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > 64 * 1024) {
          await reader.cancel();
          throw new TransportFault('invalid-response', false);
        }
        chunks.push(next.value);
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
      return parsed as Record<string, unknown>;
    } catch (error) {
      if (error instanceof TransportFault) throw error;
      throw new TransportFault('invalid-response', false);
    }
  }
  async upload(
    row: QueuedObject,
    signal: AbortSignal,
  ): Promise<{ state: 'received' | 'available'; receipt?: string }> {
    // A timed-out POST may already have reached durable storage. Query the same
    // capability-qualified object before replaying the identical sealed envelope.
    if (row.purpose === 'diagnostics' && row.attempts > 1) {
      try {
        const status = await this.request(`/v1/reports/${row.objectId}`, row.capability, signal);
        if (
          status.digest !== row.digest ||
          !['received', 'available'].includes(String(status.state))
        )
          throw new TransportFault('invalid-response', false);
        return {
          state: status.state as 'received' | 'available',
          ...(typeof status.receipt === 'string' ? { receipt: status.receipt.slice(0, 128) } : {}),
        };
      } catch (error) {
        if (!(error instanceof TransportFault) || error.reason !== 'http-404') throw error;
      }
    }
    const result = await this.request(
      row.purpose === 'basic' ? `/v1/basic/${row.objectId}` : '/v1/reports',
      row.capability,
      signal,
      row.purpose === 'basic' ? 'PUT' : 'POST',
      row.payload!,
    );
    if (row.purpose === 'basic') {
      if (!Number.isSafeInteger(result.storedRevision))
        throw new TransportFault('invalid-response', false);
      const revision = (JSON.parse(row.payload!) as { revision: number }).revision;
      if ((result.storedRevision as number) < revision)
        throw new TransportFault('invalid-response', false);
    } else if (result.state !== 'received' && result.state !== 'available')
      throw new TransportFault('invalid-response', false);
    return {
      state: result.state === 'available' ? 'available' : 'received',
      ...(typeof result.receipt === 'string' ? { receipt: result.receipt.slice(0, 128) } : {}),
    };
  }
  async attachments(
    row: QueuedObject,
    repo: ObservationRepository,
    files: ObservationFiles,
    signal: AbortSignal,
    assertPermission: () => void,
  ): Promise<'available' | 'uploaded_unverified'> {
    const manifest = row.manifest!;
    assertPermission();
    await this.request(
      `/v2/reports/${row.objectId}/attachment-bundles`,
      row.capability,
      signal,
      'POST',
      JSON.stringify({ digest: row.manifestDigest, manifest }),
    );
    for (const item of manifest.items) {
      assertPermission();
      const cached = repo
        .files()
        .find((file) => file.attachmentId === item.attachmentId && file.reportId === row.objectId);
      if (!cached) throw new TransportFault('attachment-missing', false);
      const bytes = files.bytes(cached);
      await this.request(
        `/v2/attachment-bundles/${manifest.bundleId}/items/${item.attachmentId}/upload-session`,
        row.capability,
        signal,
        'POST',
      );
      let { offset } = await this.request(
        `/v2/upload-sessions/${item.attachmentId}`,
        row.capability,
        signal,
      );
      if (
        !Number.isSafeInteger(offset) ||
        (offset as number) < 0 ||
        (offset as number) > bytes.length
      )
        throw new TransportFault('invalid-offset', false);
      while ((offset as number) < bytes.length) {
        assertPermission();
        signal.throwIfAborted();
        const start = offset as number,
          end = Math.min(start + 256 * 1024, bytes.length);
        const result = await this.request(
          `/v2/upload-sessions/${item.attachmentId}`,
          row.capability,
          signal,
          'PUT',
          bytes.subarray(start, end),
          {
            'Content-Type': 'application/octet-stream',
            'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}`,
          },
        );
        if (
          !Number.isSafeInteger(result.offset) ||
          (result.offset as number) <= start ||
          (result.offset as number) > end
        )
          throw new TransportFault('invalid-offset', false);
        offset = result.offset;
      }
    }
    assertPermission();
    await this.request(
      `/v2/attachment-bundles/${manifest.bundleId}/complete`,
      row.capability,
      signal,
      'POST',
    );
    return this.attachmentStatus(row, signal);
  }
  async attachmentStatus(
    row: QueuedObject,
    signal: AbortSignal,
  ): Promise<'available' | 'uploaded_unverified'> {
    const status = await this.request(
      `/v2/reports/${row.objectId}/attachment-status`,
      row.capability,
      signal,
    );
    if (
      Array.isArray(status.items) &&
      row.manifest &&
      status.items.length === row.manifest.items.length
    ) {
      const items = status.items as { attachmentId?: unknown; state?: unknown; offset?: unknown }[];
      if (
        new Set(items.map((item) => item.attachmentId)).size !== items.length ||
        !row.manifest.items.every((item) =>
          items.some((received) => received.attachmentId === item.attachmentId),
        )
      )
        throw new TransportFault('invalid-response', false);
      if (items.every((item) => item.state === 'available')) return 'available';
      if (
        items.every((item) =>
          ['uploaded_unverified', 'verifying', 'pending', 'available'].includes(String(item.state)),
        )
      )
        return 'uploaded_unverified';
    }
    throw new TransportFault('attachment-unconfirmed', false);
  }
  async deleteReport(
    row: QueuedObject,
    signal: AbortSignal,
  ): Promise<'deleted' | 'delete_pending'> {
    const result = await this.request(
      row.purpose === 'basic' ? `/v1/basic/${row.objectId}` : `/v1/reports/${row.objectId}`,
      row.capability,
      signal,
      'DELETE',
    );
    if (result.state !== 'deleted' && result.state !== 'delete_pending')
      throw new TransportFault('invalid-response', false);
    return result.state;
  }
}
