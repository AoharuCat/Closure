import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
} from 'node:fs';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import {
  prepareMineruHosted,
  submitMineruLocal,
  resumeMineruLocal,
  uploadMineruLocal,
  submitMineruSelfHosted,
  resumeMineruSelfHosted,
  uploadMineruSelfHosted,
  fetchMineruSelfHostedArtifact,
  uploadMineruHosted,
  fetchMineruLocalArtifact,
  type MineruProtocolRequest,
  type MineruProtocolResponse,
} from '../main/research/mineruProtocol';
import {
  decodeDocumentParseArchive,
  persistDocumentParseArchive,
  readDocumentParseArtifact,
  readDocumentParseArtifactMetadata,
  readDocumentParseAsset,
  retainDocumentParseDownload,
  documentParseManifestHash,
} from '../main/research/documentParseArtifacts';
import {
  newDocumentParseJob,
  documentParseRecipe,
  executeDocumentParseJob,
  reconcileDocumentParseUpstream,
  documentParseJobView,
  type DocumentParseExecutionContext,
  type DocumentParseOriginal,
  type DocumentParseJob,
} from '../main/research/documentParseJob';
import { documentParseActionSchema } from '@closure/shared-contracts';
import {
  configureDocumentParserRuntime,
  documentParserLocalCapability,
} from '../main/research/documentParserRuntime';
import type {
  MineruPrivateRuntimeOwner,
  MineruBeforeIndex,
} from '../main/research/documentParserRuntime';
import {
  createManagedDocumentParserRuntime,
  type MineruManagedLease,
} from '../main/research/documentParserManagedRuntime';
import { installMineruDocumentParserRuntime } from '../main/research/mineruLeaseProvider';
import { createLocalResources } from '../main/runtime/localResources';
import { documentParseIndexInput } from '../main/research/documentParseIndexInput';
import { getLogger } from '../main/logger';

vi.mock('electron', () => ({ net: { fetch: vi.fn() } }));
// These injected standalone jobs open no application DB; shared setup only needs its unused cleanup export.
vi.mock('../main/db/index', () => ({ closeDb: vi.fn() }));
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return { ...actual, chmodSync: vi.fn(actual.chmodSync), mkdirSync: vi.fn(actual.mkdirSync) };
});
const configGuard = vi.hoisted(() => vi.fn());
const snapshotKey = vi.hoisted(() => vi.fn(() => 'fixture-secret'));
const snapshotSelfHostedToken = vi.hoisted(() =>
  vi.fn<() => string | undefined>(() => 'self-hosted-fixture-token'),
);
const artifactWriteFault = vi.hoisted(() => ({ file: '' }));
vi.mock('@closure/shared-contracts/fs/atomicWrite', async (original) => {
  const actual = await original<typeof import('@closure/shared-contracts/fs/atomicWrite')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (args[0] === artifactWriteFault.file) {
        artifactWriteFault.file = '';
        throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' });
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});
vi.mock('../main/research/docParserConfigV2', () => ({
  assertDocumentParserConfigCurrent: configGuard,
  documentParserSnapshotKey: snapshotKey,
  documentParserSnapshotSelfHostedToken: snapshotSelfHostedToken,
}));
vi.mock('../main/research/documentParserRuntime', async (original) => ({
  ...(await original<typeof import('../main/research/documentParserRuntime')>()),
  captureDocumentParserRuntime: () => {
    throw new Error('mineru-test-runtime-unavailable');
  },
}));
const roots: string[] = [];
afterEach(() => {
  configGuard.mockReset();
  snapshotKey.mockClear();
  artifactWriteFault.file = '';
  for (const root of roots.splice(0)) rmBestEffort(root);
});
const temporary = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'task10-parser-'));
  roots.push(dir);
  return dir;
};
const bytes = new Uint8Array([37, 80, 68, 70]);
const remote = {
  mode: 'local' as const,
  baseUrl: 'http://127.0.0.1:8000',
  taskId: 'task-a',
  fileId: 'file-a',
  fileName: 'a.pdf',
  resultUrl: 'http://127.0.0.1:8000/v1/tasks/task-a',
};
const local = {
  baseUrl: remote.baseUrl,
  bytes,
  fileName: 'a.pdf',
  tier: 'advanced' as const,
  ocrMode: 'auto' as const,
  outputFormats: ['default' as const],
};
function fixture(body: unknown, status = 200) {
  const calls: MineruProtocolRequest[] = [];
  return {
    calls,
    transport: async (request: MineruProtocolRequest) => {
      calls.push(request);
      return { status, bytes: Buffer.from(JSON.stringify(body)) };
    },
  };
}
async function archive(
  options: {
    full?: boolean;
    indices?: number[];
    version?: string;
    extra?: Record<string, string | Uint8Array>;
  } = {},
) {
  const zip = new JSZip();
  const pages = (options.indices ?? [0, 1]).map((page_idx) => ({
    page_idx,
    blocks: [{ type: 'text', content: `第${page_idx + 1}頁 繁體中文`, index: 0 }],
  }));
  zip.file('markdown.md', '# 标题\n\n完整正文');
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      metadata: { producer: { name: 'mineru', version: options.version ?? '4.2.3' } },
      extensions: {
        mineru: { tier: 'advanced' },
        docvortex_layout: {
          version: 1,
          pages: pages.map((p) => ({ page_idx: p.page_idx, width_pt: 600, height_pt: 800 })),
        },
      },
      is_full_document: options.full ?? true,
      pages,
    }),
  );
  zip.file(
    'structured_content.json',
    JSON.stringify({ pages, is_full_document: options.full ?? true }),
  );
  for (const [name, value] of Object.entries(options.extra ?? {})) zip.file(name, value);
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}
async function hostedArchive(
  options: {
    indices?: number[];
    version?: string | null;
    backend?: 'pipeline' | 'vlm';
    sharedImage?: boolean;
  } = {},
) {
  const zip = new JSZip(),
    canvas = [400, 800],
    bbox = [40, 160, 280, 720];
  const body = {
    type: 'image_body',
    index: 2,
    bbox,
    lines: [{ spans: [{ type: 'image', image_path: 'provided-crop.png' }] }],
  };
  const image = {
    type: 'image',
    index: 2,
    bbox: [20, 120, 300, 760],
    blocks: [
      body,
      {
        type: 'image_caption',
        bbox: [20, 730, 300, 760],
        lines: [{ spans: [{ type: 'text', content: 'provided caption' }] }],
      },
    ],
  };
  const para = [
    {
      type: 'text',
      index: 0,
      bbox,
      lines: [{ spans: [{ type: 'text', content: '繁體 Hosted source text' }] }],
    },
    image,
    {
      type: 'table',
      index: 3,
      bbox,
      blocks: [
        {
          type: 'table_body',
          index: 3,
          bbox,
          lines: [
            { spans: [{ type: 'table', html: '<table><tr><td>actual table</td></tr></table>' }] },
          ],
        },
      ],
    },
  ];
  zip.file('full.md', '# Hosted\n\n繁體 Hosted source text');
  zip.file(
    'layout.json',
    JSON.stringify({
      _backend: options.backend ?? 'vlm',
      ...(options.version === null ? {} : { _version_name: options.version ?? '3.4.5' }),
      pdf_info: (options.indices ?? [0, 1]).map((page_idx, i) => ({
        page_idx,
        page_size: canvas,
        para_blocks: i === 0 ? para : options.sharedImage ? [{ ...image, id: `shared-${i}` }] : [],
        discarded_blocks:
          i === 0
            ? [
                {
                  type: 'header',
                  lines: [{ spans: [{ type: 'text', content: 'provided header' }] }],
                },
              ]
            : [],
      })),
    }),
  );
  zip.file(
    'example_content_list.json',
    JSON.stringify([
      {
        type: 'image',
        page_idx: 0,
        bbox: [100, 200, 700, 900],
        img_path: 'images/provided-crop.png',
        image_caption: ['provided caption'],
      },
    ]),
  );
  zip.file('images/provided-crop.png', Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  return zip.generateAsync({ type: 'uint8array' });
}
describe('MinerU 4.2 JSON Tasks contract', () => {
  it('enforces MinerU 4.2.3 logical basename validation (rejects :, ., .., control chars, >1024) and preserves task_timeout/worker_restarted failures', async () => {
    for (const bad of [
      '../a.pdf',
      'dir/a.pdf',
      'dir\\a.pdf',
      'C:a.pdf',
      'a.pdf:stream',
      '.',
      '..',
      'bad\u0000.pdf',
      'bad\u001f.pdf',
      'a'.repeat(1025),
    ]) {
      await expect(
        submitMineruLocal({ ...local, fileName: bad }, fixture({}, 202)),
      ).rejects.toThrow('invalid-source-name');
    }
    for (const code of ['task_timeout', 'worker_restarted'] as const) {
      const f = fixture({
        task_id: 'task-a',
        status: 'failed',
        files: [
          {
            file_id: 'file-a',
            file_name: 'a.pdf',
            status: 'failed',
            error: { code, message: 'upstream ' + code },
          },
        ],
      });
      expect(await resumeMineruLocal(remote, f)).toMatchObject({ state: 'failed', remote });
    }
  });
  it('binds byte count/hash, all pages, exact tier and default ZIP without multipart or old flags', async () => {
    const f = fixture(
      {
        task_id: 'task-a',
        status: 'waiting-file',
        files: [
          {
            file_id: 'file-a',
            file_name: 'a.pdf',
            status: 'waiting-file',
            upload: {
              url: remote.baseUrl + '/v1/tasks/task-a/uploads/file-a',
              headers: { 'X-Fixture': 'one' },
              expires_at: 4000000000,
            },
          },
        ],
      },
      202,
    );
    const result = await submitMineruLocal(local, f);
    expect(result.state).toBe('upload-required');
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0].url).toBe(remote.baseUrl + '/v1/tasks');
    expect(JSON.parse(f.calls[0].body as string)).toEqual({
      files: [{ file_name: 'a.pdf', bytes: 4, sha256sum: expect.stringMatching(/^[0-9a-f]{64}$/) }],
      tier: 'advanced',
      ocr_mode: 'auto',
      page_range: 'all',
      output_formats: ['default'],
    });
    expect(f.calls[0].body).not.toBeInstanceOf(FormData);
    if (result.state !== 'upload-required') throw new Error('fixture');
    const put = fixture({}, 204);
    await uploadMineruLocal(result.upload, bytes, put);
    expect(put.calls[0]).toMatchObject({
      method: 'PUT',
      headers: { 'X-Fixture': 'one' },
      publicTarget: false,
    });
    expect(await uploadMineruLocal(result.upload, bytes, fixture({}, 401))).toMatchObject({
      state: 'unavailable',
      reason: 'http',
      httpStatus: 401,
    });
    expect(await uploadMineruLocal(result.upload, bytes, fixture({}, 503))).toMatchObject({
      state: 'submission-unknown',
      reason: 'http',
      httpStatus: 503,
    });
  });
  it('202 is acceptance even with completed status; GET alone exposes the actual per-file result', async () => {
    const create = fixture(
      {
        task_id: 'task-a',
        status: 'completed',
        files: [{ file_id: 'file-a', file_name: 'a.pdf', status: 'completed' }],
      },
      202,
    );
    expect((await submitMineruLocal(local, create)).state).toBe('pending');
    const poll = fixture({
      task_id: 'task-a',
      status: 'completed',
      files: [
        {
          file_id: 'file-a',
          file_name: 'a.pdf',
          status: 'completed',
          parse: { tier: 'advanced', parser_version: '4.2.3' },
          result_url: remote.baseUrl + '/v1/files/file-a/content',
        },
      ],
    });
    const result = await resumeMineruLocal(remote, poll);
    expect(result).toMatchObject({
      state: 'execution-completed',
      coverage: 'unknown',
      zipUrl: remote.baseUrl + '/v1/files/file-a/content',
    });
    expect(poll.calls.map((x) => [x.method, x.url])).toEqual([['GET', remote.resultUrl]]);
  });
  it.each(['waiting-file', 'pending', 'running'] as const)(
    'keeps %s pending without inventing upload actions',
    async (status) => {
      const f = fixture({
        task_id: 'task-a',
        status,
        files: [{ file_id: 'file-a', file_name: 'a.pdf', status }],
      });
      expect((await resumeMineruLocal(remote, f)).state).toBe('pending');
    },
  );
  it.each(['failed', 'canceled'] as const)('keeps %s distinct', async (status) => {
    const f = fixture({
      task_id: 'task-a',
      status,
      files: [{ file_id: 'file-a', file_name: 'a.pdf', status }],
    });
    expect((await resumeMineruLocal(remote, f)).state).toBe(status);
  });
  it('never replays an unknown creation, and refuses local-to-cloud upload/result redirects', async () => {
    const lost = vi.fn(async () => {
      throw new Error('private-url?secret=fixture');
    });
    expect(await submitMineruLocal(local, { transport: lost })).toEqual({
      state: 'submission-unknown',
      reason: 'transport',
    });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(await submitMineruLocal(local, fixture({ message: 'invalid' }, 400))).toMatchObject({
      state: 'unavailable',
      reason: 'http',
      httpStatus: 400,
    });
    expect(await submitMineruLocal(local, fixture({ message: 'unavailable' }, 503))).toMatchObject({
      state: 'submission-unknown',
      reason: 'http',
      httpStatus: 503,
    });
    const f = fixture(
      {
        task_id: 'task-a',
        status: 'waiting-file',
        files: [
          {
            file_id: 'file-a',
            file_name: 'a.pdf',
            status: 'waiting-file',
            upload: { url: 'https://outside.example/upload', headers: {}, expires_at: 4000000000 },
          },
        ],
      },
      202,
    );
    expect((await submitMineruLocal(local, f)).state).toBe('submission-unknown');
    await expect(
      fetchMineruLocalArtifact(remote, 'https://outside.example/result', 100, { transport: lost }),
    ).rejects.toThrow('invalid-artifact-request');
    expect(lost).toHaveBeenCalledTimes(1);
  });
  it('keeps definitive Hosted rejection known while 5xx admission remains unknown', async () => {
    const input = {
      fileName: 'fixture.pdf',
      dataId: 'fixture',
      modelVersion: 'vlm' as const,
      isOcr: true,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
    };
    expect(
      await prepareMineruHosted(
        input,
        'fixture-key',
        fixture({ code: 'A0211', msg: 'expired' }, 401),
      ),
    ).toEqual({
      state: 'unavailable',
      reason: 'http',
      httpStatus: 401,
      apiCode: 'A0211',
    });
    expect(
      await prepareMineruHosted(input, 'fixture-key', fixture({ code: 'fixture-error' }, 503)),
    ).toEqual({
      state: 'submission-unknown',
      reason: 'http',
      httpStatus: 503,
      apiCode: 'fixture-error',
    });
    const upload = {
      remote: {
        mode: 'online' as const,
        batchId: 'batch',
        dataId: 'fixture',
        fileName: 'fixture.pdf',
      },
      uploadUrl: 'https://cdn.example/upload',
    };
    expect(await uploadMineruHosted(upload, bytes, fixture({}, 401))).toMatchObject({
      state: 'unavailable',
      reason: 'http',
      httpStatus: 401,
    });
    expect(await uploadMineruHosted(upload, bytes, fixture({}, 503))).toMatchObject({
      state: 'submission-unknown',
      reason: 'http',
      httpStatus: 503,
    });
  });
  it('retains a known task from an incomplete creation receipt and reconciles by GET only', async () => {
    const created = await submitMineruLocal(
      local,
      fixture({ task_id: 'task-a', status: 'pending' }, 202),
    );
    expect(created).toMatchObject({
      state: 'submission-unknown',
      remote: { taskId: 'task-a', fileName: 'a.pdf' },
    });
    if (!('remote' in created) || created.remote?.mode !== 'local') throw new Error('missing task');
    const poll = fixture({
      task_id: 'task-a',
      status: 'pending',
      files: [{ file_id: 'file-a', file_name: 'a.pdf', status: 'pending' }],
    });
    expect(await resumeMineruLocal(created.remote, poll)).toMatchObject({
      state: 'pending',
      remote: { fileId: 'file-a' },
    });
    expect(poll.calls.map((x) => x.method)).toEqual(['GET']);
  });
  it('requires config CAS on author start but permits frozen-job retry', () => {
    const target = { scope: 'global', materialId: 'fixture' };
    expect(documentParseActionSchema.safeParse({ target, action: 'start' }).success).toBe(false);
    expect(
      documentParseActionSchema.safeParse({
        target,
        action: 'start',
        expectedConfigRevision: 'absent',
      }).success,
    ).toBe(true);
    expect(
      documentParseActionSchema.safeParse({
        target,
        action: 'retry',
        jobId: 'c1f47762-bb14-4124-a630-cc6063a3faed',
      }).success,
    ).toBe(true);
  });
});
describe('Persisted artifact provenance', () => {
  const input = {
    sourceByteHash: 'sha256:' + 'a'.repeat(64),
    recipeHash: 'b'.repeat(64),
    jobId: 'c1f47762-bb14-4124-a630-cc6063a3faed',
  };
  it.each(['win32', 'linux'])(
    'checks case-equivalent ZIP names under controlled %s semantics',
    async (platform) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
      try {
        Object.defineProperty(process, 'platform', { value: platform });
        const raw = await archive({
          extra: {
            'images/Shared.png': new Uint8Array([1]),
            'images/shared.png': new Uint8Array([2]),
          },
        });
        if (platform === 'win32') {
          await expect(decodeDocumentParseArchive(raw, input)).rejects.toThrow(
            'mineru-archive-ambiguous',
          );
          const valid = await archive(),
            decoded = await decodeDocumentParseArchive(valid, input),
            root = temporary();
          decoded.members.set('Shared.txt', new Uint8Array([1]));
          decoded.members.set('shared.txt', new Uint8Array([2]));
          expect(() => persistDocumentParseArchive(root, input.jobId, valid, decoded)).toThrow(
            'mineru-archive-ambiguous',
          );
          expect(existsSync(path.join(root, input.jobId))).toBe(false);
        } else {
          const decoded = await decodeDocumentParseArchive(raw, input);
          expect(decoded.members.has('images/Shared.png')).toBe(true);
          expect(decoded.members.has('images/shared.png')).toBe(true);
        }
      } finally {
        Object.defineProperty(process, 'platform', descriptor);
      }
      // Platform-controlled parser semantics; no claim of native POSIX file writes.
    },
  );
  it.each([
    'images/shared.png.',
    'images/shared.png ',
    'images. /shared.png',
    'images./shared.png',
  ])('rejects Windows trailing-dot/space alias %s before artifact writes', async (name) => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      await expect(
        decodeDocumentParseArchive(await archive({ extra: { [name]: 'alias' } }), input),
      ).rejects.toThrow('mineru-archive-member-invalid');
      const raw = await archive(),
        decoded = await decodeDocumentParseArchive(raw, input),
        root = temporary();
      decoded.members.set(name, Buffer.from('alias'));
      expect(() => persistDocumentParseArchive(root, input.jobId, raw, decoded)).toThrow(
        'mineru-archive-member-invalid',
      );
      expect(existsSync(path.join(root, input.jobId))).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', descriptor);
    }
  });
  it('uses a private owned job directory before atomic writes, including the POSIX permission repair', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary(),
      dir = path.join(root, input.jobId);
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      persistDocumentParseArchive(root, input.jobId, raw, decoded);
      expect(fs.mkdirSync).toHaveBeenCalledWith(dir, { recursive: true, mode: 0o700 });
      expect(fs.chmodSync).toHaveBeenCalledWith(dir, 0o700);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
    // Windows host tests call the real fs ports; they do not establish POSIX ACL behavior.
  });
  it('routes documented Hosted names independently and retains unknown layout schema without fabricated success', async () => {
    const zip = new JSZip();
    zip.file('full.md', '# Hosted retained text');
    zip.file('layout.json', JSON.stringify({ pdf_info: [{ page_idx: 0, para_blocks: [] }] }));
    zip.file(
      'example_content_list.json',
      JSON.stringify([{ type: 'text', text: 'Hosted text', page_idx: 0 }]),
    );
    const raw = await zip.generateAsync({ type: 'uint8array' }),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary();
    expect(decoded.artifact).toMatchObject({
      coverage: 'unknown',
      pages: [],
      markdown: '# Hosted retained text',
    });
    expect(decoded.artifact.parserVersion).toBeUndefined();
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    expect(
      readDocumentParseArtifact(root, input.jobId, {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      }),
    ).toEqual(decoded.artifact);
    expect(decoded.artifact.files.map((x) => x.name)).toContain('example_content_list.json');
  });
  it('shape-dispatches Hosted legacy Middle, normalizes canvas boxes, keeps blank pages and actual crop/table/version provenance', async () => {
    const raw = await hostedArchive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      a = decoded.artifact;
    expect(a).toMatchObject({
      format: 'mineru-legacy-middle',
      parserVersion: '3.4.5',
      actualBackend: 'vlm',
      coverage: 'unknown',
    });
    expect(a.pages.map((x) => x.pageIndex)).toEqual([0, 1]);
    expect(a.pages[1].blocks).toEqual([]);
    expect(a.pages[0]).not.toHaveProperty('widthPt');
    expect(a.pages[0]).not.toHaveProperty('previewAssetToken');
    const body = a.pages[0].blocks.find((x) => x.kind === 'image_body')!;
    expect(body).toMatchObject({
      sourceBlockIndex: 2,
      bbox: [0.1, 0.2, 0.7, 0.9],
      coordinateSpace: 'normalized',
      assetToken: expect.any(String),
    });
    expect(a.pages[0].blocks.find((x) => x.kind === 'table_body')?.text).toContain('<table>');
    expect(a.pages[0].blocks.filter((x) => x.kind === 'image_body')).toHaveLength(1);
    expect(a.pages[0].blocks.find((x) => x.kind === 'header')?.text).toBe('provided header');
    const root = temporary();
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    expect(readDocumentParseAsset(root, input.jobId, a, body.assetToken!)).toMatchObject({
      mime: 'image/png',
      pageIndex: 0,
    });
    const sharedRaw = await hostedArchive({ sharedImage: true }),
      shared = await decodeDocumentParseArchive(sharedRaw, input);
    const sharedBodies = shared.artifact.pages.map(
      (page) => page.blocks.find((block) => block.kind === 'image_body')!,
    );
    expect(sharedBodies).toHaveLength(2);
    expect(sharedBodies.map((block) => block.assetToken)).toEqual([
      expect.any(String),
      expect.any(String),
    ]);
    expect(new Set(sharedBodies.map((block) => block.assetToken)).size).toBe(1);
    const sharedRoot = temporary();
    persistDocumentParseArchive(sharedRoot, input.jobId, sharedRaw, shared);
    expect(
      readDocumentParseAsset(sharedRoot, input.jobId, shared.artifact, sharedBodies[0].assetToken!),
    ).not.toHaveProperty('pageIndex');
    expect(
      readFileSync(path.join(root, input.jobId, 'members', 'example_content_list.json'), 'utf8'),
    ).toContain('100,200,700,900');
    expect(
      (await decodeDocumentParseArchive(await hostedArchive({ version: null }), input)).artifact
        .parserVersion,
    ).toBeUndefined();
    await expect(
      decodeDocumentParseArchive(await hostedArchive({ indices: [0, 0] }), input),
    ).rejects.toThrow('page-provenance-invalid');
  });
  it('keeps legacy OCR line boundaries and accepts an explicitly absent crop without inventing an asset', async () => {
    const zip = new JSZip();
    zip.file('full.md', 'first line\nsecond line');
    zip.file(
      'layout.json',
      JSON.stringify({
        _backend: 'pipeline',
        _version_name: '2.5.4',
        pdf_info: [
          {
            page_idx: 0,
            page_size: [400, 800],
            para_blocks: [
              {
                type: 'text',
                lines: [
                  {
                    spans: [
                      { type: 'text', content: 'first ' },
                      { type: 'text', content: 'line' },
                    ],
                  },
                  { spans: [{ type: 'text', content: 'second line' }] },
                ],
              },
              {
                type: 'image',
                blocks: [
                  { type: 'image_body', lines: [{ spans: [{ type: 'image', image_path: '' }] }] },
                ],
              },
              {
                type: 'table',
                blocks: [
                  {
                    type: 'table_body',
                    lines: [
                      {
                        spans: [
                          {
                            type: 'table',
                            image_path: '',
                            html: '<table><tr><td>provided cell</td></tr></table>',
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
            discarded_blocks: [],
          },
        ],
      }),
    );
    const decoded = await decodeDocumentParseArchive(
        await zip.generateAsync({ type: 'uint8array' }),
        input,
      ),
      page = decoded.artifact.pages[0];
    expect(page.blocks.find((x) => x.kind === 'text')?.text).toBe('first line\nsecond line');
    expect(page.blocks.find((x) => x.kind === 'image_body')).not.toHaveProperty('assetToken');
    expect(page.blocks.find((x) => x.kind === 'table_body')).toMatchObject({
      text: '<table><tr><td>provided cell</td></tr></table>',
    });
    expect(page.blocks.find((x) => x.kind === 'table_body')).not.toHaveProperty('assetToken');
    expect(page).not.toHaveProperty('previewAssetToken');
    expect(decoded.artifact.coverage).toBe('unknown');
  });
  it('retains raw ZIP/sidecars, original page indices and dimensions without invented bbox/confidence/page images', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input);
    expect(decoded.artifact.coverage).toBe('complete');
    expect(decoded.artifact.pages[1]).toMatchObject({
      pageIndex: 1,
      displayPage: 2,
      widthPt: 600,
      heightPt: 800,
    });
    expect(decoded.artifact.pages[0].blocks[0]).toEqual({
      id: '0:0',
      kind: 'text',
      pageIndex: 0,
      sourceBlockIndex: 0,
      text: '第1頁 繁體中文',
    });
    expect(decoded.artifact.pages[0].previewAssetToken).toBeUndefined();
    const root = temporary();
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    expect(
      readDocumentParseArtifact(root, input.jobId, {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      }),
    ).toEqual(decoded.artifact);
    expect(readFileSync(path.join(root, input.jobId, 'original.zip'))).toEqual(Buffer.from(raw));
    writeFileSync(path.join(root, input.jobId, 'members', 'markdown.md'), 'corrupt');
    expect(() =>
      readDocumentParseArtifact(root, input.jobId, {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      }),
    ).toThrow('corrupt');
  });
  it('reads bounded manifest metadata without rehashing archive/member bytes', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary(),
      expected = {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      };
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    writeFileSync(
      path.join(root, input.jobId, 'original.zip'),
      'retained bytes deliberately do not match',
    );
    writeFileSync(
      path.join(root, input.jobId, 'members', 'markdown.md'),
      'member bytes deliberately do not match',
    );
    expect(readDocumentParseArtifactMetadata(root, input.jobId, expected)).toEqual(
      decoded.artifact,
    );
    expect(() => readDocumentParseArtifact(root, input.jobId, expected)).toThrow('corrupt');
    expect(() =>
      readDocumentParseArtifactMetadata(root, input.jobId, {
        ...expected,
        manifestHash: '0'.repeat(64),
      }),
    ).toThrow('corrupt');
  });
  it('repairs atomic member partials only before the manifest commits the artifact', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      expected = {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      };
    const uncommitted = temporary(),
      members = path.join(uncommitted, input.jobId, 'members');
    mkdirSync(members, { recursive: true });
    writeFileSync(path.join(members, 'markdown.md'), 'truncated');
    persistDocumentParseArchive(uncommitted, input.jobId, raw, decoded);
    expect(readDocumentParseArtifact(uncommitted, input.jobId, expected)).toEqual(decoded.artifact);

    const committed = temporary();
    persistDocumentParseArchive(committed, input.jobId, raw, decoded);
    writeFileSync(
      path.join(committed, input.jobId, 'members', 'markdown.md'),
      'committed corruption',
    );
    expect(() => persistDocumentParseArchive(committed, input.jobId, raw, decoded)).toThrow(
      'mineru-artifact-corrupt',
    );
    expect(readFileSync(path.join(committed, input.jobId, 'members', 'markdown.md'), 'utf8')).toBe(
      'committed corruption',
    );

    const conflicting = temporary();
    retainDocumentParseDownload(conflicting, input.jobId, new Uint8Array([1, 2, 3]));
    expect(() => persistDocumentParseArchive(conflicting, input.jobId, raw, decoded)).toThrow(
      'mineru-archive-receipt-conflict',
    );
    expect(readFileSync(path.join(conflicting, input.jobId, 'original.zip'))).toEqual(
      Buffer.from([1, 2, 3]),
    );
  });
  it('recovers an interrupted atomic member write after ENOSPC without committing a manifest early', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary();
    artifactWriteFault.file = path.join(root, input.jobId, 'members', 'middle_json.json');
    expect(() => persistDocumentParseArchive(root, input.jobId, raw, decoded)).toThrow(
      'synthetic disk full',
    );
    expect(existsSync(path.join(root, input.jobId, 'manifest.json'))).toBe(false);
    expect(readFileSync(path.join(root, input.jobId, 'original.zip'))).toEqual(Buffer.from(raw));
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    expect(
      readDocumentParseArtifact(root, input.jobId, {
        ...input,
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
      }),
    ).toEqual(decoded.artifact);
  });
  it('rejects an oversized manifest before publishing any artifact bytes', async () => {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary();
    decoded.artifact.markdown = 'x'.repeat(32 * 1024 * 1024 + 1);
    expect(() => persistDocumentParseArchive(root, input.jobId, raw, decoded)).toThrow(
      'mineru-artifact-oversize',
    );
    expect(existsSync(path.join(root, input.jobId))).toBe(false);
  });
  it.each([
    { full: false, indices: [0, 1] },
    { full: true, indices: [0, 2] },
    { full: true, indices: [4] },
  ])('does not call incomplete/gapped selected pages a full document %#', async (options) => {
    expect(
      (await decodeDocumentParseArchive(await archive(options), input)).artifact.coverage,
    ).not.toBe('complete');
  });
  it('uses authoritative Middle normalized boxes and nested visual bodies rather than an untyped projection', async () => {
    const zip = new JSZip(),
      bbox = [0.1, 0.2, 0.7, 0.9],
      image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const blocks = [
      { type: 'text', index: 0, bbox, content: [{ type: 'text', content: 'Middle source text' }] },
      ...['image', 'table', 'chart'].map((type, i) => ({
        type,
        index: i + 1,
        bbox,
        content: [
          {
            type: type + '_caption',
            index: i + 10,
            bbox,
            content: [{ type: 'text', content: `provided ${type} caption` }],
          },
          {
            type: type + '_body',
            index: i + 1,
            bbox,
            content: type === 'table' ? '<table><tr><td>A</td></tr></table>' : '',
            image_path: `images/page_0_${type}_${i + 1}.png`,
          },
          {
            type: type + '_footnote',
            index: i + 20,
            bbox,
            content: [{ type: 'text', content: `provided ${type} footnote` }],
          },
        ],
      })),
    ];
    zip.file('markdown.md', 'retained');
    zip.file(
      'middle_json.json',
      JSON.stringify({
        schema: 'docvortex.middle',
        schema_version: '2.0',
        is_full_document: true,
        pages: [{ page_idx: 0, blocks }],
        metadata: { producer: { version: '4.2.3' } },
        extensions: {
          docvortex_layout: { version: 1, pages: [{ page_idx: 0, width_pt: 800, height_pt: 600 }] },
        },
      }),
    );
    zip.file(
      'structured_content.json',
      JSON.stringify({
        pages: [
          {
            page_idx: 9,
            blocks: [{ type: 'text', content: 'untyped projection', bbox: [0, 0, 1, 1] }],
          },
        ],
      }),
    );
    for (const type of ['image', 'table', 'chart'])
      zip.file(`images/page_0_${type}_${['image', 'table', 'chart'].indexOf(type) + 1}.png`, image);
    const raw = await zip.generateAsync({ type: 'uint8array' }),
      decoded = await decodeDocumentParseArchive(raw, input),
      page = decoded.artifact.pages[0];
    expect(decoded.artifact.coverage).toBe('complete');
    expect(page).toMatchObject({ pageIndex: 0, widthPt: 800, heightPt: 600 });
    expect(page.previewAssetToken).toBeUndefined();
    expect(page.blocks[0]).toMatchObject({
      text: 'Middle source text',
      bbox,
      coordinateSpace: 'normalized',
      sourceBlockIndex: 0,
    });
    const root = temporary();
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    for (const [i, type] of ['image', 'table', 'chart'].entries()) {
      const body = page.blocks.find((x) => x.kind === type + '_body')!;
      expect(body).toMatchObject({
        pageIndex: 0,
        sourceBlockIndex: i + 1,
        bbox,
        coordinateSpace: 'normalized',
        assetToken: expect.any(String),
      });
      expect(body.id).toBe(`0:${i + 1}:body:0`);
      expect(page.blocks.find((x) => x.kind === type + '_caption')).toMatchObject({
        text: `provided ${type} caption`,
        sourceBlockIndex: i + 10,
        bbox,
        coordinateSpace: 'normalized',
      });
      expect(page.blocks.find((x) => x.kind === type + '_footnote')).toMatchObject({
        text: `provided ${type} footnote`,
        sourceBlockIndex: i + 20,
        bbox,
        coordinateSpace: 'normalized',
      });
      expect(
        readDocumentParseAsset(root, input.jobId, decoded.artifact, body.assetToken!),
      ).toMatchObject({ mime: 'image/png', pageIndex: 0 });
    }
    const original = {
      sourceByteHash: input.sourceByteHash,
      sourceRef: { sourceId: 'material-a', revision: 'clock' },
      namespace: { kind: 'global-materials' },
    };
    const rows = documentParseIndexInput(
      {
        jobId: input.jobId,
        sourceId: 'material-a',
        original,
        recipeHash: input.recipeHash,
        archiveHash: decoded.artifact.archiveHash,
        stages: { persist: 'done' },
      } as unknown as DocumentParseJob,
      decoded.artifact,
    );
    expect(rows.find((x) => x.kind === 'table_body')).toMatchObject({
      originalPageIndex: 0,
      sourceBlockIndex: 2,
      bbox,
      coordinateSpace: 'normalized',
      image: { kind: 'extracted-region' },
    });
    expect(rows.find((x) => x.kind === 'chart_caption')).toMatchObject({
      text: 'provided chart caption',
      originalPageIndex: 0,
      sourceBlockIndex: 12,
      bbox,
      coordinateSpace: 'normalized',
    });
  });
  it.each(
    [
      [0, 0, 0, 1],
      [-0.1, 0, 1, 1],
      [0, 0, 1.1, 1],
      [0, 0, 1],
      [0, 0, '1', 1],
      [0, 0, null, 1],
    ].map((bbox) => ({ bbox })),
  )('omits invalid normalized bbox without clamping %#', async ({ bbox }) => {
    const zip = new JSZip();
    zip.file('markdown.md', 'retained');
    zip.file(
      'middle_json.json',
      JSON.stringify({
        schema: 'docvortex.middle',
        schema_version: '2.0',
        is_full_document: true,
        pages: [{ page_idx: 0, blocks: [{ type: 'text', content: 'source', bbox }] }],
      }),
    );
    const decoded = await decodeDocumentParseArchive(
      await zip.generateAsync({ type: 'uint8array' }),
      input,
    );
    expect(decoded.artifact.pages[0].blocks[0]).not.toHaveProperty('bbox');
    expect(decoded.artifact.pages[0].blocks[0]).not.toHaveProperty('coordinateSpace');
  });
  it('rejects ZIP traversal before JSZip sanitizes the member name', async () => {
    await expect(
      decodeDocumentParseArchive(await archive({ extra: { '../outside.txt': 'bad' } }), input),
    ).rejects.toThrow('member-invalid');
  });
  it('does not expose an unbound or nonraster asset token', async () => {
    const raw = await archive({ extra: { 'images/figure.png': 'not an image' } }),
      decoded = await decodeDocumentParseArchive(raw, input),
      root = temporary();
    persistDocumentParseArchive(root, input.jobId, raw, decoded);
    const token = decoded.artifact.files.find((x) => x.name === 'images/figure.png')!.assetToken!;
    expect(() => readDocumentParseAsset(root, input.jobId, decoded.artifact, token)).toThrow(
      'asset-unavailable',
    );
    expect(() => readDocumentParseAsset(root, input.jobId, decoded.artifact, 'other')).toThrow(
      'asset-unavailable',
    );
  });
});
describe('Native-job stage recovery policy', () => {
  function setup(mode: 'local' | 'online' = 'online') {
    const original = {
      namespace: {
        kind: 'global-materials',
        storeId: 'store',
        libraryId: 'library',
        libraryGeneration: 1,
        rootBindingRevision: 1,
      },
      sourceRef: {
        work: { namespace: 'global' },
        domain: 'material',
        sourceId: 'material-a',
        revision: 'registered-clock',
      },
      sourcePath: 'a.pdf',
      sourceByteHash: 'sha256:' + 'a'.repeat(64),
      sourceInput: { sha256: 'a'.repeat(64) },
      derivedBeforeHash: null,
      expectedPages: 2,
      config: {
        version: 2,
        revision: 'absent',
        mode: 'online',
        local: { tier: 'advanced', ocrMode: 'auto' },
        online: {
          modelVersion: 'vlm',
          isOcr: true,
          enableFormula: true,
          enableTable: true,
          language: 'ch',
        },
      },
      capturedAt: 1,
    } as unknown as DocumentParseOriginal;
    original.config.mode = mode;
    const runtime: MineruPrivateRuntimeOwner = {
      assertCurrent: vi.fn(),
      manifest: {
        version: 1,
        parserVersion: '4.2.3',
        modelRevision: 'synthetic',
        privateRoot: temporary(),
        licenseId: 'LicenseRef-MinerU-Open-Source-License',
        licenseRelativePath: 'LICENSE',
        pythonVersion: '3.11.13',
        pythonRelativePath: 'python.exe',
        workerRelativePath: 'mineru-api.exe',
        resources: [{ relativePath: 'synthetic-fixture', bytes: 0, sha256: 'a'.repeat(64) }],
        calibratedTiers: ['advanced'],
        calibrationId: 'synthetic',
      },
      beforeIndex: async (work) => work(),
      async withEndpoint<T>(_request: unknown, work: (endpoint: string) => Promise<T>) {
        return work(remote.baseUrl);
      },
    };
    original.recipe = documentParseRecipe(original.config, runtime);
    let current = newDocumentParseJob('material-a', original);
    const store = {
      listAll: vi.fn(async () => [structuredClone(current)]),
      read: vi.fn(async () => structuredClone(current)),
      list: vi.fn(async () => [structuredClone(current)]),
      write: vi.fn(async (job: DocumentParseJob, version: number | undefined) => {
        expect(version).toBe(current.version);
        current = structuredClone(job);
      }),
    };
    const c: DocumentParseExecutionContext = {
      store,
      artifactRoot: temporary(),
      readSource: () => bytes,
      assertSourceCurrent: vi.fn(),
      assertOwnerCurrent: vi.fn(),
      localRuntime: runtime,
      importArtifact: vi.fn(async () => {}),
      indexArtifact: vi.fn(async () => {}),
      notify: vi.fn(async () => {}),
      reconcile: vi.fn(async () => 'not-done' as const),
      admit: async (work) => work(),
      wait: async () => {},
      maxPolls: 1,
    };
    return { c, job: current, current: () => current };
  }
  async function retained(x: ReturnType<typeof setup>) {
    const raw = await archive(),
      decoded = await decodeDocumentParseArchive(raw, {
        jobId: x.job.jobId,
        sourceByteHash: x.job.original.sourceByteHash,
        recipeHash: x.job.recipeHash,
      });
    persistDocumentParseArchive(x.c.artifactRoot, x.job.jobId, raw, decoded);
    x.job.archiveHash = decoded.artifact.archiveHash;
    x.job.manifestHash = documentParseManifestHash(decoded.artifact);
    x.job.stages.execution = 'done';
    x.job.stages.fetch = 'done';
    x.job.stages.persist = 'done';
    x.job.coverage = 'complete';
  }
  it('PDFTERM01 projects declared local file codes only after either terminal save and never logs a retained terminal twice', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    try {
      for (const invoke of [executeDocumentParseJob, reconcileDocumentParseUpstream]) {
        for (const code of [
          'parse_failed',
          'engine_dead',
          'task_submission_failed',
          'task_refresh_failed',
          'upload_expired',
        ]) {
          warn.mockClear();
          const x = setup('local');
          x.job.remote = remote;
          x.job.stages.execution = 'running';
          const original = structuredClone(x.job.original);
          const f = fixture({
            task_id: remote.taskId,
            status: 'failed',
            files: [
              {
                file_id: remote.fileId,
                file_name: remote.fileName,
                status: 'failed',
                error: { code, message: 'private document text', param: 'C:/private/source.pdf' },
              },
            ],
          });
          x.c.protocol = f;
          let entered!: () => void, release!: () => void;
          const saving = new Promise<void>((resolve) => {
              entered = resolve;
            }),
            gate = new Promise<void>((resolve) => {
              release = resolve;
            });
          const write = x.c.store.write;
          x.c.store.write = vi.fn(async (...args: Parameters<typeof write>) => {
            entered();
            await gate;
            return write(...args);
          });
          const flight = invoke(x.job, x.c);
          try {
            await Promise.race([
              saving,
              flight.then(() => {
                throw new Error('terminal save not entered');
              }),
            ]);
            expect(
              warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
            ).toEqual([]);
          } finally {
            release();
            await flight;
          }
          const result = await flight;
          expect(x.current()).toMatchObject({
            status: 'failed',
            reason: 'upstream-failed',
            upstreamTerminal: 'failed',
            stages: {
              execution: 'failed',
              fetch: 'pending',
              persist: 'pending',
              import: 'pending',
              index: 'pending',
              notify: 'pending',
            },
          });
          expect(result.original).toEqual(original);
          expect(
            warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
          ).toEqual([
            [{ jobId: result.jobId, state: 'failed', errorCode: code }, 'mineru-upstream-terminal'],
          ]);
          expect(await invoke(result, x.c)).toEqual(result);
          expect(
            warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
          ).toHaveLength(1);
          expect(f.calls.map(({ method, url }) => [method, url])).toEqual([
            ['GET', remote.resultUrl],
          ]);
          expect(x.c.importArtifact).not.toHaveBeenCalled();
          expect(x.c.indexArtifact).not.toHaveBeenCalled();
          expect(x.c.notify).not.toHaveBeenCalled();
        }
      }
    } finally {
      warn.mockRestore();
    }
  });
  it('PDFTERM02 omits unknown malformed and missing codes and every freeform upstream field on both consumers', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    const secret =
      'https://private.invalid/source.pdf?token=fixture-secret Authorization: Bearer fixture-key C:/private/source.pdf\nprivate document text';
    const errors: unknown[] = [
      undefined,
      null,
      secret,
      [],
      {},
      { code: null },
      { code: 7 },
      { code: {} },
      { code: ['parse_failed'] },
      { code: '' },
      { code: 'PARSE_FAILED' },
      { code: 'parse_failed ' },
      { code: secret },
      { code: 'x'.repeat(10000) },
      { code: 'unrecognized_code', message: secret, param: secret },
      { code: 'parse_failed', message: secret, param: secret, raw: { secret } },
    ];
    try {
      for (const invoke of [executeDocumentParseJob, reconcileDocumentParseUpstream])
        for (const error of errors) {
          warn.mockClear();
          const x = setup('local');
          x.job.remote = remote;
          x.job.stages.execution = 'running';
          const f = fixture({
            task_id: remote.taskId,
            status: 'failed',
            error: { code: 'engine_dead', message: secret },
            files: [
              {
                file_id: remote.fileId,
                file_name: remote.fileName,
                status: 'failed',
                error,
                filename: secret,
                result_url: secret,
              },
            ],
          });
          x.c.protocol = f;
          const result = await invoke(x.job, x.c),
            calls = warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal');
          const known =
            error !== null &&
            typeof error === 'object' &&
            !Array.isArray(error) &&
            (error as Record<string, unknown>).code === 'parse_failed';
          expect(calls).toEqual([
            [
              {
                jobId: x.job.jobId,
                state: 'failed',
                ...(known ? { errorCode: 'parse_failed' } : {}),
              },
              'mineru-upstream-terminal',
            ],
          ]);
          expect(JSON.stringify(calls)).not.toMatch(
            /private|fixture-secret|fixture-key|source\.pdf|Authorization|message|param|filename|result_url|raw/,
          );
          expect(Object.keys(calls[0][0] as object).sort()).toEqual(
            known ? ['errorCode', 'jobId', 'state'] : ['jobId', 'state'],
          );
          expect(result).toMatchObject({
            status: 'failed',
            reason: 'upstream-failed',
            coverage: 'unknown',
          });
          expect(result).not.toHaveProperty('errorCode');
          expect(result).not.toHaveProperty('raw');
          expect(f.calls.map(({ method, url }) => [method, url])).toEqual([
            ['GET', remote.resultUrl],
          ]);
        }
    } finally {
      warn.mockRestore();
    }
  });
  it('PDFTERM03 keeps canceled pending invalid and online responses free of local terminal failure warnings', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    try {
      for (const invoke of [executeDocumentParseJob, reconcileDocumentParseUpstream]) {
        for (const kind of ['canceled', 'pending', 'http', 'identity', 'online'] as const) {
          warn.mockClear();
          const x = setup(kind === 'online' ? 'online' : 'local');
          x.job.stages.execution = 'running';
          x.job.remote =
            kind === 'online'
              ? { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' }
              : remote;
          const body =
            kind === 'online'
              ? {
                  code: 0,
                  data: {
                    batch_id: 'batch',
                    extract_result: [
                      {
                        data_id: x.job.jobId,
                        file_name: 'a.pdf',
                        state: 'failed',
                        err_msg: 'private',
                        error: { code: 'engine_dead' },
                      },
                    ],
                  },
                }
              : {
                  task_id: remote.taskId,
                  status:
                    kind === 'pending' ? 'running' : kind === 'canceled' ? 'canceled' : 'failed',
                  files: [
                    {
                      file_id: remote.fileId,
                      file_name: kind === 'identity' ? 'wrong.pdf' : remote.fileName,
                      status:
                        kind === 'pending'
                          ? 'running'
                          : kind === 'canceled'
                            ? 'canceled'
                            : 'failed',
                      error: { code: 'engine_dead', message: 'private' },
                    },
                  ],
                };
          const f = fixture(body, kind === 'http' ? 503 : 200);
          x.c.protocol = f;
          const result = await invoke(x.job, x.c);
          expect(
            warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
          ).toEqual([]);
          expect(f.calls).toHaveLength(1);
          expect(f.calls[0].method).toBe('GET');
          if (kind === 'canceled')
            expect(result).toMatchObject({
              status: 'failed',
              reason: 'upstream-canceled',
              upstreamTerminal: 'canceled',
            });
          if (kind === 'online')
            expect(result).toMatchObject({
              status: 'failed',
              reason: 'upstream-failed',
              upstreamTerminal: 'failed',
            });
          expect(x.c.importArtifact).not.toHaveBeenCalled();
          expect(x.c.indexArtifact).not.toHaveBeenCalled();
          expect(x.c.notify).not.toHaveBeenCalled();
        }
      }
    } finally {
      warn.mockRestore();
    }
  });
  it('PDFTERM04 preserves terminal persistence failure identity without warning or another request in either consumer', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    try {
      for (const invoke of [executeDocumentParseJob, reconcileDocumentParseUpstream]) {
        warn.mockClear();
        const x = setup('local');
        x.job.remote = remote;
        x.job.stages.execution = 'running';
        const before = structuredClone(x.current()),
          failure = new Error('native terminal persistence refused');
        const f = fixture({
          task_id: remote.taskId,
          status: 'failed',
          files: [
            {
              file_id: remote.fileId,
              file_name: remote.fileName,
              status: 'failed',
              error: { code: 'engine_dead', message: 'private' },
            },
          ],
        });
        x.c.protocol = f;
        vi.mocked(x.c.store.write).mockRejectedValueOnce(failure);
        await expect(invoke(x.job, x.c)).rejects.toBe(failure);
        expect(
          warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
        ).toEqual([]);
        expect(x.current()).toEqual(before);
        expect(x.c.store.write).toHaveBeenCalledOnce();
        expect(f.calls.map(({ method, url }) => [method, url])).toEqual([
          ['GET', remote.resultUrl],
        ]);
      }
    } finally {
      warn.mockRestore();
    }
  });
  it('PDFTERM05 retains the actual POST PUT GET sequence and native failure metadata before a no-op reconciliation', async () => {
    const warn = vi.spyOn(getLogger(), 'warn');
    try {
      const x = setup('local'),
        original = structuredClone(x.job.original),
        uploadUrl = remote.baseUrl + '/v1/tasks/task-a/uploads/file-a';
      const create = fixture(
        {
          task_id: remote.taskId,
          status: 'waiting-file',
          files: [
            {
              file_id: remote.fileId,
              file_name: remote.fileName,
              status: 'waiting-file',
              upload: { url: uploadUrl, headers: {}, expires_at: 4000000000 },
            },
          ],
        },
        202,
      );
      const upload = fixture({}, 204),
        poll = fixture({
          task_id: remote.taskId,
          status: 'failed',
          files: [
            {
              file_id: remote.fileId,
              file_name: remote.fileName,
              status: 'failed',
              error: { code: 'parse_failed', message: 'not an engine classification' },
            },
          ],
        });
      const calls: MineruProtocolRequest[] = [];
      x.c.protocol = {
        transport: async (request) => {
          calls.push(request);
          return request.method === 'POST'
            ? create.transport(request)
            : request.method === 'PUT'
              ? upload.transport(request)
              : poll.transport(request);
        },
      };
      const result = await executeDocumentParseJob(x.job, x.c);
      expect(calls.map(({ method, url }) => [method, url])).toEqual([
        ['POST', remote.baseUrl + '/v1/tasks'],
        ['PUT', uploadUrl],
        ['GET', remote.resultUrl],
      ]);
      expect(result).toMatchObject({
        status: 'failed',
        reason: 'upstream-failed',
        remote,
        upstreamTerminal: 'failed',
        coverage: 'unknown',
        stages: {
          execution: 'failed',
          fetch: 'pending',
          persist: 'pending',
          import: 'pending',
          index: 'pending',
          notify: 'pending',
        },
      });
      expect(result.effect).toBeUndefined();
      expect(result.original).toEqual(original);
      expect(
        warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
      ).toEqual([
        [
          { jobId: x.job.jobId, state: 'failed', errorCode: 'parse_failed' },
          'mineru-upstream-terminal',
        ],
      ]);
      expect(await reconcileDocumentParseUpstream(result, x.c)).toEqual(result);
      expect(calls).toHaveLength(3);
      expect(
        warn.mock.calls.filter(([, message]) => message === 'mineru-upstream-terminal'),
      ).toHaveLength(1);
      expect(x.c.importArtifact).not.toHaveBeenCalled();
      expect(x.c.indexArtifact).not.toHaveBeenCalled();
      expect(x.c.notify).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it('preserves the actual source-unqualified index refusal as retryable without parse replay', async () => {
    const x = setup();
    await retained(x);
    x.job.stages.import = 'done';
    x.c.indexArtifact = vi.fn(async () => {
      throw new Error('mineru-index-source-unqualified');
    });
    const transport = vi.fn();
    x.c.protocol = { transport };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'mineru-index-source-unqualified',
      coverage: 'complete',
      stages: { index: 'failed' },
    });
    expect(documentParseJobView(result).canRetry).toBe(true);
    expect(transport).not.toHaveBeenCalled();
  });
  it.each(['import', 'guard', 'startup'] as const)(
    'does not expose arbitrary prefixed %s exception text',
    async (location) => {
      const x = setup(location === 'startup' ? 'local' : 'online');
      if (location !== 'startup') await retained(x);
      const secret = new Error(
        'mineru-untrusted stale private https://signed.invalid/?synthetic=1 C:/private/path',
      );
      if (location === 'startup')
        x.c.localRuntime = {
          ...x.c.localRuntime!,
          withEndpoint: async () => {
            throw secret;
          },
        };
      else if (location === 'guard')
        x.c.assertSourceCurrent = () => {
          throw secret;
        };
      else
        x.c.importArtifact = async () => {
          throw secret;
        };
      const result = await executeDocumentParseJob(x.job, x.c);
      expect(result.status).toBe('failed');
      expect(JSON.stringify(documentParseJobView(result))).not.toMatch(
        /private|credential|signed.invalid/,
      );
      expect(result.reason).toBe(
        location === 'startup' ? 'local-runtime-start-failed' : 'parser-stage-failed',
      );
    },
  );
  it('waits an aborted execution actual write settlement, reloads its saved version and resumes for a fresh caller', async () => {
    const x = setup(),
      cancel = new AbortController();
    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const write = x.c.store.write;
    let first = true;
    x.c.store.write = vi.fn(async (...args: Parameters<typeof write>) => {
      if (first) {
        first = false;
        entered();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      await write(...args);
    });
    const protocol = fixture({}, 401);
    x.c.protocol = protocol;
    const stopped = executeDocumentParseJob(x.job, { ...x.c, callerSignal: cancel.signal });
    await started;
    cancel.abort();
    await expect(stopped).rejects.toThrow('mineru-wait-stopped');
    const resumed = executeDocumentParseJob(x.job, x.c);
    let settled = false;
    void resumed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    finish();
    const result = await resumed;
    expect(result).toMatchObject({ status: 'failed', reason: 'upstream-http' });
    expect(result.version).toBeGreaterThan(x.job.version + 1);
    expect(protocol.calls).toHaveLength(1);
    expect(x.c.store.read).toHaveBeenCalledOnce();
  });
  it('a crash/lost create without identity becomes unknown with zero POST/PUT on retry', async () => {
    const x = setup();
    x.job.effect = 'create-dispatching';
    const transport = vi.fn();
    x.c.protocol = { transport };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result.status).toBe('unknown');
    expect(transport).not.toHaveBeenCalled();
    expect(documentParseJobView(result).canRetry).toBe(false);
  });
  it('preflights the frozen online credential before create intent and performs no network effect', async () => {
    const x = setup(),
      transport = vi.fn();
    x.c.protocol = { transport };
    snapshotKey.mockImplementationOnce(() => {
      throw new Error('mineru-protection');
    });
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'mineru-protection',
      stages: { execution: 'failed' },
    });
    expect(result.effect).toBeUndefined();
    expect(x.current().effect).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
    expect(documentParseJobView(result).canRetry).toBe(true);
  });
  it('separates definitive Hosted rejection from an ambiguous lost admission', async () => {
    const rejected = setup();
    const rejection = vi.fn(async () => ({
      status: 401,
      bytes: Buffer.from(JSON.stringify({ code: 'A0211' })),
    }));
    rejected.c.protocol = { transport: rejection };
    const failed = await executeDocumentParseJob(rejected.job, rejected.c);
    expect(failed).toMatchObject({
      status: 'failed',
      reason: 'upstream-http',
      stages: { execution: 'failed' },
    });
    expect(failed.effect).toBeUndefined();
    expect(rejection).toHaveBeenCalledOnce();

    const lost = setup();
    const transport = vi.fn(async () => {
      throw new Error('lost response');
    });
    lost.c.protocol = { transport };
    const unknown = await executeDocumentParseJob(lost.job, lost.c);
    expect(unknown).toMatchObject({
      status: 'unknown',
      effect: 'create-unknown',
      stages: { execution: 'unknown' },
    });
    expect(documentParseJobView(unknown).canRetry).toBe(false);
    expect((await executeDocumentParseJob(unknown, lost.c)).status).toBe('unknown');
    expect(transport).toHaveBeenCalledOnce();
  });
  it('clears an unsent create intent when parser configuration changes at the native commit boundary', async () => {
    const x = setup(),
      transport = vi.fn(),
      nativeWrite = x.c.store.write;
    x.c.protocol = { transport };
    x.c.store.write = vi.fn(async (...args: Parameters<typeof nativeWrite>) => {
      await nativeWrite(...args);
      if (args[0].effect === 'create-dispatching')
        configGuard.mockImplementationOnce(() => {
          throw new Error('mineru-config-changed');
        });
    });
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({ status: 'stale', reason: 'source-or-config-changed' });
    expect(result.effect).toBeUndefined();
    expect(x.current().effect).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });
  it('clears an unsent upload intent when owner observation stops at its native commit boundary', async () => {
    const x = setup('local'),
      transport = vi.fn(),
      abort = new AbortController(),
      nativeWrite = x.c.store.write;
    x.job.remote = remote;
    x.job.upload = {
      remote,
      url: remote.baseUrl + '/v1/tasks/task-a/uploads/file-a',
      headers: {},
      expiresAt: 4000000000,
    };
    x.c.protocol = { transport };
    x.c.waitSignal = abort.signal;
    x.c.store.write = vi.fn(async (...args: Parameters<typeof nativeWrite>) => {
      await nativeWrite(...args);
      if (args[0].effect === 'upload-dispatching') abort.abort();
    });
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'stopped',
      reason: 'waiting-stopped',
      remote,
      stages: { execution: 'failed' },
    });
    expect(result.effect).toBeUndefined();
    expect(result.uploadAttempted).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
    expect(documentParseJobView(result).canRetry).toBe(true);
  });
  it('rejects an empty source before creating an upstream intent', async () => {
    const x = setup(),
      transport = vi.fn();
    x.c.protocol = { transport };
    x.c.readSource = () => new Uint8Array();
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({ status: 'failed', reason: 'mineru-source-empty' });
    expect(result.effect).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });
  it('rejects a changed local runtime recipe before creating an upstream intent', async () => {
    const x = setup('local'),
      transport = vi.fn();
    x.c.protocol = { transport };
    x.c.localRuntime!.manifest.modelRevision = 'replacement-runtime-recipe';
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({ status: 'failed', reason: 'mineru-runtime-recipe-changed' });
    expect(result.effect).toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
  });
  it('executes a newly recovered local upload action once inside the same bounded observation', async () => {
    const x = setup('local'),
      raw = await archive(),
      uploadUrl = remote.baseUrl + '/v1/tasks/task-a/uploads/file-a';
    x.job.stages.execution = 'running';
    x.job.remote = remote;
    x.c.maxPolls = 3;
    let taskGets = 0;
    const transport = vi.fn(async (request: MineruProtocolRequest) => {
      if (request.method === 'PUT') return { status: 204, bytes: new Uint8Array() };
      if (request.url === remote.resultUrl && ++taskGets === 1)
        return {
          status: 200,
          bytes: Buffer.from(
            JSON.stringify({
              task_id: 'task-a',
              status: 'waiting-file',
              files: [
                {
                  file_id: 'file-a',
                  file_name: 'a.pdf',
                  status: 'waiting-file',
                  upload: {
                    url: uploadUrl,
                    headers: { 'X-Fixture': 'one' },
                    expires_at: 4000000000,
                  },
                },
              ],
            }),
          ),
        };
      if (request.url === remote.resultUrl)
        return {
          status: 200,
          bytes: Buffer.from(
            JSON.stringify({
              task_id: 'task-a',
              status: 'completed',
              files: [
                {
                  file_id: 'file-a',
                  file_name: 'a.pdf',
                  status: 'completed',
                  parse: { tier: 'advanced', parser_version: '4.2.3' },
                  result_url: remote.baseUrl + '/v1/files/file-a/content',
                },
              ],
            }),
          ),
        };
      return { status: 200, bytes: raw };
    });
    x.c.protocol = { transport };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result.status).toBe('completed');
    expect(transport.mock.calls.map(([request]) => request.method)).toEqual([
      'GET',
      'PUT',
      'GET',
      'GET',
    ]);
    const uploadIntents = vi
      .mocked(x.c.store.write)
      .mock.calls.map(([job]) => job)
      .filter((job) => job.effect === 'upload-dispatching');
    expect(uploadIntents).toHaveLength(1);
    expect(uploadIntents[0]).toMatchObject({ uploadAttempted: true, upload: { url: uploadUrl } });

    const ambiguous = setup('local');
    ambiguous.job.stages.execution = 'running';
    ambiguous.job.remote = remote;
    ambiguous.c.maxPolls = 2;
    const ambiguousTransport = vi.fn(async (request: MineruProtocolRequest) => {
      if (request.method === 'PUT') throw new Error('lost upload response');
      return {
        status: 200,
        bytes: Buffer.from(
          JSON.stringify({
            task_id: 'task-a',
            status: 'waiting-file',
            files: [
              {
                file_id: 'file-a',
                file_name: 'a.pdf',
                status: 'waiting-file',
                upload: { url: uploadUrl, headers: {}, expires_at: 4000000000 },
              },
            ],
          }),
        ),
      };
    });
    ambiguous.c.protocol = { transport: ambiguousTransport };
    const lost = await executeDocumentParseJob(ambiguous.job, ambiguous.c);
    expect(lost).toMatchObject({
      status: 'unknown',
      effect: 'upload-unknown',
      uploadAttempted: true,
    });
    const reconciled = await executeDocumentParseJob(lost, ambiguous.c);
    expect(reconciled).toMatchObject({
      status: 'unknown',
      effect: 'upload-unknown',
      uploadAttempted: true,
    });
    expect(ambiguousTransport.mock.calls.map(([request]) => request.method)).toEqual([
      'GET',
      'PUT',
      'GET',
    ]);

    const attempted = setup('local');
    attempted.job.stages.execution = 'running';
    attempted.job.remote = remote;
    attempted.job.upload = { remote, url: uploadUrl, headers: {}, expiresAt: 4000000000 };
    attempted.job.uploadAttempted = true;
    const attemptedTransport = vi.fn(async (_request: MineruProtocolRequest) => ({
      status: 200,
      bytes: Buffer.from(
        JSON.stringify({
          task_id: 'task-a',
          status: 'waiting-file',
          files: [
            {
              file_id: 'file-a',
              file_name: 'a.pdf',
              status: 'waiting-file',
              upload: { url: uploadUrl, headers: {}, expires_at: 4000000000 },
            },
          ],
        }),
      ),
    }));
    attempted.c.protocol = { transport: attemptedTransport };
    expect(await executeDocumentParseJob(attempted.job, attempted.c)).toMatchObject({
      status: 'unknown',
      effect: 'upload-unknown',
    });
    expect(attemptedTransport.mock.calls.map(([request]) => request.method)).toEqual(['GET']);
  });
  it('persists observation-ended after the bounded poll budget instead of appearing active', async () => {
    const x = setup(),
      raw = await archive();
    x.job.stages.execution = 'running';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.c.maxPolls = 2;
    let completed = false;
    const transport = vi.fn(async (request: MineruProtocolRequest) =>
      request.url.includes('/extract-results/batch/')
        ? {
            status: 200,
            bytes: Buffer.from(
              JSON.stringify({
                code: 0,
                data: {
                  batch_id: 'batch',
                  extract_result: [
                    {
                      data_id: x.job.jobId,
                      file_name: 'a.pdf',
                      state: completed ? 'done' : 'running',
                      ...(completed ? { full_zip_url: 'https://cdn.example/archive' } : {}),
                    },
                  ],
                },
              }),
            ),
          }
        : { status: 200, bytes: raw },
    );
    x.c.protocol = { transport };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'stopped',
      reason: 'poll-limit-reached',
      stages: { execution: 'running' },
    });
    expect(x.current()).toMatchObject({ status: 'stopped', reason: 'poll-limit-reached' });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(documentParseJobView(result).canRetry).toBe(true);
    completed = true;
    const resumed = await executeDocumentParseJob(result, x.c);
    expect(resumed.status).toBe('completed');
    expect(
      transport.mock.calls.every(([request]) => !['POST', 'PUT'].includes(request.method)),
    ).toBe(true);
  });
  it('persists a known runtime-start failure before execution begins', async () => {
    const x = setup('local'),
      runtime = x.c.localRuntime!;
    x.c.localRuntime = {
      ...runtime,
      withEndpoint: vi.fn(async () => {
        throw new Error('mineru-runtime-start-failed');
      }),
    } as MineruPrivateRuntimeOwner;
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'mineru-runtime-start-failed',
      stages: { execution: 'failed' },
    });
    expect(x.current()).toMatchObject({ status: 'failed', stages: { execution: 'failed' } });
  });
  it.each([false, true])(
    'releases the real managed parser borrow before index settlement while preserving other intake (%s)',
    async (otherIntake) => {
      const x = setup('local'),
        root = temporary(),
        state = path.join(root, 'state'),
        raw = await archive();
      mkdirSync(state);
      writeFileSync(path.join(root, 'mineru-api.exe'), 'synthetic worker');
      let running = false;
      const lease = {
        endpoint: remote.baseUrl,
        privateStateRoot: state,
        environment: { HOME: state, USERPROFILE: state, TEMP: state, TMP: state },
        assertCurrent: vi.fn(),
        isRunning: () => running,
        start: vi.fn(async () => {
          running = true;
        }),
        stop: vi.fn(async () => {
          running = false;
        }),
        join: vi.fn(async () => ({ empty: true })),
        release: vi.fn(async () => {}),
      } satisfies MineruManagedLease;
      const owner = createManagedDocumentParserRuntime({
        manifest: {
          version: 1,
          parserVersion: '4.2.3',
          modelRevision: 'synthetic',
          privateRoot: root,
          pythonVersion: '3.11.13',
          pythonRelativePath: 'python.exe',
          workerRelativePath: 'mineru-api.exe',
          licenseId: 'LicenseRef-MinerU-Open-Source-License',
          licenseRelativePath: 'LICENSE',
          resources: [{ relativePath: 'mineru-api.exe', bytes: 16, sha256: 'a'.repeat(64) }],
          calibratedTiers: ['advanced'],
          calibrationId: 'synthetic',
        },
        assertCurrent: vi.fn(),
        acquire: async () => lease,
        transport: async () => ({ status: 200, bytes: new Uint8Array() }),
        startupTimeoutMs: 1000,
        closeTimeoutMs: 1000,
        healthPollMs: 1,
      });
      x.c.localRuntime = owner;
      x.c.beforeLocalIndex = async (work) => {
        await owner.close();
        return work();
      };
      let releaseOther: (() => void) | undefined, other: Promise<void> | undefined;
      if (otherIntake) {
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          releaseOther = resolve;
        });
        other = owner.withEndpoint({ tier: 'advanced' }, async () => {
          entered();
          await gate;
        });
        await started;
      }
      const transport = vi.fn(async (request: MineruProtocolRequest) => {
        if (request.method === 'POST')
          return {
            status: 202,
            bytes: Buffer.from(
              JSON.stringify({
                task_id: remote.taskId,
                status: 'pending',
                files: [
                  {
                    file_id: remote.fileId,
                    file_name: remote.fileName,
                    status: 'waiting-file',
                    upload: {
                      url: remote.baseUrl + '/v1/tasks/task-a/uploads/file-a',
                      headers: {},
                      expires_at: 4000000000,
                    },
                  },
                ],
              }),
            ),
          };
        if (request.method === 'PUT') return { status: 204, bytes: new Uint8Array() };
        if (request.url === remote.resultUrl)
          return {
            status: 200,
            bytes: Buffer.from(
              JSON.stringify({
                task_id: remote.taskId,
                status: 'completed',
                files: [
                  {
                    file_id: remote.fileId,
                    file_name: remote.fileName,
                    status: 'completed',
                    parse: { tier: 'advanced', parser_version: '4.2.3' },
                    result_url: remote.baseUrl + '/v1/files/file-a/content',
                  },
                ],
              }),
            ),
          };
        return { status: 200, bytes: raw };
      });
      x.c.protocol = { transport };
      x.c.indexArtifact = vi.fn(async () => {
        expect(x.current().stages).toMatchObject({
          execution: 'done',
          fetch: 'done',
          persist: 'done',
          import: 'done',
        });
        expect(lease.release).toHaveBeenCalledOnce();
      });
      try {
        let result = await executeDocumentParseJob(x.job, x.c);
        if (otherIntake) {
          expect(result).toMatchObject({
            status: 'failed',
            reason: 'mineru-worker-active-intake',
            coverage: 'complete',
            stages: { index: 'failed' },
          });
          expect(lease.stop).not.toHaveBeenCalled();
          expect(lease.release).not.toHaveBeenCalled();
          releaseOther!();
          await other;
          result = await executeDocumentParseJob(result, x.c);
        }
        expect(result).toMatchObject({
          jobId: x.job.jobId,
          status: 'completed',
          coverage: 'complete',
        });
        expect(result.original).toEqual(x.job.original);
        expect(transport.mock.calls.map(([request]) => request.method)).toEqual([
          'POST',
          'PUT',
          'GET',
          'GET',
        ]);
        expect(x.c.importArtifact).toHaveBeenCalledOnce();
        expect(lease.start).toHaveBeenCalledOnce();
        expect(lease.stop).toHaveBeenCalledOnce();
        expect(lease.join).toHaveBeenCalledOnce();
        expect(lease.release).toHaveBeenCalledOnce();
      } finally {
        releaseOther?.();
        await other;
        await owner.close();
      }
    },
  );
  it('never overwrites later native state when the endpoint owner rejects after entered work', async () => {
    const x = setup('local');
    x.c.localRuntime = {
      ...x.c.localRuntime!,
      withEndpoint: async (_options, work) => {
        await work(remote.baseUrl);
        throw new Error('mineru-runtime-release-failed');
      },
    };
    x.c.protocol = { transport: async () => ({ status: 401, bytes: new Uint8Array() }) };
    await expect(executeDocumentParseJob(x.job, x.c)).rejects.toThrow(
      'mineru-runtime-release-failed',
    );
    expect(x.current()).toMatchObject({
      status: 'failed',
      reason: 'upstream-http',
      stages: { execution: 'failed' },
    });
    expect(x.c.store.write).toHaveBeenCalledTimes(2);
  });
  it('propagates a failed native save without retrying an old version or dispatching', async () => {
    const x = setup(),
      transport = vi.fn();
    x.c.protocol = { transport };
    vi.mocked(x.c.store.write).mockRejectedValueOnce(new Error('native-write-failed'));
    await expect(executeDocumentParseJob(x.job, x.c)).rejects.toThrow('native-write-failed');
    expect(x.c.store.write).toHaveBeenCalledOnce();
    expect(x.current().version).toBe(1);
    expect(transport).not.toHaveBeenCalled();
  });
  it('retains upload ambiguity when reconciliation GET is unavailable and never replays PUT', async () => {
    const x = setup('local');
    x.job.remote = remote;
    x.job.effect = 'upload-unknown';
    x.job.uploadAttempted = true;
    x.job.upload = {
      remote,
      url: remote.baseUrl + '/v1/tasks/task-a/uploads/file-a',
      headers: {},
      expiresAt: 4000000000,
    };
    const transport = vi.fn(async (_request: MineruProtocolRequest) => ({
      status: 401,
      bytes: new Uint8Array(),
    }));
    x.c.protocol = { transport };
    const first = await executeDocumentParseJob(x.job, x.c);
    expect(first).toMatchObject({
      status: 'unknown',
      effect: 'upload-unknown',
      uploadAttempted: true,
      stages: { execution: 'unknown' },
    });
    const second = await executeDocumentParseJob(first, x.c);
    expect(second).toMatchObject({
      status: 'unknown',
      effect: 'upload-unknown',
      uploadAttempted: true,
    });
    expect(transport.mock.calls.every(([request]) => request.method === 'GET')).toBe(true);
  });
  it.each(['local', 'online'] as const)(
    'retains the actionable %s upload after a definite no-effect rejection and retries PUT without POST',
    async (mode) => {
      const x = setup(mode),
        raw = await archive();
      x.job.remote =
        mode === 'local'
          ? remote
          : { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
      x.job.upload =
        mode === 'local'
          ? {
              remote,
              url: remote.baseUrl + '/v1/tasks/task-a/uploads/file-a',
              headers: {},
              expiresAt: 4000000000,
            }
          : {
              remote: x.job.remote as Extract<
                NonNullable<DocumentParseJob['remote']>,
                { mode: 'online' }
              >,
              uploadUrl: 'https://synthetic.invalid/upload',
            };
      const saved = structuredClone(x.job.upload),
        transport = vi.fn(
          async (request: MineruProtocolRequest): Promise<MineruProtocolResponse> => {
            if (request.method === 'PUT')
              return { status: 429, bytes: Buffer.from('rate limited') };
            throw new Error('unexpected request');
          },
        );
      x.c.protocol = { transport };
      const first = await executeDocumentParseJob(x.job, x.c);
      expect(first).toMatchObject({ status: 'failed', reason: 'upstream-http', upload: saved });
      expect(first.uploadAttempted).toBeUndefined();
      expect(first.effect).toBeUndefined();
      transport.mockImplementation(async (request) =>
        request.method === 'PUT'
          ? { status: 200, bytes: new Uint8Array() }
          : request.url.endsWith('/upload')
            ? { status: 500, bytes: new Uint8Array() }
            : request.url.includes('/extract-results/')
              ? {
                  status: 200,
                  bytes: Buffer.from(
                    JSON.stringify({
                      code: 0,
                      data: {
                        batch_id: 'batch',
                        extract_result: [
                          {
                            data_id: x.job.jobId,
                            file_name: 'a.pdf',
                            state: 'done',
                            full_zip_url: 'https://synthetic.invalid/archive',
                          },
                        ],
                      },
                    }),
                  ),
                }
              : request.url === remote.resultUrl
                ? {
                    status: 200,
                    bytes: Buffer.from(
                      JSON.stringify({
                        task_id: 'task-a',
                        status: 'completed',
                        files: [
                          {
                            file_id: 'file-a',
                            file_name: 'a.pdf',
                            status: 'completed',
                            parse: { tier: 'advanced', parser_version: '4.2.3' },
                            result_url: remote.baseUrl + '/v1/files/file-a/content',
                          },
                        ],
                      }),
                    ),
                  }
                : { status: 200, bytes: raw },
      );
      const second = await executeDocumentParseJob(first, x.c);
      expect(second.stages.persist).toBe('done');
      expect(transport.mock.calls.map(([request]) => request.method)).toEqual([
        'PUT',
        'PUT',
        'GET',
        'GET',
      ]);
    },
  );
  it('joins a callback that is still committing after the provider aborts only its wait', async () => {
    const x = setup('local'),
      stop = new AbortController();
    let open: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const originalWrite = x.c.store.write;
    vi.mocked(x.c.store.write).mockImplementationOnce(async (...args) => {
      await gate;
      return originalWrite(...args);
    });
    x.c.waitSignal = stop.signal;
    x.c.localRuntime = {
      ...x.c.localRuntime!,
      withEndpoint: async (options, work) => {
        void work(remote.baseUrl);
        return new Promise((_resolve, reject) =>
          options.signal!.addEventListener(
            'abort',
            () => reject(new Error('mineru-provider-wait-aborted')),
            { once: true },
          ),
        );
      },
    };
    let settled = false;
    const actual = executeDocumentParseJob(x.job, x.c);
    void actual.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(x.c.store.write).toHaveBeenCalledOnce());
    stop.abort();
    await Promise.resolve();
    expect(settled).toBe(false);
    open!();
    await expect(actual).rejects.toThrow('mineru-provider-wait-aborted');
    expect(x.current().version).toBeGreaterThan(1);
  });
  it.each(['   ', 'invalid\r\nkey'])(
    'rejects malformed decrypted credentials before recording create intent',
    async (key) => {
      const x = setup(),
        transport = vi.fn();
      x.c.protocol = { transport };
      snapshotKey.mockReturnValueOnce(key);
      const result = await executeDocumentParseJob(x.job, x.c);
      expect(result).toMatchObject({ status: 'failed', reason: 'mineru-invalid-key' });
      expect(result.effect).toBeUndefined();
      expect(transport).not.toHaveBeenCalled();
    },
  );
  it('binds Root index input to the actual job namespace/SourceRef/recipe and keeps figure regions distinct', async () => {
    const x = setup(),
      raw = await archive();
    const { artifact } = await decodeDocumentParseArchive(raw, {
      sourceByteHash: x.job.original.sourceByteHash,
      recipeHash: x.job.recipeHash,
      jobId: x.job.jobId,
    });
    x.job.stages.persist = 'done';
    x.job.archiveHash = artifact.archiveHash;
    artifact.pages[0].blocks.push({
      id: 'figure',
      kind: 'figure',
      pageIndex: 0,
      assetToken: 'synthetic-region',
      bbox: [1, 2, 3, 4],
      coordinateSpace: 'pdf-points',
      confidence: 0.7,
    });
    const rows = documentParseIndexInput(x.job, artifact);
    expect(rows[0]).toMatchObject({
      namespace: x.job.original.namespace,
      sourceRef: x.job.original.sourceRef,
      sourceRevision: 'registered-clock',
      jobId: x.job.jobId,
    });
    expect(rows[0]).not.toHaveProperty('bbox');
    expect(rows.find((x) => x.blockId === 'figure')).toMatchObject({
      image: { assetToken: 'synthetic-region', kind: 'extracted-region' },
      bbox: [1, 2, 3, 4],
      coordinateSpace: 'pdf-points',
      confidence: 0.7,
    });
    expect(() => documentParseIndexInput(x.job, { ...artifact, recipeHash: 'different' })).toThrow(
      'unqualified',
    );
    expect(() => documentParseIndexInput(x.job, { ...artifact, jobId: 'foreign' })).toThrow(
      'unqualified',
    );
  });
  it('upstream done plus download failure retries only GET, preserving native job/mode/source', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const requests: MineruProtocolRequest[] = [];
    x.c.protocol = {
      transport: async (r) => {
        requests.push(r);
        return { status: 503, bytes: new Uint8Array() };
      },
    };
    const failed = await executeDocumentParseJob(x.job, x.c);
    expect(failed.stages.execution).toBe('done');
    expect(failed.stages.fetch).toBe('failed');
    const retried = await executeDocumentParseJob(failed, x.c);
    expect(retried.jobId).toBe(x.job.jobId);
    expect(retried.original).toEqual(x.job.original);
    expect(requests.map((x) => x.method)).toEqual(['GET', 'GET']);
    expect(requests[0].headers).toEqual({});
    expect(requests[1].headers.Authorization).toBe('Bearer fixture-secret');
    expect(retried.stages.execution).toBe('done');
  });
  it.each(['online', 'local'] as const)(
    '%s failed download refreshes the saved identity with GET then finishes the same job without POST/PUT',
    async (mode) => {
      const x = setup(mode),
        raw = await archive(),
        requests: MineruProtocolRequest[] = [];
      x.job.stages.execution = 'done';
      x.job.remote =
        mode === 'online'
          ? { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' }
          : remote;
      const oldUrl =
        mode === 'online'
          ? 'https://cdn.example/expired'
          : remote.baseUrl + '/v1/files/file-a/content';
      const freshUrl = mode === 'online' ? 'https://cdn.example/fresh' : oldUrl;
      x.job.zipUrl = oldUrl;
      x.c.protocol = {
        transport: async (request) => {
          requests.push(request);
          if (requests.length === 1) return { status: 403, bytes: new Uint8Array() };
          if (requests.length === 2)
            return {
              status: 200,
              bytes: Buffer.from(
                JSON.stringify(
                  mode === 'online'
                    ? {
                        code: 0,
                        data: {
                          batch_id: 'batch',
                          extract_result: [
                            {
                              data_id: x.job.jobId,
                              file_name: 'a.pdf',
                              state: 'done',
                              full_zip_url: freshUrl,
                            },
                          ],
                        },
                      }
                    : {
                        task_id: remote.taskId,
                        status: 'completed',
                        files: [
                          {
                            file_id: remote.fileId,
                            file_name: 'a.pdf',
                            status: 'completed',
                            parse: { tier: 'advanced', parser_version: '4.2.3' },
                            result_url: freshUrl,
                          },
                        ],
                      },
                ),
              ),
            };
          return { status: 200, bytes: raw };
        },
      };
      const first = await executeDocumentParseJob(x.job, x.c);
      expect(first.stages).toMatchObject({ execution: 'done', fetch: 'failed' });
      const second = await executeDocumentParseJob(first, x.c);
      expect(second.status).toBe('completed');
      expect(second.jobId).toBe(x.job.jobId);
      expect(second.original).toEqual(x.job.original);
      expect(second.remote).toEqual(x.job.remote);
      expect(requests.map((x) => x.method)).toEqual(['GET', 'GET', 'GET']);
      expect(requests.map((x) => x.url)).toEqual([
        oldUrl,
        mode === 'online'
          ? 'https://mineru.net/api/v4/extract-results/batch/batch'
          : remote.resultUrl,
        freshUrl,
      ]);
      expect(requests[0].headers).toEqual({});
      expect(requests[2].headers).toEqual({});
      expect(x.c.importArtifact).toHaveBeenCalledOnce();
    },
  );
  it('persists before import, then an index failure resumes index/notify without refetching or importing', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await archive();
    const transport = vi.fn(async () => ({ status: 200, bytes: raw }));
    x.c.protocol = { transport };
    vi.mocked(x.c.indexArtifact).mockRejectedValueOnce(new Error('fixture index failure'));
    const first = await executeDocumentParseJob(x.job, x.c);
    expect(first.stages).toMatchObject({
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'failed',
    });
    const second = await executeDocumentParseJob(first, x.c);
    expect(second.status).toBe('completed');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(x.c.importArtifact).toHaveBeenCalledTimes(1);
    expect(x.c.indexArtifact).toHaveBeenCalledTimes(2);
    expect(x.c.notify).toHaveBeenCalledTimes(1);
  });
  it('awaits the accepted callback phase hook before index starts and retries only that stage after an unsettled peer', async () => {
    const x = setup('local'),
      raw = await archive();
    let borrowed = false;
    const enteredBarrier = vi
      .fn(async () => {})
      .mockRejectedValueOnce(new Error('mineru-index-retry-native-unsettled'));
    const barrier: MineruBeforeIndex = async (work) => {
      await enteredBarrier();
      expect(borrowed).toBe(false);
      expect(x.current().stages.index).not.toBe('running');
      return work();
    };
    x.c.localRuntime = {
      ...x.c.localRuntime!,
      beforeIndex: barrier,
      withEndpoint: async (_options, work) => {
        borrowed = true;
        try {
          return await work(remote.baseUrl, barrier);
        } finally {
          borrowed = false;
        }
      },
    };
    x.job.stages.execution = 'done';
    x.job.remote = remote;
    x.job.zipUrl = remote.baseUrl + '/v1/files/file-a/content';
    const transport = vi.fn(async () => ({ status: 200, bytes: raw }));
    x.c.protocol = { transport };
    const first = await executeDocumentParseJob(x.job, x.c);
    expect(first).toMatchObject({
      status: 'failed',
      reason: 'mineru-index-retry-native-unsettled',
      coverage: 'complete',
      stages: { import: 'done', index: 'failed' },
    });
    expect(documentParseJobView(first).canRetry).toBe(true);
    expect(x.c.indexArtifact).not.toHaveBeenCalled();
    const second = await executeDocumentParseJob(first, x.c);
    expect(second.status).toBe('completed');
    expect(enteredBarrier).toHaveBeenCalledTimes(2);
    expect(transport).toHaveBeenCalledOnce();
    expect(x.c.importArtifact).toHaveBeenCalledOnce();
    expect(x.c.indexArtifact).toHaveBeenCalledOnce();
  });
  it.skipIf(process.platform !== 'win32').each([false, true])(
    'holds the actual phase03 admission fence through the index consumer and native settlement (cache=%s)',
    async (cached) => {
      const x = setup('local'),
        root = temporary(),
        resources = createLocalResources();
      const files = ['python.exe', 'mineru-api.exe', 'LICENSE', 'models/model.bin'];
      const runtimeRoot = path.join(root, 'runtime');
      mkdirSync(runtimeRoot);
      mkdirSync(path.join(runtimeRoot, 'models'));
      for (const file of files)
        writeFileSync(path.join(runtimeRoot, file), 'synthetic private resource');
      const writable = path.join(root, 'state');
      mkdirSync(writable);
      const helper = path.join(root, 'owned-helper.py');
      writeFileSync(helper, 'synthetic not executed');
      const runtime = installMineruDocumentParserRuntime({
        manifest: {
          ...x.c.localRuntime!.manifest,
          privateRoot: runtimeRoot,
          resources: files.map((relativePath) => {
            const body = readFileSync(path.join(runtimeRoot, relativePath));
            return {
              relativePath,
              bytes: body.length,
              sha256: createHash('sha256').update(body).digest('hex'),
            };
          }),
        },
        resources,
        assertCurrent: () => {},
        quiesceForIndex: async (_endpoint, retire) => retire(),
        port: 8000,
        writableRoot: writable,
        ownedJobHelper: helper,
        models: { relativePath: 'models', smallBackend: 'onnx', vlmEngine: 'llama-cpp' },
      });
      await runtime.prepare();
      const raw = await archive(),
        decoded = await decodeDocumentParseArchive(raw, {
          jobId: x.job.jobId,
          sourceByteHash: x.job.original.sourceByteHash,
          recipeHash: x.job.recipeHash,
        });
      persistDocumentParseArchive(x.c.artifactRoot, x.job.jobId, raw, decoded);
      Object.assign(x.job, {
        archiveHash: decoded.artifact.archiveHash,
        manifestHash: documentParseManifestHash(decoded.artifact),
        coverage: 'complete',
        ...(cached ? { cacheFromJobId: 'completed-parent' } : {}),
      });
      x.job.stages.execution = 'done';
      x.job.stages.fetch = 'done';
      x.job.stages.persist = 'done';
      x.job.stages.import = 'done';
      x.c.localRuntime = runtime.owner;
      let finishConsumer!: () => void,
        finishWrite!: () => void,
        consumerEntered = false,
        writeEntered = false;
      const consumerGate = new Promise<void>((resolve) => {
          finishConsumer = resolve;
        }),
        writeGate = new Promise<void>((resolve) => {
          finishWrite = resolve;
        });
      vi.mocked(x.c.indexArtifact).mockImplementation(async () => {
        consumerEntered = true;
        await consumerGate;
        if (cached)
          throw Object.assign(new Error('private consumer detail'), { code: 'selection-changed' });
      });
      const actualWrite = vi.mocked(x.c.store.write).getMockImplementation()!;
      vi.mocked(x.c.store.write).mockImplementation(async (...args) => {
        if (['done', 'failed'].includes(args[0].stages.index)) {
          writeEntered = true;
          await writeGate;
        }
        return actualWrite(...args);
      });
      let settled = false;
      const flight = executeDocumentParseJob(x.job, x.c).finally(() => {
        settled = true;
      });
      const notAdmitted = vi.fn(async () => {});
      const refused = () =>
        expect(() => runtime.owner.withEndpoint({ tier: 'advanced' }, notAdmitted)).toThrow(
          'mineru-parser-index-in-progress',
        );
      try {
        await vi.waitFor(() => expect(consumerEntered).toBe(true));
        refused();
        expect(settled).toBe(false);
        expect(x.current().stages.index).toBe('running');
        finishConsumer();
        await vi.waitFor(() => expect(writeEntered).toBe(true));
        refused();
        expect(settled).toBe(false);
        expect(x.current().stages.index).toBe('running');
        finishWrite();
        const result = await flight;
        expect(result.stages.index).toBe(cached ? 'failed' : 'done');
        expect(result).toMatchObject(
          cached
            ? { status: 'failed', reason: 'selection-changed', coverage: 'complete' }
            : { status: 'completed', coverage: 'complete' },
        );
        expect(notAdmitted).not.toHaveBeenCalled();
        expect(x.c.importArtifact).not.toHaveBeenCalled();
        // A second phase is admitted only after the actual callback and native
        // index write settled; no worker/process was started in this cache path.
        await expect(
          runtime.owner.beforeIndex!(async () => x.current().stages.index),
        ).resolves.toBe(cached ? 'failed' : 'done');
        const detachNewer = await configureDocumentParserRuntime({
          ...runtime.owner,
          assertCurrent: vi.fn(),
        });
        runtime.seal();
        await runtime.close();
        expect(documentParserLocalCapability('advanced').available).toBe(true);
        detachNewer();
      } finally {
        finishConsumer();
        finishWrite();
        await flight;
        runtime.seal();
        await runtime.close();
        resources.seal();
        await resources.drain();
      }
    },
  );
  it('keeps a missing local phase handoff retryable while preserving retained parse/import facts', async () => {
    const x = setup('local'),
      raw = await archive();
    delete x.c.localRuntime!.beforeIndex;
    x.job.stages.execution = 'done';
    x.job.remote = remote;
    x.job.zipUrl = remote.baseUrl + '/v1/files/file-a/content';
    x.c.protocol = { transport: async () => ({ status: 200, bytes: raw }) };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'failed',
      reason: 'mineru-native-index-handoff-unavailable',
      coverage: 'complete',
      stages: {
        execution: 'done',
        fetch: 'done',
        persist: 'done',
        import: 'done',
        index: 'failed',
      },
    });
    expect(documentParseJobView(result).canRetry).toBe(true);
    expect(x.c.indexArtifact).not.toHaveBeenCalled();
  });
  it('an unknown import cannot re-enter publication until its exact intent is reconciled', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await archive();
    const transport = vi.fn(async () => ({ status: 200, bytes: raw }));
    x.c.protocol = { transport };
    vi.mocked(x.c.importArtifact).mockImplementation(async (_job, _artifact, record) => {
      await record({ derivedSha256: 'b'.repeat(64), contentHash: 'sha256:' + 'c'.repeat(64) });
      throw new Error('lost import receipt');
    });
    const first = await executeDocumentParseJob(x.job, x.c);
    expect(first.stages.import).toBe('unknown');
    expect(first.publicationIntent).toBeDefined();
    vi.mocked(x.c.reconcile).mockResolvedValue('unknown');
    const second = await executeDocumentParseJob(first, x.c);
    expect(second.status).toBe('unknown');
    expect(x.c.importArtifact).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(x.c.indexArtifact).not.toHaveBeenCalled();
  });
  it('proves full-source legacy Hosted coverage from the frozen source page inventory and finishes every suffix', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await hostedArchive();
    expect(x.job.original.recipe.parserVersion).toBeNull(); // API v4 is not a producing MinerU release.
    const transport = vi.fn(async () => ({ status: 200, bytes: raw }));
    x.c.protocol = { transport };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result).toMatchObject({
      status: 'completed',
      coverage: 'complete',
      parserVersion: '3.4.5',
    });
    expect(Object.values(result.stages).every((x) => x === 'done')).toBe(true);
    expect(transport).toHaveBeenCalledOnce();
    expect(x.c.importArtifact).toHaveBeenCalledOnce();
    expect(x.c.indexArtifact).toHaveBeenCalledOnce();
    expect(x.c.notify).toHaveBeenCalledOnce();
  });
  it.each([
    'missing-version',
    'missing-count',
    'gapped',
    'extra',
    'subset',
    'partial',
    'wrong-backend',
  ] as const)('legacy Hosted %s cannot publish as complete', async (failure) => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    if (failure === 'missing-count') delete x.job.original.expectedPages;
    if (failure === 'subset')
      delete (x.job.original.recipe as Partial<DocumentParseOriginal['recipe']>).pageScope;
    if (failure === 'partial') x.job.upstreamPartial = true;
    const raw = await hostedArchive({
      version: failure === 'missing-version' ? null : '3.4.5',
      indices: failure === 'gapped' ? [0, 2] : failure === 'extra' ? [0, 1, 2] : undefined,
      backend: failure === 'wrong-backend' ? 'pipeline' : 'vlm',
    });
    x.c.protocol = { transport: async () => ({ status: 200, bytes: raw }) };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result.status).toBe('partial');
    expect(result.stages.persist).toBe('done');
    expect(x.c.importArtifact).not.toHaveBeenCalled();
    expect(x.c.notify).not.toHaveBeenCalled();
    if (['gapped', 'extra', 'partial'].includes(failure)) expect(result.coverage).toBe('partial');
    if (failure === 'missing-count') expect(result.coverage).toBe('unknown');
  });
  it('unknown original page count retains artifacts without claiming full coverage or publishing', async () => {
    const x = setup();
    delete x.job.original.expectedPages;
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await archive();
    x.c.protocol = { transport: async () => ({ status: 200, bytes: raw }) };
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result.coverage).toBe('unknown');
    expect(result.status).toBe('partial');
    expect(result.stages.persist).toBe('done');
    expect(x.c.importArtifact).not.toHaveBeenCalled();
  });
  it('a persistence failure resumes the retained download without refetching or creating another task', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await archive(),
      transport = vi.fn(async () => ({ status: 200, bytes: raw }));
    x.c.protocol = { transport };
    const dir = path.join(x.c.artifactRoot, x.job.jobId),
      blocker = path.join(dir, 'members');
    mkdirSync(dir, { recursive: true });
    writeFileSync(blocker, 'synthetic persistence fault');
    const failed = await executeDocumentParseJob(x.job, x.c);
    expect(failed.stages).toMatchObject({ fetch: 'done', persist: 'failed' });
    expect(failed.archiveHash).toBeDefined();
    unlinkSync(blocker);
    expect((await executeDocumentParseJob(failed, x.c)).status).toBe('completed');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(x.c.importArtifact).toHaveBeenCalledTimes(1);
  });
  it.each(['online', 'local'] as const)(
    '%s recovers a complete job-owned download after the ZIP/native-save crash without refetching or runtime startup',
    async (mode) => {
      const x = setup(mode),
        raw = await archive();
      const start = vi.fn(async () => {
        throw new Error('mineru-runtime-start-unavailable');
      });
      if (mode === 'local') x.c.localRuntime = { ...x.c.localRuntime!, withEndpoint: start };
      x.job.stages.execution = 'done';
      x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
      x.job.zipUrl = 'https://cdn.example/archive';
      x.job.stages.fetch = 'failed';
      const retainedHash = retainDocumentParseDownload(x.c.artifactRoot, x.job.jobId, raw),
        transport = vi.fn();
      x.c.protocol = { transport };
      const result = await executeDocumentParseJob(x.job, x.c);
      expect(result).toMatchObject({
        status: 'completed',
        archiveHash: retainedHash,
        stages: { execution: 'done', fetch: 'done', persist: 'done' },
      });
      expect(result.original).toEqual(x.job.original);
      expect(transport).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
    },
  );
  it('source/config drift after fetch prevents every publication suffix', async () => {
    const x = setup();
    x.job.stages.execution = 'done';
    x.job.remote = { mode: 'online', batchId: 'batch', dataId: x.job.jobId, fileName: 'a.pdf' };
    x.job.zipUrl = 'https://cdn.example/archive';
    const raw = await archive();
    x.c.protocol = { transport: async () => ({ status: 200, bytes: raw }) };
    vi.mocked(x.c.assertSourceCurrent).mockImplementation(() => {
      throw new Error('mineru-source-input-changed');
    });
    const result = await executeDocumentParseJob(x.job, x.c);
    expect(result.status).toBe('stale');
    expect(result.stages.persist).toBe('done');
    expect(x.c.importArtifact).not.toHaveBeenCalled();
    expect(x.c.notify).not.toHaveBeenCalled();
  });
});

describe('MinerU self_hosted protocol & job execution', () => {
  it('supports LAN baseUrl with optional Bearer token and blocks cross-origin upload/result redirects', async () => {
    const shBase = 'http://192.168.1.50:8000';
    const shRemote = {
      mode: 'self_hosted' as const,
      baseUrl: shBase,
      taskId: 'sh-task-1',
      fileId: 'sh-file-1',
      fileName: 'a.pdf',
      resultUrl: `${shBase}/v1/tasks/sh-task-1`,
    };
    const createFx = fixture(
      {
        task_id: 'sh-task-1',
        status: 'waiting-file',
        files: [
          {
            file_id: 'sh-file-1',
            file_name: 'a.pdf',
            status: 'waiting-file',
            upload: {
              url: `${shBase}/v1/tasks/sh-task-1/uploads/sh-file-1`,
              headers: { 'X-Upload': '1' },
              expires_at: 4_000_000_000,
            },
          },
        ],
      },
      202,
    );

    const created = await submitMineruSelfHosted(
      { ...local, baseUrl: shBase },
      'lan-token-123',
      createFx,
    );
    expect(created.state).toBe('upload-required');
    expect(createFx.calls[0]?.url).toBe(`${shBase}/v1/tasks`);
    expect(createFx.calls[0]?.headers.Authorization).toBe('Bearer lan-token-123');

    if (created.state !== 'upload-required') throw new Error('expected upload-required');
    const putFx = fixture({}, 204);
    await uploadMineruSelfHosted(created.upload, bytes, 'lan-token-123', putFx);
    expect(putFx.calls[0]?.headers.Authorization).toBe('Bearer lan-token-123');
    expect(putFx.calls[0]?.headers['X-Upload']).toBe('1');

    const pollFx = fixture({
      task_id: 'sh-task-1',
      status: 'completed',
      files: [
        {
          file_id: 'sh-file-1',
          file_name: 'a.pdf',
          status: 'completed',
          parse: { tier: 'advanced', parser_version: '4.2.3' },
          result_url: `${shBase}/v1/files/sh-file-1/content`,
        },
      ],
    });
    const polled = await resumeMineruSelfHosted(shRemote, 'lan-token-123', pollFx);
    expect(polled).toMatchObject({
      state: 'execution-completed',
      zipUrl: `${shBase}/v1/files/sh-file-1/content`,
    });
    expect(pollFx.calls[0]?.headers.Authorization).toBe('Bearer lan-token-123');

    const rawZip = await archive();
    const fetchCalls: MineruProtocolRequest[] = [];
    const fetched = await fetchMineruSelfHostedArtifact(
      shRemote,
      `${shBase}/v1/files/sh-file-1/content`,
      10 * 1024 * 1024,
      'lan-token-123',
      {
        transport: async (req) => {
          fetchCalls.push(req);
          return { status: 200, bytes: rawZip };
        },
      },
    );
    expect(fetched.byteLength).toBe(rawZip.byteLength);
    expect(fetchCalls[0]?.headers.Authorization).toBe('Bearer lan-token-123');

    // Cross-origin result_url must be rejected (same-origin enforcement).
    await expect(
      fetchMineruSelfHostedArtifact(
        shRemote,
        'https://evil.example/v1/files/sh-file-1/content',
        10 * 1024 * 1024,
        'lan-token-123',
      ),
    ).rejects.toThrow('invalid-artifact-request');
  });

  it('executes a self_hosted DocumentParseJob end-to-end with optional encrypted Bearer token', async () => {
    const shBase = 'http://192.168.1.50:8000';
    const rawZip = await archive();
    const config = {
      version: 2 as const,
      revision: 'sha256:' + 'c'.repeat(64),
      mode: 'self_hosted' as const,
      local: { tier: 'advanced' as const, ocrMode: 'auto' as const },
      online: {
        modelVersion: 'vlm' as const,
        isOcr: true,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
        allowAdultCloudUpload: false,
      },
      selfHosted: { baseUrl: shBase },
    };
    const original: DocumentParseOriginal = {
      namespace: { kind: 'project', projectPath: '/p', workId: 'w', registryId: 'r' },
      sourceRef: {
        work: { namespace: 'project', workId: 'w', registryId: 'r' },
        domain: 'material',
        sourceId: 'm1',
        clock: 'material-content-hash',
        revision: 'sha256:' + 'b'.repeat(64),
      },
      sourcePath: 'a.pdf',
      sourceByteHash: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
      config,
      recipe: documentParseRecipe(config),
      capturedAt: 1,
      sourceInput: { sha256: createHash('sha256').update(bytes).digest('hex'), fingerprint: null },
      derivedBeforeHash: null,
      registeredMaterialHash: 'h',
      expectedPages: 2,
    };
    const job = newDocumentParseJob('m1', original);
    const saved = new Map<string, DocumentParseJob>([[job.jobId, job]]);
    const calls: MineruProtocolRequest[] = [];
    const ctx: DocumentParseExecutionContext = {
      store: {
        listAll: async () => [...saved.values()],
        read: async (id) => structuredClone(saved.get(id)),
        list: async () => [...saved.values()],
        write: async (next) => {
          saved.set(next.jobId, structuredClone(next));
        },
      },
      artifactRoot: temporary(),
      readSource: () => bytes,
      assertSourceCurrent: vi.fn(),
      assertOwnerCurrent: vi.fn(),
      importArtifact: vi.fn(async () => undefined),
      indexArtifact: vi.fn(async () => undefined),
      notify: vi.fn(async () => undefined),
      reconcile: vi.fn(async () => 'not-done' as const),
      admit: async (work) => work(),
      wait: async () => undefined,
      protocol: {
        transport: async (req): Promise<MineruProtocolResponse> => {
          calls.push(req);
          if (req.method === 'POST' && req.url === `${shBase}/v1/tasks`) {
            return {
              status: 202,
              bytes: Buffer.from(
                JSON.stringify({
                  task_id: 'sh-task-2',
                  status: 'pending',
                  files: [{ file_id: 'sh-file-2', file_name: 'a.pdf', status: 'pending' }],
                }),
              ),
            };
          }
          if (req.method === 'GET' && req.url === `${shBase}/v1/tasks/sh-task-2`) {
            return {
              status: 200,
              bytes: Buffer.from(
                JSON.stringify({
                  task_id: 'sh-task-2',
                  status: 'completed',
                  files: [
                    {
                      file_id: 'sh-file-2',
                      file_name: 'a.pdf',
                      status: 'completed',
                      parse: { tier: 'advanced', parser_version: '4.2.3' },
                      result_url: `${shBase}/v1/files/sh-file-2/content`,
                    },
                  ],
                }),
              ),
            };
          }
          if (req.method === 'GET' && req.url === `${shBase}/v1/files/sh-file-2/content`) {
            return { status: 200, bytes: rawZip };
          }
          return { status: 404, bytes: Buffer.alloc(0) };
        },
      },
    };

    const completed = await executeDocumentParseJob(job, ctx);
    expect(completed.status).toBe('completed');
    expect(completed.stages).toEqual({
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'done',
      notify: 'done',
    });
    expect(calls.every((c) => c.headers.Authorization === 'Bearer self-hosted-fixture-token')).toBe(
      true,
    );
    expect(ctx.importArtifact).toHaveBeenCalledTimes(1);
    expect(ctx.indexArtifact).toHaveBeenCalledTimes(1);
    expect(ctx.notify).toHaveBeenCalledTimes(1);
  });
});
