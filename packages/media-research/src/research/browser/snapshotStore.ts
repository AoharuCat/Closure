import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  BrowserArtifact,
  BrowserOwner,
  WebSnapshotRevision,
} from '@closure/shared-contracts/contracts/browser-research';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';

export type SnapshotDraft = Omit<
  WebSnapshotRevision,
  | 'materialId'
  | 'sourceId'
  | 'revisionId'
  | 'screenshots'
  | 'renderedText'
  | 'structure'
  | 'evidence'
  | 'manifest'
  | 'originalEvidenceHash'
  | 'derivedTextHash'
  | 'recipe'
>;
export interface BrowserSnapshotRegistration {
  owner: BrowserOwner;
  revisionId: string;
  /** Already written, immutable source evidence and derived text. Registry must use this revision, never URL dedup. */
  evidence: BrowserArtifact;
  renderedText: BrowserArtifact;
  manifestPath: string;
  url: string;
  capturedAt: string;
  originalEvidenceHash: string;
  derivedTextHash: string;
}
export interface BrowserSnapshotRegistry {
  /** Must really register in the existing material/source domain or reject. No minted stand-in IDs. */
  registerSnapshot(
    input: BrowserSnapshotRegistration,
    signal: AbortSignal,
  ): Promise<{ materialId: string; sourceId: string }>;
  /** Compensate only a successfully registered revision which cannot be published.
   * No aborted signal: marking the matching registry row failed must still finish. */
  failSnapshot?(
    input: BrowserSnapshotRegistration,
    registered: { materialId: string; sourceId: string },
    error: unknown,
  ): Promise<void>;
}
export class BrowserSnapshotStore {
  constructor(private readonly registry: BrowserSnapshotRegistry) {}

  async save(
    owner: BrowserOwner,
    draft: SnapshotDraft,
    png: Buffer,
    renderedText: string,
    structure: unknown,
    signal: AbortSignal,
    clip?: { x: number; y: number; width: number; height: number },
  ): Promise<WebSnapshotRevision> {
    signal.throwIfAborted();
    assertNotShowcaseSandboxWrite(owner.projectDir);
    assertSafePath(owner.projectDir);
    const revisionId = randomUUID();
    const rel = path.posix.join('materials', '.browser', draft.sessionId, revisionId);
    const directory = path.join(owner.projectDir, rel);
    assertWithinProject(owner.projectDir, directory);
    await mkdir(directory, { recursive: true });
    const save = async (name: string, bytes: Buffer | string): Promise<BrowserArtifact> => {
      signal.throwIfAborted();
      const file = path.join(directory, name);
      assertWithinProject(owner.projectDir, file);
      const buffer = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
      await writeFile(file, buffer, { flag: 'wx' });
      return { path: path.posix.join(rel, name), sha256: hash(buffer), bytes: buffer.length };
    };
    const screenshot = {
      ...(await save('viewport.png', png)),
      mimeType: 'image/png' as const,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      ...(clip ? { clip } : {}),
    };
    const text = await save('rendered.txt', renderedText);
    const hints = await save('structure.json', JSON.stringify(structure));
    const recipe = { id: 'closure-browser-visible-text' as const, version: 1 as const };
    const evidence = await save(
      'evidence.json',
      JSON.stringify({
        ...draft,
        revisionId,
        screenshots: [screenshot],
        renderedText: text,
        structure: hints,
        recipe,
      }),
    );
    signal.throwIfAborted();
    const manifestPath = path.posix.join(rel, 'manifest.json');
    const input = {
      owner,
      revisionId,
      evidence,
      renderedText: text,
      manifestPath,
      url: draft.url,
      capturedAt: draft.capturedAt,
      originalEvidenceHash: evidence.sha256,
      derivedTextHash: text.sha256,
    };
    const registered = await this.registry.registerSnapshot(input, signal);
    try {
      signal.throwIfAborted();
      if (!registered.materialId || !registered.sourceId)
        throw new Error('browser-snapshot-registry-returned-no-source');
      const manifest = {
        ...draft,
        ...registered,
        revisionId,
        screenshots: [screenshot],
        renderedText: text,
        structure: hints,
        evidence,
        originalEvidenceHash: evidence.sha256,
        derivedTextHash: text.sha256,
        recipe,
      };
      const artifact = await save('manifest.json', JSON.stringify(manifest));
      signal.throwIfAborted();
      return { ...manifest, manifest: artifact };
    } catch (error) {
      try {
        await this.registry.failSnapshot?.(input, registered, error);
      } catch (compensation) {
        throw new AggregateError(
          [error, compensation],
          'Browser snapshot publication and compensation failed',
        );
      }
      throw error;
    }
  }

  /** Cold replay validates original artifacts. Never reopen a URL as historical evidence. */
  async read(owner: BrowserOwner, manifest: BrowserArtifact): Promise<WebSnapshotRevision> {
    assertSafePath(owner.projectDir);
    const load = async (artifact: BrowserArtifact) => {
      const absolute = path.resolve(owner.projectDir, artifact.path);
      assertWithinProject(owner.projectDir, absolute);
      const bytes = await readFile(absolute);
      if (bytes.length !== artifact.bytes || hash(bytes) !== artifact.sha256)
        throw new Error(`browser-evidence-missing-or-changed: ${artifact.path}`);
      return bytes;
    };
    const snapshot = JSON.parse((await load(manifest)).toString('utf8')) as Omit<
      WebSnapshotRevision,
      'manifest'
    >;
    if (snapshot.projectId !== owner.projectId || snapshot.parentId !== owner.parentId)
      throw new Error('browser-evidence-owner-mismatch');
    for (const artifact of [...snapshot.screenshots, snapshot.renderedText, snapshot.structure])
      await load(artifact);
    const original = JSON.parse((await load(snapshot.evidence)).toString('utf8')) as Record<
      string,
      unknown
    >;
    for (const [key, value] of Object.entries(original)) {
      if (JSON.stringify(snapshot[key as keyof typeof snapshot]) !== JSON.stringify(value))
        throw new Error(`browser-manifest-does-not-match-original-evidence: ${key}`);
    }
    if (
      snapshot.originalEvidenceHash !== snapshot.evidence.sha256 ||
      snapshot.derivedTextHash !== snapshot.renderedText.sha256
    )
      throw new Error('browser-evidence-hash-mismatch');
    return { ...snapshot, manifest };
  }
}
export function hash(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}
