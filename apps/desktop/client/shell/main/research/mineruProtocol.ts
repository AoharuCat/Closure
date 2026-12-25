/** MinerU protocol boundary. Persistence, retry policy and publication belong to the caller. */
import { createHash } from 'node:crypto';
import {
  isBlockedSelfHostedHost,
  MINERU_LOCAL_VERSION,
  MINERU_SUPPORTED_LOCAL_VERSIONS,
  type MineruSupportedLocalVersion,
} from '@closure/shared-contracts';
import { netFetch, readBodyWithCap } from './netFetch';
import { assertPublicHttpUrl } from '@closure/shell-core/research/netGuard';

export const MINERU_HOSTED_ORIGIN = 'https://mineru.net';
const JSON_CAP = 8 * 1024 * 1024;
const SOURCE_CAP = 200 * 1024 * 1024;
export type MineruRawObject = Record<string, unknown>;
type MineruTaskRemote<M extends 'local' | 'self_hosted'> = {
  mode: M;
  baseUrl: string;
  taskId: string;
  fileId?: string;
  fileName: string;
  resultUrl: string;
};
export type MineruRemoteIdentity =
  | MineruTaskRemote<'local'>
  | MineruTaskRemote<'self_hosted'>
  | { mode: 'online'; batchId: string; dataId: string; fileName: string };
/** `execution-completed` is NOT persisted/imported/full-page extraction success. */
export interface MineruLocalUpload {
  remote: Extract<MineruRemoteIdentity, { mode: 'local' | 'self_hosted' }>;
  url: string;
  headers: Record<string, string>;
  expiresAt: number;
}
export type MineruProtocolResult =
  | {
      state: 'upload-required';
      remote: Extract<MineruRemoteIdentity, { mode: 'local' | 'self_hosted' }>;
      upload: MineruLocalUpload;
      raw: MineruRawObject;
    }
  | { state: 'pending'; remote: MineruRemoteIdentity; raw: MineruRawObject }
  | {
      state: 'execution-completed' | 'partial';
      remote?: MineruRemoteIdentity;
      raw: MineruRawObject;
      coverage: 'unknown';
      files: readonly unknown[];
      zipUrl?: string;
    }
  | { state: 'failed' | 'canceled'; remote?: MineruRemoteIdentity; raw: MineruRawObject }
  | {
      state: 'submission-unknown';
      reason: 'transport' | 'http' | 'protocol';
      remote?: MineruRemoteIdentity;
      httpStatus?: number;
      apiCode?: string | number;
    }
  | {
      state: 'unavailable';
      reason: 'transport' | 'http' | 'protocol' | 'aborted';
      remote?: MineruRemoteIdentity;
      httpStatus?: number;
      apiCode?: string | number;
    };

export interface MineruProtocolRequest {
  url: string;
  method: 'POST' | 'GET' | 'PUT';
  headers: Record<string, string>;
  body?: RequestInit['body'];
  /** Only the exact initial URL is permitted; credential redirects are refused. */
  publicTarget: boolean;
  maxBytes: number;
  signal?: AbortSignal;
  timeoutMs: number;
}
export interface MineruProtocolResponse {
  status: number;
  bytes: Uint8Array;
}
export type MineruProtocolTransport = (
  request: MineruProtocolRequest,
) => Promise<MineruProtocolResponse>;
export interface MineruProtocolOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  transport?: MineruProtocolTransport;
}

function object(value: unknown): MineruRawObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as MineruRawObject)
    : undefined;
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}
function json(bytes: Uint8Array): MineruRawObject {
  const parsed = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  if (!parsed) throw new Error('invalid-json-object');
  return parsed;
}
function cleanUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('invalid-url');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new Error('invalid-url');
  return url;
}
function localBase(raw: string): string {
  const url = cleanUrl(raw);
  if (
    !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
    url.pathname !== '/' ||
    url.search
  )
    throw new Error('local-loopback-required');
  return url.origin;
}
function selfHostedBase(raw: string): { base: string; origin: string; basePath: string } {
  const url = cleanUrl(raw);
  if (!url.hostname || isBlockedSelfHostedHost(url.hostname) || url.search)
    throw new Error('invalid-self-hosted-url');
  const basePath = url.pathname.replace(/\/+$/, '');
  return { base: `${url.origin}${basePath}`, origin: url.origin, basePath };
}
function selfHostedAuthHeaders(authToken?: string, contentType?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (contentType) headers['Content-Type'] = contentType;
  if (authToken !== undefined) {
    if (!text(authToken) || /[\r\n]/.test(authToken)) throw new Error('invalid-key');
    headers.Authorization = `Bearer ${authToken}`;
  }
  return headers;
}
function remoteId(value: unknown): value is string {
  return text(value) && value !== '.' && value !== '..';
}
function localResult(base: string, taskId: string): string {
  if (!remoteId(taskId)) throw new Error('invalid-local-identity');
  return `${base}/v1/tasks/${encodeURIComponent(taskId)}`;
}
function hostedHeaders(key: string): Record<string, string> {
  if (!text(key) || /[\r\n]/.test(key)) throw new Error('invalid-key');
  return { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
}
function definitivePreAdmissionRejection(status: number): boolean {
  // These statuses are returned after the server rejected the request without
  // admitting work. 408/425 and 5xx can leave a server-side effect unknown.
  return new Set([400, 401, 403, 404, 405, 406, 413, 415, 422, 429]).has(status);
}
function validateSource(bytes: Uint8Array, fileName: string): void {
  validateFileName(fileName);
  if (!bytes.byteLength || bytes.byteLength > SOURCE_CAP) throw new Error('invalid-source');
}
function validateFileName(fileName: string): void {
  // Align with MinerU 4.2.3 TaskFileInput.file_name (validate_parse_filename):
  // 1..1024-char logical basename, no '/', '\', ':', Unicode Cc control chars, or '.' / '..'.
  if (
    !text(fileName) ||
    fileName.length > 1024 ||
    fileName === '.' ||
    fileName === '..' ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f-\u009f/\\:]/.test(fileName)
  ) {
    throw new Error('invalid-source-name');
  }
}

/** netFetch's headers deadline alone does not cover body reads; retain our own deadline. */
export const mineruProtocolTransport: MineruProtocolTransport = async (request) => {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.signal?.aborted) controller.abort();
  request.signal?.addEventListener('abort', abort, { once: true });
  let response: Response | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const canceled = new Promise<never>((_resolve, reject) => {
    const stop = () => reject(new Error('mineru-request-aborted'));
    controller.signal.addEventListener('abort', stop, { once: true });
    if (controller.signal.aborted) stop();
  });
  try {
    timer = setTimeout(abort, request.timeoutMs);
    const work = async (): Promise<MineruProtocolResponse> => {
      response = await netFetch(
        request.url,
        {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
          credentials: 'omit',
        },
        {
          signal: controller.signal,
          timeoutMs: request.timeoutMs,
          strictRedirect: true,
          guard: async (hop) => {
            if (hop !== request.url) throw new Error('mineru-redirect-refused');
            if (request.publicTarget) await assertPublicHttpUrl(hop);
          },
        },
      );
      if (controller.signal.aborted) throw new Error('mineru-request-aborted');
      // netFetch releases its external listener at headers. A signal-bound pipe
      // propagates our body deadline to the original stream while reusing its cap reader.
      const bodyResponse = response.body
        ? new Response(
            response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), {
              signal: controller.signal,
            }),
            { headers: response.headers },
          )
        : response;
      const bytes = await readBodyWithCap(bodyResponse, request.maxBytes, request.url);
      if (controller.signal.aborted) throw new Error('mineru-request-aborted');
      return { status: response.status, bytes };
    };
    return await Promise.race([work(), canceled]);
  } catch {
    // netFetch/body-cap failures include URLs. Never expose those private details.
    throw new Error('mineru-transport-failure');
  } finally {
    if (timer) clearTimeout(timer);
    request.signal?.removeEventListener('abort', abort);
    if (controller.signal.aborted) {
      try {
        void response?.body?.cancel().catch(() => undefined);
      } catch {
        /* release without extending deadline */
      }
    }
  }
};

function validateOptions(opts: MineruProtocolOptions): void {
  if (
    opts.timeoutMs !== undefined &&
    (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs < 1 || opts.timeoutMs > 3_600_000)
  )
    throw new Error('invalid-timeout');
  if (opts.transport !== undefined && typeof opts.transport !== 'function')
    throw new Error('invalid-transport');
}

async function request(
  input: Omit<MineruProtocolRequest, 'signal' | 'timeoutMs'>,
  opts: MineruProtocolOptions,
): Promise<MineruProtocolResponse> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_630_000)
    throw new Error('invalid-timeout');
  if (opts.signal?.aborted) throw new Error('aborted-before-request');
  const result = await (opts.transport ?? mineruProtocolTransport)({
    ...input,
    timeoutMs,
    signal: opts.signal,
  });
  if (opts.signal?.aborted) throw new Error('aborted-after-request');
  if (result.bytes.byteLength > input.maxBytes) throw new Error('oversize-response');
  return result;
}
function unavailable(
  opts: MineruProtocolOptions,
  remote?: MineruRemoteIdentity,
): MineruProtocolResult {
  return {
    state: 'unavailable',
    reason: opts.signal?.aborted ? 'aborted' : 'transport',
    ...(remote ? { remote } : {}),
  };
}

/** MinerU 4.4.6 Tasks v1 JSON contract (backward-compatible with 4.1.3 & 4.2.3 local manifests). */
export { MINERU_LOCAL_VERSION, MINERU_SUPPORTED_LOCAL_VERSIONS, type MineruSupportedLocalVersion };
export const MINERU_LOCAL_COMMIT = 'cba4f4dad1c386f13065be832e3321cb0d1ae095';
function tasksUpload(
  raw: unknown,
  remote: Extract<MineruRemoteIdentity, { mode: 'local' | 'self_hosted' }>,
  origin: string,
  basePath: string,
): MineruLocalUpload {
  const value = object(raw);
  if (
    !remote.fileId ||
    !value ||
    !text(value.url) ||
    !object(value.headers) ||
    !Number.isSafeInteger(value.expires_at) ||
    Number(value.expires_at) <= 0
  )
    throw new Error('invalid-upload-action');
  const url = cleanUrl(value.url);
  // Same-origin enforcement: a response cannot turn a local/self-hosted parse into an upload to another origin.
  if (
    url.origin !== origin ||
    url.pathname !==
      `${basePath}/v1/tasks/${encodeURIComponent(remote.taskId)}/uploads/${encodeURIComponent(remote.fileId)}` ||
    url.search
  )
    throw new Error('invalid-upload-action');
  const headers: Record<string, string> = {};
  for (const [key, val] of Object.entries(value.headers as MineruRawObject)) {
    if (
      !/^[A-Za-z0-9-]+$/.test(key) ||
      typeof val !== 'string' ||
      /[\r\n]/.test(val) ||
      ['host', 'cookie', 'proxy-authorization', 'authorization'].includes(key.toLowerCase())
    )
      throw new Error('invalid-upload-headers');
    headers[key] = val;
  }
  return { remote, url: url.href, headers, expiresAt: Number(value.expires_at) };
}
function decodeTasksResponse(
  mode: 'local' | 'self_hosted',
  body: MineruRawObject,
  status: number,
  base: string,
  origin: string,
  basePath: string,
  existing?: Extract<MineruRemoteIdentity, { mode: 'local' | 'self_hosted' }>,
  fileName?: string,
): MineruProtocolResult {
  const validFiles = Array.isArray(body.files) && body.files.length === 1;
  const file = validFiles ? object((body.files as unknown[])[0]) : undefined;
  // Keep a trustworthy Tasks identity even when a creation receipt is incomplete.
  // Its only recovery operation is GET; an absent file identity never permits POST.
  const taskId = existing?.taskId ?? (remoteId(body.task_id) ? body.task_id : undefined);
  const name = existing?.fileName ?? fileName;
  const remote =
    taskId && name
      ? {
          mode,
          baseUrl: base,
          taskId,
          fileName: name,
          resultUrl: localResult(base, taskId),
          ...(existing?.fileId ? { fileId: existing.fileId } : {}),
          ...(file && remoteId(file.file_id) && file.file_name === name
            ? { fileId: file.file_id }
            : {}),
        }
      : existing;
  const invalid = (): MineruProtocolResult => ({
    state: 'unavailable',
    reason: 'protocol',
    ...(remote ? { remote } : {}),
  });
  if (
    !remote ||
    !remote.fileId ||
    !file ||
    body.task_id !== remote.taskId ||
    file.file_id !== remote.fileId ||
    file.file_name !== remote.fileName ||
    (fileName !== undefined && file.file_name !== fileName) ||
    (existing &&
      (existing.mode !== remote.mode ||
        existing.taskId !== remote.taskId ||
        (existing.fileId !== undefined && existing.fileId !== remote.fileId) ||
        existing.fileName !== remote.fileName))
  )
    return invalid();
  if (status !== 200 && status !== 202)
    return { state: 'unavailable', reason: 'http', httpStatus: status, remote };
  if (
    !['waiting-file', 'pending', 'running', 'completed', 'partial', 'failed', 'canceled'].includes(
      String(body.status),
    )
  )
    return invalid();
  // Creation receipts are not result envelopes, even if work already finished.
  if (status === 202) {
    if (file.status === 'waiting-file' && file.upload !== undefined) {
      try {
        return {
          state: 'upload-required',
          remote,
          upload: tasksUpload(file.upload, remote, origin, basePath),
          raw: body,
        };
      } catch {
        return invalid();
      }
    }
    return { state: 'pending', remote, raw: body };
  }
  if (file.status === 'failed' || file.status === 'canceled')
    return { state: file.status, remote, raw: body };
  if (file.status === 'waiting-file' && file.upload !== undefined) {
    try {
      return {
        state: 'upload-required',
        remote,
        upload: tasksUpload(file.upload, remote, origin, basePath),
        raw: body,
      };
    } catch {
      return invalid();
    }
  }
  if (['waiting-file', 'pending', 'running'].includes(String(file.status)))
    return { state: 'pending', remote, raw: body };
  if (file.status !== 'completed') return invalid();
  const parse = object(file.parse);
  if (
    !parse ||
    !['flash', 'basic', 'standard', 'advanced'].includes(String(parse.tier)) ||
    !text(file.result_url)
  )
    return invalid();
  let result: URL;
  try {
    result = cleanUrl(file.result_url);
  } catch {
    return invalid();
  }
  if (
    result.origin !== origin ||
    result.pathname !== `${basePath}/v1/files/${encodeURIComponent(remote.fileId)}/content` ||
    result.search
  )
    return invalid();
  return {
    state: body.status === 'partial' ? 'partial' : 'execution-completed',
    remote,
    raw: body,
    files: [file],
    zipUrl: result.href,
    coverage: 'unknown',
  };
}
export interface MineruLocalInput {
  baseUrl: string;
  bytes: Uint8Array;
  fileName: string;
  tier: 'flash' | 'basic' | 'standard' | 'advanced';
  ocrMode: 'auto' | 'ocr' | 'txt';
  outputFormats: readonly ('default' | 'docx' | 'html' | 'latex')[];
  pageRange?: string;
}
/** One JSON creation. Unknown creation is NEVER replayed; caller journals intent first. */
export async function submitMineruLocal(
  input: MineruLocalInput,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  const base = localBase(input.baseUrl);
  validateSource(input.bytes, input.fileName);
  if (
    !['flash', 'basic', 'standard', 'advanced'].includes(input.tier) ||
    !['auto', 'ocr', 'txt'].includes(input.ocrMode) ||
    !input.outputFormats.length ||
    input.outputFormats.some((value) => !['default', 'docx', 'html', 'latex'].includes(value))
  )
    throw new Error('invalid-local-options');
  if (opts.signal?.aborted) return unavailable(opts);
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: `${base}/v1/tasks`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: [
            {
              file_name: input.fileName,
              bytes: input.bytes.byteLength,
              sha256sum: createHash('sha256').update(input.bytes).digest('hex'),
            },
          ],
          tier: input.tier,
          ocr_mode: input.ocrMode,
          page_range: input.pageRange ?? 'all',
          output_formats: [...input.outputFormats],
        }),
        publicTarget: false,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return { state: 'submission-unknown', reason: 'transport' };
  }
  try {
    const decoded = decodeTasksResponse(
      'local',
      json(response.bytes),
      response.status,
      base,
      base,
      '',
      undefined,
      input.fileName,
    );
    if (decoded.state !== 'unavailable') return decoded;
    return !decoded.remote && definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status }
      : {
          state: 'submission-unknown',
          reason: decoded.reason === 'http' || response.status >= 300 ? 'http' : 'protocol',
          httpStatus: response.status,
          ...(decoded.remote ? { remote: decoded.remote } : {}),
        };
  } catch {
    return definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status }
      : { state: 'submission-unknown', reason: 'protocol' };
  }
}
export async function resumeMineruLocal(
  remote: Extract<MineruRemoteIdentity, { mode: 'local' }>,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  const base = localBase(remote.baseUrl);
  if (
    !remoteId(remote.taskId) ||
    (remote.fileId !== undefined && !remoteId(remote.fileId)) ||
    !text(remote.fileName) ||
    remote.resultUrl !== localResult(base, remote.taskId)
  )
    throw new Error('invalid-local-identity');
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: remote.resultUrl,
        method: 'GET',
        headers: {},
        publicTarget: false,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return unavailable(opts, remote);
  }
  if (response.status !== 200)
    return { state: 'unavailable', reason: 'http', httpStatus: response.status, remote };
  try {
    return decodeTasksResponse('local', json(response.bytes), 200, base, base, '', remote);
  } catch {
    return { state: 'unavailable', reason: 'protocol', remote };
  }
}
/** Returned upload action only. Lost PUT responses are reconciled with Tasks GET. */
export async function uploadMineruLocal(
  upload: MineruLocalUpload,
  bytes: Uint8Array,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  validateSource(bytes, upload.remote.fileName);
  const base = localBase(upload.remote.baseUrl);
  tasksUpload(
    { url: upload.url, headers: upload.headers, expires_at: upload.expiresAt },
    upload.remote,
    base,
    '',
  );
  if (upload.expiresAt <= Date.now() / 1000)
    return { state: 'unavailable', reason: 'protocol', remote: upload.remote };
  if (opts.signal?.aborted) return unavailable(opts, upload.remote);
  try {
    const response = await request(
      {
        url: upload.url,
        method: 'PUT',
        headers: upload.headers,
        body: new Uint8Array(bytes),
        publicTarget: false,
        maxBytes: JSON_CAP,
      },
      opts,
    );
    if (response.status >= 200 && response.status < 300)
      return { state: 'pending', remote: upload.remote, raw: {} };
    return definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status, remote: upload.remote }
      : {
          state: 'submission-unknown',
          reason: 'http',
          httpStatus: response.status,
          remote: upload.remote,
        };
  } catch {
    return { state: 'submission-unknown', reason: 'transport', remote: upload.remote };
  }
}
/** Local Files ZIP download is private and never follows a result to another origin. */
export async function fetchMineruLocalArtifact(
  remote: Extract<MineruRemoteIdentity, { mode: 'local' }>,
  url: string,
  maxBytes: number,
  opts: MineruProtocolOptions = {},
): Promise<Uint8Array> {
  const base = localBase(remote.baseUrl),
    parsed = cleanUrl(url);
  if (
    !remote.fileId ||
    parsed.origin !== base ||
    parsed.pathname !== `/v1/files/${encodeURIComponent(remote.fileId)}/content` ||
    parsed.search ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 512 * 1024 * 1024
  )
    throw new Error('invalid-artifact-request');
  try {
    const response = await request(
      { url: parsed.href, method: 'GET', headers: {}, publicTarget: false, maxBytes },
      opts,
    );
    if (response.status !== 200) throw new Error('artifact-http');
    return response.bytes;
  } catch {
    throw new Error('mineru-artifact-fetch-failed');
  }
}

/** Self-hosted MinerU 4.2 Tasks JSON client (explicitly configured local/LAN HTTP endpoint + optional Bearer token). */
export async function submitMineruSelfHosted(
  input: MineruLocalInput,
  authToken?: string,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  const { base, origin, basePath } = selfHostedBase(input.baseUrl);
  const headers = selfHostedAuthHeaders(authToken, 'application/json');
  validateSource(input.bytes, input.fileName);
  if (
    !['flash', 'basic', 'standard', 'advanced'].includes(input.tier) ||
    !['auto', 'ocr', 'txt'].includes(input.ocrMode) ||
    !input.outputFormats.length ||
    input.outputFormats.some((value) => !['default', 'docx', 'html', 'latex'].includes(value))
  )
    throw new Error('invalid-local-options');
  if (opts.signal?.aborted) return unavailable(opts);
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: `${base}/v1/tasks`,
        method: 'POST',
        headers,
        body: JSON.stringify({
          files: [
            {
              file_name: input.fileName,
              bytes: input.bytes.byteLength,
              sha256sum: createHash('sha256').update(input.bytes).digest('hex'),
            },
          ],
          tier: input.tier,
          ocr_mode: input.ocrMode,
          page_range: input.pageRange ?? 'all',
          output_formats: [...input.outputFormats],
        }),
        publicTarget: false,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return { state: 'submission-unknown', reason: 'transport' };
  }
  try {
    const decoded = decodeTasksResponse(
      'self_hosted',
      json(response.bytes),
      response.status,
      base,
      origin,
      basePath,
      undefined,
      input.fileName,
    );
    if (decoded.state !== 'unavailable') return decoded;
    return !decoded.remote && definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status }
      : {
          state: 'submission-unknown',
          reason: decoded.reason === 'http' || response.status >= 300 ? 'http' : 'protocol',
          httpStatus: response.status,
          ...(decoded.remote ? { remote: decoded.remote } : {}),
        };
  } catch {
    return definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status }
      : { state: 'submission-unknown', reason: 'protocol' };
  }
}

export async function resumeMineruSelfHosted(
  remote: Extract<MineruRemoteIdentity, { mode: 'self_hosted' }>,
  authToken?: string,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  const { base, origin, basePath } = selfHostedBase(remote.baseUrl);
  const headers = selfHostedAuthHeaders(authToken);
  if (
    !remoteId(remote.taskId) ||
    (remote.fileId !== undefined && !remoteId(remote.fileId)) ||
    !text(remote.fileName) ||
    remote.resultUrl !== localResult(base, remote.taskId)
  )
    throw new Error('invalid-local-identity');
  let response: MineruProtocolResponse;
  try {
    response = await request(
      { url: remote.resultUrl, method: 'GET', headers, publicTarget: false, maxBytes: JSON_CAP },
      opts,
    );
  } catch {
    return unavailable(opts, remote);
  }
  if (response.status !== 200)
    return { state: 'unavailable', reason: 'http', httpStatus: response.status, remote };
  try {
    return decodeTasksResponse(
      'self_hosted',
      json(response.bytes),
      200,
      base,
      origin,
      basePath,
      remote,
    );
  } catch {
    return { state: 'unavailable', reason: 'protocol', remote };
  }
}

export async function uploadMineruSelfHosted(
  upload: MineruLocalUpload,
  bytes: Uint8Array,
  authToken?: string,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  validateSource(bytes, upload.remote.fileName);
  const { origin, basePath } = selfHostedBase(upload.remote.baseUrl);
  const validated = tasksUpload(
    { url: upload.url, headers: upload.headers, expires_at: upload.expiresAt },
    upload.remote,
    origin,
    basePath,
  );
  const authHeaders = selfHostedAuthHeaders(authToken);
  if (upload.expiresAt <= Date.now() / 1000)
    return { state: 'unavailable', reason: 'protocol', remote: upload.remote };
  if (opts.signal?.aborted) return unavailable(opts, upload.remote);
  try {
    const response = await request(
      {
        url: validated.url,
        method: 'PUT',
        headers: { ...validated.headers, ...authHeaders },
        body: new Uint8Array(bytes),
        publicTarget: false,
        maxBytes: JSON_CAP,
      },
      opts,
    );
    if (response.status >= 200 && response.status < 300)
      return { state: 'pending', remote: upload.remote, raw: {} };
    return definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status, remote: upload.remote }
      : {
          state: 'submission-unknown',
          reason: 'http',
          httpStatus: response.status,
          remote: upload.remote,
        };
  } catch {
    return { state: 'submission-unknown', reason: 'transport', remote: upload.remote };
  }
}

export async function fetchMineruSelfHostedArtifact(
  remote: Extract<MineruRemoteIdentity, { mode: 'self_hosted' }>,
  url: string,
  maxBytes: number,
  authToken?: string,
  opts: MineruProtocolOptions = {},
): Promise<Uint8Array> {
  const { origin, basePath } = selfHostedBase(remote.baseUrl);
  const headers = selfHostedAuthHeaders(authToken);
  const parsed = cleanUrl(url);
  if (
    !remote.fileId ||
    parsed.origin !== origin ||
    parsed.pathname !== `${basePath}/v1/files/${encodeURIComponent(remote.fileId)}/content` ||
    parsed.search ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 512 * 1024 * 1024
  )
    throw new Error('invalid-artifact-request');
  try {
    const response = await request(
      { url: parsed.href, method: 'GET', headers, publicTarget: false, maxBytes },
      opts,
    );
    if (response.status !== 200) throw new Error('artifact-http');
    return response.bytes;
  } catch {
    throw new Error('mineru-artifact-fetch-failed');
  }
}

export interface MineruHostedUpload {
  remote: Extract<MineruRemoteIdentity, { mode: 'online' }>;
  uploadUrl: string;
}
export type MineruHostedPreparation =
  | { state: 'upload-prepared'; upload: MineruHostedUpload; raw: MineruRawObject }
  | Extract<MineruProtocolResult, { state: 'submission-unknown' | 'unavailable' }>;
export interface MineruHostedInput {
  fileName: string;
  dataId: string;
  modelVersion: 'pipeline' | 'vlm';
  isOcr: boolean;
  enableFormula: boolean;
  enableTable: boolean;
  language: string;
  pageRanges?: string;
}
/** Caller durably saves returned batch + URL BEFORE attempting PUT. */
export async function prepareMineruHosted(
  input: MineruHostedInput,
  key: string,
  opts: MineruProtocolOptions = {},
): Promise<MineruHostedPreparation> {
  validateOptions(opts);
  validateFileName(input.fileName);
  if (
    !/^[A-Za-z0-9_.-]{1,128}$/.test(input.dataId) ||
    !['pipeline', 'vlm'].includes(input.modelVersion)
  )
    throw new Error('invalid-hosted-options');
  const headers = hostedHeaders(key);
  if (opts.signal?.aborted) return { state: 'unavailable', reason: 'aborted' };
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: `${MINERU_HOSTED_ORIGIN}/api/v4/file-urls/batch`,
        method: 'POST',
        headers,
        body: JSON.stringify({
          files: [
            {
              name: input.fileName,
              data_id: input.dataId,
              is_ocr: input.isOcr,
              ...(input.pageRanges === undefined ? {} : { page_ranges: input.pageRanges }),
            },
          ],
          model_version: input.modelVersion,
          enable_formula: input.enableFormula,
          enable_table: input.enableTable,
          language: input.language,
        }),
        publicTarget: true,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return { state: 'submission-unknown', reason: 'transport' };
  }
  try {
    const raw = json(response.bytes),
      data = object(raw.data);
    const remote =
      data && remoteId(data.batch_id)
        ? {
            mode: 'online' as const,
            batchId: data.batch_id,
            dataId: input.dataId,
            fileName: input.fileName,
          }
        : undefined;
    const known = remote ? { remote } : {};
    if (response.status !== 200 || raw.code !== 0) {
      const details = {
        httpStatus: response.status,
        ...known,
        ...(typeof raw.code === 'number' || typeof raw.code === 'string'
          ? { apiCode: raw.code }
          : {}),
      };
      return !remote && definitivePreAdmissionRejection(response.status)
        ? { state: 'unavailable', reason: 'http', ...details }
        : { state: 'submission-unknown', reason: 'http', ...details };
    }
    if (
      !data ||
      !remoteId(data.batch_id) ||
      !Array.isArray(data.file_urls) ||
      data.file_urls.length !== 1 ||
      !text(data.file_urls[0])
    )
      return { state: 'submission-unknown', reason: 'protocol', ...known };
    let uploadUrl: URL;
    try {
      uploadUrl = cleanUrl(data.file_urls[0]);
    } catch {
      return { state: 'submission-unknown', reason: 'protocol', ...known };
    }
    if (uploadUrl.protocol !== 'https:')
      return { state: 'submission-unknown', reason: 'protocol', ...known };
    return {
      state: 'upload-prepared',
      raw,
      upload: {
        uploadUrl: uploadUrl.href,
        remote: {
          mode: 'online',
          batchId: data.batch_id,
          dataId: input.dataId,
          fileName: input.fileName,
        },
      },
    };
  } catch {
    return definitivePreAdmissionRejection(response.status)
      ? { state: 'unavailable', reason: 'http', httpStatus: response.status }
      : { state: 'submission-unknown', reason: 'protocol' };
  }
}

/** No API key parameter by construction. An uncertain PUT must reconcile the saved batch. */
export async function uploadMineruHosted(
  upload: MineruHostedUpload,
  bytes: Uint8Array,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  validateHostedIdentity(upload.remote);
  validateSource(bytes, upload.remote.fileName);
  const url = cleanUrl(upload.uploadUrl);
  if (url.protocol !== 'https:') throw new Error('insecure-upload');
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: url.href,
        method: 'PUT',
        headers: {},
        body: new Uint8Array(bytes),
        publicTarget: true,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return { state: 'submission-unknown', reason: 'transport', remote: upload.remote };
  }
  if (response.status >= 200 && response.status < 300)
    return { state: 'pending', remote: upload.remote, raw: {} };
  return definitivePreAdmissionRejection(response.status)
    ? { state: 'unavailable', reason: 'http', remote: upload.remote, httpStatus: response.status }
    : {
        state: 'submission-unknown',
        reason: 'http',
        remote: upload.remote,
        httpStatus: response.status,
      };
}

function validateHostedIdentity(remote: Extract<MineruRemoteIdentity, { mode: 'online' }>): void {
  if (!remoteId(remote.batchId) || !text(remote.dataId) || !text(remote.fileName))
    throw new Error('invalid-hosted-identity');
}

export async function resumeMineruHosted(
  remote: Extract<MineruRemoteIdentity, { mode: 'online' }>,
  key: string,
  opts: MineruProtocolOptions = {},
): Promise<MineruProtocolResult> {
  validateOptions(opts);
  validateHostedIdentity(remote);
  const headers = hostedHeaders(key);
  let response: MineruProtocolResponse;
  try {
    response = await request(
      {
        url: `${MINERU_HOSTED_ORIGIN}/api/v4/extract-results/batch/${encodeURIComponent(remote.batchId)}`,
        method: 'GET',
        headers,
        publicTarget: true,
        maxBytes: JSON_CAP,
      },
      opts,
    );
  } catch {
    return unavailable(opts, remote);
  }
  if (response.status !== 200) {
    let apiCode: string | number | undefined;
    try {
      const raw = json(response.bytes);
      if (typeof raw.code === 'number' || typeof raw.code === 'string') apiCode = raw.code;
    } catch {
      /* An invalid error body cannot erase the actual HTTP failure. */
    }
    return {
      state: 'unavailable',
      reason: 'http',
      remote,
      httpStatus: response.status,
      ...(apiCode === undefined ? {} : { apiCode }),
    };
  }
  try {
    const raw = json(response.bytes),
      data = object(raw.data);
    if (raw.code !== 0)
      return typeof raw.code === 'number' || typeof raw.code === 'string'
        ? {
            state: 'unavailable',
            reason: 'http',
            remote,
            httpStatus: response.status,
            apiCode: raw.code,
          }
        : { state: 'unavailable', reason: 'protocol', remote };
    if (!data || data.batch_id !== remote.batchId || !Array.isArray(data.extract_result))
      return { state: 'unavailable', reason: 'protocol', remote };
    const matching = data.extract_result
      .map(object)
      .filter((row) => row?.data_id === remote.dataId && row?.file_name === remote.fileName);
    if (matching.length !== 1 || !matching[0])
      return { state: 'unavailable', reason: 'protocol', remote };
    const row = matching[0];
    if (row.state === 'failed') return { state: 'failed', remote, raw };
    if (['waiting-file', 'pending', 'running', 'converting'].includes(String(row.state)))
      return { state: 'pending', remote, raw };
    if (row.state === 'done' && text(row.full_zip_url)) {
      const zip = cleanUrl(row.full_zip_url);
      if (zip.protocol !== 'https:') return { state: 'unavailable', reason: 'protocol', remote };
      return {
        state: 'execution-completed',
        remote,
        raw,
        files: [],
        zipUrl: zip.href,
        coverage: 'unknown',
      };
    }
    return { state: 'unavailable', reason: 'protocol', remote };
  } catch {
    return { state: 'unavailable', reason: 'protocol', remote };
  }
}

/** Auth-free artifact retrieval; archive validation/coverage/persistence are separate stages. */
export async function fetchMineruHostedArtifact(
  url: string,
  maxBytes: number,
  opts: MineruProtocolOptions = {},
): Promise<Uint8Array> {
  validateOptions(opts);
  const parsed = cleanUrl(url);
  if (
    parsed.protocol !== 'https:' ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 512 * 1024 * 1024
  )
    throw new Error('invalid-artifact-request');
  try {
    const response = await request(
      { url: parsed.href, method: 'GET', headers: {}, publicTarget: true, maxBytes },
      opts,
    );
    if (response.status !== 200) throw new Error('artifact-http-failure');
    return response.bytes;
  } catch {
    // Includes injected transports: no URL, response text, headers or nested cause escapes.
    throw new Error('mineru-artifact-fetch-failed');
  }
}
