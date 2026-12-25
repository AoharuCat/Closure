import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { materialSchema } from '@closure/shared-contracts';
import type {
  BrowserArtifact,
  BrowserOwner,
} from '@closure/shared-contracts/contracts/browser-research';
import { getMaterialRow, upsertMaterialRow } from '../db/materialIndexer';
import { resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { resolveConservativeArtifactRatingScope } from '../ipc/dualTrackShellHelpers';
import { derivedRelPathFor, materialIdFor } from '@closure/shell-core/core/materialPaths';
import {
  BrowserSnapshotStore,
  type BrowserSnapshotRegistration,
  type BrowserSnapshotRegistry,
} from '@closure/media-research/research/browser/snapshotStore';

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sourcePattern = /^materials\/\.browser\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/evidence\.json$/;

function assertProject(owner: Pick<BrowserOwner, 'projectDir' | 'projectId'>): void {
  const identity = resolveProjectWorkIdentity(owner.projectDir);
  if (!identity.ok || identity.identity.registryId !== owner.projectId)
    throw new Error('browser-material-project-unregistered');
}
export async function readBrowserArtifact(
  projectDir: string,
  artifact: BrowserArtifact,
): Promise<Buffer> {
  const absolute = path.resolve(projectDir, artifact.path);
  assertWithinProject(projectDir, absolute);
  const bytes = await readFile(absolute);
  if (bytes.length !== artifact.bytes || hash(bytes) !== artifact.sha256)
    throw new Error(`browser-evidence-missing-or-changed: ${artifact.path}`);
  return bytes;
}

/** Dedicated intake of host-owned immutable evidence. The ordinary material dot-path guard stays closed. */
export class RegisteredBrowserSnapshotRegistry implements BrowserSnapshotRegistry {
  async registerSnapshot(input: BrowserSnapshotRegistration, signal: AbortSignal) {
    signal.throwIfAborted();
    assertNotShowcaseSandboxWrite(input.owner.projectDir);
    assertProject(input.owner);
    const match = sourcePattern.exec(input.evidence.path);
    if (!match || match[2] !== input.revisionId)
      throw new Error('browser-material-source-path-invalid');
    const directory = path.posix.dirname(input.evidence.path);
    if (
      input.renderedText.path !== `${directory}/rendered.txt` ||
      input.manifestPath !== `${directory}/manifest.json` ||
      input.originalEvidenceHash !== input.evidence.sha256 ||
      input.derivedTextHash !== input.renderedText.sha256
    ) {
      throw new Error('browser-material-revision-mismatch');
    }
    const [raw, text] = await Promise.all([
      readBrowserArtifact(input.owner.projectDir, input.evidence),
      readBrowserArtifact(input.owner.projectDir, input.renderedText),
    ]);
    const evidence = JSON.parse(raw.toString('utf8'));
    if (
      evidence.projectId !== input.owner.projectId ||
      evidence.parentId !== input.owner.parentId ||
      evidence.sessionId !== match[1] ||
      evidence.revisionId !== input.revisionId ||
      evidence.url !== input.url ||
      evidence.capturedAt !== input.capturedAt ||
      JSON.stringify(evidence.renderedText) !== JSON.stringify(input.renderedText)
    )
      throw new Error('browser-material-evidence-mismatch');
    for (const artifact of [...evidence.screenshots, evidence.structure] as BrowserArtifact[]) {
      if (path.posix.dirname(artifact.path) !== directory)
        throw new Error('browser-material-artifact-outside-revision');
      await readBrowserArtifact(input.owner.projectDir, artifact);
    }
    // Keep the existing material detail/source observer derived-text convention, including empty visual-only text.
    const derived = path.join(
      input.owner.projectDir,
      'materials',
      derivedRelPathFor(input.evidence.path.slice('materials/'.length)),
    );
    assertWithinProject(input.owner.projectDir, derived);
    await mkdir(path.dirname(derived), { recursive: true });
    await writeFile(derived, text, { flag: 'wx' });
    signal.throwIfAborted();
    assertProject(input.owner);
    const materialId = materialIdFor('project', input.evidence.path, input.owner.projectId);
    const renderedTextStr = text.toString('utf8');
    const allowAdult = resolveProjectEffectiveRatingTrack(input.owner.projectDir).allowAdult;
    const ratingScope = resolveConservativeArtifactRatingScope({
      allowAdult,
      url: input.url,
      title: typeof evidence.title === 'string' ? evidence.title : undefined,
      text: renderedTextStr,
    });
    upsertMaterialRow(
      materialSchema.parse({
        materialId,
        scope: 'project',
        projectId: input.owner.projectId,
        kind: 'web_snapshot',
        name: `${input.url} · ${input.capturedAt}`,
        format: 'txt',
        ratingScope,
        provenance: {
          medium: 'web',
          tier: 'original',
          sourcePath: input.evidence.path,
          via: 'browser-research',
          extractor: 'closure-browser-visible-text-v1',
          ingestedAt: input.capturedAt,
          author: null,
          lang: null,
          originDate: null,
          url: input.url,
          description:
            'Immutable browser evidence JSON with auxiliary rendered text; screenshots establish visual evidence.',
        },
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          charCount: renderedTextStr.length,
          parseNotes: [
            'Browser viewport observation; auxiliary text is not proof of visual consumption',
            `manifest:${input.manifestPath}`,
          ],
          chapterDetection: { method: 'none', confidence: 'low', matchedFormats: [] },
        },
        chapters: [],
        chunkSpans: [],
        contentHash: `sha256:${input.derivedTextHash}`,
        sourceByteHash: `sha256:${input.originalEvidenceHash}`,
        status: 'ready',
      }),
    );
    const registered = getMaterialRow(materialId);
    if (
      !registered ||
      registered.provenance.sourcePath !== input.evidence.path ||
      registered.sourceByteHash !== `sha256:${hash(raw)}`
    )
      throw new Error('browser-material-registration-failed');
    return { materialId, sourceId: materialId };
  }

  /** Compensation for an unpublishable revision. Cancellation must not prevent this exact-row status update. */
  async failSnapshot(
    input: BrowserSnapshotRegistration,
    registered: { materialId: string; sourceId: string },
    _error: unknown,
  ): Promise<void> {
    const match = sourcePattern.exec(input.evidence.path);
    const materialId = materialIdFor('project', input.evidence.path, input.owner.projectId);
    if (
      !match ||
      match[2] !== input.revisionId ||
      registered.materialId !== materialId ||
      registered.sourceId !== materialId ||
      input.originalEvidenceHash !== input.evidence.sha256 ||
      input.derivedTextHash !== input.renderedText.sha256
    ) {
      throw new Error('browser-material-failure-registration-mismatch');
    }
    const material = getMaterialRow(materialId);
    if (!material) return; // A removed row cannot remain incorrectly ready.
    if (
      material.scope !== 'project' ||
      material.projectId !== input.owner.projectId ||
      material.kind !== 'web_snapshot' ||
      material.provenance.sourcePath !== input.evidence.path ||
      material.sourceByteHash !== 'sha256:' + input.originalEvidenceHash ||
      material.contentHash !== 'sha256:' + input.derivedTextHash
    )
      throw new Error('browser-material-failure-row-mismatch');
    if (material.status === 'failed' || material.status === 'delete-pending') return;
    upsertMaterialRow({
      ...material,
      status: 'failed',
      quality: {
        ...material.quality,
        ok: false,
        parseNotes: [
          ...material.quality.parseNotes,
          'Browser snapshot publication failed or was cancelled; immutable evidence retained.',
        ],
      },
    });
  }
}

/** Reopen the registered historical source, never the current URL or an in-memory observation identity. */
export async function readRegisteredBrowserSnapshot(
  projectDir: string,
  materialId: string,
  options?: { readonly allowAdult?: boolean },
) {
  const material = getMaterialRow(materialId);
  const match = material && sourcePattern.exec(material.provenance.sourcePath);
  if (
    !material ||
    material.scope !== 'project' ||
    !material.projectId ||
    material.kind !== 'web_snapshot' ||
    material.status === 'failed' ||
    material.status === 'delete-pending' ||
    !match
  )
    throw new Error('browser-material-not-registered');
  assertProject({ projectDir, projectId: material.projectId });
  if (materialIdFor('project', material.provenance.sourcePath, material.projectId) !== materialId)
    throw new Error('browser-material-identity-mismatch');
  const absolute = path.resolve(projectDir, material.provenance.sourcePath);
  assertWithinProject(projectDir, absolute);
  const raw = await readFile(absolute),
    evidence = JSON.parse(raw.toString('utf8'));
  if (`sha256:${hash(raw)}` !== material.sourceByteHash)
    throw new Error('browser-material-source-changed');
  const manifestPath = `${path.posix.dirname(material.provenance.sourcePath)}/manifest.json`;
  const manifestFile = path.resolve(projectDir, manifestPath);
  assertWithinProject(projectDir, manifestFile);
  const manifest = await readFile(manifestFile);
  const owner: BrowserOwner = {
    projectDir,
    projectId: material.projectId,
    parentId: evidence.parentId,
  };
  const snapshot = await new BrowserSnapshotStore(new RegisteredBrowserSnapshotRegistry()).read(
    owner,
    { path: manifestPath, bytes: manifest.length, sha256: hash(manifest) },
  );
  if (
    snapshot.materialId !== materialId ||
    snapshot.sourceId !== materialId ||
    snapshot.revisionId !== match[2] ||
    `sha256:${snapshot.derivedTextHash}` !== material.contentHash
  )
    throw new Error('browser-material-manifest-mismatch');
  const text = (await readBrowserArtifact(projectDir, snapshot.renderedText)).toString('utf8');
  const allowAdult =
    options?.allowAdult !== undefined
      ? options.allowAdult
      : resolveProjectEffectiveRatingTrack(projectDir).allowAdult;
  if (
    !allowAdult &&
    (material.ratingScope === 'adult_only' ||
      resolveConservativeArtifactRatingScope({
        allowAdult: false,
        url: material.provenance.url ?? undefined,
        title: material.name,
        text,
      }) === 'adult_only')
  ) {
    throw new Error('browser-material-dual-track-denied');
  }
  return { material, snapshot, raw, text };
}
