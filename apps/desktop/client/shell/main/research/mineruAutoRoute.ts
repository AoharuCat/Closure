import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { getLogger } from '@closure/shell-core/logger';
import {
  captureDocumentParserConfig,
  documentParserSnapshotKey,
  documentParserSnapshotSelfHostedToken,
  type DocumentParserConfigSnapshot,
} from '@closure/media-research/research/docParserConfigV2';
import { readPdfPageCount } from '@closure/media-research/research/docParsing';
import { decodeDocumentParseArchive } from '@closure/media-research/research/documentParseArtifacts';
import {
  captureDocumentParserRuntime,
  documentParserLocalCapability,
} from '@closure/media-research/research/documentParserRuntime';
import {
  evaluateMineruCloudEgressPolicy,
  extractPollProgressFingerprint,
  formatOcrTruncationWarning,
  isPdfTargetAdultRestricted,
  MINERU_CLOUD_EGRESS_BLOCKED_REASONS,
  type MineruCloudEgressBlockReason,
  type MineruCloudEgressDecision,
} from '@closure/media-research/research/mineruCloudEgressPolicy';
import {
  fetchMineruHostedArtifact,
  fetchMineruLocalArtifact,
  fetchMineruSelfHostedArtifact,
  prepareMineruHosted,
  resumeMineruHosted,
  resumeMineruLocal,
  resumeMineruSelfHosted,
  submitMineruLocal,
  submitMineruSelfHosted,
  uploadMineruHosted,
  uploadMineruLocal,
  uploadMineruSelfHosted,
  type MineruProtocolOptions,
  type MineruProtocolResult,
  type MineruProtocolTransport,
} from '@closure/media-research/research/mineruProtocol';

export {
  evaluateMineruCloudEgressPolicy,
  extractPollProgressFingerprint,
  formatOcrTruncationWarning,
  isPdfTargetAdultRestricted,
  MINERU_CLOUD_EGRESS_BLOCKED_REASONS,
  type MineruCloudEgressBlockReason,
  type MineruCloudEgressDecision,
};

export interface AutoParsePdfWithMineruInput {
  readonly projectDir?: string | null;
  readonly filePath?: string;
  readonly fileName: string;
  readonly buffer: Buffer;
  readonly abort?: AbortSignal;
  readonly forceLocalOnly?: boolean;
  readonly materialRatingScope?: string | null;
  readonly transport?: MineruProtocolTransport;
  readonly maxPollWallClockMs?: number;
  readonly pollDelayMs?: number;
  readonly configOverride?: DocumentParserConfigSnapshot;
}

export type AutoParsePdfWithMineruResult =
  | {
      ok: true;
      content: string;
      pages?: number;
      via: 'endpoint-mineru';
      notes: string[];
      assertCurrent?: () => void;
      parserBasis?: { sourceByteHash: string; contentHash: string };
    }
  | { ok: false; reason: string; fallbackNote: string; aborted?: boolean };

const DEFAULT_AUTO_POLL_WALL_CLOCK_MS = 10 * 60 * 1_000;
const DEFAULT_AUTO_POLL_DELAY_MS = 1_000;
const MAX_STALLED_POLLS = 120;

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw new Error('mineru-wait-stopped');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('mineru-wait-stopped'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollUntilArtifactBytes(input: {
  pollOnce: () => Promise<MineruProtocolResult>;
  fetchZip: (
    result: Extract<MineruProtocolResult, { state: 'execution-completed' | 'partial' }>,
  ) => Promise<Uint8Array>;
  uploadIfRequired?: (
    upload: Extract<MineruProtocolResult, { state: 'upload-required' }>['upload'],
  ) => Promise<MineruProtocolResult>;
  signal?: AbortSignal;
  maxWallClockMs: number;
  pollDelayMs: number;
}): Promise<Uint8Array> {
  const deadline = Date.now() + input.maxWallClockMs;
  let lastFingerprint = '';
  let stalledTicks = 0;
  let uploaded = false;
  while (Date.now() < deadline && stalledTicks < MAX_STALLED_POLLS) {
    if (input.signal?.aborted) throw new Error('mineru-wait-stopped');
    const res = await input.pollOnce();
    if (res.state === 'upload-required') {
      if (uploaded || !input.uploadIfRequired) throw new Error('mineru-upload-required');
      uploaded = true;
      const up = await input.uploadIfRequired(res.upload);
      if (up.state !== 'pending') throw new Error(`mineru-upload-${up.state}`);
      continue;
    }
    if (res.state === 'execution-completed' || res.state === 'partial') {
      if (!res.zipUrl) throw new Error('mineru-result-location-unavailable');
      return await input.fetchZip(res);
    }
    if (res.state === 'failed' || res.state === 'canceled' || res.state === 'unavailable') {
      throw new Error(`mineru-upstream-${res.state}`);
    }
    if (res.state === 'submission-unknown') throw new Error('mineru-submission-unknown');
    const fp = extractPollProgressFingerprint(res.raw);
    if (fp && fp !== lastFingerprint) {
      lastFingerprint = fp;
      stalledTicks = 0;
    } else {
      stalledTicks += 1;
    }
    await sleepAbortable(input.pollDelayMs, input.signal);
  }
  throw new Error('poll-limit-reached');
}

async function decodeAutoArchive(
  zipBytes: Uint8Array,
  buffer: Buffer,
  notes: string[],
): Promise<AutoParsePdfWithMineruResult> {
  const sourceByteHash = `sha256:${createHash('sha256').update(buffer).digest('hex')}`;
  const jobId = randomUUID();
  const decoded = await decodeDocumentParseArchive(zipBytes, {
    sourceByteHash,
    recipeHash: createHash('sha256').update(`auto:${jobId}`).digest('hex'),
    jobId,
  });
  if (!decoded.artifact.markdown.trim()) {
    return {
      ok: false,
      reason: 'mineru-empty-markdown',
      fallbackNote: 'MinerU 返回空内容，已自动回退内置本地解析。',
    };
  }
  let pages = decoded.artifact.pages.length || undefined;
  if (!pages) {
    const meta = await readPdfPageCount(buffer);
    if ('pageCount' in meta) pages = meta.pageCount;
  }
  return { ok: true, content: decoded.artifact.markdown, pages, via: 'endpoint-mineru', notes };
}

/**
 * Unified 3-mode MinerU 4.4.6 PDF auto-router for all automatic channels.
 */
export async function autoParsePdfWithMineru(
  input: AutoParsePdfWithMineruInput,
): Promise<AutoParsePdfWithMineruResult> {
  if (input.abort?.aborted) {
    return { ok: false, reason: 'waiting-stopped', fallbackNote: '', aborted: true };
  }
  if (input.projectDir && input.filePath && !input.forceLocalOnly) {
    try {
      const { readRetainedDocumentPdf } = await import('./documentParseService');
      const retained = await readRetainedDocumentPdf(
        input.projectDir,
        input.filePath,
        input.buffer,
      );
      if (retained) {
        return {
          ok: true,
          content: retained.content,
          pages: retained.pages,
          via: 'endpoint-mineru',
          assertCurrent: retained.assertCurrent,
          parserBasis: retained.parserBasis,
          notes: [],
        };
      }
    } catch {
      /* continue to live MinerU routing */
    }
  }

  let config: DocumentParserConfigSnapshot;
  try {
    config = input.configOverride ?? captureDocumentParserConfig();
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : 'mineru-config-unavailable',
      fallbackNote: 'MinerU 配置不可用，已自动回退内置本地解析。',
    };
  }

  const protoOpts: MineruProtocolOptions = {
    signal: input.abort,
    ...(input.transport ? { transport: input.transport } : {}),
  };
  const maxWallClockMs = input.maxPollWallClockMs ?? DEFAULT_AUTO_POLL_WALL_CLOCK_MS;
  const pollDelayMs = input.pollDelayMs ?? DEFAULT_AUTO_POLL_DELAY_MS;
  const safeName =
    path.basename(input.fileName || 'document.pdf').replace(/[\u0000-\u001f/\\:]/g, '_') ||
    'document.pdf';

  const runLocal = async (extraNotes: string[]): Promise<AutoParsePdfWithMineruResult> => {
    const tier = config.local.tier ?? 'basic';
    if (!documentParserLocalCapability(tier).available) {
      return {
        ok: false,
        reason: 'local-runtime-not-ready',
        fallbackNote: extraNotes[0] ?? '本地 MinerU 运行时未就绪，已自动回退内置解析。',
      };
    }
    try {
      const zipBytes = await captureDocumentParserRuntime(tier).withEndpoint(
        { signal: input.abort, tier },
        async (endpoint) => {
          const submitted = await submitMineruLocal(
            {
              baseUrl: endpoint,
              bytes: input.buffer,
              fileName: safeName,
              tier,
              ocrMode: config.local.ocrMode,
              pageRange: 'all',
              outputFormats: ['default'],
            },
            protoOpts,
          );
          if (submitted.state === 'upload-required') {
            const up = await uploadMineruLocal(submitted.upload, input.buffer, protoOpts);
            if (up.state !== 'pending') throw new Error(`mineru-local-upload-${up.state}`);
          } else if (submitted.state !== 'pending' && submitted.state !== 'execution-completed') {
            throw new Error(`mineru-local-submit-${submitted.state}`);
          }
          const remote = submitted.remote;
          if (!remote || remote.mode !== 'local') throw new Error('mineru-local-identity-missing');
          if (submitted.state === 'execution-completed' && submitted.zipUrl) {
            return await fetchMineruLocalArtifact(
              remote,
              submitted.zipUrl,
              256 * 1024 * 1024,
              protoOpts,
            );
          }
          return await pollUntilArtifactBytes({
            pollOnce: () => resumeMineruLocal(remote, protoOpts),
            uploadIfRequired: (u) => uploadMineruLocal(u, input.buffer, protoOpts),
            fetchZip: (done) =>
              fetchMineruLocalArtifact(remote, done.zipUrl!, 256 * 1024 * 1024, protoOpts),
            signal: input.abort,
            maxWallClockMs,
            pollDelayMs,
          });
        },
      );
      return await decodeAutoArchive(zipBytes, input.buffer, extraNotes);
    } catch (err) {
      if (input.abort?.aborted) {
        return { ok: false, reason: 'waiting-stopped', fallbackNote: '', aborted: true };
      }
      const msg = err instanceof Error ? err.message : String(err);
      getLogger().warn({ err: msg, fileName: safeName }, 'mineruAutoRoute: local MinerU fallback');
      return {
        ok: false,
        reason: msg,
        fallbackNote: extraNotes[0] ?? '本地 MinerU 解析未完成，已自动回退内置本地解析。',
      };
    }
  };

  if (input.forceLocalOnly || config.mode === 'local') return runLocal([]);

  if (config.mode === 'self_hosted') {
    const baseUrl = config.selfHosted?.baseUrl;
    if (!baseUrl) {
      return {
        ok: false,
        reason: 'self-hosted-url-missing',
        fallbackNote: '自建 MinerU 服务地址未配置，已自动回退内置本地解析。',
      };
    }
    try {
      const token = documentParserSnapshotSelfHostedToken(config);
      const submitted = await submitMineruSelfHosted(
        {
          baseUrl,
          bytes: input.buffer,
          fileName: safeName,
          tier: config.local.tier,
          ocrMode: config.local.ocrMode,
          pageRange: 'all',
          outputFormats: ['default'],
        },
        token,
        protoOpts,
      );
      if (submitted.state === 'upload-required') {
        const up = await uploadMineruSelfHosted(submitted.upload, input.buffer, token, protoOpts);
        if (up.state !== 'pending') throw new Error(`mineru-self-hosted-upload-${up.state}`);
      } else if (submitted.state !== 'pending' && submitted.state !== 'execution-completed') {
        throw new Error(`mineru-self-hosted-submit-${submitted.state}`);
      }
      const remote = submitted.remote;
      if (!remote || remote.mode !== 'self_hosted') {
        throw new Error('mineru-self-hosted-identity-missing');
      }
      const zipBytes =
        submitted.state === 'execution-completed' && submitted.zipUrl
          ? await fetchMineruSelfHostedArtifact(
              remote,
              submitted.zipUrl,
              256 * 1024 * 1024,
              token,
              protoOpts,
            )
          : await pollUntilArtifactBytes({
              pollOnce: () => resumeMineruSelfHosted(remote, token, protoOpts),
              uploadIfRequired: (u) => uploadMineruSelfHosted(u, input.buffer, token, protoOpts),
              fetchZip: (done) =>
                fetchMineruSelfHostedArtifact(
                  remote,
                  done.zipUrl!,
                  256 * 1024 * 1024,
                  token,
                  protoOpts,
                ),
              signal: input.abort,
              maxWallClockMs,
              pollDelayMs,
            });
      return await decodeAutoArchive(zipBytes, input.buffer, []);
    } catch (err) {
      if (input.abort?.aborted) {
        return { ok: false, reason: 'waiting-stopped', fallbackNote: '', aborted: true };
      }
      const msg = err instanceof Error ? err.message : String(err);
      getLogger().warn({ err: msg, fileName: safeName }, 'mineruAutoRoute: self-hosted fallback');
      return {
        ok: false,
        reason: msg,
        fallbackNote: '自建 MinerU 解析不可用或超时，已自动回退内置本地解析。',
      };
    }
  }

  const egress = await evaluateMineruCloudEgressPolicy({
    mode: 'online',
    channel: 'auto',
    allowAdultCloudUpload: config.online.allowAdultCloudUpload === true,
    projectDir: input.projectDir,
    filePath: input.filePath,
    materialRatingScope: input.materialRatingScope,
  });
  if (!egress.allowed) {
    const note =
      egress.reason === 'showcase-sandbox-cloud-blocked'
        ? '00000 示范书沙盒禁止上传至在线 MinerU 云端，已自动降级为本地解析。'
        : '检测到成人/R18 受限资料且未开启「允许成人资料上传在线 MinerU」，已拦截云端上传并自动降级为本地解析。';
    const localRes = await runLocal([note]);
    return localRes.ok ? localRes : { ok: false, reason: egress.reason, fallbackNote: note };
  }

  try {
    const apiKey = documentParserSnapshotKey(config);
    const prepared = await prepareMineruHosted(
      {
        fileName: safeName,
        dataId: randomUUID(),
        modelVersion: config.online.modelVersion,
        isOcr: config.online.isOcr,
        enableFormula: config.online.enableFormula,
        enableTable: config.online.enableTable,
        language: config.online.language,
      },
      apiKey,
      protoOpts,
    );
    if (prepared.state !== 'upload-prepared') {
      throw new Error(`mineru-online-prepare-${prepared.state}`);
    }
    const uploaded = await uploadMineruHosted(prepared.upload, input.buffer, protoOpts);
    if (uploaded.state !== 'pending') throw new Error(`mineru-online-upload-${uploaded.state}`);
    const remote = prepared.upload.remote;
    const zipBytes = await pollUntilArtifactBytes({
      pollOnce: () => resumeMineruHosted(remote, apiKey, protoOpts),
      fetchZip: (done) => fetchMineruHostedArtifact(done.zipUrl!, 256 * 1024 * 1024, protoOpts),
      signal: input.abort,
      maxWallClockMs,
      pollDelayMs,
    });
    return await decodeAutoArchive(zipBytes, input.buffer, []);
  } catch (err) {
    if (input.abort?.aborted) {
      return { ok: false, reason: 'waiting-stopped', fallbackNote: '', aborted: true };
    }
    const msg = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: msg, fileName: safeName }, 'mineruAutoRoute: online fallback');
    return {
      ok: false,
      reason: msg,
      fallbackNote: '在线 MinerU 未就绪或请求超时，已自动回退内置本地解析。',
    };
  }
}

export async function tryAutoParseWebPdf(
  urlPathname: string,
  bytes: Uint8Array,
  abort?: AbortSignal,
  projectDir?: string,
): Promise<string | null> {
  const res = await autoParsePdfWithMineru({
    fileName: urlPathname.split('/').pop() || 'remote.pdf',
    buffer: Buffer.from(bytes),
    abort,
    ...(projectDir ? { projectDir } : {}),
  });
  return res.ok && res.content.trim() ? res.content : null;
}

export async function parseBinaryMaterialViaAutoRoute(
  context: object,
  filePath: string,
  params: Record<string, unknown>,
  readContext: unknown,
) {
  const [
    { createParseDocumentHandler },
    { currentNativeInboxDocumentContext },
    { parseNativeInboxDocumentFromMain },
  ] = await Promise.all([
    import('../ipc/toolHandlers/parseDocumentHandlers'),
    import('@closure/pi-runtime-host/runtime/piDurable/nativeInboxDocumentContext'),
    import('../runtime/piDurable/nativeInboxDocumentParser'),
  ]);
  const parseHandler = createParseDocumentHandler(
    currentNativeInboxDocumentContext() ? { parseMineruPdf: parseNativeInboxDocumentFromMain } : {},
  );
  const offset =
    typeof params.offsetChar === 'number'
      ? params.offsetChar
      : typeof params.offset === 'number'
        ? params.offset
        : undefined;
  return parseHandler({
    ...(context as Record<string, unknown>),
    params: {
      filePath,
      ...(offset !== undefined ? { offset } : {}),
      ...(typeof params.limitChar === 'number' ? { maxChars: params.limitChar } : {}),
      ...(typeof params.focus === 'string' ? { focus: params.focus } : {}),
      ...(typeof params.pageRange === 'string' ? { pageRange: params.pageRange } : {}),
    },
    readContext,
  } as unknown as Parameters<typeof parseHandler>[0]);
}
