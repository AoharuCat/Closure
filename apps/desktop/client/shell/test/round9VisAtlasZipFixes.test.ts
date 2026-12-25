/**
 * Round 9 Regression Suite:
 * 1. [Macro P1-1] `visualCoverAndPosterRenderer.ts`: offscreen HTML written to temp file + `win.loadFile`
 *    (breaks Chromium 2 MiB `data:` URL hard cap for >3 MB covers & multi-avatar posters), blocks external
 *    network/scripts, and always cleans up temp dir in `finally` (including failure paths).
 * 2. [Macro P1-3] `atlasEcosystemIpc.ts` (`adoptProjectAssetAsBaseImage`): blocks internal metadata paths
 *    (`.closure/trash`, `.git`, `.orison`), blocks soft-deleted & `adult_only` assets (path + SHA-256 laundering
 *    across all-ages / dual-track Fail-Closed / `00000`), and strips PNG Stealth + EXIF/tEXt & JPEG EXIF/COM
 *    metadata Fail-Closed before writing `maps/assets/fileasset-*.{png,jpg}`.
 * 3. [Macro P2-1] `promptCardEngine.ts` & `docParsing.ts`: streaming actual uncompressed byte limits + entry
 *    count + metadata XML caps defeat forged-header & high-compression ZIP bombs across XLSX / EPUB / PPTX.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeFs = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodeOs = require('node:os') as typeof import('node:os');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nodePath = require('node:path') as typeof import('node:path');
  return nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'closure-round9-vis-atlas-zip-'));
});

interface MockWindowRecord {
  options: Record<string, unknown>;
  loadFileCalls: string[];
  loadURLCalls: string[];
  loadedHtmlSizes: number[];
  destroyed: boolean;
  onBeforeRequestHandler:
    | ((details: { url: string }, cb: (res: { cancel?: boolean }) => void) => void)
    | null;
}

const mockWinState = vi.hoisted(() => ({
  records: [] as MockWindowRecord[],
  failCapture: false,
  validPngBytes: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const patched = { ...actual, homedir: () => TEST_HOME };
  return { ...patched, default: patched };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  const nodeFs = await import('node:fs');

  class MockBrowserWindow {
    readonly webContents: Record<string, unknown>;
    private readonly rec: MockWindowRecord;

    constructor(options: Record<string, unknown>) {
      const rec: MockWindowRecord = {
        options,
        loadFileCalls: [],
        loadURLCalls: [],
        loadedHtmlSizes: [],
        destroyed: false,
        onBeforeRequestHandler: null,
      };
      this.rec = rec;
      mockWinState.records.push(rec);

      this.webContents = {
        session: {
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          webRequest: {
            onBeforeRequest: vi.fn((fn: MockWindowRecord['onBeforeRequestHandler']) => {
              if (fn) rec.onBeforeRequestHandler = fn;
            }),
          },
        },
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        capturePage: vi.fn(async () => {
          if (mockWinState.failCapture) {
            throw new Error('simulated-capture-failure');
          }
          return {
            isEmpty: () => false,
            toPNG: () => mockWinState.validPngBytes,
          };
        }),
      };
    }

    async loadFile(filePath: string): Promise<void> {
      this.rec.loadFileCalls.push(filePath);
      const html = nodeFs.readFileSync(filePath, 'utf8');
      this.rec.loadedHtmlSizes.push(Buffer.byteLength(html, 'utf8'));
    }

    async loadURL(url: string): Promise<void> {
      this.rec.loadURLCalls.push(url);
    }

    isDestroyed(): boolean {
      return this.rec.destroyed;
    }

    destroy(): void {
      this.rec.destroyed = true;
    }

    static getAllWindows(): unknown[] {
      return [];
    }
  }

  return {
    app: Object.assign(new EventEmitter(), {
      getPath: () => TEST_HOME,
      isPackaged: false,
      getVersion: () => '0.5.0',
    }),
    BrowserWindow: MockBrowserWindow,
    ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
    safeStorage: { isEncryptionAvailable: () => false },
    shell: {},
    dialog: {},
  };
});

import {
  buildBootstrapAtlasWorkspace,
  readAtlasDocument,
  serializeAtlasDocument,
} from '@closure/shared-contracts/atlas';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { adoptProjectAssetAsBaseImage } from '../main/atlas/atlasEcosystemIpc';
import { closeDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { softDeleteVisualAsset, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import { hasPrivatePromptMetadata } from '../main/fs/manuscriptExportVisuals';
import {
  PROMPT_CARD_XLSX_MAX_SINGLE_ENTRY_BYTES,
  parsePromptCardsFromXlsxBuffer,
} from '../main/imageStudio/promptCardEngine';
import {
  renderCoverCompositeViaOffscreenWindow,
  renderVisualPosterImageBuffer,
} from '../main/imageStudio/visualCoverAndPosterRenderer';
import {
  buildRawPngChunk,
  encodeRawPixelsToPng,
  hasPngStealthPayloadSync,
} from '../main/imageStudio/visualPixelCodec';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  DOC_ZIP_MAX_SINGLE_ENTRY_BYTES,
  extractEpubText,
  extractPptxText,
  extractXlsxText,
} from '../main/research/docParsing';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

/** Patches Local File Header & Central Directory `uncompressedSize` for a specific entry (or all entries). */
function forgeZipDeclaredUncompressedSize(
  zipBuf: Buffer,
  forgedSize: number,
  targetEntryName?: string,
): Buffer {
  const out = Buffer.from(zipBuf);
  for (let i = 0; i + 30 <= out.length; i++) {
    // Local File Header signature PK\x03\x04
    if (out[i] === 0x50 && out[i + 1] === 0x4b && out[i + 2] === 0x03 && out[i + 3] === 0x04) {
      const nameLen = out.readUInt16LE(i + 26);
      const name = out.subarray(i + 30, i + 30 + nameLen).toString('utf8');
      if (!targetEntryName || name === targetEntryName) {
        out.writeUInt32LE(forgedSize, i + 22);
      }
    }
    // Central Directory Header signature PK\x01\x02
    if (
      i + 46 <= out.length &&
      out[i] === 0x50 &&
      out[i + 1] === 0x4b &&
      out[i + 2] === 0x01 &&
      out[i + 3] === 0x02
    ) {
      const nameLen = out.readUInt16LE(i + 28);
      const name = out.subarray(i + 46, i + 46 + nameLen).toString('utf8');
      if (!targetEntryName || name === targetEntryName) {
        out.writeUInt32LE(forgedSize, i + 24);
      }
    }
  }
  return out;
}

/** Builds a real RGBA PNG containing NovelAI `stealth_pngcomp` alpha-LSB payload + `tEXt` + `eXIf` chunks. */
function buildRealPngWithStealthAndExif(width = 64, height = 64): Buffer {
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = (x * 5) & 0xff;
      rgba[idx + 1] = (y * 9) & 0xff;
      rgba[idx + 2] = 160;
      rgba[idx + 3] = 255;
    }
  }
  const magic = Buffer.from('stealth_pngcomp', 'ascii');
  const compressed = gzipSync(
    Buffer.from(JSON.stringify({ prompt: 'secret-nai-prompt', seed: 42 }), 'utf8'),
  );
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(compressed.length * 8, 0);
  const payload = Buffer.concat([magic, lenBuf, compressed]);
  let bitIdx = 0;
  const totalBits = payload.length * 8;
  for (let x = 0; x < width && bitIdx < totalBits; x++) {
    for (let y = 0; y < height && bitIdx < totalBits; y++) {
      const byte = payload[bitIdx >> 3]!;
      const bit = (byte >> (7 - (bitIdx & 7))) & 1;
      const alphaIdx = (y * width + x) * 4 + 3;
      rgba[alphaIdx] = (rgba[alphaIdx]! & 0xfe) | bit;
      bitIdx += 1;
    }
  }
  const basePng = encodeRawPixelsToPng(rgba, width, height, 6, { writeNullComment: false });
  const iendStart = basePng.length - 12;
  const tEXt = buildRawPngChunk(
    'tEXt',
    Buffer.from('Comment\0{"prompt":"secret-text-chunk"}', 'latin1'),
  );
  const eXIf = buildRawPngChunk('eXIf', Buffer.from('MM\x00\x2aSECRET_EXIF_DATA', 'latin1'));
  return Buffer.concat([basePng.subarray(0, iendStart), tEXt, eXIf, basePng.subarray(iendStart)]);
}

/** Builds a minimal valid baseline JPEG carrying APP1 EXIF & COM metadata segments. */
function buildJpegWithExifAndComment(corruptTruncated = false): Buffer {
  const soi = Buffer.from([0xff, 0xd8]);
  const app1Payload = Buffer.from('Exif\0\0SECRET_JPEG_PROMPT_EXIF', 'latin1');
  const app1 = Buffer.concat([
    Buffer.from([
      0xff,
      0xe1,
      ((app1Payload.length + 2) >> 8) & 0xff,
      (app1Payload.length + 2) & 0xff,
    ]),
    app1Payload,
  ]);
  const comPayload = Buffer.from('SECRET_JPEG_COMMENT', 'latin1');
  const com = Buffer.concat([
    Buffer.from([
      0xff,
      0xfe,
      ((comPayload.length + 2) >> 8) & 0xff,
      (comPayload.length + 2) & 0xff,
    ]),
    comPayload,
  ]);
  // SOF0 16x16 3-component
  const sof0 = Buffer.from([
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
  ]);
  if (corruptTruncated) {
    // APP1 followed by an invalid truncated APP2 segment (len claims 100 bytes but file ends)
    const brokenApp2 = Buffer.from([0xff, 0xe2, 0x00, 0x64, 0x01, 0x02]);
    return Buffer.concat([soi, app1, sof0, brokenApp2]);
  }
  const sosAndEoi = Buffer.from([
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x00, 0xff, 0xd9,
  ]);
  return Buffer.concat([soi, app1, com, sof0, sosAndEoi]);
}

const createdProjects: string[] = [];

function createTestProject(
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  overrideProjectId?: string,
): { projectDir: string; projectId: string } {
  const projectDir = fs.mkdtempSync(path.join(TEST_HOME, `proj-${profile}-`));
  createdProjects.push(projectDir);
  allowPath(projectDir);
  fs.mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'maps'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'settings'), { recursive: true });

  const doc = createEmptyProjectDocument(`Round9 ${profile}`);
  const reg = ensureProject({
    ...(overrideProjectId ? { projectId: overrideProjectId } : {}),
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  });
  doc.meta.project_id = reg.projectId;
  saveProject(projectDir, doc);

  fs.writeFileSync(
    path.join(projectDir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf8',
  );
  const ws = buildBootstrapAtlasWorkspace(reg.projectId, 'author-1', '主地图');
  atomicWriteFileSync(
    path.join(projectDir, 'maps', 'atlas.json'),
    serializeAtlasDocument(ws),
    'utf8',
  );
  return { projectDir, projectId: reg.projectId };
}

describe('Round 9 Fixes (P1-1 Offscreen loadFile · P1-3 Atlas Base Image · P2-1 Streaming ZIP Bounds)', () => {
  const prevAppData = process.env.CLOSURE_APP_DATA_DIR;

  beforeEach(() => {
    process.env.CLOSURE_APP_DATA_DIR = TEST_HOME;
    mockWinState.records.length = 0;
    mockWinState.failCapture = false;
  });

  afterEach(() => {
    while (createdProjects.length > 0) {
      const dir = createdProjects.pop()!;
      revokePath(dir);
    }
  });

  afterAll(() => {
    closeDb();
    if (prevAppData === undefined) delete process.env.CLOSURE_APP_DATA_DIR;
    else process.env.CLOSURE_APP_DATA_DIR = prevAppData;
    rmBestEffort(TEST_HOME);
  });

  // ── 1. [Macro P1-1] Offscreen Cover & Poster loadFile (>3 MB HTML, no data: URL cap, temp cleanup) ──

  it('P1-1: renders >3 MB cover & multi-avatar poster via temp HTML loadFile (never data: URL), blocks external net, cleans temp dir', async () => {
    const beforeTmpDirs = new Set(
      fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('closure-visual-render-')),
    );

    // 2.5 MB background -> base64 HTML > 3.3 MB (exceeds Chromium 2 MiB data: URL hard limit)
    const bigBg = Buffer.alloc(2_500_000, 0x42);
    const coverPng = await renderCoverCompositeViaOffscreenWindow({
      width: 1200,
      height: 1600,
      titleText: '超清封面测试',
      subtitleText: '副标题',
      authorText: '作者',
      backgroundBytes: bigBg,
      backgroundMimeType: 'image/png',
    });

    expect(coverPng.equals(mockWinState.validPngBytes)).toBe(true);
    expect(mockWinState.records).toHaveLength(1);
    const coverRec = mockWinState.records[0]!;
    expect(coverRec.loadFileCalls).toHaveLength(1);
    expect(coverRec.loadURLCalls).toHaveLength(0);
    expect(coverRec.loadedHtmlSizes[0]).toBeGreaterThan(3_000_000);
    expect(coverRec.options.show).toBe(false);
    const webPrefs = coverRec.options.webPreferences as Record<string, unknown>;
    expect(webPrefs.javascript).toBe(false);
    expect(webPrefs.nodeIntegration).toBe(false);
    expect(webPrefs.sandbox).toBe(true);
    expect(webPrefs.contextIsolation).toBe(true);
    expect(webPrefs.offscreen).toBe(true);
    expect(coverRec.destroyed).toBe(true);
    // Verify network/arbitrary-file isolation in onBeforeRequest
    expect(typeof coverRec.onBeforeRequestHandler).toBe('function');
    const netDecisions: Record<string, boolean | undefined> = {};
    for (const testUrl of [
      'https://evil.example/tracker.png',
      'file:///C:/Windows/win.ini',
      'data:image/png;base64,AA==',
    ]) {
      coverRec.onBeforeRequestHandler!({ url: testUrl }, (res) => {
        netDecisions[testUrl] = res.cancel;
      });
    }
    expect(netDecisions['https://evil.example/tracker.png']).toBe(true);
    expect(netDecisions['file:///C:/Windows/win.ini']).toBe(true);
    expect(netDecisions['data:image/png;base64,AA==']).toBe(false);
    // Temp file & dir must be cleaned up in finally
    expect(fs.existsSync(coverRec.loadFileCalls[0]!)).toBe(false);
    expect(fs.existsSync(path.dirname(coverRec.loadFileCalls[0]!))).toBe(false);

    // Verify poster with 4 large avatars (~900 KB each -> >4.5 MB HTML) also uses loadFile and cleans up
    const posterProj = fs.mkdtempSync(path.join(TEST_HOME, 'poster-proj-'));
    fs.mkdirSync(path.join(posterProj, 'assets'), { recursive: true });
    const slots = [1, 2, 3, 4].map((n) => {
      const rel = `assets/avatar-${n}.png`;
      fs.writeFileSync(path.join(posterProj, rel), Buffer.alloc(900_000, n));
      return {
        subjectId: `char-${n}`,
        label: `角色 ${n}`,
        relativePath: rel,
        avatarMode: 'authored' as const,
      };
    });
    const posterRes = await renderVisualPosterImageBuffer({
      bookTitle: '群像海报测试',
      spec: {
        exportKind: 'character_grid_poster',
        width: 1600,
        height: 1200,
        format: 'png',
        metadataPolicy: 'keep_all',
        spoilerSafeMode: false,
      } as never,
      slots,
      projectPath: posterProj,
    });
    expect(posterRes.bytes.length).toBeGreaterThan(0);
    expect(mockWinState.records).toHaveLength(2);
    const posterRec = mockWinState.records[1]!;
    expect(posterRec.loadFileCalls).toHaveLength(1);
    expect(posterRec.loadURLCalls).toHaveLength(0);
    expect(posterRec.loadedHtmlSizes[0]).toBeGreaterThan(3_000_000);
    expect(fs.existsSync(path.dirname(posterRec.loadFileCalls[0]!))).toBe(false);

    // Verify failure path still destroys window and removes temp directory
    mockWinState.failCapture = true;
    await expect(
      renderCoverCompositeViaOffscreenWindow({
        width: 800,
        height: 1200,
        titleText: '失败清理',
        subtitleText: '',
        authorText: '',
      }),
    ).rejects.toThrow('simulated-capture-failure');
    const failRec = mockWinState.records[2]!;
    expect(failRec.destroyed).toBe(true);
    expect(fs.existsSync(path.dirname(failRec.loadFileCalls[0]!))).toBe(false);

    const afterTmpDirs = fs
      .readdirSync(os.tmpdir())
      .filter((d) => d.startsWith('closure-visual-render-') && !beforeTmpDirs.has(d));
    expect(afterTmpDirs).toEqual([]);
  });

  // ── 2. [Macro P1-3] Atlas adopt-base-image three hard defenses ──

  it('P1-3: blocks .closure/trash, .git, .orison, soft-deleted assets, and adult_only path/SHA-256 laundering', async () => {
    const { projectDir, projectId } = createTestProject('public_serialized');
    const cleanPng = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 4, 200), 4, 4, 6);

    // Defense 1: internal metadata paths blocked (.closure/trash, .git, .orison)
    for (const internalRel of ['.closure/trash/deleted.png', '.git/objects/pic.png']) {
      const abs = path.join(projectDir, internalRel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, cleanPng);
      await expect(
        adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: internalRel }),
      ).rejects.toThrow(/Refused to access internal project metadata path/i);
    }
    // `.orison/` is also blocked before disk existence check (without triggering unmigrated-project gate)
    await expect(
      adoptProjectAssetAsBaseImage(projectDir, {
        mapId: 'map-main',
        relativePath: '.orison/cache/pic.png',
      }),
    ).rejects.toThrow(/Refused to access internal project metadata path/i);

    // Defense 2a: soft-deleted general asset blocked (both direct path AND copied-bytes SHA-256 laundering)
    const deletedPng = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 4, 111), 4, 4, 6);
    const deletedSha = createHash('sha256').update(deletedPng).digest('hex');
    const deletedRel = 'assets/images/deleted-map.png';
    fs.writeFileSync(path.join(projectDir, deletedRel), deletedPng);
    upsertVisualAsset({
      assetId: 'vis-deleted-1',
      projectId,
      sha256: deletedSha,
      relativePath: deletedRel,
      mimeType: 'image/png',
      byteLength: deletedPng.byteLength,
      width: 4,
      height: 4,
      ratingScope: 'general',
    });
    softDeleteVisualAsset(projectId, 'vis-deleted-1');

    await expect(
      adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: deletedRel }),
    ).rejects.toThrow(/deleted_visual_asset_blocked/);

    const deletedCopyRel = 'assets/images/copied-deleted-map.png';
    fs.writeFileSync(path.join(projectDir, deletedCopyRel), deletedPng);
    await expect(
      adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: deletedCopyRel }),
    ).rejects.toThrow(/deleted_visual_asset_blocked/);

    // Defense 2b: adult_only asset blocked in all-ages project (direct path + active SHA copy + soft-deleted adult SHA copy)
    const adultPng = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 4, 77), 4, 4, 6);
    const adultSha = createHash('sha256').update(adultPng).digest('hex');
    const adultRel = 'assets/images/adult-secret.png';
    fs.writeFileSync(path.join(projectDir, adultRel), adultPng);
    upsertVisualAsset({
      assetId: 'vis-adult-1',
      projectId,
      sha256: adultSha,
      relativePath: adultRel,
      mimeType: 'image/png',
      byteLength: adultPng.byteLength,
      width: 4,
      height: 4,
      ratingScope: 'adult_only',
    });

    await expect(
      adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: adultRel }),
    ).rejects.toThrow(/adult_rail_asset_blocked/);

    const launderedRel = 'assets/images/innocent-name.png';
    fs.writeFileSync(path.join(projectDir, launderedRel), adultPng);
    await expect(
      adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: launderedRel }),
    ).rejects.toThrow(/adult_rail_asset_blocked/);

    // Even after soft-deleting the adult_only record, copying its bytes must STILL be blocked as adult_rail_asset_blocked
    softDeleteVisualAsset(projectId, 'vis-adult-1');
    await expect(
      adoptProjectAssetAsBaseImage(projectDir, { mapId: 'map-main', relativePath: launderedRel }),
    ).rejects.toThrow(/adult_rail_asset_blocked/);

    // Defense 2c: dual_track_hybrid without target chapter is Fail-Closed (!allowAdult)
    const { projectDir: dualDir, projectId: dualId } = createTestProject('dual_track_hybrid');
    const dualAdultPng = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 4, 88), 4, 4, 6);
    const dualAdultSha = createHash('sha256').update(dualAdultPng).digest('hex');
    fs.writeFileSync(path.join(dualDir, 'assets/images/dual-r18.png'), dualAdultPng);
    upsertVisualAsset({
      assetId: 'vis-dual-adult',
      projectId: dualId,
      sha256: dualAdultSha,
      relativePath: 'assets/images/dual-r18.png',
      mimeType: 'image/png',
      byteLength: dualAdultPng.byteLength,
      width: 4,
      height: 4,
      ratingScope: 'adult_only',
    });
    await expect(
      adoptProjectAssetAsBaseImage(dualDir, {
        mapId: 'map-main',
        relativePath: 'assets/images/dual-r18.png',
      }),
    ).rejects.toThrow(/adult_rail_asset_blocked/);

    // Zero leaked files in maps/assets/ of all-ages project
    const mapsAssetsDir = path.join(projectDir, 'maps', 'assets');
    expect(fs.existsSync(mapsAssetsDir) ? fs.readdirSync(mapsAssetsDir) : []).toEqual([]);
  });

  it('P1-3: strips Stealth PNG + tEXt/eXIf & JPEG EXIF/COM before writing maps/assets, and fails closed on corrupt unstrippable JPEG', async () => {
    const { projectDir, projectId } = createTestProject('adult_native_r18');

    // Real Stealth PNG + tEXt + eXIf
    const stealthPng = buildRealPngWithStealthAndExif(64, 64);
    expect(hasPngStealthPayloadSync(stealthPng)).toBe(true);
    expect(hasPrivatePromptMetadata(stealthPng, 'image/png')).toBe(true);
    fs.writeFileSync(path.join(projectDir, 'assets/images/stealth-map.png'), stealthPng);

    const pngRes = await adoptProjectAssetAsBaseImage(projectDir, {
      mapId: 'map-main',
      relativePath: 'assets/images/stealth-map.png',
    });
    expect(pngRes.ok).toBe(true);
    const destPngPath = path.join(projectDir, 'maps', 'assets', `${pngRes.assetId}.png`);
    const writtenPng = fs.readFileSync(destPngPath);
    expect(hasPngStealthPayloadSync(writtenPng)).toBe(false);
    expect(hasPrivatePromptMetadata(writtenPng, 'image/png')).toBe(false);
    expect(writtenPng.toString('latin1')).not.toContain('secret-text-chunk');
    expect(writtenPng.toString('latin1')).not.toContain('SECRET_EXIF_DATA');

    // Verify atlas.json digest & byteSize match the sanitized bytes
    const atlasDoc = readAtlasDocument(
      fs.readFileSync(path.join(projectDir, 'maps', 'atlas.json'), 'utf8'),
      projectId,
    );
    expect(atlasDoc.status).toBe('ok');
    if (atlasDoc.status === 'ok') {
      const ref = atlasDoc.workspace.assets[pngRes.assetId!];
      expect(ref?.byteSize).toBe(writtenPng.byteLength);
      expect(ref?.contentDigest).toBe(createHash('sha256').update(writtenPng).digest('hex'));
    }

    // Valid JPEG with EXIF + COM -> stripped cleanly
    const exifJpeg = buildJpegWithExifAndComment(false);
    expect(hasPrivatePromptMetadata(exifJpeg, 'image/jpeg')).toBe(true);
    fs.writeFileSync(path.join(projectDir, 'assets/images/exif-map.jpg'), exifJpeg);
    const jpgRes = await adoptProjectAssetAsBaseImage(projectDir, {
      mapId: 'map-main',
      relativePath: 'assets/images/exif-map.jpg',
    });
    expect(jpgRes.ok).toBe(true);
    const writtenJpg = fs.readFileSync(
      path.join(projectDir, 'maps', 'assets', `${jpgRes.assetId}.jpg`),
    );
    expect(hasPrivatePromptMetadata(writtenJpg, 'image/jpeg')).toBe(false);
    expect(writtenJpg.toString('latin1')).not.toContain('SECRET_JPEG_PROMPT_EXIF');
    expect(writtenJpg.toString('latin1')).not.toContain('SECRET_JPEG_COMMENT');

    // Corrupt truncated JPEG containing EXIF -> wipe cannot strip -> Fail-Closed rejection (never writes raw bytes)
    const beforeFiles = new Set(fs.readdirSync(path.join(projectDir, 'maps', 'assets')));
    const badJpeg = buildJpegWithExifAndComment(true);
    expect(hasPrivatePromptMetadata(badJpeg, 'image/jpeg')).toBe(true);
    fs.writeFileSync(path.join(projectDir, 'assets/images/corrupt-exif.jpg'), badJpeg);
    await expect(
      adoptProjectAssetAsBaseImage(projectDir, {
        mapId: 'map-main',
        relativePath: 'assets/images/corrupt-exif.jpg',
      }),
    ).rejects.toThrow(/atlas_image_metadata_wipe_failed/);
    const afterFiles = fs.readdirSync(path.join(projectDir, 'maps', 'assets'));
    expect(afterFiles.filter((f) => !beforeFiles.has(f))).toEqual([]);
  });

  // ── 3. [Macro P2-1] Streaming ZIP bomb guards for PromptCard XLSX & docParsing EPUB/PPTX/XLSX ──

  it('P2-1: PromptCard XLSX parser blocks entry-count bomb, forged-header XML bomb, and oversized xl/media bomb', async () => {
    // 3a. Entry count bomb
    const manyEntriesZip = new JSZip();
    for (let i = 0; i < 25; i++) manyEntriesZip.file(`junk/f${i}.txt`, 'x');
    const manyBuf = await manyEntriesZip.generateAsync({ type: 'nodebuffer' });
    await expect(parsePromptCardsFromXlsxBuffer(manyBuf, { maxEntries: 10 })).rejects.toThrow(
      /XLSX_ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    // 3b. Real high-compression forged-header XML bomb exceeding DEFAULT 16 MiB single-entry cap!
    // 17 MiB of 'A' compresses via DEFLATE to ~17 KB, then we forge header uncompressedSize = 16 bytes.
    const bombXmlZip = new JSZip();
    bombXmlZip.file(
      'xl/sharedStrings.xml',
      `<sst><si><t>${'A'.repeat(PROMPT_CARD_XLSX_MAX_SINGLE_ENTRY_BYTES + 1024 * 1024)}</t></si></sst>`,
    );
    const rawBombBuf = await bombXmlZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    expect(rawBombBuf.byteLength).toBeLessThan(200_000); // tiny compressed zip bomb!
    const forgedXmlBomb = forgeZipDeclaredUncompressedSize(rawBombBuf, 16);
    await expect(parsePromptCardsFromXlsxBuffer(forgedXmlBomb)).rejects.toThrow(
      /XLSX_ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    // 3c. Media entry (`xl/media/image1.png`) exceeding cumulative/single limit
    const mediaBombZip = new JSZip();
    mediaBombZip.file(
      'xl/workbook.xml',
      `<workbook><sheets><sheet name="S1" r:id="rId1"/></sheets></workbook>`,
    );
    mediaBombZip.file(
      'xl/_rels/workbook.xml.rels',
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
    );
    mediaBombZip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>name</t></is></c><c r="B1" t="inlineStr"><is><t>prompt</t></is></c><c r="C1" t="inlineStr"><is><t>image</t></is></c></row>` +
        `<row r="2"><c r="A2" t="inlineStr"><is><t>Card</t></is></c><c r="B2" t="inlineStr"><is><t>1girl</t></is></c><c r="C2" t="str"><f>DISPIMG("ID_1",1)</f></c></row></sheetData></worksheet>`,
    );
    mediaBombZip.file(
      'xl/cellimages.xml',
      `<cellImages><pic><cNvPr id="1" name="ID_1"/><blip r:embed="rImg1"/></pic></cellImages>`,
    );
    mediaBombZip.file(
      'xl/_rels/cellimages.xml.rels',
      `<Relationships><Relationship Id="rImg1" Target="media/image1.png"/></Relationships>`,
    );
    mediaBombZip.file('xl/media/image1.png', Buffer.alloc(64 * 1024, 0x55));
    const mediaBombBuf = await mediaBombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    await expect(
      parsePromptCardsFromXlsxBuffer(mediaBombBuf, { maxSingleEntryBytes: 16 * 1024 }),
    ).rejects.toThrow(/XLSX_ZIP_BOMB_LIMIT_EXCEEDED/);
  }, 30_000);

  it('P2-1: docParsing EPUB/PPTX/XLSX defeats forged-header streaming bombs, entry-count bombs, and metadata XML bombs', async () => {
    // 1. EPUB: forged-header high-compression bomb on spine XHTML (default 32 MiB cap, header lies = 16 B)
    const epubBombZip = new JSZip();
    epubBombZip.file(
      'META-INF/container.xml',
      `<container><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    );
    epubBombZip.file(
      'OEBPS/content.opf',
      `<package><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`,
    );
    epubBombZip.file(
      'OEBPS/c1.xhtml',
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${'B'.repeat(DOC_ZIP_MAX_SINGLE_ENTRY_BYTES + 1024 * 1024)}</p></body></html>`,
    );
    const epubBombRaw = await epubBombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    expect(epubBombRaw.byteLength).toBeLessThan(200_000);
    const epubForgedBomb = forgeZipDeclaredUncompressedSize(epubBombRaw, 16, 'OEBPS/c1.xhtml');
    await expect(extractEpubText(epubForgedBomb)).rejects.toThrow(/ZIP_BOMB_LIMIT_EXCEEDED/);

    // 2. EPUB: oversized META-INF/container.xml & entry count limit
    const epubMetaZip = new JSZip();
    epubMetaZip.file('META-INF/container.xml', `<container>${'X'.repeat(64 * 1024)}</container>`);
    const epubMetaBuf = await epubMetaZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    await expect(extractEpubText(epubMetaBuf, { maxMetadataEntryBytes: 4096 })).rejects.toThrow(
      /ZIP_BOMB_LIMIT_EXCEEDED/,
    );
    await expect(extractEpubText(epubMetaBuf, { maxZipEntries: 0 })).rejects.toThrow(
      /ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    // 3. PPTX: oversized slide relsEntry & forged-header slide bomb
    const pptxRelsBombZip = new JSZip();
    pptxRelsBombZip.file(
      'ppt/slides/slide1.xml',
      `<p:sld><a:p><a:r><a:t>Hello</a:t></a:r></a:p></p:sld>`,
    );
    pptxRelsBombZip.file(
      'ppt/slides/_rels/slide1.xml.rels',
      `<Relationships>${'R'.repeat(32 * 1024)}</Relationships>`,
    );
    const pptxRelsBuf = await pptxRelsBombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    await expect(extractPptxText(pptxRelsBuf, { maxMetadataEntryBytes: 2048 })).rejects.toThrow(
      /ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    const pptxSlideBombZip = new JSZip();
    pptxSlideBombZip.file(
      'ppt/slides/slide1.xml',
      `<p:sld><a:p><a:r><a:t>${'P'.repeat(64 * 1024)}</a:t></a:r></a:p></p:sld>`,
    );
    const pptxSlideRaw = await pptxSlideBombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    const pptxSlideForged = forgeZipDeclaredUncompressedSize(
      pptxSlideRaw,
      12,
      'ppt/slides/slide1.xml',
    );
    await expect(extractPptxText(pptxSlideForged, { maxEntryBytes: 8192 })).rejects.toThrow(
      /ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    // 4. XLSX: oversized xl/workbook.xml & forged-header worksheet bomb & cumulative budget
    const xlsxMetaZip = new JSZip();
    xlsxMetaZip.file('xl/workbook.xml', `<workbook>${'W'.repeat(32 * 1024)}</workbook>`);
    const xlsxMetaBuf = await xlsxMetaZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    await expect(extractXlsxText(xlsxMetaBuf, { maxMetadataEntryBytes: 2048 })).rejects.toThrow(
      /ZIP_BOMB_LIMIT_EXCEEDED/,
    );

    const xlsxSheetBombZip = new JSZip();
    xlsxSheetBombZip.file(
      'xl/workbook.xml',
      `<workbook><sheets><sheet name="S1" r:id="rId1"/><sheet name="S2" r:id="rId2"/></sheets></workbook>`,
    );
    xlsxSheetBombZip.file(
      'xl/_rels/workbook.xml.rels',
      `<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>`,
    );
    xlsxSheetBombZip.file(
      'xl/worksheets/sheet1.xml',
      `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${'S'.repeat(20 * 1024)}</t></is></c></row></sheetData></worksheet>`,
    );
    xlsxSheetBombZip.file(
      'xl/worksheets/sheet2.xml',
      `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${'T'.repeat(20 * 1024)}</t></is></c></row></sheetData></worksheet>`,
    );
    const xlsxSheetRaw = await xlsxSheetBombZip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
    });
    const xlsxSheetForged = forgeZipDeclaredUncompressedSize(
      xlsxSheetRaw,
      10,
      'xl/worksheets/sheet2.xml',
    );
    await expect(
      extractXlsxText(xlsxSheetForged, {
        maxEntryBytes: 30 * 1024,
        maxTotalUncompressedBytes: 32 * 1024,
      }),
    ).rejects.toThrow(/ZIP_BOMB_LIMIT_EXCEEDED/);
  }, 30_000);
});
