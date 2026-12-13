import { fail, Fault, readBounded, type Env, type Fetcher } from './platform';

export const CHUNK = 256 * 1024;
export const MAX_CHUNK = 1024 * 1024;
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable';
const FIELDS =
  'id,name,mimeType,size,sha256Checksum,parents,trashed,version,shared,ownedByMe,permissions(type,role)';
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  sha256Checksum?: string;
  parents?: string[];
  trashed: boolean;
  version: string;
  shared?: boolean;
  ownedByMe?: boolean;
  permissions?: { type: string; role: string }[];
}
export interface Progress {
  offset: number;
  complete: boolean;
}
export class DriveClient {
  private access?: Promise<string>;
  // Native Workers fetch requires the global receiver; an instance method call
  // to a captured bare fetch throws before any outbound I/O.
  constructor(
    private env: Env,
    private fetcher: Fetcher = (input, init) => globalThis.fetch(input, init),
  ) {}
  private async token(): Promise<string> {
    this.access ??= (async () => {
      const {
        DRIVE_CLIENT_ID: id,
        DRIVE_CLIENT_SECRET: secret,
        DRIVE_REFRESH_TOKEN: refresh,
      } = this.env;
      if (!id || !secret || !refresh || !this.env.DRIVE_FOLDER_ID) fail(503, 'drive_unconfigured');
      const response = await this.fetcher('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        body: new URLSearchParams({
          client_id: id!,
          client_secret: secret!,
          refresh_token: refresh!,
          grant_type: 'refresh_token',
        }),
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        fail(503, 'drive_redirect_refused');
      }
      const value = (await response.json()) as { access_token?: string; error?: string };
      if (value.error === 'invalid_grant') fail(503, 'drive_reauthorization_required');
      if (!response.ok || typeof value.access_token !== 'string')
        fail(503, 'drive_oauth_unavailable');
      return value.access_token!;
    })();
    return this.access!;
  }
  private async call(url: string, init: RequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(120_000),
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          Authorization: `Bearer ${await this.token()}`,
        },
      });
    } catch (error) {
      if (error instanceof Fault) throw error;
      fail(503, 'drive_transport_unknown');
    }
    // 308 on resumable PUT is a progress response, not a redirect to follow.
    if (
      response!.status >= 300 &&
      response!.status < 400 &&
      !(response!.status === 308 && init.method === 'PUT')
    ) {
      await response!.body?.cancel();
      fail(503, 'drive_redirect_refused');
    }
    if (response!.status === 401) fail(503, 'drive_reauthorization_required');
    if (response!.status === 429 || response!.status >= 500) fail(503, 'drive_retry_later');
    if (response!.status === 403) fail(503, 'drive_permission_or_quota');
    return response!;
  }
  private id(id: string): string {
    if (!/^[A-Za-z0-9_-]{8,200}$/.test(id)) fail(502, 'drive_invalid_metadata');
    return id;
  }
  private session(uri: string): string {
    const u = new URL(uri);
    if (
      u.protocol !== 'https:' ||
      u.hostname !== 'www.googleapis.com' ||
      u.port ||
      u.username ||
      u.password ||
      u.pathname !== '/upload/drive/v3/files' ||
      !u.searchParams.get('upload_id') ||
      u.hash
    )
      fail(502, 'drive_invalid_session');
    return uri;
  }
  async generateId(): Promise<string> {
    const r = await this.call(`${API}/files/generateIds?count=1&space=drive&type=files`);
    if (!r.ok) fail(503, 'drive_id_unavailable');
    const v = (await r.json()) as { ids?: string[] };
    if (!v.ids?.[0]) fail(502, 'drive_invalid_metadata');
    return this.id(v.ids![0]);
  }
  async metadata(id: string): Promise<DriveFile | null> {
    const r = await this.call(`${API}/files/${this.id(id)}?fields=${encodeURIComponent(FIELDS)}`);
    if (r.status === 404) return null;
    if (!r.ok) fail(503, 'drive_metadata_unavailable');
    return (await r.json()) as DriveFile;
  }
  async assertPrivateFolder(): Promise<void> {
    const f = await this.metadata(this.env.DRIVE_FOLDER_ID!);
    if (!f || f.mimeType !== 'application/vnd.google-apps.folder' || f.trashed)
      fail(503, 'drive_folder_invalid');
    this.assertPrivate(f!);
  }
  assertPrivate(f: DriveFile): void {
    // Fail closed when privacy cannot be established. No anyone/domain/editor links.
    if (
      f.shared !== false ||
      f.ownedByMe !== true ||
      !f.permissions?.length ||
      f.permissions.some((p) => p.type !== 'user' || p.role !== 'owner')
    )
      fail(503, 'drive_not_private');
  }
  async createSession(
    id: string,
    name: string,
    mime: string,
    size: number,
  ): Promise<string | null> {
    const r = await this.call(UPLOAD, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Upload-Content-Type': mime,
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify({
        id: this.id(id),
        name,
        mimeType: mime,
        parents: [this.env.DRIVE_FOLDER_ID],
      }),
    });
    // An ambiguous previous create completed: caller verifies the SAME pre-generated ID.
    if (r.status === 409) return null;
    if (!r.ok || !r.headers.get('location')) fail(503, 'drive_session_unavailable');
    return this.session(r.headers.get('location')!);
  }
  private progress(r: Response, total: number): Progress {
    if (r.status === 404 || r.status === 410) fail(409, 'drive_session_expired');
    if (r.status === 200 || r.status === 201) return { offset: total, complete: true };
    if (r.status !== 308) fail(503, 'drive_upload_unknown');
    const range = r.headers.get('range');
    if (!range) return { offset: 0, complete: false };
    const match = /^bytes=0-(\d+)$/.exec(range);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) >= total)
      fail(502, 'drive_invalid_offset');
    return { offset: Number(match![1]) + 1, complete: false };
  }
  async status(uri: string, total: number): Promise<Progress> {
    return this.progress(
      await this.call(this.session(uri), {
        method: 'PUT',
        headers: {
          'Content-Length': '0',
          'Content-Range': `bytes */${total}`,
        },
      }),
      total,
    );
  }
  async chunk(uri: string, data: Uint8Array, start: number, total: number): Promise<Progress> {
    const end = start + data.byteLength;
    if (
      !Number.isSafeInteger(start) ||
      start < 0 ||
      !data.byteLength ||
      end > total ||
      data.byteLength > MAX_CHUNK ||
      (end < total && data.byteLength % CHUNK !== 0)
    )
      fail(400, 'invalid_chunk');
    return this.progress(
      await this.call(this.session(uri), {
        method: 'PUT',
        headers: {
          'Content-Length': String(data.byteLength),
          'Content-Range': `bytes ${start}-${end - 1}/${total}`,
        },
        body: data as BodyInit,
      }),
      total,
    );
  }
  async content(id: string, size: number): Promise<Uint8Array> {
    const r = await this.call(`${API}/files/${this.id(id)}?alt=media`);
    if (!r.ok) fail(503, 'drive_content_unavailable');
    const bytes = await readBounded(r.body, size);
    if (bytes.byteLength !== size) fail(422, 'attachment_size_mismatch');
    return bytes;
  }
  async delete(id: string): Promise<void> {
    const r = await this.call(`${API}/files/${this.id(id)}`, { method: 'DELETE' });
    if (r.status !== 204 && r.status !== 404) fail(503, 'drive_delete_pending');
  }
}
