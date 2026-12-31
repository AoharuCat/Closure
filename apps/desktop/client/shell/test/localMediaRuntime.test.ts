import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalMediaRuntime } from '@closure/media-research/research/media/localMediaRuntime';
import { findMediaExecutable } from '@closure/media-research/research/media/mediaProcess';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
}));

let root: string;
let media: LocalMediaRuntime;
const limits = {
  maxBytes: 20 * 1024 * 1024,
  maxOutputBytes: 8 * 1024 * 1024,
  maxDurationMs: 10_000,
  maxFrames: 8,
  deadlineMs: 90_000,
};
const ffmpeg = findMediaExecutable('ffmpeg');
const ffprobe = findMediaExecutable('ffprobe');
beforeEach(() => {
  const base = realpathSync(os.tmpdir());
  root = mkdtempSync(path.join(base, 'closure-media-runtime-'));
  mkdirSync(path.join(root, 'materials'));
  allowPath(root);
  media = new LocalMediaRuntime({
    projectPath: root,
    projectId: '00042',
    parentId: 'synthetic-parent',
    assertCurrent: () => {},
    executables: {
      node: process.execPath,
      worker: path.resolve(
        '../../../../packages/media-research/src/research/media/mediaWorker.mjs',
      ),
      ffmpeg,
      ffprobe,
    },
  });
});
afterEach(async () => {
  await media.close();
  revokePath(root);
  rmBestEffort(root);
});
function ff(args: string[]) {
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args], {
    windowsHide: true,
    timeout: 30_000,
  });
}

describe('authorized local media producer, real FFmpeg/ffprobe and public dsh', () => {
  it('imports a silent video with embedded subtitles without an audio gate or ASR', async () => {
    const subtitle = path.join(root, 'materials', 'captions.srt');
    writeFileSync(subtitle, '1\n00:00:00,300 --> 00:00:01,100\n静音片段仍有字幕。\n');
    ff([
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x100:r=10:d=2',
      '-i',
      subtitle,
      '-map',
      '0:v',
      '-map',
      '1:0',
      '-c:v',
      'ffv1',
      '-c:s',
      'srt',
      '-t',
      '2',
      path.join(root, 'materials', 'silent.mkv'),
    ]);
    const result = await media.importLocalVideo('silent.mkv', limits);
    expect(result.source.streams.some((stream) => stream.type === 'audio')).toBe(false);
    expect(result.source.streams.some((stream) => stream.type === 'subtitle')).toBe(true);
    expect(result.transcripts).toHaveLength(1);
    const raw = JSON.parse(
      readFileSync(path.join(root, 'materials', result.transcripts[0].rawArtifact), 'utf8'),
    );
    expect(raw.sourceKind).toBe('embedded');
    expect(raw.cues[0].startMs).toBe(300);
    expect(result.material.kind).toBe('media');
    expect(result.material.chunkSpans).toEqual([]);
    expect(result.material.quality.mediaEvidence?.revisionId).toBe(result.source.revisionId);
    expect(media.readMaterialView(result.material).transcripts).toEqual(result.transcripts);
  });

  it('VFR original frame evidence records decoded PTS rather than requested seek time', async () => {
    ff([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x100:r=10:d=2',
      '-vf',
      'select=eq(n\\,0)+eq(n\\,3)+eq(n\\,9)+eq(n\\,15)',
      '-fps_mode',
      'vfr',
      '-c:v',
      'ffv1',
      path.join(root, 'materials', 'vfr.mkv'),
    ]);
    const imported = await media.importLocalVideo('vfr.mkv', limits);
    const observed = await media.observe(
      imported.source,
      { mode: 'frames', range: { startMs: 0, endMs: imported.source.durationMs }, timesMs: [340] },
      limits,
    );
    expect(observed.frames[0].requestedMs).toBe(340);
    expect(observed.frames[0].actualMs).toBeCloseTo(900, 2);
    expect(observed.frames[0].decodedPtsSeconds).toBeCloseTo(0.9, 3);
    expect(observed.frames[0].timestampBasis).toBe('decoded-pts');
    expect(observed.modalities).not.toContain('audio');
    expect(existsSync(path.join(root, observed.frames[0].imagePath))).toBe(true);
  });

  it('top and bottom subtitle regions are cropped from actual frames without OCR', async () => {
    ff([
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=160x100:r=5:d=1',
      '-vf',
      'drawbox=x=0:y=0:w=160:h=20:color=red:t=fill,drawbox=x=0:y=80:w=160:h=20:color=blue:t=fill',
      '-c:v',
      'ffv1',
      path.join(root, 'materials', 'bands.mkv'),
    ]);
    const imported = await media.importLocalVideo('bands.mkv', limits);
    const images = [];
    for (const y of [0, 80]) {
      const result = await media.observe(
        imported.source,
        {
          mode: 'frames',
          range: { startMs: 0, endMs: 1000 },
          timesMs: [0],
          crop: { x: 0, y, width: 160, height: 20 },
        },
        limits,
      );
      expect(result.frames[0]).toMatchObject({ width: 160, height: 20, crop: { y }, actualMs: 0 });
      images.push(result.frames[0]);
    }
    expect(images[0].imageHash).not.toBe(images[1].imageHash);
    const odd = await media.observe(
      imported.source,
      {
        mode: 'frames',
        range: { startMs: 0, endMs: 1000 },
        timesMs: [0],
        crop: { x: 1, y: 1, width: 159, height: 19 },
      },
      limits,
    );
    expect(odd.frames[0]).toMatchObject({
      width: 159,
      height: 19,
      crop: { x: 1, y: 1, width: 159, height: 19 },
    });
  });

  it('keeps frozen evidence readable when a replacement original exceeds the input budget', async () => {
    ff([
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=160x100:r=5:d=1',
      '-c:v',
      'ffv1',
      path.join(root, 'materials', 'change.mkv'),
    ]);
    const imported = await media.importLocalVideo('change.mkv', limits);
    const replaced = openSync(path.join(root, 'materials', 'change.mkv'), 'w');
    try {
      ftruncateSync(replaced, limits.maxBytes + 1);
    } finally {
      closeSync(replaced);
    }
    const result = await media.observe(
      imported.source,
      { mode: 'frames', range: { startMs: 0, endMs: 1000 }, timesMs: [0] },
      limits,
    );
    expect(result.sourceStatus).toBe('stale');
    expect(result.frames[0].sourceRevisionId).toBe(imported.source.revisionId);
    expect(result.limitations.join(' ')).toContain('历史原件');
    await expect(
      media.observe(
        { ...imported.source, projectId: '00043' },
        { mode: 'frames', range: { startMs: 0, endMs: 1000 } },
        limits,
      ),
    ).rejects.toThrow('media-source-scope-or-range');
  });

  it('enforces the independent image output budget without shrinking the video input budget', async () => {
    ff([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x100:r=5:d=1',
      '-c:v',
      'ffv1',
      path.join(root, 'materials', 'output.mkv'),
    ]);
    const imported = await media.importLocalVideo('output.mkv', limits);
    await expect(
      media.observe(
        imported.source,
        { mode: 'frames', range: { startMs: 0, endMs: 1000 }, timesMs: [0] },
        { ...limits, maxOutputBytes: 1 },
      ),
    ).rejects.toThrow('media-frame-output-byte-limit');
  });

  it('uses the pinned public dsh core in an isolated OS process for approximate overview', async () => {
    ff([
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x100:r=10:d=2',
      '-c:v',
      'ffv1',
      path.join(root, 'materials', 'overview.mkv'),
    ]);
    const imported = await media.importLocalVideo('overview.mkv', limits);
    const result = await media.observe(
      imported.source,
      { mode: 'overview', range: { startMs: 0, endMs: 2000 } },
      limits,
    );
    expect(result.overview?.timestampBasis).toBe('approximate');
    expect(result.overview?.provenance).toMatchObject({ packageVersion: '0.10.2' });
    expect(existsSync(path.join(root, result.overview!.imagePath))).toBe(true);
    expect(result.frames).toEqual([]);
  }, 120_000);

  it('refuses cross-project paths and budgets before treating a video as a text material', async () => {
    await expect(media.importLocalVideo('../other.mp4', limits)).rejects.toThrow(
      'unsupported-local-video-format',
    );
    writeFileSync(path.join(root, 'materials', 'too-big.mp4'), Buffer.alloc(16));
    await expect(media.importLocalVideo('too-big.mp4', { ...limits, maxBytes: 8 })).rejects.toThrow(
      'media-source-byte-limit',
    );
  });
});
