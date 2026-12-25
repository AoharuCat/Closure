import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { materialSchema } from '@closure/shared-contracts';
import {
  derivedTranscriptMappingSchema,
  transcriptRevisionSchema,
} from '@closure/shared-contracts/contracts/media-evidence';
import { ingestMaterial, type MaterialGenerateText } from '../main/ipc/toolHandlers/materialIngest';
import { rmBestEffort } from './rmBestEffort';
import { readTranscriptEvidence } from '@closure/shell-core/research/media/transcriptEvidence';
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn() {}, info() {}, error() {}, debug() {} }),
}));

let root: string;
beforeEach(() => {
  const base = realpathSync(os.tmpdir());
  root = mkdtempSync(path.join(base, 'closure-media-subtitle-'));
});
afterEach(() => {
  rmBestEffort(root);
});
const srt =
  '1\n00:00:01,200 --> 00:00:02,400\n先压后扬。\n\n2\n00:00:05,000 --> 00:00:06,000\n回报要干脆。\n';
const vtt =
  'WEBVTT\n\n00:01.200 --> 00:02.400\n先压后扬。\n\n00:05.000 --> 00:06.000\n回报要干脆。\n';
const ass =
  '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n' +
  'Dialogue: 0,0:00:01.20,0:00:02.40,Default,,0,0,0,,先压后扬。\n' +
  'Dialogue: 0,0:00:05.00,0:00:06.00,Default,,0,0,0,,回报要干脆。\n';
const scope = () => ({ scope: 'project' as const, materialsRoot: root, projectId: '00042' });
function source(ext: string, content: string) {
  writeFileSync(path.join(root, 'lesson.' + ext), content);
  return 'lesson.' + ext;
}

describe('durable subtitle cue evidence', () => {
  it.each([
    ['srt', srt],
    ['vtt', vtt],
    ['ass', ass],
  ])(
    '%s preserves raw times before polish and maps reordered exact paragraphs',
    async (ext, content) => {
      let rawPersisted = false;
      const generateText: MaterialGenerateText = async () => {
        // The only raw artifact was already written when model preparation begins.
        const { readdirSync } = await import('node:fs');
        const materialDir = readdirSync(path.join(root, '.derived/.media'))[0];
        const revision = readdirSync(path.join(root, '.derived/.media', materialDir))[0];
        const raw = transcriptRevisionSchema.parse(
          JSON.parse(
            readFileSync(
              path.join(root, '.derived/.media', materialDir, revision, 'transcript.json'),
              'utf8',
            ),
          ),
        );
        expect(raw.cues.map((cue) => cue.startMs)).toEqual([1200, 5000]);
        rawPersisted = true;
        return { text: '回报要干脆。\n\n先压后扬。', finishReason: 'stop' };
      };
      const result = await ingestMaterial(scope(), source(ext, content), { generateText });
      expect(result.ok).toBe(true);
      expect(rawPersisted).toBe(true);
      if (!result.ok) return;
      const reference = result.material.quality.transcriptEvidence!;
      const raw = transcriptRevisionSchema.parse(
        JSON.parse(readFileSync(path.join(root, reference.rawArtifact), 'utf8')),
      );
      const mapping = derivedTranscriptMappingSchema.parse(
        JSON.parse(readFileSync(path.join(root, reference.mappingArtifact!), 'utf8')),
      );
      const first = mapping.mappings.find((item) => item.cueIds.includes(raw.cues[1].cueId));
      expect(first?.status).toBe('exact');
      expect(
        mapping.mappings.filter((item) => item.status === 'exact').map((item) => item.cueIds),
      ).toEqual([[raw.cues[1].cueId], [raw.cues[0].cueId]]);
      expect(reference.sourceByteHash).not.toBe(reference.transcriptHash);
      expect(mapping.derivedHash).toBe(reference.derivedHash);
      expect(materialSchema.parse(result.material).quality.transcriptEvidence).toEqual(reference);
    },
  );

  it('rewrites only have an approximate document scope, never proportional timestamps', async () => {
    const result = await ingestMaterial(scope(), source('srt', srt), {
      generateText: async () => ({ text: '先营造落差，再迅速兑现回报。', finishReason: 'stop' }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const ref = result.material.quality.transcriptEvidence!;
    const mapping = JSON.parse(readFileSync(path.join(root, ref.mappingArtifact!), 'utf8'));
    expect(mapping.mappings).toContainEqual(
      expect.objectContaining({
        status: 'approximate',
        scope: 'document',
        cueIds: expect.any(Array),
      }),
    );
    expect(mapping.mappings[0]).not.toHaveProperty('startMs');
  });

  it('time-only edits create a new raw revision while preserving text content identity', async () => {
    const rel = source('srt', srt);
    const first = await ingestMaterial(scope(), rel);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    source('srt', srt.replace('00:00:01,200', '00:00:01,700'));
    const second = await ingestMaterial(scope(), rel, {
      getRegisteredContentHash: () => first.material.contentHash,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.material.contentHash).toBe(first.material.contentHash);
    expect(second.material.quality.transcriptEvidence!.transcriptRevisionId).not.toBe(
      first.material.quality.transcriptEvidence!.transcriptRevisionId,
    );
    expect(
      JSON.parse(
        readFileSync(
          path.join(root, first.material.quality.transcriptEvidence!.rawArtifact),
          'utf8',
        ),
      ).cues[0].startMs,
    ).toBe(1200);
  });

  it('source consumers get bounded cue evidence and reject corrupt frozen bytes', async () => {
    const result = await ingestMaterial(scope(), source('srt', srt));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const reference = result.material.quality.transcriptEvidence!;
    const page = readTranscriptEvidence(root, reference, { maxCues: 1, maxBytes: 100_000 });
    expect(page.truncated).toBe(true);
    expect(page.cues[0].startMs).toBe(1200);
    expect(() => readTranscriptEvidence(root, reference, { maxCues: 10, maxBytes: 10 })).toThrow(
      'transcript-read-byte-limit',
    );
    const ranged = readTranscriptEvidence(root, reference, {
      maxCues: 10,
      maxBytes: 100_000,
      range: { startMs: 4900, endMs: 6100 },
    });
    expect(ranged.cues.map((cue) => cue.startMs)).toEqual([5000]);
    expect(() =>
      readTranscriptEvidence(root, reference, {
        maxCues: 10,
        maxBytes: 100_000,
        range: { startMs: 10, endMs: 0 },
      }),
    ).toThrow();
    const target = path.join(root, reference.rawArtifact);
    const corrupt = JSON.parse(readFileSync(target, 'utf8'));
    corrupt.cues[0].text = '被替换的内容';
    writeFileSync(target, JSON.stringify(corrupt));
    expect(() =>
      readTranscriptEvidence(root, reference, { maxCues: 10, maxBytes: 100_000 }),
    ).toThrow('transcript-evidence-hash-mismatch');
  });

  it('raw byte formatting has its own version without changing normalized cue content', async () => {
    const rel = source('srt', srt);
    const first = await ingestMaterial(scope(), rel);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    source('srt', srt.replaceAll('\n', '\r\n'));
    const second = await ingestMaterial(scope(), rel, {
      getRegisteredContentHash: () => first.material.contentHash,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.material.quality.transcriptEvidence!.sourceByteHash).not.toBe(
      first.material.quality.transcriptEvidence!.sourceByteHash,
    );
    expect(second.material.quality.transcriptEvidence!.transcriptHash).toBe(
      first.material.quality.transcriptEvidence!.transcriptHash,
    );
  });

  it('does not run polish or bypass a native staged publication without a durable cue sink', async () => {
    let calls = 0;
    const result = await ingestMaterial(scope(), source('srt', srt), {
      stageDerivedWrite: () => {
        throw new Error('must not stage a polished file');
      },
      generateText: async () => {
        calls++;
        return { text: 'unexpected' };
      },
    });
    expect(result).toMatchObject({
      ok: false,
      reason: 'parse-failed',
      error: expect.stringContaining('subtitle-evidence-publication-required'),
    });
    expect(calls).toBe(0);
  });

  it('old text materials retain absent temporal evidence instead of invented zero seconds', async () => {
    const result = await ingestMaterial(scope(), source('txt', '普通旧文本。'));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(materialSchema.parse(result.material).quality.transcriptEvidence).toBeUndefined();
  });

  it('reusing an unchanged polished subtitle preserves approximate mapping instead of downgrading to unanchored', async () => {
    const rel = source('srt', srt);
    const first = await ingestMaterial(scope(), rel, {
      generateText: async () => ({ text: '先营造落差，再迅速兑现回报。', finishReason: 'stop' }),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const firstMapping = derivedTranscriptMappingSchema.parse(
      JSON.parse(
        readFileSync(
          path.join(root, first.material.quality.transcriptEvidence!.mappingArtifact!),
          'utf8',
        ),
      ),
    );
    expect(
      firstMapping.mappings.every((m) => m.status === 'approximate' && m.scope === 'document'),
    ).toBe(true);

    // Re-ingest unchanged (with chapter markers present → REUSE branch)
    const reused = await ingestMaterial(scope(), rel, {
      getRegisteredContentHash: () => first.material.contentHash,
    });
    expect(reused.ok).toBe(true);
    if (!reused.ok) return;
    expect(reused.outcome).toBe('reused');
    const reusedMapping = derivedTranscriptMappingSchema.parse(
      JSON.parse(
        readFileSync(
          path.join(root, reused.material.quality.transcriptEvidence!.mappingArtifact!),
          'utf8',
        ),
      ),
    );
    expect(reusedMapping.mappings.length).toBeGreaterThan(0);
    expect(
      reusedMapping.mappings.every((m) => m.status === 'approximate' && m.scope === 'document'),
    ).toBe(true);

    // Strip chapter markers to hit the markers.length === 0 self-heal branch while unchanged
    const derivedPath = path.join(root, first.derivedRelPath);
    const stripped = readFileSync(derivedPath, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('<!-- mat-chapter'))
      .join('\n')
      .trim();
    writeFileSync(derivedPath, stripped, 'utf8');

    const healed = await ingestMaterial(scope(), rel, {
      getRegisteredContentHash: () => first.material.contentHash,
    });
    expect(healed.ok).toBe(true);
    if (!healed.ok) return;
    const healedMapping = derivedTranscriptMappingSchema.parse(
      JSON.parse(
        readFileSync(
          path.join(root, healed.material.quality.transcriptEvidence!.mappingArtifact!),
          'utf8',
        ),
      ),
    );
    expect(healedMapping.mappings.length).toBeGreaterThan(0);
    expect(
      healedMapping.mappings.every((m) => m.status === 'approximate' && m.scope === 'document'),
    ).toBe(true);
  });
});
