import { randomUUID } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readFileSync,
  renameSync,
  existsSync,
  unlinkSync,
  rmdirSync,
} from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Material } from '@closure/shared-contracts';
import { parseSubtitle } from '@closure/shared-contracts/server';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  LOCAL_VIDEO_FORMATS,
  mediaLimitsSchema,
  mediaRangeSchema,
  mediaSourceRevisionSchema,
  materialTranscriptEvidenceSchema,
  type MaterialTranscriptEvidence,
  type MediaFrameEvidence,
  type MediaLimits,
  type MediaObservation,
  type MediaSourceRevision,
} from '@closure/shared-contracts/contracts/media-evidence';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import {
  MATERIAL_MAX_FILE_BYTES,
  materialIdFor,
  normalizeMaterialRelPath,
} from '@closure/shell-core/core/materialPaths';
import {
  createTranscriptRevision,
  mediaDigest,
  persistTranscriptArtifact,
  saveRawTranscript,
} from '@closure/shell-core/research/media/transcriptEvidence';
import { runMediaWorker, type MediaExecutables } from './mediaProcess';
import { defaultMediaExecutables } from './mediaDependencies';
const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        index: z.number().int().nonnegative(),
        codec_type: z.string(),
        codec_name: z.string().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
        time_base: z.string().optional(),
        duration: z.string().optional(),
        start_time: z.string().optional(),
        tags: z.object({ language: z.string().optional() }).optional(),
      }),
    )
    .max(64),
  format: z.object({ duration: z.string(), start_time: z.string().optional() }),
});
const frameResultSchema = z.object({
  frames: z.array(
    z.object({
      imagePath: z.string(),
      requestedMs: z.number(),
      actualMs: z.number(),
      decodedPtsSeconds: z.number(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    }),
  ),
});
const cropSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export interface LocalMediaImport {
  material: Material;
  source: MediaSourceRevision;
  transcripts: MaterialTranscriptEvidence[];
  notes: string[];
}
const materialOperations = new Map<
  string,
  Set<{ cancel: AbortController; done: Promise<unknown> }>
>();
export async function cancelMaterialMediaOperations(
  projectId: string,
  materialId: string,
): Promise<void> {
  const current = [...(materialOperations.get(projectId + ':' + materialId) ?? [])];
  for (const entry of current) entry.cancel.abort();
  const settled = await Promise.allSettled(current.map((entry) => entry.done));
  for (const result of settled)
    if (result.status === 'rejected' && String(result.reason).includes('tree-stop-failed'))
      throw result.reason;
}
/** Bound by the main process to a registered project and its original dialogue/research parent. */
export class LocalMediaRuntime {
  private readonly controller = new AbortController();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly materialsRoot: string;
  constructor(
    private readonly binding: {
      projectPath: string;
      projectId: string;
      parentId: string;
      executables?: MediaExecutables;
      assertCurrent: () => void;
      onRegistered?: (material: Material) => Promise<void>;
    },
  ) {
    assertSafePath(binding.projectPath);
    if (!binding.parentId || !binding.projectId) throw new Error('media-parent-binding-required');
    this.materialsRoot = path.join(binding.projectPath, 'materials');
    assertWithinProject(binding.projectPath, this.materialsRoot);
  }
  private operation<T>(
    limits: MediaLimits,
    signal: AbortSignal | undefined,
    run: (context: { signal: AbortSignal; remaining: () => number }) => Promise<T>,
    materialId: string,
  ): Promise<T> {
    const valid = mediaLimitsSchema.parse(limits);
    const cancel = new AbortController();
    const abort = AbortSignal.any([
      this.controller.signal,
      cancel.signal,
      AbortSignal.timeout(valid.deadlineMs),
      ...(signal ? [signal] : []),
    ]);
    const until = Date.now() + valid.deadlineMs;
    const remaining = () => {
      this.binding.assertCurrent();
      abort.throwIfAborted();
      const ms = until - Date.now();
      if (ms <= 0) throw new Error('media-worker-deadline-exceeded');
      return ms;
    };
    remaining();
    const promise = run({ signal: abort, remaining });
    this.inflight.add(promise);
    const key = this.binding.projectId + ':' + materialId;
    const entries = materialOperations.get(key) ?? new Set();
    const entry = { cancel, done: promise };
    entries.add(entry);
    materialOperations.set(key, entries);
    void promise
      .finally(() => {
        this.inflight.delete(promise);
        entries.delete(entry);
        if (entries.size === 0) materialOperations.delete(key);
      })
      .catch(() => {});
    return promise;
  }
  private directory(materialId: string, revisionId: string): string {
    if (!/^mat-[0-9a-f]{12}$/.test(materialId) || !/^sha256:[0-9a-f]{64}$/.test(revisionId))
      throw new Error('invalid-media-identity');
    const dir = path.join(this.materialsRoot, '.derived/.media', materialId, revisionId.slice(7));
    assertWithinProject(this.materialsRoot, dir);
    return dir;
  }
  private async worker<T>(
    directory: string,
    request: Record<string, unknown>,
    context: { signal: AbortSignal; remaining: () => number },
  ): Promise<T> {
    return runMediaWorker<T>({
      projectPath: this.binding.projectPath,
      directory,
      executables: this.binding.executables ?? defaultMediaExecutables(),
      request,
      signal: context.signal,
      deadlineMs: context.remaining(),
    });
  }
  /** Input has ALREADY been authorized/imported into this project's materials directory. */
  importLocalVideo(
    relativePath: string,
    limits: MediaLimits,
    options: {
      subtitleRelativePath?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<LocalMediaImport> {
    return this.operation(
      limits,
      options.signal,
      async (context) => {
        const rel = normalizeMaterialRelPath(relativePath);
        const format = path
          .extname(rel ?? '')
          .slice(1)
          .toLowerCase();
        if (!rel || !(LOCAL_VIDEO_FORMATS as readonly string[]).includes(format))
          throw new Error('unsupported-local-video-format');
        const original = path.resolve(this.materialsRoot, rel);
        assertWithinProject(this.materialsRoot, original);
        const size = (await stat(original)).size;
        if (size > limits.maxBytes || size === 0) throw new Error('media-source-byte-limit');
        const materialId = materialIdFor('project', 'materials/' + rel, this.binding.projectId);
        const staging = path.join(
          this.materialsRoot,
          '.derived/.media',
          materialId,
          'intake-' + randomUUID(),
        );
        assertWithinProject(this.materialsRoot, staging);
        mkdirSync(staging, { recursive: true });
        const stagedSource = path.join(staging, 'original.' + format);
        let readBytes = 0;
        let sourceHash: string;
        let directory: string;
        let snapshot: string;
        try {
          await pipeline(
            createReadStream(original),
            new Transform({
              transform(chunk: Buffer, _encoding, callback) {
                readBytes += chunk.length;
                callback(
                  readBytes > limits.maxBytes ? new Error('media-source-byte-limit') : null,
                  chunk,
                );
              },
            }),
            createWriteStream(stagedSource, { flags: 'wx' }),
            { signal: context.signal },
          );
          context.remaining();
          sourceHash = await hashFile(stagedSource, limits.maxBytes, context.signal);
          directory = this.directory(materialId, sourceHash);
          snapshot = path.join(directory, 'original.' + format);
          await withProjectLock(this.binding.projectPath, () => {
            context.remaining();
            assertWithinProject(this.materialsRoot, snapshot);
            mkdirSync(directory, { recursive: true });
            if (!existsSync(snapshot)) renameSync(stagedSource, snapshot);
          });
          if ((await hashFile(snapshot, limits.maxBytes, context.signal)) !== sourceHash)
            throw new Error('media-snapshot-hash-conflict');
        } finally {
          assertWithinProject(this.materialsRoot, stagedSource);
          if (existsSync(stagedSource)) unlinkSync(stagedSource);
          rmdirSync(staging); // Only this invocation's now-empty intake; no recursive/history sweep.
        }
        const raw = probeSchema.parse(
          await this.worker(
            directory + '/probe-' + randomUUID(),
            { op: 'probe', source: snapshot },
            context,
          ),
        );
        const durationMs = Math.ceil(Number(raw.format.duration) * 1000);
        const video = raw.streams.find((stream) => stream.codec_type === 'video');
        const clockOriginSeconds = Number(raw.format.start_time ?? video?.start_time ?? NaN);
        if (
          !Number.isFinite(durationMs) ||
          durationMs <= 0 ||
          durationMs > limits.maxDurationMs ||
          !Number.isFinite(clockOriginSeconds)
        )
          throw new Error('media-duration-limit');
        if (!video || !video.width || !video.height) throw new Error('media-video-track-missing');
        if (video.width * video.height > 16_777_216) throw new Error('media-frame-pixel-limit');
        const sourceBasis = {
          materialId,
          projectId: this.binding.projectId,
          sourceByteHash: sourceHash,
          sourcePath: 'materials/' + rel,
          sizeBytes: readBytes,
          durationMs,
          clockOriginSeconds,
          streams: raw.streams.map((stream) => ({
            index: stream.index,
            type: ['video', 'audio', 'subtitle'].includes(stream.codec_type)
              ? stream.codec_type
              : 'other',
            codec: stream.codec_name ?? 'unknown',
            language: stream.tags?.language ?? null,
            ...(stream.width ? { width: stream.width } : {}),
            ...(stream.height ? { height: stream.height } : {}),
            ...(stream.time_base ? { timeBase: stream.time_base } : {}),
          })),
          recipe: 'closure-local-media-v1',
        };
        const source = mediaSourceRevisionSchema.parse({
          ...sourceBasis,
          revisionId: mediaDigest(JSON.stringify(sourceBasis)),
        });
        const transcripts: MaterialTranscriptEvidence[] = [];
        const notes: string[] = [];
        const persist = (write: { relativePath: string; content: string }) => {
          context.remaining();
          persistTranscriptArtifact(this.materialsRoot, write, this.binding.assertCurrent);
        };
        if (options.subtitleRelativePath) {
          const skipped = source.streams.filter((stream) => stream.type === 'subtitle');
          if (skipped.length)
            notes.push(
              '使用显式字幕，未分析嵌入字幕轨：' +
                skipped
                  .map((stream) => `${stream.index} (${stream.language ?? '语言未知'})`)
                  .join('、'),
            );
          const subRel = normalizeMaterialRelPath(options.subtitleRelativePath);
          const ext = path
            .extname(subRel ?? '')
            .slice(1)
            .toLowerCase();
          if (!subRel || !['srt', 'ass', 'vtt'].includes(ext))
            throw new Error('unsupported-explicit-subtitle-format');
          const file = path.resolve(this.materialsRoot, subRel);
          assertWithinProject(this.materialsRoot, file);
          if ((await stat(file)).size > MATERIAL_MAX_FILE_BYTES)
            throw new Error('subtitle-byte-limit');
          const bytes = await readFile(file);
          if (bytes.length > MATERIAL_MAX_FILE_BYTES) throw new Error('subtitle-byte-limit');
          const parsed = parseSubtitle(decodeFileToUtf8(bytes), ext as 'srt' | 'ass' | 'vtt');
          const transcript = createTranscriptRevision({
            sourceByteHash: mediaDigest(bytes),
            format: ext as 'srt' | 'ass' | 'vtt',
            sourcePath: 'materials/' + subRel,
            cues: parsed.cues,
            notes: parsed.notes,
          });
          transcripts.push(await saveRawTranscript(materialId, transcript, persist));
          notes.push(...parsed.notes);
        } else {
          // Subtitle probing is independent of hasAudio. No ASR fallback or downloader.
          for (const stream of source.streams.filter((stream) => stream.type === 'subtitle')) {
            context.remaining();
            try {
              const extracted = z.object({ subtitlePath: z.string() }).parse(
                await this.worker(
                  directory + '/subtitle-' + stream.index + '-' + randomUUID(),
                  {
                    op: 'subtitle',
                    source: snapshot,
                    streamIndex: stream.index,
                    maxSubtitleBytes: MATERIAL_MAX_FILE_BYTES,
                  },
                  context,
                ),
              );
              assertWithinProject(directory, extracted.subtitlePath);
              const bytes = await readFile(extracted.subtitlePath);
              const parsed = parseSubtitle(decodeFileToUtf8(bytes), 'srt');
              const subtitleHash = mediaDigest(bytes);
              const subtitleSource = path.join(
                this.directory(materialId, subtitleHash),
                'embedded-' + stream.index + '.srt',
              );
              context.remaining();
              assertWithinProject(this.materialsRoot, subtitleSource);
              mkdirSync(path.dirname(subtitleSource), { recursive: true });
              if (!existsSync(subtitleSource)) atomicWriteFileSync(subtitleSource, bytes);
              if (mediaDigest(await readFile(subtitleSource)) !== subtitleHash)
                throw new Error('media-subtitle-snapshot-conflict');
              const transcript = createTranscriptRevision({
                sourceByteHash: mediaDigest(bytes),
                format: 'srt',
                sourceKind: 'embedded',
                sourcePath: path
                  .relative(this.binding.projectPath, subtitleSource)
                  .replaceAll('\\', '/'),
                trackId: String(stream.index),
                language: stream.language ?? undefined,
                calibrated: true,
                cues: parsed.cues,
                notes: parsed.notes,
              });
              transcripts.push(await saveRawTranscript(materialId, transcript, persist));
              notes.push(...parsed.notes);
            } catch (error) {
              context.remaining();
              notes.push('字幕轨 ' + stream.index + ' 未提取：' + String(error));
            }
          }
        }
        const manifest = { source, transcripts, notes };
        const viewRevisionId = mediaDigest(JSON.stringify(manifest));
        const viewPath = path.join(directory, 'view-' + viewRevisionId.slice(7) + '.json');
        const sourceManifest = path.join(
          directory,
          'source-' + source.revisionId.slice(7) + '.json',
        );
        const manifestArtifact = path
          .relative(this.materialsRoot, sourceManifest)
          .replaceAll('\\', '/');
        const material: Material = {
          materialId,
          scope: 'project',
          projectId: this.binding.projectId,
          kind: 'media',
          name: path.basename(rel, '.' + format),
          format: format as Material['format'],
          provenance: {
            medium: 'video',
            tier: 'unspecified',
            sourcePath: source.sourcePath,
            via: 'managed-ffprobe',
            extractor: 'closure-local-media-v1',
            ingestedAt: new Date().toISOString(),
            author: null,
            lang: null,
            originDate: null,
            description: null,
            url: null,
          },
          quality: {
            ok: notes.length === 0,
            scanned: false,
            nonUtf8: false,
            parseNotes: notes,
            charCount: 0,
            chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
            mediaEvidence: {
              revisionId: source.revisionId,
              sourceByteHash: sourceHash,
              manifestArtifact,
              viewRevisionId,
              viewArtifact: path.relative(this.materialsRoot, viewPath).replaceAll('\\', '/'),
            },
          },
          contentHash: mediaDigest(JSON.stringify(source)),
          sourceByteHash: sourceHash,
          chapters: [],
          chunkSpans: [],
          status: 'ready',
        };
        if ((await hashFile(original, limits.maxBytes, context.signal)) !== sourceHash)
          throw new Error('media-original-changed-during-intake');
        await withProjectLock(this.binding.projectPath, async () => {
          context.remaining();
          assertWithinProject(this.materialsRoot, sourceManifest);
          // The source revision is immutable; transcript selection is a separate view, not its identity.
          atomicWriteFileSync(viewPath, JSON.stringify(manifest), 'utf8');
          if (!existsSync(sourceManifest))
            atomicWriteFileSync(sourceManifest, JSON.stringify(source), 'utf8');
          if (this.binding.onRegistered) await this.binding.onRegistered(material);
        });
        return { material, source, transcripts, notes };
      },
      materialIdFor(
        'project',
        'materials/' + (normalizeMaterialRelPath(relativePath) ?? ''),
        this.binding.projectId,
      ),
    );
  }
  /** Cold consumers use the exact view selected by the existing material row, never newest-file guessing. */
  readMaterialView(material: Material): {
    source: MediaSourceRevision;
    transcripts: MaterialTranscriptEvidence[];
    notes: string[];
  } {
    this.binding.assertCurrent();
    if (
      material.scope !== 'project' ||
      material.projectId !== this.binding.projectId ||
      !material.quality.mediaEvidence
    )
      throw new Error('media-material-scope');
    const reference = material.quality.mediaEvidence;
    const expectedDir = this.directory(material.materialId, reference.sourceByteHash);
    const viewFile = path.resolve(this.materialsRoot, reference.viewArtifact);
    assertWithinProject(expectedDir, viewFile);
    const bytes = readFileSync(viewFile);
    if (bytes.length > 4 * 1024 * 1024 || mediaDigest(bytes) !== reference.viewRevisionId)
      throw new Error('media-view-hash-mismatch');
    const view = z
      .object({
        source: mediaSourceRevisionSchema,
        transcripts: z.array(materialTranscriptEvidenceSchema),
        notes: z.array(z.string()),
      })
      .parse(JSON.parse(bytes.toString('utf8')));
    if (
      view.source.materialId !== material.materialId ||
      view.source.projectId !== material.projectId ||
      view.source.sourceByteHash !== reference.sourceByteHash ||
      view.source.revisionId !== reference.revisionId
    )
      throw new Error('media-view-source-mismatch');
    return view;
  }
  observe(
    source: MediaSourceRevision,
    input: {
      range: { startMs: number; endMs: number };
      mode: 'frames' | 'overview';
      timesMs?: number[];
      crop?: z.infer<typeof cropSchema>;
    },
    limits: MediaLimits,
    signal?: AbortSignal,
  ): Promise<MediaObservation> {
    return this.operation(
      limits,
      signal,
      async (context) => {
        const range = mediaRangeSchema.parse(input.range);
        if (input.mode !== 'frames' && input.mode !== 'overview')
          throw new Error('unsupported-media-observation-mode');
        const qualified = mediaSourceRevisionSchema.parse(source);
        if (
          qualified.projectId !== this.binding.projectId ||
          range.endMs > qualified.durationMs ||
          range.endMs - range.startMs > limits.maxDurationMs
        )
          throw new Error('media-source-scope-or-range');
        const directory = this.directory(qualified.materialId, qualified.sourceByteHash);
        const manifestPath = path.join(
          directory,
          'source-' + qualified.revisionId.slice(7) + '.json',
        );
        assertWithinProject(this.materialsRoot, manifestPath);
        if (
          JSON.stringify(
            mediaSourceRevisionSchema.parse(JSON.parse(readFileSync(manifestPath, 'utf8'))),
          ) !== JSON.stringify(qualified)
        )
          throw new Error('media-source-revision-mismatch');
        const format = path.extname(qualified.sourcePath).toLowerCase();
        const snapshot = path.join(directory, 'original' + format);
        assertWithinProject(directory, snapshot);
        if (
          (await hashFile(snapshot, limits.maxBytes, context.signal)) !== qualified.sourceByteHash
        )
          throw new Error('media-snapshot-hash-conflict');
        const outputDir = path.join(directory, 'observation-' + randomUUID());
        const sourceStatus = await this.sourceStatus(qualified, limits, context.signal);
        const base: MediaObservation = {
          source: qualified,
          sourceStatus,
          frames: [],
          requested: range,
          modalities: ['frames'],
          transcripts: [],
          limitations: ['帧采样不证明完整动作或未取样区间；未分析音频。'],
        };
        if (sourceStatus !== 'current')
          base.limitations.push('正在回看冻结的历史原件；当前来源已变更或缺失，不代表当前文件。');
        if (input.mode === 'overview') {
          if (input.crop) throw new Error('overview-crop-requires-original-frame');
          const result = z.object({ imagePath: z.string(), provenance: z.unknown() }).parse(
            await this.worker(
              outputDir,
              {
                op: 'overview',
                source: snapshot,
                range,
                maxFrames: limits.maxFrames,
                maxOutputBytes: limits.maxOutputBytes,
              },
              context,
            ),
          );
          assertWithinProject(outputDir, result.imagePath);
          base.overview = {
            imagePath: path
              .relative(this.binding.projectPath, result.imagePath)
              .replaceAll('\\', '/'),
            imageHash: mediaDigest(await readFile(result.imagePath)),
            timestampBasis: 'approximate',
            provenance: result.provenance,
          };
        } else {
          const times =
            input.timesMs ??
            Array.from(
              { length: Math.min(limits.maxFrames, range.endMs - range.startMs) },
              (_, index) =>
                range.startMs +
                Math.floor(
                  (index * (range.endMs - range.startMs)) /
                    Math.min(limits.maxFrames, range.endMs - range.startMs),
                ),
            );
          base.limitations.push(
            input.timesMs
              ? '按指定时间点解码；帧间间隙未被完整观察。'
              : '按本次帧数预算均匀请求采样；解码后记录真实时间，不推断帧间动作。',
          );
          if (
            times.length === 0 ||
            times.length > limits.maxFrames ||
            times.some(
              (time) => !Number.isInteger(time) || time < range.startMs || time >= range.endMs,
            )
          )
            throw new Error('media-frame-request-limit');
          const crop = input.crop ? cropSchema.parse(input.crop) : undefined;
          const result = frameResultSchema.parse(
            await this.worker(
              outputDir,
              {
                op: 'frames',
                source: snapshot,
                clockOriginSeconds: qualified.clockOriginSeconds,
                timesMs: times,
                maxOutputBytes: limits.maxOutputBytes,
                ...(crop ? { crop } : {}),
              },
              context,
            ),
          );
          for (const frame of result.frames) {
            assertWithinProject(outputDir, frame.imagePath);
            if (frame.actualMs < range.startMs - 0.01 || frame.actualMs >= range.endMs)
              throw new Error('decoded-frame-outside-request');
            const evidence: MediaFrameEvidence = {
              frameId: randomUUID(),
              sourceRevisionId: qualified.revisionId,
              requestedMs: frame.requestedMs,
              actualMs: frame.actualMs,
              decodedPtsSeconds: frame.decodedPtsSeconds,
              timestampBasis: 'decoded-pts',
              imageHash: mediaDigest(await readFile(frame.imagePath)),
              imagePath: path
                .relative(this.binding.projectPath, frame.imagePath)
                .replaceAll('\\', '/'),
              mimeType: 'image/png',
              width: frame.width,
              height: frame.height,
              ...(crop ? { crop } : {}),
            };
            base.frames.push(evidence);
          }
        }
        context.remaining();
        base.sourceStatus = await this.sourceStatus(qualified, limits, context.signal);
        if (base.sourceStatus !== sourceStatus)
          base.limitations.push('取证期间当前原件发生变化，后续应用须复核。');
        atomicWriteFileSync(path.join(outputDir, 'observation.json'), JSON.stringify(base), 'utf8');
        return base;
      },
      source.materialId,
    );
  }

  private async sourceStatus(
    source: MediaSourceRevision,
    limits: MediaLimits,
    signal: AbortSignal,
  ): Promise<'current' | 'stale' | 'missing'> {
    const original = path.resolve(this.binding.projectPath, source.sourcePath);
    assertWithinProject(this.materialsRoot, original);
    try {
      const live = await stat(original);
      if (!live.isFile() || live.size !== source.sizeBytes || live.size > limits.maxBytes)
        return 'stale';
      return (await hashFile(original, source.sizeBytes, signal)) === source.sourceByteHash
        ? 'current'
        : 'stale';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
      if (error instanceof Error && error.message === 'media-source-byte-limit') return 'stale';
      throw error;
    }
  }

  async close(): Promise<void> {
    this.controller.abort();
    const results = await Promise.allSettled([...this.inflight]);
    for (const result of results)
      if (result.status === 'rejected' && String(result.reason).includes('tree-stop-failed'))
        throw result.reason;
  }
}

async function hashFile(file: string, maxBytes: number, signal: AbortSignal): Promise<string> {
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(file, { signal })) {
    bytes += (chunk as Buffer).length;
    if (bytes > maxBytes) throw new Error('media-source-byte-limit');
    hash.update(chunk as Buffer);
  }
  return 'sha256:' + hash.digest('hex');
}
import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
registerDbRuntimePorts({
  localMediaRuntime: {
    LocalMediaRuntimeCtor: LocalMediaRuntime as never,
    createLocalMediaRuntime: ((...args: unknown[]) =>
      new LocalMediaRuntime(...(args as ConstructorParameters<typeof LocalMediaRuntime>))) as never,
  },
});
