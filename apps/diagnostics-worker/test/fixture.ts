import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import {
  canonicalObservabilityJson,
  type AttachmentItem,
} from '../../../packages/shared-contracts/src/contracts/observability';
import { createWorker } from '../src/index';
import {
  sha256,
  type Database,
  type Statement,
  type Env,
  type Fetcher,
  type Result,
} from '../src/platform';
import type { DriveFile } from '../src/drive';

export class SqliteD1 implements Database {
  sql = new DatabaseSync(':memory:');
  constructor() {
    this.sql.exec(readFileSync(new URL('../migrations/0001_intake.sql', import.meta.url), 'utf8'));
  }
  prepare(sql: string): SqliteStatement {
    return new SqliteStatement(this, sql);
  }
  async batch(statements: Statement[]): Promise<Result[]> {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = statements.map((s) => (s as SqliteStatement).execute());
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }
  close(): void {
    this.sql.close();
  }
}
class SqliteStatement implements Statement {
  constructor(
    private db: SqliteD1,
    private sql: string,
    private args: unknown[] = [],
  ) {}
  bind(...args: unknown[]): SqliteStatement {
    return new SqliteStatement(this.db, this.sql, args);
  }
  execute(): Result {
    const rows = this.db.sql.prepare(this.sql).all(...(this.args as SQLInputValue[]));
    const changes = (this.db.sql.prepare('SELECT changes() AS n').get() as { n: number }).n;
    return { results: rows, meta: { changes }, success: true };
  }
  async first<T>(): Promise<T | null> {
    return (this.execute().results[0] as T) ?? null;
  }
  async all<T>(): Promise<Result<T>> {
    return this.execute() as Result<T>;
  }
  async run(): Promise<Result> {
    return this.execute();
  }
}
export const CAP = 'c'.repeat(43),
  WRONG = 'w'.repeat(43),
  ADMIN = 'a'.repeat(43);
export const encoder = new TextEncoder();
const folderId = 'syntheticFolder000';
export class FakeDrive {
  files = new Map<string, { meta: DriveFile; data: Uint8Array }>();
  sessions = new Map<
    string,
    { fileId: string; name: string; mime: string; size: number; data: Uint8Array }
  >();
  calls: { url: string; method: string }[] = [];
  sequence = 0;
  revoked = false;
  privateFolder = true;
  missingChecksum = false;
  wrongParent = false;
  failAfterCommit = false;
  retryChunk = false;
  beforeChunkReturn?: () => Promise<void>;
  onContent?: () => Promise<void>;
  folder(): DriveFile {
    return {
      id: folderId,
      name: 'Diagnostics',
      mimeType: 'application/vnd.google-apps.folder',
      version: '1',
      trashed: false,
      shared: !this.privateFolder,
      ownedByMe: true,
      permissions: [{ type: 'user', role: 'owner' }],
    };
  }
  fetch: Fetcher = async (input, init = {}) => {
    const url = new URL(String(input)),
      method = init.method ?? 'GET';
    this.calls.push({ url: url.pathname, method });
    if (url.hostname === 'oauth2.googleapis.com')
      return Response.json(
        this.revoked ? { error: 'invalid_grant' } : { access_token: 'synthetic-access-token' },
        { status: this.revoked ? 400 : 200 },
      );
    if (new Headers(init.headers).get('authorization') !== 'Bearer synthetic-access-token')
      throw new Error('synthetic auth required');
    if (url.pathname.endsWith('/generateIds'))
      return Response.json({ ids: [`syntheticFile${++this.sequence}`] });
    if (url.hostname !== 'www.googleapis.com') throw new Error('unexpected real network');
    if (url.pathname === '/upload/drive/v3/files') {
      if (method === 'POST') {
        const p = JSON.parse(String(init.body));
        if (this.files.has(p.id)) return new Response(null, { status: 409 });
        const session = `session${this.sessions.size + 1}`;
        this.sessions.set(session, {
          fileId: p.id,
          name: p.name,
          mime: p.mimeType,
          size: Number(new Headers(init.headers).get('x-upload-content-length')),
          data: new Uint8Array(),
        });
        return new Response(null, {
          status: 200,
          headers: {
            location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${session}`,
          },
        });
      }
      const session = this.sessions.get(url.searchParams.get('upload_id')!);
      if (!session) return new Response(null, { status: 404 });
      const range = new Headers(init.headers).get('content-range')!;
      if (range.startsWith('bytes */')) {
        if (session.data.length === session.size) return new Response(null, { status: 200 });
        return new Response(null, {
          status: 308,
          headers: session.data.length ? { range: `bytes=0-${session.data.length - 1}` } : {},
        });
      }
      if (this.retryChunk) {
        this.retryChunk = false;
        return new Response(null, { status: 503 });
      }
      const start = Number(/^bytes (\d+)-/.exec(range)![1]);
      if (start !== session.data.length) throw new Error('offset mismatch in fake upstream');
      const data = init.body as Uint8Array,
        joined = new Uint8Array(start + data.length);
      joined.set(session.data);
      joined.set(data, start);
      session.data = joined;
      if (joined.length === session.size) {
        this.files.set(session.fileId, {
          data: joined,
          meta: {
            id: session.fileId,
            name: session.name,
            mimeType: session.mime,
            size: String(joined.length),
            sha256Checksum: await sha256(joined),
            parents: [folderId],
            trashed: false,
            version: '1',
            shared: false,
            ownedByMe: true,
            permissions: [{ type: 'user', role: 'owner' }],
          },
        });
      }
      if (this.beforeChunkReturn) await this.beforeChunkReturn();
      if (this.failAfterCommit) {
        this.failAfterCommit = false;
        throw new Error('synthetic ambiguous upload timeout token=never-log');
      }
      return new Response(null, {
        status: joined.length === session.size ? 200 : 308,
        headers: joined.length < session.size ? { range: `bytes=0-${joined.length - 1}` } : {},
      });
    }
    const id = url.pathname.split('/').pop()!;
    if (id === folderId) return Response.json(this.folder());
    if (method === 'DELETE') {
      this.files.delete(id);
      return new Response(null, { status: 204 });
    }
    const file = this.files.get(id);
    if (!file) return new Response(null, { status: 404 });
    if (url.searchParams.get('alt') === 'media') {
      if (this.onContent) await this.onContent();
      return new Response(file.data as BodyInit);
    }
    return Response.json({
      ...file.meta,
      ...(this.missingChecksum ? { sha256Checksum: undefined } : {}),
      ...(this.wrongParent ? { parents: ['wrongFolder'] } : {}),
    });
  };
}
export function fixture() {
  const db = new SqliteD1(),
    drive = new FakeDrive(),
    logs: Record<string, unknown>[] = [];
  let time = Date.parse('2026-11-12T12:00:00.000Z');
  const env: Env = {
    DB: db,
    ENABLED: 'true',
    RATE_SECRET: 'synthetic-rate-secret'.repeat(3),
    ADMIN_SECRET: ADMIN,
    DRIVE_ENABLED: 'true',
    DRIVE_CLIENT_ID: 'synthetic-client',
    DRIVE_CLIENT_SECRET: 'synthetic-secret',
    DRIVE_REFRESH_TOKEN: 'synthetic-refresh',
    DRIVE_FOLDER_ID: folderId,
  };
  const worker = createWorker({
    fetcher: drive.fetch,
    now: () => time,
    log: (entry) => logs.push(entry),
  });
  const request = async (
    path: string,
    method = 'GET',
    value?: unknown,
    token = CAP,
    headers: Record<string, string> = {},
  ) => {
    const data =
      value instanceof Uint8Array
        ? value
        : typeof value === 'string'
          ? value
          : value !== undefined
            ? JSON.stringify(value)
            : undefined;
    return worker.fetch(
      new Request('https://synthetic.invalid' + path, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(value !== undefined && !(value instanceof Uint8Array)
            ? { 'content-type': 'application/json' }
            : {}),
          ...headers,
        },
        body: data as BodyInit | undefined,
      }),
      env,
    );
  };
  const report = (id = crypto.randomUUID()) => ({
    schemaVersion: 1,
    policyVersion: 1,
    reportId: id,
    createdAt: new Date(time).toISOString(),
    release: '0.5.0',
    buildId: 'af7ac4df',
    platform: 'windows',
    grantMode: 'once',
    trigger: 'manual',
    code: 'storage_failed',
    source: 'storage',
    severity: 'error',
    outcome: 'failed',
    events: [],
  });
  const seal = async (report: unknown) => ({
    reportId: (report as { reportId: string }).reportId,
    digest: await sha256(canonicalObservabilityJson(report)),
    report,
  });
  const publish = async () => {
    const p = report();
    const r = await request('/v1/reports', 'POST', await seal(p));
    if (r.status !== 201) throw new Error(await r.text());
    return p;
  };
  const bundle = async (
    reportId: string,
    data: Uint8Array = encoder.encode('synthetic reproduction'),
    kind: AttachmentItem['kind'] = 'text',
    mediaType: AttachmentItem['mediaType'] = 'text/plain',
  ) => {
    const item = {
      attachmentId: crypto.randomUUID(),
      kind,
      mediaType,
      bytes: data.length,
      sha256: await sha256(data),
    };
    const manifest = {
      schemaVersion: 2,
      policyVersion: 1,
      bundleId: crypto.randomUUID(),
      reportId,
      createdAt: new Date(time).toISOString(),
      items: [item],
    };
    const sealed = { digest: await sha256(canonicalObservabilityJson(manifest)), manifest };
    const response = await request(`/v2/reports/${reportId}/attachment-bundles`, 'POST', sealed);
    return { item, manifest, sealed, response, data };
  };
  return {
    db,
    drive,
    logs,
    env,
    worker,
    request,
    report,
    seal,
    publish,
    bundle,
    time: () => time,
    advance: (ms: number) => {
      time += ms;
    },
    close: () => db.close(),
  };
}
