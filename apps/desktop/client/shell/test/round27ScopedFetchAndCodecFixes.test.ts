/**
 * Round 27 (Convergence #23) Regression Test Suite:
 * 1. [Micro P1-3] `scopedFetch.ts` (`wrapBodyWithCap` & `createScopedMcpFetch`):
 *    - Pull-based backpressure (zero eager drain)
 *    - `cancel(reason)` cancels underlying locked stream via `reader.cancel(reason)` (no locked-stream TypeError),
 *      unblocks in-flight pending reads, and invokes `onStreamFinished` / `pinnedDispatcher.close()` exactly once
 *    - Streaming byte-cap overflow cancels upstream, invokes `onStreamFinished` once, and errors with typed `McpNetworkError('body-too-large')`
 * 2. [Micro P1-5] `visualPublishService.ts` & `visualPixelCodec.ts`:
 *    - JPEG ITU-T T.81 §B.1.1.2 consecutive `0xFF` fill bytes (`0xFF 0xFF 0xE1` / `0xFF 0xFF 0xFE`)
 *    - JPEG standalone markers without length fields (`0x01` TEM, `0xD0..0xD7` RSTn, `0xD8` SOI, `0xD9` EOI)
 *    - JPEG trailing 2-byte `0xFF 0xD9` EOI preservation
 *    - JPEG corrupt/truncated segment (`segLen < 2`, `nextOffset > buf.length`, bad boundary) Fail-Closed rejection (both direct & via `runVisualPublishPipeline`)
 *    - WebP odd-length final chunk with omitted trailing pad byte (`offset + 8 + len === bytes.length`) stripped & padded with `0x00` + updated RIFF size
 *    - WebP corrupt/truncated container Fail-Closed rejection in `runVisualPublishPipeline` under `wipe_all_for_public_release` (never writes dirty file)
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const envState = vi.hoisted(() => ({
  homeDir: '',
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => envState.homeDir || actual.homedir(),
    default: { ...actual, homedir: () => envState.homeDir || actual.homedir() },
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn((name: string) =>
      name === 'home' && envState.homeDir
        ? envState.homeDir
        : path.join(envState.homeDir || os.tmpdir(), name),
    ),
    isPackaged: false,
    once: vi.fn(),
    removeListener: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
  net: { fetch: vi.fn(), request: vi.fn() },
}));

import { closeDb } from '../main/db/index';
import { ensureProject } from '../main/db/projectRepository';
import { upsertVisualAsset } from '../main/db/visualRegistryRepository';
import {
  encodeRawPixelsToPng,
  stripWebpMetadataChunks,
} from '../main/imageStudio/visualPixelCodec';
import {
  runVisualPublishPipeline,
  stripJpegMetadataSegments,
} from '../main/imageStudio/visualPublishService';
import { allowPath, initProjectsRoot, revokePath } from '../main/ipc/pathGuard';
import { createScopedMcpFetch, McpNetworkError, wrapBodyWithCap } from '../main/mcp/scopedFetch';

function makeJpegSegment(markerByte: number, payload: Buffer, fillFfCount = 1): Buffer {
  const header = Buffer.alloc(fillFfCount + 3);
  header.fill(0xff, 0, fillFfCount);
  header[fillFfCount] = markerByte;
  header.writeUInt16BE(payload.length + 2, fillFfCount + 1);
  return Buffer.concat([header, payload]);
}

function makeWebpChunk(fourcc: string, data: Buffer, omitOddPad = false): Buffer {
  const needsPad = data.length % 2 === 1 && !omitOddPad;
  const hdr = Buffer.alloc(8);
  hdr.write(fourcc, 0, 4, 'ascii');
  hdr.writeUInt32LE(data.length, 4);
  return needsPad ? Buffer.concat([hdr, data, Buffer.from([0x00])]) : Buffer.concat([hdr, data]);
}

function wrapRiffWebp(chunks: readonly Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe('Round 27 · [Micro P1-3] scopedFetch wrapBodyWithCap backpressure & cancel cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('pulls lazily with backpressure, cancels locked upstream via reader.cancel without TypeError, unblocks pending reads, and invokes onStreamFinished exactly once', async () => {
    let pulls = 0;
    let upstreamCancelCount = 0;
    let upstreamCancelReason: unknown = null;
    let releaseSecondPull: (() => void) | null = null;

    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new TextEncoder().encode('chunk-1'));
            return;
          }
          // Second pull stays pending to verify reader.cancel unblocks in-flight read cleanly
          return new Promise<void>((resolve) => {
            releaseSecondPull = resolve;
          });
        },
        cancel(reason) {
          upstreamCancelCount += 1;
          upstreamCancelReason = reason;
          releaseSecondPull?.();
        },
      },
      { highWaterMark: 0 },
    );

    const onStreamFinished = vi.fn();
    const wrapped = wrapBodyWithCap(
      new Response(source, { status: 200 }),
      1024,
      'https://mcp.example/stream',
      'https://mcp.example',
      onStreamFinished,
    );

    // Zero eager draining before consumer reads (backpressure enforced)
    await new Promise((r) => setTimeout(r, 15));
    expect(pulls).toBe(0);
    expect(onStreamFinished).not.toHaveBeenCalled();

    const reader = wrapped.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('chunk-1');
    expect(pulls).toBe(1);

    // Start a pending second read, then cancel the consumer reader
    const pendingRead = reader.read();
    await new Promise((r) => setTimeout(r, 10));
    expect(pulls).toBe(2);

    await reader.cancel('consumer-aborted');
    const pendingOutcome = await pendingRead;
    expect(pendingOutcome.done).toBe(true);

    // Underlying source.cancel MUST have been invoked via reader.cancel (no swallowed locked-stream TypeError)
    expect(upstreamCancelCount).toBe(1);
    expect(upstreamCancelReason).toBe('consumer-aborted');
    expect(onStreamFinished).toHaveBeenCalledTimes(1);
  });

  it('cancels upstream immediately when streaming bytes exceed maxBytes and invokes onStreamFinished once with typed McpNetworkError(body-too-large)', async () => {
    let pulls = 0;
    let upstreamCancelCount = 0;
    let upstreamCancelReason: unknown = null;

    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(64).fill(0x41));
        },
        cancel(reason) {
          upstreamCancelCount += 1;
          upstreamCancelReason = reason;
        },
      },
      { highWaterMark: 0 },
    );

    const onStreamFinished = vi.fn();
    const wrapped = wrapBodyWithCap(
      new Response(source, { status: 200 }),
      100,
      'https://mcp.example/large',
      'https://mcp.example',
      onStreamFinished,
    );

    const reader = wrapped.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value?.byteLength).toBe(64);
    expect(onStreamFinished).not.toHaveBeenCalled();

    await expect(reader.read()).rejects.toSatisfy(
      (err: unknown) => err instanceof McpNetworkError && err.reason === 'body-too-large',
    );
    expect(pulls).toBe(2);
    expect(upstreamCancelCount).toBe(1);
    expect(upstreamCancelReason).toBeInstanceOf(McpNetworkError);
    expect(onStreamFinished).toHaveBeenCalledTimes(1);
  });

  it('createScopedMcpFetch closes pinnedDispatcher exactly once and aborts upstream stream when consumer cancels response.body', async () => {
    let upstreamCancelled = false;
    let closeCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const dispatcher = (init as { dispatcher?: { close: () => Promise<void> } })?.dispatcher;
      expect(dispatcher).toBeDefined();
      const origClose = dispatcher!.close.bind(dispatcher);
      vi.spyOn(dispatcher!, 'close').mockImplementation((...args: unknown[]) => {
        // undici DispatcherBase.close() internally re-invokes this.close(callback) with 1 arg
        if (args.length === 0) closeCalls += 1;
        return (origClose as (...a: unknown[]) => Promise<void>)(...args);
      });
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(ctrl) {
            ctrl.enqueue(new TextEncoder().encode('sse-event'));
          },
          cancel() {
            upstreamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: 200 });
    });

    const scoped = createScopedMcpFetch({
      allowedOrigins: ['https://mcp.cancel.example'],
      maxRedirectHops: 2,
      maxBodyBytes: 1024,
      requestTimeoutMs: 5_000,
      resolveHost: async () => ['93.184.216.34'],
    });

    const res = await scoped('https://mcp.cancel.example/events');
    expect(closeCalls).toBe(0);

    await res.body!.cancel('user-closed-sse');
    expect(upstreamCancelled).toBe(true);
    expect(closeCalls).toBe(1);
  });
});

describe('Round 27 · [Micro P1-5] JPEG & WebP Fail-Closed metadata stripping', () => {
  let tempRoot = '';
  let projectDir = '';

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-r27-codec-'));
    envState.homeDir = tempRoot;
    fs.mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    initProjectsRoot(tempRoot);
    projectDir = path.join(tempRoot, 'Closure', 'proj-r27');
    fs.mkdirSync(path.join(projectDir, 'assets', 'images'), { recursive: true });
    allowPath(projectDir);
  });

  afterEach(() => {
    if (projectDir) revokePath(projectDir);
    try {
      closeDb();
    } catch {
      // ignore
    }
    vi.restoreAllMocks();
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('stripJpegMetadataSegments handles ITU-T T.81 consecutive 0xFF fill bytes, standalone markers (TEM/RSTn/SOI), preserves trailing 0xFF 0xD9 EOI, and keeps APP0/APP2', () => {
    const soi = Buffer.from([0xff, 0xd8]);
    const app0 = makeJpegSegment(
      0xe0,
      Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'latin1'),
    );
    const tem = Buffer.from([0xff, 0x01]);
    const rst0 = Buffer.from([0xff, 0xd0]);
    const paddedRst7 = Buffer.from([0xff, 0xff, 0xd7]);
    const nestedSoi = Buffer.from([0xff, 0xd8]);
    // Multi-0xFF fill bytes before APP1 EXIF/XMP, APP13 IPTC, and COM — previously bypassed!
    const paddedApp1Exif = makeJpegSegment(
      0xe1,
      Buffer.from('Exif\0\0SECRET_EXIF_PAYLOAD', 'latin1'),
      3,
    );
    const paddedApp13Iptc = makeJpegSegment(
      0xed,
      Buffer.from('Photoshop 3.0 SECRET_IPTC', 'latin1'),
      2,
    );
    const paddedCom = makeJpegSegment(0xfe, Buffer.from('SECRET_COMMENT_PROMPT', 'latin1'), 2);
    const app2Icc = makeJpegSegment(0xe2, Buffer.from('ICC_PROFILE_KEEP', 'latin1'), 1);
    const eoi = Buffer.from([0xff, 0xd9]);

    const jpegNoSos = Buffer.concat([
      soi,
      app0,
      tem,
      rst0,
      paddedRst7,
      nestedSoi,
      paddedApp1Exif,
      app2Icc,
      paddedApp13Iptc,
      paddedCom,
      eoi,
    ]);

    const cleaned = stripJpegMetadataSegments(jpegNoSos);
    const cleanedText = cleaned.toString('latin1');
    expect(cleanedText).not.toContain('SECRET_EXIF_PAYLOAD');
    expect(cleanedText).not.toContain('SECRET_IPTC');
    expect(cleanedText).not.toContain('SECRET_COMMENT_PROMPT');
    expect(cleanedText).toContain('JFIF');
    expect(cleanedText).toContain('ICC_PROFILE_KEEP');
    // Preserves SOI at head and 2-byte EOI at tail (previously dropped when offset + 4 > length)
    expect(cleaned.subarray(0, 2).equals(soi)).toBe(true);
    expect(cleaned.subarray(cleaned.length - 2).equals(eoi)).toBe(true);
    // Standalone markers preserved intact
    expect(cleaned.includes(tem)).toBe(true);
    expect(cleaned.includes(rst0)).toBe(true);
    expect(cleaned.includes(paddedRst7)).toBe(true);

    // Also verify normal JPEG with SOS scan data + padded APP1
    const sosAndScan = Buffer.from([
      0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x12, 0x34, 0xff, 0xd9,
    ]);
    const jpegWithSos = Buffer.concat([soi, app0, paddedApp1Exif, sosAndScan]);
    const cleanedSos = stripJpegMetadataSegments(jpegWithSos);
    expect(cleanedSos.toString('latin1')).not.toContain('SECRET_EXIF_PAYLOAD');
    expect(cleanedSos.subarray(cleanedSos.length - sosAndScan.length).equals(sosAndScan)).toBe(
      true,
    );
  });

  it('stripJpegMetadataSegments fails closed on corrupted/truncated segments (segLen < 2, nextOffset > length, non-0xFF boundary, truncated SOS) instead of leaking EXIF', () => {
    const soi = Buffer.from([0xff, 0xd8]);
    const exifSeg = makeJpegSegment(0xe1, Buffer.from('Exif\0\0MUST_NOT_LEAK', 'latin1'));
    const eoi = Buffer.from([0xff, 0xd9]);

    // 1. segLen < 2 (0x0001) before EXIF -> MUST throw
    const badSegLenZero = Buffer.concat([soi, Buffer.from([0xff, 0xe0, 0x00, 0x01]), exifSeg, eoi]);
    expect(() => stripJpegMetadataSegments(badSegLenZero)).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );

    // 2. nextOffset > buf.length (truncated APP0 claiming 0x0100 bytes) -> MUST throw
    const truncatedSeg = Buffer.concat([
      soi,
      Buffer.from([0xff, 0xe0, 0x01, 0x00, 0x4a, 0x46]),
      exifSeg,
      eoi,
    ]);
    expect(() => stripJpegMetadataSegments(truncatedSeg)).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );

    // 3. Non-0xFF marker boundary before EXIF -> MUST throw
    const badBoundary = Buffer.concat([soi, Buffer.from([0x12, 0x34]), exifSeg, eoi]);
    expect(() => stripJpegMetadataSegments(badBoundary)).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );

    // 4. Dangling trailing 0xFF with no marker byte -> MUST throw
    const danglingFf = Buffer.concat([soi, Buffer.from([0xff, 0xff])]);
    expect(() => stripJpegMetadataSegments(danglingFf)).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );

    // 5. Illegal 0xFF 0x00 outside entropy-coded scan -> MUST throw
    const stuffedOutsideScan = Buffer.concat([soi, Buffer.from([0xff, 0x00]), exifSeg, eoi]);
    expect(() => stripJpegMetadataSegments(stuffedOutsideScan)).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );

    // 6. Invalid SOI -> MUST throw
    expect(() => stripJpegMetadataSegments(Buffer.from('not-a-jpeg'))).toThrow(
      /VISUAL_PUBLISH_METADATA_WIPE_FAILED/,
    );
  });

  it('stripWebpMetadataChunks safely reads unpadded odd-length final chunk, emits 0x00 padding with updated RIFF length, and marks corrupt containers valid=false', () => {
    const vp8xPayload = Buffer.alloc(10, 0);
    vp8xPayload[0] = 0x08 | 0x04; // EXIF + XMP flags
    const exifChunk = makeWebpChunk('EXIF', Buffer.from('SECRET_WEBP_EXIF_DATA', 'utf8'));
    // Odd-length (9 bytes) final VP8 chunk with encoder-omitted trailing pad byte!
    const oddVp8Payload = Buffer.from([0x9d, 0x01, 0x2a, 0x40, 0x00, 0x40, 0x00, 0x00, 0xab]);
    expect(oddVp8Payload.length % 2).toBe(1);
    const unpaddedOddVp8 = makeWebpChunk('VP8 ', oddVp8Payload, true);

    const dirtyOddWebp = wrapRiffWebp([
      makeWebpChunk('VP8X', vp8xPayload),
      exifChunk,
      unpaddedOddVp8,
    ]);
    // Confirm input literally omits the final pad byte (offset + 8 + len === bytes.length)
    expect(dirtyOddWebp.length % 2).toBe(1);

    const res = stripWebpMetadataChunks(dirtyOddWebp);
    expect(res.valid).toBe(true);
    expect(res.wiped).toBe(true);
    expect(res.bytes.toString('utf8')).not.toContain('SECRET_WEBP_EXIF_DATA');
    // Emitted RIFF MUST have even padded length with 0x00 pad byte and matching RIFF size header
    expect(res.bytes.length % 2).toBe(0);
    expect(res.bytes[res.bytes.length - 1]).toBe(0x00);
    expect(res.bytes.readUInt32LE(4)).toBe(res.bytes.length - 8);
    // VP8X EXIF/XMP flags cleared
    expect(res.bytes[20]! & (0x08 | 0x04)).toBe(0);

    // Case 2: Odd-length EXIF at exact EOF with omitted pad byte is also stripped cleanly
    const cleanVp8 = makeWebpChunk(
      'VP8 ',
      Buffer.from([0x9d, 0x01, 0x2a, 0x40, 0x00, 0x40, 0x00, 0x00]),
    );
    const unpaddedOddExif = makeWebpChunk('EXIF', Buffer.from('ODD_EXIF!', 'utf8'), true); // 9 bytes, no pad
    const dirtyOddExifWebp = wrapRiffWebp([cleanVp8, unpaddedOddExif]);
    const res2 = stripWebpMetadataChunks(dirtyOddExifWebp);
    expect(res2.valid).toBe(true);
    expect(res2.wiped).toBe(true);
    expect(res2.bytes.toString('utf8')).not.toContain('ODD_EXIF!');
    expect(res2.bytes.readUInt32LE(4)).toBe(res2.bytes.length - 8);

    // Case 3: Clean WebP with no EXIF/XMP returns valid=true, wiped=false
    const cleanWebp = wrapRiffWebp([cleanVp8]);
    const cleanRes = stripWebpMetadataChunks(cleanWebp);
    expect(cleanRes.valid).toBe(true);
    expect(cleanRes.wiped).toBe(false);

    // Case 4: Truncated chunk in WebP returns valid=false, wiped=false
    const corruptChunkHeader = Buffer.alloc(8);
    corruptChunkHeader.write('VP8 ', 0, 4, 'ascii');
    corruptChunkHeader.writeUInt32LE(9999, 4); // exceeds file length
    const corruptWebp = wrapRiffWebp([corruptChunkHeader, exifChunk]);
    const corruptRes = stripWebpMetadataChunks(corruptWebp);
    expect(corruptRes.valid).toBe(false);
    expect(corruptRes.wiped).toBe(false);

    // Case 5: Trailing garbage bytes (< 8 bytes) returns valid=false
    const trailingGarbageWebp = Buffer.concat([cleanWebp, Buffer.from([0xde, 0xad, 0xbe])]);
    expect(stripWebpMetadataChunks(trailingGarbageWebp).valid).toBe(false);
  });

  it('runVisualPublishPipeline fails closed on corrupt JPEG and corrupt WebP under wipe_all_for_public_release (never writes unstripped file)', async () => {
    const proj = ensureProject({
      name: 'R27 Publish Test',
      type: 'novel',
      localFingerprint: projectDir,
      path: projectDir,
    });

    const outDir = path.join(projectDir, 'publish-out');
    const srcPng = encodeRawPixelsToPng(Buffer.alloc(4 * 4 * 3, 200), 4, 4, 2);

    // 1. Corrupt JPEG with truncated APP0 hiding EXIF -> pipeline MUST reject and write 0 files
    const corruptJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x02, 0x00, 0x4a, 0x46]),
      makeJpegSegment(0xe1, Buffer.from('Exif\0\0SECRET_CORRUPT_JPEG', 'latin1')),
      Buffer.from([0xff, 0xd9]),
    ]);
    const jpgRel = 'assets/images/corrupt.jpg';
    fs.writeFileSync(path.join(projectDir, jpgRel), corruptJpeg);
    const jpgAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(corruptJpeg).digest('hex'),
      relativePath: jpgRel,
      mimeType: 'image/jpeg',
      byteLength: corruptJpeg.byteLength,
      width: 4,
      height: 4,
    }).asset;

    await expect(
      runVisualPublishPipeline(
        {
          jobId: 'r27-corrupt-jpg',
          projectId: proj.projectId,
          sourceAssetIds: [jpgAsset.assetId],
          useHardlinkStaging: false,
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          writeNullCommentOnWipe: true,
          stripJpegExifAndXmp: true,
          outputFormat: 'jpeg',
          renameSegments: [{ kind: 'literal', value: 'corrupt-jpg' }],
          outputDir: outDir,
        },
        { projectPath: projectDir },
      ),
    ).rejects.toThrow(/VISUAL_PUBLISH_METADATA_WIPE_FAILED/);
    expect(fs.existsSync(path.join(outDir, 'corrupt-jpg.jpg'))).toBe(false);

    // 2. Corrupt WebP containing EXIF -> pipeline MUST reject and write 0 files
    const corruptChunkHdr = Buffer.alloc(8);
    corruptChunkHdr.write('VP8 ', 0, 4, 'ascii');
    corruptChunkHdr.writeUInt32LE(5000, 4);
    const corruptWebp = wrapRiffWebp([
      corruptChunkHdr,
      makeWebpChunk('EXIF', Buffer.from('SECRET_CORRUPT_WEBP_EXIF', 'utf8')),
    ]);
    const webpRel = 'assets/images/corrupt.webp';
    fs.writeFileSync(path.join(projectDir, webpRel), corruptWebp);
    const webpAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(corruptWebp).digest('hex'),
      relativePath: webpRel,
      mimeType: 'image/webp',
      byteLength: corruptWebp.byteLength,
      width: 4,
      height: 4,
    }).asset;

    await expect(
      runVisualPublishPipeline(
        {
          jobId: 'r27-corrupt-webp',
          projectId: proj.projectId,
          sourceAssetIds: [webpAsset.assetId],
          useHardlinkStaging: false,
          detachBeforeWrite: true,
          metadataPolicy: 'wipe_all_for_public_release',
          writeNullCommentOnWipe: true,
          stripJpegExifAndXmp: true,
          outputFormat: 'webp',
          renameSegments: [{ kind: 'literal', value: 'corrupt-webp' }],
          outputDir: outDir,
        },
        { projectPath: projectDir },
      ),
    ).rejects.toThrow(/VISUAL_PUBLISH_METADATA_WIPE_FAILED/);
    expect(fs.existsSync(path.join(outDir, 'corrupt-webp.webp'))).toBe(false);

    // 3. Valid WebP with unpadded odd trailing chunk & EXIF -> pipeline succeeds, strips EXIF, pads to even length
    const validOddWebp = wrapRiffWebp([
      makeWebpChunk('EXIF', Buffer.from('STRIP_ME_WEBP_EXIF', 'utf8')),
      makeWebpChunk(
        'VP8 ',
        Buffer.from([0x9d, 0x01, 0x2a, 0x40, 0x00, 0x40, 0x00, 0x00, 0x77]),
        true,
      ),
    ]);
    const pngRel = 'assets/images/src.png';
    fs.writeFileSync(path.join(projectDir, pngRel), srcPng);
    const pngAsset = upsertVisualAsset({
      projectId: proj.projectId,
      sha256: createHash('sha256').update(srcPng).digest('hex'),
      relativePath: pngRel,
      mimeType: 'image/png',
      byteLength: srcPng.byteLength,
      width: 4,
      height: 4,
    }).asset;

    const okWebpRes = await runVisualPublishPipeline(
      {
        jobId: 'r27-valid-odd-webp',
        projectId: proj.projectId,
        sourceAssetIds: [pngAsset.assetId],
        useHardlinkStaging: false,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release',
        writeNullCommentOnWipe: true,
        stripJpegExifAndXmp: true,
        outputFormat: 'webp',
        renameSegments: [{ kind: 'literal', value: 'clean-odd-webp' }],
        outputDir: outDir,
      },
      {
        projectPath: projectDir,
        transcodeImage: async () => ({ bytes: validOddWebp, width: 4, height: 4 }),
      },
    );
    expect(okWebpRes.artifacts).toHaveLength(1);
    const writtenWebp = fs.readFileSync(okWebpRes.artifacts[0]!.outputPath);
    expect(writtenWebp.toString('utf8')).not.toContain('STRIP_ME_WEBP_EXIF');
    expect(writtenWebp.length % 2).toBe(0);
    expect(writtenWebp.readUInt32LE(4)).toBe(writtenWebp.length - 8);
  });
});
