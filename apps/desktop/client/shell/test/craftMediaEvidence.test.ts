import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Material } from '@closure/shared-contracts';
import type { MediaObservation } from '@closure/shared-contracts/contracts/media-evidence';
import type { WebSnapshotRevision } from '@closure/shared-contracts/contracts/browser-research';
import {
  assertCraftMediaEvidenceCurrent,
  captureCraftMediaSourceGuard,
  mediaTeachingIdFor,
  videoCraftEvidence,
  webCraftEvidence,
  type MediaEvidence,
} from '../main/ipc/toolHandlers/craftMediaEvidence';
import { rmBestEffort } from './rmBestEffort';
import { createTranscriptRevision } from '@closure/shell-core/research/media/transcriptEvidence';

const TEST_HOME = vi.hoisted(() => process.cwd() + '/test-tmp-craft-media-adapter');
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({ app: { getPath: () => TEST_HOME, isPackaged: false } }));

const hash = (value: string) => 'sha256:' + createHash('sha256').update(value).digest('hex');
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmBestEffort(root);
});
function fixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-craft-media-'));
  roots.push(root);
  const save = (relative: string, content: string) => {
    const file = path.join(root, relative);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
    return hash(content);
  };
  const basis = {
    materialId: 'mat-0123456789ab',
    projectId: 'p0001',
    sourceByteHash: hash('synthetic-video'),
    sourcePath: 'materials/sample.mp4',
    sizeBytes: 15,
    durationMs: 5000,
    clockOriginSeconds: 0,
    streams: [],
    recipe: 'closure-local-media-v1' as const,
  };
  const source = { ...basis, revisionId: hash(JSON.stringify(basis)) };
  save(basis.sourcePath, 'synthetic-video');
  const manifestArtifact = '.derived/.media/source.json';
  save('materials/' + manifestArtifact, JSON.stringify(source));
  const viewArtifact = '.derived/.media/view.json';
  const viewRevisionId = save(
    'materials/' + viewArtifact,
    JSON.stringify({ source, transcripts: [], notes: [] }),
  );
  const imagePath = 'materials/.derived/.media/frame.png';
  const imageHash = save(imagePath, 'synthetic-frame-bytes');
  const observation: MediaObservation = {
    source,
    sourceStatus: 'current',
    frames: [
      {
        frameId: 'f1',
        sourceRevisionId: source.revisionId,
        requestedMs: 1250,
        actualMs: 1234,
        decodedPtsSeconds: 1.234,
        timestampBasis: 'decoded-pts',
        imageHash,
        imagePath,
        mimeType: 'image/png',
        width: 640,
        height: 360,
      },
    ],
    requested: { startMs: 1000, endMs: 2000 },
    modalities: ['frames'],
    limitations: ['Sampled frames only'],
    transcripts: [],
  };
  const analysis: MediaEvidence['analysis'] = {
    artifactPath: 'research/analysis.json',
    artifactHash: save('research/analysis.json', '{"claim":"c1"}'),
    revisionId: 'analysis-1',
    recipe: { id: 'analysis', version: '1' },
    claimId: 'c1',
    kind: 'craft_candidate',
    actualModalities: ['frames'],
    limitations: ['Audio not consumed'],
  };
  const material: Material = {
    materialId: source.materialId,
    projectId: source.projectId,
    scope: 'project',
    kind: 'media',
    name: 'synthetic',
    format: 'mp4',
    provenance: {
      medium: 'video',
      tier: 'unspecified',
      sourcePath: source.sourcePath,
      via: 'managed-ffprobe',
      extractor: source.recipe,
      ingestedAt: '2026-11-13T00:00:00Z',
      author: null,
      lang: null,
      originDate: null,
      description: null,
      url: null,
    },
    quality: {
      ok: true,
      scanned: false,
      nonUtf8: false,
      parseNotes: [],
      charCount: 0,
      chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
      mediaEvidence: {
        revisionId: source.revisionId,
        sourceByteHash: source.sourceByteHash,
        manifestArtifact,
        viewRevisionId,
        viewArtifact,
      },
    },
    contentHash: hash(JSON.stringify(source)),
    sourceByteHash: source.sourceByteHash,
    chapters: [],
    chunkSpans: [],
    status: 'ready',
  };
  return { root, save, observation, analysis, material, viewRevisionId, imagePath };
}

describe('craft media source adapter', () => {
  it('consumes real PTS and separates original/source/view/analysis identities', () => {
    const f = fixture();
    const evidence = videoCraftEvidence(
      'registered-source',
      f.observation,
      f.viewRevisionId,
      f.analysis,
      ['f1'],
    );
    expect(evidence.anchors[0]).toMatchObject({ actualMs: 1234, decodedPtsSeconds: 1.234 });
    expect(evidence.source.originalHash).not.toBe(evidence.source.derivedHash);
    expect(() => assertCraftMediaEvidenceCurrent(evidence, f.material, f.root)).not.toThrow();
    expect(mediaTeachingIdFor(f.material.materialId, evidence)).toBe(
      mediaTeachingIdFor(f.material.materialId, evidence),
    );
    expect(
      mediaTeachingIdFor(f.material.materialId, {
        ...evidence,
        analysis: { ...evidence.analysis, revisionId: 'analysis-2' },
      }),
    ).not.toBe(mediaTeachingIdFor(f.material.materialId, evidence));
  });
  it('does not equate produced images with consumption and rejects unknown frames', () => {
    const f = fixture();
    expect(() =>
      videoCraftEvidence(
        'source',
        f.observation,
        f.viewRevisionId,
        { ...f.analysis, actualModalities: ['subtitles'] },
        ['f1'],
      ),
    ).toThrow('frames-not-consumed');
    expect(() =>
      videoCraftEvidence('source', f.observation, f.viewRevisionId, f.analysis, ['missing']),
    ).toThrow('frame-outside-revision');
    expect(() =>
      videoCraftEvidence(
        'source',
        { ...f.observation, sourceStatus: 'stale' },
        f.viewRevisionId,
        f.analysis,
        ['f1'],
      ),
    ).toThrow('source-not-current');
  });
  it('qualifies original bytes after async analysis and rejects a later same-size replacement', async () => {
    const f = fixture();
    const evidence = videoCraftEvidence('source', f.observation, f.viewRevisionId, f.analysis, [
      'f1',
    ]);
    const guard = await captureCraftMediaSourceGuard(evidence, f.material, f.root);
    expect(() =>
      assertCraftMediaEvidenceCurrent(evidence, f.material, f.root, guard),
    ).not.toThrow();
    f.save(f.material.provenance.sourcePath, 'replacement-vid');
    expect(() => guard.assertCurrent()).toThrow('original-changed');
    expect(() => assertCraftMediaEvidenceCurrent(evidence, f.material, f.root)).toThrow(
      'original-changed',
    );
    await expect(captureCraftMediaSourceGuard(evidence, f.material, f.root)).rejects.toThrow(
      'original-changed',
    );
  });
  it('refuses forged guards and a guard bound to another material or source', async () => {
    const f = fixture();
    const evidence = videoCraftEvidence('source', f.observation, f.viewRevisionId, f.analysis, [
      'f1',
    ]);
    const guard = await captureCraftMediaSourceGuard(evidence, f.material, f.root);
    expect(() =>
      assertCraftMediaEvidenceCurrent(evidence, f.material, f.root, { assertCurrent() {} }),
    ).toThrow('source-guard-mismatch');
    expect(() =>
      assertCraftMediaEvidenceCurrent(
        { ...evidence, source: { ...evidence.source, sourceId: 'different' } },
        f.material,
        f.root,
        guard,
      ),
    ).toThrow('source-guard-mismatch');
    const abort = new AbortController();
    abort.abort();
    await expect(
      captureCraftMediaSourceGuard(evidence, f.material, f.root, { signal: abort.signal }),
    ).rejects.toThrow();
  });
  it('detects replaced/missing image, changed view and project escape', () => {
    const f = fixture();
    const evidence = videoCraftEvidence('source', f.observation, f.viewRevisionId, f.analysis, [
      'f1',
    ]);
    f.save(f.imagePath, 'replaced');
    expect(() => assertCraftMediaEvidenceCurrent(evidence, f.material, f.root)).toThrow(
      'image-changed',
    );
    expect(() =>
      assertCraftMediaEvidenceCurrent(
        evidence,
        { ...f.material, sourceByteHash: hash('replacement') },
        f.root,
      ),
    ).toThrow('original-changed');
    expect(() =>
      assertCraftMediaEvidenceCurrent(
        { ...evidence, analysis: { ...evidence.analysis, artifactPath: '../outside.json' } },
        f.material,
        f.root,
      ),
    ).toThrow('Path');
    expect(() =>
      assertCraftMediaEvidenceCurrent(
        { ...evidence, source: { ...evidence.source, derivedHash: hash('new view') } },
        f.material,
        f.root,
      ),
    ).toThrow('view-changed');
  });
  it('keeps subtitle byte/cue revisions and uncalibrated cue time distinct from video time', () => {
    const f = fixture();
    const revision = createTranscriptRevision({
      sourceByteHash: hash('subtitle-bytes'),
      format: 'srt',
      cues: [{ startMs: 3400, endMs: 3600, text: 'Source statement' }],
      notes: [],
      offsetMs: -500,
      calibrated: false,
    });
    const artifactPath = '.derived/.media/transcript.json';
    f.save('materials/' + artifactPath, JSON.stringify(revision));
    const ref = {
      transcriptRevisionId: revision.revisionId,
      sourceByteHash: revision.sourceByteHash,
      transcriptHash: revision.transcriptHash,
      rawArtifact: artifactPath,
    };
    const viewRevisionId = f.save(
      'materials/.derived/.media/view.json',
      JSON.stringify({ source: f.observation.source, transcripts: [ref], notes: [] }),
    );
    const material = {
      ...f.material,
      quality: {
        ...f.material.quality,
        mediaEvidence: { ...f.material.quality.mediaEvidence!, viewRevisionId },
      },
    };
    const observation = { ...f.observation, transcripts: [ref] };
    const evidence = videoCraftEvidence(
      'source',
      observation,
      viewRevisionId,
      { ...f.analysis, actualModalities: ['subtitles'] },
      [],
      [{ revision, artifactPath, cueIds: [revision.cues[0]!.cueId] }],
    );
    expect(evidence.anchors[0]).toMatchObject({
      kind: 'subtitle_cues',
      startMs: 3400,
      endMs: 3600,
      calibrated: false,
      offsetMs: -500,
    });
    expect(evidence.source.originalHash).not.toBe(ref.sourceByteHash);
    expect(() => assertCraftMediaEvidenceCurrent(evidence, material, f.root)).not.toThrow();
    f.save(
      'materials/' + artifactPath,
      JSON.stringify({ ...revision, cues: [{ ...revision.cues[0], text: 'changed' }] }),
    );
    expect(() => assertCraftMediaEvidenceCurrent(evidence, material, f.root)).toThrow(
      'transcript-changed',
    );
  });
  it('adapts browser bare hashes and binds screenshots to the actual observation', () => {
    const f = fixture();
    const screenshot = {
      path: f.imagePath,
      sha256: hash('synthetic-frame-bytes').slice(7),
      bytes: 21,
      width: 640,
      height: 360,
      mimeType: 'image/png' as const,
    };
    const snapshot = {
      kind: 'web-snapshot',
      schemaVersion: 1,
      projectId: 'p0001',
      parentId: 'parent',
      materialId: f.material.materialId,
      sourceId: 'registered-web',
      revisionId: 'web-revision',
      sessionId: 'session',
      observationId: 'observation-1',
      pageId: 'page',
      frameId: 'main',
      url: 'https://example.test/',
      pageUrl: 'https://example.test/',
      capturedAt: '2026-11-13T00:00:00Z',
      viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
      scroll: { x: 0, y: 0 },
      screenshots: [screenshot],
      renderedText: { path: 'research/text.txt', sha256: hash('text').slice(7), bytes: 4 },
      structure: { path: 'research/structure.json', sha256: hash('{}').slice(7), bytes: 2 },
      recipe: { id: 'closure-browser-visible-text', version: 1 },
      elements: [],
      frames: [],
      limitations: [],
      networkIssues: [],
      evidence: { path: 'research/evidence.json', sha256: '', bytes: 0 },
      manifest: { path: 'research/manifest.json', sha256: '', bytes: 0 },
      originalEvidenceHash: '',
      derivedTextHash: hash('text').slice(7),
    } satisfies WebSnapshotRevision;
    snapshot.originalEvidenceHash = f
      .save('research/evidence.json', JSON.stringify(snapshot))
      .slice(7);
    const evidence = webCraftEvidence(
      snapshot,
      { ...f.analysis, actualModalities: ['screenshots'] },
      [f.imagePath],
    );
    const material = {
      ...f.material,
      sourceByteHash: 'sha256:' + snapshot.originalEvidenceHash,
      contentHash: hash('text'),
      provenance: { ...f.material.provenance, sourcePath: 'research/evidence.json' },
    };
    expect(() => assertCraftMediaEvidenceCurrent(evidence, material, f.root)).not.toThrow();
    expect(evidence.source.originalHash).toMatch(/^sha256:/);
    expect(() =>
      webCraftEvidence(snapshot, { ...f.analysis, actualModalities: ['screenshots'] }, [
        'different.png',
      ]),
    ).toThrow('outside-snapshot');
  });
});
