import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parseSubtitle } from '@closure/shared-contracts/server';
import { boot, fixture, mainFrame, readDb, unknownOccurrence } from './globalMaterialOwnerFixture';
import { openGlobalMaterialOwner } from '../../main/runtime/piDurable/globalMaterialOwner';
import {
  createTranscriptRevision,
  mediaDigest,
  transcriptArtifactPath,
} from '@closure/shell-core/research/media/transcriptEvidence';
import { materialIdFor } from '../../main/ipc/toolHandlers/materialIngest';

function caption() {
  const text = '1\n00:00:01,200 --> 00:00:02,400\n保留原始时间。\n';
  const parsed = parseSubtitle(text, 'srt');
  const revision = createTranscriptRevision({
    sourceByteHash: mediaDigest(text),
    format: 'srt',
    cues: parsed.cues,
    notes: parsed.notes,
  });
  return {
    text,
    revision,
    input: {
      sourcePath: 'lesson.srt',
      sourceByteHash: mediaDigest(text),
      relativePath: transcriptArtifactPath(
        materialIdFor('global', 'lesson.srt', ''),
        revision.revisionId,
      ),
      content: JSON.stringify(revision),
    },
  };
}
function counts(file: string) {
  return readDb(file, (db) =>
    ['intent', 'complete'].map((stage) =>
      Number(
        (
          db
            .prepare("SELECT count(*) AS n FROM entries WHERE json_extract(record,'$.kind')=?")
            .get('closure.global-material-cue-artifact-' + stage) as { n: number }
        ).n,
      ),
    ),
  );
}

it('commits a distinct readonly native intent, actual raw cue file, and qualified completion before returning', async () => {
  const { roots } = fixture(),
    owner = await boot(roots),
    data = caption();
  writeFileSync(path.join(roots.materialsRoot, data.input.sourcePath), data.text);
  try {
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    const receipt = await owner.runParserIntake(capture, () =>
      owner.publishCueArtifact(capture, data.input, () => {}),
    );
    expect(receipt.kind).toBe('global-material-cue-artifact-complete');
    expect(
      JSON.parse(readFileSync(path.join(roots.materialsRoot, data.input.relativePath), 'utf8'))
        .cues[0].startMs,
    ).toBe(1200);
    expect(counts(owner.dbPath)).toEqual([1, 1]);
    const again = await owner.runParserIntake(capture, () =>
      owner.publishCueArtifact(capture, data.input, () => {}),
    );
    expect(again).toEqual(receipt);
    expect(counts(owner.dbPath)).toEqual([1, 1]);
    expect(
      readDb(owner.dbPath, (db) =>
        db.prepare('SELECT count(*) AS n FROM closure_pi_attempts').get(),
      ),
    ).toEqual({ n: 0 });
  } finally {
    await owner.closeForMaintenance();
  }
});

it('recovers the exact admitted cue artifact after an author cancellation between intent and file, without a new author or model', async () => {
  const { roots } = fixture(),
    first = await boot(roots),
    data = caption();
  const binding = first.binding;
  writeFileSync(path.join(roots.materialsRoot, data.input.sourcePath), data.text);
  let veto = true;
  const capture = first.captureAuthorizationForMainFrame(mainFrame().event);
  try {
    await expect(
      first.runParserIntake(capture, () =>
        first.publishCueArtifact(capture, data.input, () => {
          if (veto && counts(first.dbPath)[0] === 1) throw new Error('synthetic-author-cancel');
        }),
      ),
    ).rejects.toThrow('synthetic-author-cancel');
    expect(counts(first.dbPath)).toEqual([1, 0]);
    expect(existsSync(path.join(roots.materialsRoot, data.input.relativePath))).toBe(false);
  } finally {
    veto = false;
    await first.closeForMaintenance();
  }
  const recovered = await openGlobalMaterialOwner(binding, { roots });
  try {
    await recovered.runParserIntake(undefined, () =>
      recovered.reconcileCueArtifacts(data.input.sourcePath, () => {}),
    );
    expect(readFileSync(path.join(roots.materialsRoot, data.input.relativePath), 'utf8')).toBe(
      data.input.content,
    );
    expect(counts(recovered.dbPath)).toEqual([1, 1]);
  } finally {
    await recovered.closeForMaintenance();
  }
});

it('refuses missing authority, stale source, escaping paths and an unknown native effect before writing a cue file', async () => {
  const { roots } = fixture(),
    owner = await boot(roots),
    data = caption();
  writeFileSync(path.join(roots.materialsRoot, data.input.sourcePath), data.text);
  try {
    await expect(
      owner.runParserIntake(undefined, () =>
        owner.publishCueArtifact(undefined, data.input, () => {}),
      ),
    ).rejects.toThrow('author-intake-required');
    const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
    await expect(
      owner.runParserIntake(capture, () =>
        owner.publishCueArtifact(
          capture,
          { ...data.input, relativePath: '../foreign.json' },
          () => {},
        ),
      ),
    ).rejects.toThrow();
    writeFileSync(path.join(roots.materialsRoot, data.input.sourcePath), 'replaced source');
    await expect(
      owner.runParserIntake(capture, () => owner.publishCueArtifact(capture, data.input, () => {})),
    ).rejects.toThrow('source-changed');
    writeFileSync(path.join(roots.materialsRoot, data.input.sourcePath), data.text);
    unknownOccurrence(owner.dbPath);
    await expect(
      owner.runParserIntake(capture, () => owner.publishCueArtifact(capture, data.input, () => {})),
    ).rejects.toThrow('reconciliation-required');
    expect(counts(owner.dbPath)).toEqual([0, 0]);
    expect(existsSync(path.join(roots.materialsRoot, data.input.relativePath))).toBe(false);
  } finally {
    await owner.closeForMaintenance();
  }
});
