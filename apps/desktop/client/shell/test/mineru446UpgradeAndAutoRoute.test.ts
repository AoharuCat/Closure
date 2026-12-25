import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MINERU_LOCAL_VERSION,
  MINERU_ONNX_WEIGHTS_REVISION,
  MINERU_SUPPORTED_LOCAL_VERSIONS,
  RESEARCH_MINERU_RESOURCES_CHANNELS,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '@closure/shared-contracts/ipc/channelRegistry';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  _setProvisionedMineruTiersForTest,
  captureDocumentParserConfig,
  detectProvisionedMineruTiersSync,
  invalidateProvisionedMineruTiersCache,
  prepareDocParserConfigWrite,
  readDocParserV2View,
} from '@closure/media-research/research/docParserConfigV2';
import { decodeDocumentParseArchive } from '@closure/media-research/research/documentParseArtifacts';
import {
  MINERU_ONNX_WEIGHTS_FILES,
  MINERU_RUNTIME_MATRIX,
  resolveMineruRuntimeTarget,
} from '@closure/media-research/research/mineruCatalog';
import {
  autoParsePdfWithMineru,
  evaluateMineruCloudEgressPolicy,
  extractPollProgressFingerprint,
  formatOcrTruncationWarning,
} from '../main/research/mineruAutoRoute';
import { MineruResourceDownloader } from '@closure/media-research/research/mineruResourceDownloader';
import { createParseDocumentHandler } from '../main/ipc/toolHandlers/parseDocumentHandlers';
import { globalDocumentParserPending } from '../main/runtime/piDurable/globalDocumentParserPending';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTarGz(entries: Array<{ name: string; content: Buffer }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${entry.content.byteLength.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write(
      `${Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, '0')}\0`,
      136,
      12,
      'ascii',
    );
    header.write('        ', 148, 8, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    blocks.push(entry.content);
    const pad = (512 - (entry.content.byteLength % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

async function buildMineru446Zip(options?: { withPagination?: boolean }): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('markdown.md', '# 第四章\n\nMinerU 4.4.6 解析正文。');
  zip.file(
    'middle_json.json',
    JSON.stringify({
      schema: 'docvortex.middle',
      schema_version: '2.0',
      is_full_document: true,
      metadata: { producer: { name: 'mineru', version: MINERU_LOCAL_VERSION } },
      extensions: { mineru: { tier: 'basic' } },
      pages: [
        {
          page_idx: 0,
          blocks: [
            {
              type: 'text',
              index: 0,
              content: 'MinerU 4.4.6 解析正文。',
              bbox: [0.1, 0.1, 0.9, 0.3],
            },
          ],
        },
      ],
    }),
  );
  if (options?.withPagination) {
    zip.file('pagination/source.pdf', Buffer.from('%PDF-1.4\n%MinerU 4.4.0+ pagination source\n'));
    zip.file('pagination/plan.json', JSON.stringify({ pages: [0], version: '4.4.6' }));
  }
  return new Uint8Array(await zip.generateAsync({ type: 'nodebuffer' }));
}

afterEach(() => {
  _setProvisionedMineruTiersForTest(null);
  _setModelConfigDirForTest(null);
  invalidateProvisionedMineruTiersCache();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('MinerU 4.4.6 protocol, dual-root detection, and config V2', () => {
  it('decodes MinerU 4.4.6 Tasks result ZIP containing pagination/source.pdf and pagination/plan.json', async () => {
    const zipBytes = await buildMineru446Zip({ withPagination: true });
    const decoded = await decodeDocumentParseArchive(zipBytes, {
      sourceByteHash: `sha256:${'a'.repeat(64)}`,
      recipeHash: 'b'.repeat(64),
      jobId: '00000000-0000-4000-8000-000000000001',
    });
    expect(decoded.artifact.parserVersion).toBe('4.4.6');
    expect(decoded.artifact.coverage).toBe('complete');
    expect(decoded.artifact.markdown).toContain('MinerU 4.4.6');
    expect(decoded.members.has('pagination/source.pdf')).toBe(true);
    expect(decoded.members.has('pagination/plan.json')).toBe(true);
  });

  it('validates parserVersion allowlist strictly and supports dual-root bundled + user-installed tiers', () => {
    const root = makeTempDir('closure-mineru-dual-root-');
    const resourcesRoot = path.join(root, 'resources');
    const userDataRoot = path.join(root, 'userData');
    const installedDir = path.join(
      userDataRoot,
      'local-embedding',
      'mineru',
      'installed',
      'current',
    );
    const payloadDir = path.join(installedDir, 'payload');
    mkdirSync(resourcesRoot, { recursive: true });
    mkdirSync(path.join(payloadDir, 'Scripts'), { recursive: true });
    mkdirSync(path.join(payloadDir, 'models'), { recursive: true });
    writeFileSync(path.join(resourcesRoot, 'mineruOwnedJob.py'), '# helper\n');
    writeFileSync(path.join(payloadDir, 'python.exe'), 'py');
    writeFileSync(path.join(payloadDir, 'Scripts', 'mineru-api.exe'), 'worker');

    const writeManifest = (version: string) =>
      writeFileSync(
        path.join(installedDir, 'mineru-manifest.json'),
        JSON.stringify({
          version: 1,
          parserVersion: version,
          pythonRelativePath: 'python.exe',
          workerRelativePath: 'Scripts/mineru-api.exe',
          models: { relativePath: 'models' },
          calibratedTiers: ['flash', 'basic'],
        }),
      );

    writeManifest('4.9.9');
    expect(
      detectProvisionedMineruTiersSync({
        appRoot: root,
        resourcesPath: resourcesRoot,
        userDataRoot,
      }),
    ).toEqual([]);

    invalidateProvisionedMineruTiersCache();
    writeManifest('4.4.6');
    expect(
      detectProvisionedMineruTiersSync({
        appRoot: root,
        resourcesPath: resourcesRoot,
        userDataRoot,
      }),
    ).toEqual(['flash', 'basic']);
    expect(MINERU_SUPPORTED_LOCAL_VERSIONS).toEqual(['4.1.3', '4.2.3', '4.4.6']);
  });

  it('persists online.allowAdultCloudUpload (default false) and auto-calibrates absent config', () => {
    const modelDir = makeTempDir('closure-mineru-cfg-');
    _setModelConfigDirForTest(modelDir);

    expect(readDocParserV2View().online.allowAdultCloudUpload).toBe(false);
    _setProvisionedMineruTiersForTest(['flash']);
    const absentSnap = captureDocumentParserConfig();
    expect(absentSnap.mode).toBe('local');
    expect(absentSnap.local.tier).toBe('flash');

    const prepared = prepareDocParserConfigWrite({
      v2: {
        version: 2,
        expectedRevision: 'absent',
        mode: 'online',
        local: { tier: 'basic', ocrMode: 'auto' },
        online: {
          modelVersion: 'vlm',
          isOcr: false,
          enableFormula: true,
          enableTable: true,
          language: 'ch',
          allowAdultCloudUpload: true,
        },
      },
    });
    try {
      prepared.commit();
    } finally {
      prepared.release();
    }
    expect(readDocParserV2View().online.allowAdultCloudUpload).toBe(true);
    expect(captureDocumentParserConfig().online.allowAdultCloudUpload).toBe(true);
  });
});

describe('MinerU catalog, unified in-app downloader, and IPC security surface', () => {
  it('ships all 15 real HF ONNX weights, calibrated win32 runtime, and fails closed on uncalibrated download', async () => {
    expect(MINERU_ONNX_WEIGHTS_FILES).toHaveLength(15);
    for (const file of MINERU_ONNX_WEIGHTS_FILES) {
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(file.size).toBeGreaterThan(0);
    }
    const winTarget = resolveMineruRuntimeTarget('win32', 'x64', MINERU_RUNTIME_MATRIX);
    expect(winTarget?.checksumCalibrated).toBe(true);
    expect(winTarget?.expectedSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(winTarget?.expectedBytes).toBeGreaterThan(0);
    expect(winTarget?.calibrationId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(winTarget?.calibratedTiers).toContain('basic');

    const userDataRoot = makeTempDir('closure-mineru-dl-');
    const calibratedDownloader = new MineruResourceDownloader({
      userDataRoot,
      platform: 'win32',
      arch: 'x64',
    });
    const calibratedStatus = await calibratedDownloader.getStatus();
    expect(calibratedStatus.canDownload).toBe(true);
    expect(calibratedStatus.canImportArchive).toBe(true);

    const uncalibratedMatrix = MINERU_RUNTIME_MATRIX.map((entry) =>
      entry.targetId === 'win32-x64-cpu'
        ? {
            ...entry,
            expectedBytes: null,
            expectedSha256: null,
            calibratedTiers: [] as const,
            calibrationId: null,
            checksumCalibrated: false,
          }
        : entry,
    );
    const downloader = new MineruResourceDownloader({
      userDataRoot,
      platform: 'win32',
      arch: 'x64',
      matrix: uncalibratedMatrix,
    });
    const status = await downloader.download();
    expect(status.state).toBe('error');
    expect(status.errorCode).toBe('runtime-checksum-uncalibrated');
    expect(status.canDownload).toBe(false);
    expect(status.canImportArchive).toBe(true);

    expect(getIpcChannelPolicy(RESEARCH_MINERU_RESOURCES_CHANNELS.GET_STATUS)).toMatchObject({
      risk: 'read',
      sandboxPolicy: 'allow-global-in-sandbox',
    });
    expect(getIpcChannelPolicy(RESEARCH_MINERU_RESOURCES_CHANNELS.ACTION)).toMatchObject({
      risk: 'privileged',
      sandboxPolicy: 'allow-global-in-sandbox',
    });
  });

  it('imports a runtime-only .tar.gz archive, fetches weights via manifest store, swaps atomically, and hot-activates', async () => {
    const root = makeTempDir('closure-mineru-import-');
    const userDataRoot = path.join(root, 'userData');
    const modelDir = path.join(root, 'models-cfg');
    mkdirSync(userDataRoot, { recursive: true });
    mkdirSync(modelDir, { recursive: true });
    _setModelConfigDirForTest(modelDir);

    const pyBuf = Buffer.from('fake-python-exe');
    const workerBuf = Buffer.from('fake-mineru-api-exe');
    const licBuf = Buffer.from('MinerU License');
    const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
    const runtimeManifest = {
      version: 1,
      parserVersion: '4.4.6',
      licenseId: 'LicenseRef-MinerU-Open-Source-License',
      licenseRelativePath: 'LICENSE.md',
      pythonVersion: '3.12.10',
      pythonRelativePath: 'python.exe',
      workerRelativePath: 'Scripts/mineru-api.exe',
      modelRevision: MINERU_ONNX_WEIGHTS_REVISION,
      calibratedTiers: ['flash', 'basic'],
      calibrationId: `sha256:${'1'.repeat(64)}`,
      resources: [
        { relativePath: 'LICENSE.md', bytes: licBuf.byteLength, sha256: sha(licBuf) },
        {
          relativePath: 'Scripts/mineru-api.exe',
          bytes: workerBuf.byteLength,
          sha256: sha(workerBuf),
        },
        { relativePath: 'python.exe', bytes: pyBuf.byteLength, sha256: sha(pyBuf) },
      ],
    };
    const archivePath = path.join(root, 'mineru-4.4.6-runtime-win32-x64-cpu.tar.gz');
    writeFileSync(
      archivePath,
      buildTarGz([
        { name: 'mineru-manifest.json', content: Buffer.from(JSON.stringify(runtimeManifest)) },
        { name: 'LICENSE.md', content: licBuf },
        { name: 'python.exe', content: pyBuf },
        { name: 'Scripts/mineru-api.exe', content: workerBuf },
      ]),
    );

    const fakeWeightsDir = path.join(root, 'fake-weights');
    for (const wf of MINERU_ONNX_WEIGHTS_FILES) {
      const dst = path.join(fakeWeightsDir, wf.path);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, 'w');
    }

    const events: string[] = [];
    const beforeRuntimeMutate = vi.fn(async () => {
      events.push('beforeRuntimeMutate');
    });
    const onRuntimeChanged = vi.fn(async () => {
      events.push('onRuntimeChanged');
    });
    const downloader = new MineruResourceDownloader({
      userDataRoot,
      platform: 'win32',
      arch: 'x64',
      beforeRuntimeMutate,
      onRuntimeChanged,
      pickArchivePath: async () => archivePath,
      weightsStoreFactory: ({ writableRoot }) => ({
        snapshot: {
          catalogId: 'test',
          phase: 'downloaded',
          operationId: null,
          totalFiles: MINERU_ONNX_WEIGHTS_FILES.length,
          totalBytes: 100,
          verifiedFiles: MINERU_ONNX_WEIGHTS_FILES.length,
          receivedBytes: 100,
          errorCode: null,
          canRetry: false,
        },
        subscribe: () => () => {},
        verify: async () => {},
        download: async () => {
          mkdirSync(writableRoot, { recursive: true });
          writeFileSync(path.join(writableRoot, 'cached.bin'), 'cache');
        },
        getVerifiedDirectory: async () => fakeWeightsDir,
      }),
    });

    const status = await downloader.pickAndImportArchive(null);
    expect(status.state).toBe('ready');
    expect(status.source).toBe('user_installed');
    expect(status.installedVersion).toBe('4.4.6');
    expect(events).toEqual(['beforeRuntimeMutate', 'onRuntimeChanged']);
    expect(readDocParserV2View().mode).toBe('local');

    const installedManifest = JSON.parse(
      readFileSync(
        path.join(
          userDataRoot,
          'local-embedding',
          'mineru',
          'installed',
          'current',
          'mineru-manifest.json',
        ),
        'utf8',
      ),
    ) as { resources: Array<{ relativePath: string }> };
    expect(
      installedManifest.resources.some(
        (r) => r.relativePath === 'models/MinerU-4_models_onnx/manifest.json',
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.join(
          userDataRoot,
          'local-embedding',
          'mineru',
          'installed',
          'current',
          'payload',
          'models',
          'MinerU-4_models_onnx',
          'manifest.json',
        ),
      ),
    ).toBe(true);

    const removed = await downloader.remove();
    expect(removed.source).toBe('none');
    expect(events).toEqual([
      'beforeRuntimeMutate',
      'onRuntimeChanged',
      'beforeRuntimeMutate',
      'onRuntimeChanged',
    ]);
    expect(
      existsSync(path.join(userDataRoot, 'local-embedding', 'mineru', 'installed', 'current')),
    ).toBe(false);
    expect(
      existsSync(
        path.join(userDataRoot, 'local-embedding', 'mineru', 'installed', 'weights-cache'),
      ),
    ).toBe(false);
  });

  it('recognizes bundled models/MinerU-4_models_onnx layout as ready and safely rejects missing import archive', async () => {
    const root = makeTempDir('closure-mineru-bundled-');
    const appRoot = path.join(root, 'app');
    const resourcesRoot = path.join(root, 'resources');
    const payloadRoot = path.join(resourcesRoot, 'local-embedding', 'mineru');
    const modelsRoot = path.join(payloadRoot, 'models', 'MinerU-4_models_onnx');
    mkdirSync(path.join(appRoot, 'resources'), { recursive: true });
    mkdirSync(path.join(payloadRoot, 'Scripts'), { recursive: true });
    writeFileSync(path.join(payloadRoot, 'python.exe'), 'py');
    writeFileSync(path.join(payloadRoot, 'Scripts', 'mineru-api.exe'), 'api');
    for (const wf of MINERU_ONNX_WEIGHTS_FILES) {
      const dst = path.join(modelsRoot, wf.path);
      mkdirSync(path.dirname(dst), { recursive: true });
      writeFileSync(dst, 'w');
    }
    writeFileSync(
      path.join(appRoot, 'resources', 'mineru-manifest.json'),
      JSON.stringify({
        version: 1,
        parserVersion: '4.4.6',
        licenseId: 'LicenseRef-MinerU-Open-Source-License',
        licenseRelativePath: 'LICENSE.md',
        pythonVersion: '3.12.10',
        pythonRelativePath: 'python.exe',
        workerRelativePath: 'Scripts/mineru-api.exe',
        modelRevision: MINERU_ONNX_WEIGHTS_REVISION,
        calibratedTiers: ['flash', 'basic'],
        calibrationId: `sha256:${'2'.repeat(64)}`,
        resources: [{ relativePath: 'python.exe', bytes: 2, sha256: 'a'.repeat(64) }],
      }),
    );

    const downloader = new MineruResourceDownloader({
      userDataRoot: path.join(root, 'userData'),
      appRoot,
      resourcesRoot,
      platform: 'win32',
      arch: 'x64',
      pickArchivePath: async () => path.join(root, 'missing.tar.gz'),
    });
    const status = await downloader.getStatus();
    expect(status.state).toBe('ready');
    expect(status.source).toBe('bundled');
    expect(status.weightsReady).toBe(true);
    expect(status.runtimeReady).toBe(true);

    const missingErr = await downloader.pickAndImportArchive(null);
    expect(missingErr.errorCode).toBe('mineru-archive-file-invalid');
  });
});

describe('3-mode auto-route, dual-track/00000 cloud guard, OCR truncation, and P1/P2 fixes', () => {
  it('hard-blocks 00000 sandbox and enforces R18 allowAdultCloudUpload / confirmAdultCloudUpload dual-track policy', async () => {
    const root = makeTempDir('closure-r18-guard-');
    const sandboxDir = path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(path.join(sandboxDir, 'project.yaml'), 'meta:\n  id: "00000"\n');

    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'online',
        channel: 'auto',
        allowAdultCloudUpload: true,
        projectDir: sandboxDir,
        filePath: path.join(sandboxDir, 'materials', 'sample.pdf'),
      }),
    ).toEqual({ allowed: false, reason: 'showcase-sandbox-cloud-blocked', fallbackToLocal: true });

    const adultProject = makeTempDir('closure-adult-book-');
    mkdirSync(path.join(adultProject, 'settings'), { recursive: true });
    writeFileSync(
      path.join(adultProject, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
    );
    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'online',
        channel: 'auto',
        allowAdultCloudUpload: false,
        projectDir: adultProject,
        filePath: path.join(adultProject, 'materials', 'ref.pdf'),
      }),
    ).toEqual({ allowed: false, reason: 'adult-cloud-upload-blocked', fallbackToLocal: true });

    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'online',
        channel: 'explicit-ui',
        allowAdultCloudUpload: false,
        confirmAdultCloudUpload: false,
        projectDir: adultProject,
        filePath: path.join(adultProject, 'materials', 'ref.pdf'),
      }),
    ).toEqual({
      allowed: false,
      reason: 'adult-cloud-upload-confirmation-required',
      fallbackToLocal: false,
    });

    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'online',
        channel: 'explicit-ui',
        allowAdultCloudUpload: false,
        confirmAdultCloudUpload: true,
        projectDir: adultProject,
        filePath: path.join(adultProject, 'materials', 'ref.pdf'),
      }),
    ).toEqual({ allowed: true });

    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'online',
        channel: 'auto',
        allowAdultCloudUpload: true,
        projectDir: adultProject,
        filePath: path.join(adultProject, 'materials', 'ref.pdf'),
      }),
    ).toEqual({ allowed: true });

    expect(
      await evaluateMineruCloudEgressPolicy({
        mode: 'self_hosted',
        channel: 'auto',
        allowAdultCloudUpload: false,
        projectDir: adultProject,
        filePath: path.join(adultProject, 'materials', 'ref.pdf'),
      }),
    ).toEqual({ allowed: true });
  });

  it('auto-routes self_hosted PDFs via Tasks v1 and appends explicit OCR truncation warning when pages exceed OCR cap', async () => {
    const zipBytes = await buildMineru446Zip({ withPagination: true });
    const shRes = await autoParsePdfWithMineru({
      fileName: 'manual.pdf',
      buffer: Buffer.from('%PDF-1.4 sample'),
      configOverride: {
        version: 2,
        revision: 'sha256:test',
        mode: 'self_hosted',
        local: { tier: 'basic', ocrMode: 'auto' },
        online: {
          modelVersion: 'vlm',
          isOcr: false,
          enableFormula: true,
          enableTable: true,
          language: 'ch',
          allowAdultCloudUpload: false,
        },
        selfHosted: { baseUrl: 'http://192.168.1.20:8000' },
      },
      pollDelayMs: 1,
      transport: async (req) => {
        if (req.method === 'POST' && req.url.endsWith('/v1/tasks')) {
          return {
            status: 202,
            bytes: Buffer.from(
              JSON.stringify({
                task_id: 't-1',
                status: 'waiting-file',
                files: [
                  {
                    file_id: 'f-1',
                    file_name: 'manual.pdf',
                    status: 'waiting-file',
                    upload: {
                      url: 'http://192.168.1.20:8000/v1/tasks/t-1/uploads/f-1',
                      headers: { 'Content-Type': 'application/pdf' },
                      expires_at: Math.floor(Date.now() / 1000) + 300,
                    },
                  },
                ],
              }),
            ),
          };
        }
        if (req.method === 'PUT') return { status: 200, bytes: Buffer.alloc(0) };
        if (req.method === 'GET' && req.url.endsWith('/v1/tasks/t-1')) {
          return {
            status: 200,
            bytes: Buffer.from(
              JSON.stringify({
                task_id: 't-1',
                status: 'completed',
                files: [
                  {
                    file_id: 'f-1',
                    file_name: 'manual.pdf',
                    status: 'completed',
                    parse: { tier: 'basic', parser_version: '4.4.6' },
                    result_url: 'http://192.168.1.20:8000/v1/files/f-1/content',
                  },
                ],
              }),
            ),
          };
        }
        return { status: 200, bytes: zipBytes };
      },
    });
    expect(shRes.ok).toBe(true);
    if (shRes.ok) expect(shRes.content).toContain('MinerU 4.4.6');

    const proj = makeTempDir('closure-ocr-trunc-');
    mkdirSync(path.join(proj, 'materials'), { recursive: true });
    writeFileSync(path.join(proj, 'materials', 'scan20.pdf'), '%PDF-1.4');
    const handler = createParseDocumentHandler({
      platform: 'win32',
      parseMineruPdf: async () => ({
        ok: false,
        reason: 'parse-failed',
        kind: 'pdf',
        error: 'local-runtime-not-ready',
      }),
      extractPdf: async () => ({
        text: '',
        totalChars: 0,
        pages: 20,
        pageTexts: Array.from({ length: 20 }, () => ''),
        avgCharsPerPage: 0,
        scannedPages: Array.from({ length: 20 }, (_, i) => i + 1),
        isScannedCandidate: true,
      }),
      ocrPdf: async () => ({
        text: '## 第 1 页\n\n扫描页内容',
        pagesRecognized: 8,
        imagesInspected: 8,
        pagesProcessed: 8,
      }),
    });
    const res = await handler({
      projectDir: proj,
      sessionId: 'test-session',
      abort: new AbortController().signal,
      params: { filePath: 'materials/scan20.pdf' },
    });
    expect(res.output).toContain(formatOcrTruncationWarning(8, 20));
    expect(res.metadata).toMatchObject({ ocrTruncated: true, ocrPagesProcessed: 8, pages: 20 });
  });

  it('tracks poll progress fingerprints and accepts self_hosted remote in globalDocumentParserPending', async () => {
    expect(
      extractPollProgressFingerprint({
        data: {
          extract_result: [
            { state: 'running', extract_progress: { extracted_pages: 3, total_pages: 10 } },
          ],
        },
      }),
    ).not.toBe(
      extractPollProgressFingerprint({
        data: {
          extract_result: [
            { state: 'running', extract_progress: { extracted_pages: 4, total_pages: 10 } },
          ],
        },
      }),
    );

    const scope = {
      kind: 'global-materials' as const,
      storeId: 's1',
      libraryId: 'l1',
      libraryGeneration: 1,
      rootBindingRevision: 1,
    };
    const { DOCUMENT_PARSE_KEY_SEPARATOR } = await import(
      '@closure/media-research/research/documentParseNativeStore'
    );
    const key = `${JSON.stringify(scope)}${DOCUMENT_PARSE_KEY_SEPARATOR}job-sh-1`;
    const job = {
      jobId: 'job-sh-1',
      sourceId: 'm-1',
      version: 1,
      status: 'running',
      coverage: 'unknown',
      stages: {
        execution: 'running',
        fetch: 'pending',
        persist: 'pending',
        import: 'pending',
        index: 'pending',
        notify: 'pending',
      },
      remote: {
        mode: 'self_hosted',
        baseUrl: 'http://192.168.1.20:8000',
        taskId: 't-1',
        fileName: 'a.pdf',
        resultUrl: 'http://192.168.1.20:8000/v1/tasks/t-1',
      },
      original: {
        namespace: scope,
        sourcePath: 'a.pdf',
        sourceByteHash: `sha256:${'a'.repeat(64)}`,
        sourceRef: {
          work: { namespace: 'global' },
          domain: 'material',
          sourceId: 'm-1',
          clock: 'material-content-hash',
          revision: `sha256:${'b'.repeat(64)}`,
        },
      },
    };
    const res = globalDocumentParserPending(
      [
        {
          id: 1,
          family: 1,
          scope_kind: 'session',
          owner_id: 0,
          key_value: key,
          retired_at: null,
          record: JSON.stringify({
            id: 1,
            key,
            kind: 'closure.documentParseJob',
            scope: { kind: 'session' },
          }),
          revision_kind: 'base',
          revision_version: 1,
          content: JSON.stringify(job),
        },
      ],
      scope,
    );
    expect(res).toEqual({ parserJobs: 1, upstreamJobs: 1 });
  });

  it('detects provisioned MinerU tiers across userData dual-root and rejects unknown parserVersion', async () => {
    const { detectProvisionedMineruTiersSync, invalidateProvisionedMineruTiersCache } =
      await import('@closure/media-research/research/docParserConfigV2');
    const root = makeTempDir('closure-dual-root-');
    const emptyRes = path.join(root, 'empty-res');
    mkdirSync(emptyRes, { recursive: true });
    writeFileSync(path.join(emptyRes, 'mineruOwnedJob.py'), '# helper');
    const current = path.join(root, 'local-embedding', 'mineru', 'installed', 'current');
    const payload = path.join(current, 'payload');
    mkdirSync(path.join(payload, 'Scripts'), { recursive: true });
    mkdirSync(path.join(payload, 'models'), { recursive: true });
    writeFileSync(path.join(payload, 'python.exe'), 'py');
    writeFileSync(path.join(payload, 'Scripts', 'mineru-api.exe'), 'api');

    writeFileSync(
      path.join(current, 'mineru-manifest.json'),
      JSON.stringify({
        parserVersion: '9.9.9',
        pythonRelativePath: 'python.exe',
        workerRelativePath: 'Scripts/mineru-api.exe',
        models: { relativePath: 'models' },
        calibratedTiers: ['flash', 'basic'],
      }),
    );
    invalidateProvisionedMineruTiersCache();
    expect(
      detectProvisionedMineruTiersSync({
        appRoot: path.join(root, 'empty-app'),
        resourcesPath: path.join(root, 'empty-res'),
        userDataRoot: root,
      }),
    ).toEqual([]);

    writeFileSync(
      path.join(current, 'mineru-manifest.json'),
      JSON.stringify({
        parserVersion: '4.4.6',
        pythonRelativePath: 'python.exe',
        workerRelativePath: 'Scripts/mineru-api.exe',
        models: { relativePath: 'models' },
        calibratedTiers: ['flash', 'basic'],
      }),
    );
    invalidateProvisionedMineruTiersCache();
    expect(
      detectProvisionedMineruTiersSync({
        appRoot: path.join(root, 'empty-app'),
        resourcesPath: path.join(root, 'empty-res'),
        userDataRoot: root,
      }),
    ).toEqual(['flash', 'basic']);
  });

  it('enforces 00000 sandbox and R18 cloud guard on Web Research PDFs and explicit retry actions', async () => {
    const { throwIfExplicitOnlineCloudBlocked } = await import(
      '@closure/media-research/research/mineruCloudEgressPolicy'
    );
    const { autoParsePdfWithMineru, tryAutoParseWebPdf } = await import(
      '../main/research/mineruAutoRoute'
    );
    const root = makeTempDir('closure-web-retry-guard-');
    const modelDir = path.join(root, 'models-cfg');
    mkdirSync(modelDir, { recursive: true });
    _setModelConfigDirForTest(modelDir);
    const prepared = prepareDocParserConfigWrite({
      v2: {
        version: 2,
        expectedRevision: 'absent',
        mode: 'online',
        local: { tier: 'basic', ocrMode: 'auto' },
        online: {
          modelVersion: 'vlm',
          isOcr: false,
          enableFormula: true,
          enableTable: true,
          language: 'ch',
          allowAdultCloudUpload: false,
        },
      },
    });
    prepared.commit();
    prepared.release();

    const sandboxDir = path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(path.join(sandboxDir, 'project.yaml'), 'meta:\n  id: "00000"\n');

    const adultProject = makeTempDir('closure-adult-retry-');
    mkdirSync(path.join(adultProject, 'settings'), { recursive: true });
    writeFileSync(
      path.join(adultProject, 'settings', 'writing-rules.json'),
      JSON.stringify({ bookDistributionProfile: 'adult_native_r18' }),
    );

    const onlineCfg = { mode: 'online' as const, online: { allowAdultCloudUpload: false } };
    await expect(
      throwIfExplicitOnlineCloudBlocked(
        onlineCfg,
        {
          confirmAdultCloudUpload: false,
          target: { scope: 'project', projectPath: adultProject },
        },
        path.join(adultProject, 'materials', 'r18.pdf'),
      ),
    ).rejects.toThrow('adult-cloud-upload-confirmation-required');

    await expect(
      throwIfExplicitOnlineCloudBlocked(
        onlineCfg,
        {
          confirmAdultCloudUpload: true,
          target: { scope: 'project', projectPath: adultProject },
        },
        path.join(adultProject, 'materials', 'r18.pdf'),
      ),
    ).resolves.toBeUndefined();

    await expect(
      throwIfExplicitOnlineCloudBlocked(
        { mode: 'online', online: { allowAdultCloudUpload: true } },
        { confirmAdultCloudUpload: true, target: { scope: 'project', projectPath: sandboxDir } },
        path.join(sandboxDir, 'materials', 'demo.pdf'),
      ),
    ).rejects.toThrow('showcase-sandbox-cloud-blocked');

    const sandboxAuto = await autoParsePdfWithMineru({
      projectDir: sandboxDir,
      fileName: 'paper.pdf',
      buffer: Buffer.from('%PDF-1.7'),
    });
    expect(sandboxAuto.ok).toBe(false);
    if (!sandboxAuto.ok) expect(sandboxAuto.reason).toBe('showcase-sandbox-cloud-blocked');

    const adultAuto = await autoParsePdfWithMineru({
      projectDir: adultProject,
      fileName: 'paper.pdf',
      buffer: Buffer.from('%PDF-1.7'),
    });
    expect(adultAuto.ok).toBe(false);
    if (!adultAuto.ok) expect(adultAuto.reason).toBe('adult-cloud-upload-blocked');

    expect(
      await tryAutoParseWebPdf('/paper.pdf', Buffer.from('%PDF-1.7'), undefined, sandboxDir),
    ).toBeNull();
    expect(
      await tryAutoParseWebPdf('/paper.pdf', Buffer.from('%PDF-1.7'), undefined, adultProject),
    ).toBeNull();
  });
});
