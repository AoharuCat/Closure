import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  manuscriptExportSnapshotSchema,
  projectDocumentSchema,
  type ManuscriptExportRequest,
} from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld } from '@closure/storage-engine/fs/projectWriteLock';
import {
  splitProjectDocumentIntoShards,
  writeDirtyShardsSync,
} from '@closure/storage-engine/sync/projectCanonShards';
import {
  assertManuscriptExportSnapshotCurrent,
  captureManuscriptExportSnapshot,
  type ManuscriptExportReadPorts,
} from '@closure/media-research/fs/manuscriptExportSnapshot';
import { projectMetaHandler } from '../main/ipc/toolHandlers/projectHandlers';
import { isTrashManifestAdultRestrictedAsync } from '../main/ipc/safeDelete/trashAdultGuard';
import { collectSafeDeleteAdultScopeAsync } from '../main/ipc/safeDelete/adultScopeGuard';
import { assertMutationAllowedForTrack } from '../main/runtime/cocreationTrackGuardHelpers';

const sha = (value: Uint8Array | string) => createHash('sha256').update(value).digest('hex');
const createdRoots: string[] = [];

afterAll(() => {
  for (const dir of createdRoots) {
    revokePath(dir);
  }
});

function createV2ShardedFixture(opts?: {
  files?: Array<{ name: string; bytes: Buffer }>;
  extraDoc?: Record<string, unknown>;
}) {
  const files = opts?.files ?? [
    { name: 'chapter1.md', bytes: Buffer.from('---\norder: 0\n---\n# 第一章\n\n正文甲。\n') },
    { name: 'chapter2.md', bytes: Buffer.from('---\norder: 1\n---\n# 第二章\n\n正文乙。\n') },
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'manuscript-export-v2-'));
  createdRoots.push(root);
  allowPath(root);
  fs.mkdirSync(path.join(root, 'chapters'), { recursive: true });
  for (const file of files) {
    fs.writeFileSync(path.join(root, 'chapters', file.name), file.bytes);
  }
  const baseDoc = projectDocumentSchema.parse({
    meta: {
      id: 'v2-work-a',
      project_id: '00001',
      name: '分片稿件甲',
      type: 'novel',
      version: 9,
      created_at: '2026-10-21T00:00:00.000Z',
      updated_at: '2026-10-21T00:00:00.000Z',
    },
    storyboard: { shots: [] },
    novel: {
      chapters: files.map((file, index) => {
        const id = file.name.replace(/\.md$/i, '');
        return {
          id,
          title: `第${index + 1}章 标题`,
          sort_order: index,
          sections: [
            {
              id: `${id}_main`,
              title: '正文节',
              sort_order: 0,
              content_file: `chapters/${file.name}`,
            },
          ],
        };
      }),
    },
  });
  const doc = { ...baseDoc, ...(opts?.extraDoc ?? {}) } as Record<string, unknown>;
  const layout = splitProjectDocumentIntoShards(doc);
  writeDirtyShardsSync(root, layout);
  const input: ManuscriptExportRequest = {
    projectPath: root,
    registryId: '00001',
    workId: 'v2-work-a',
  };
  const ports: ManuscriptExportReadPorts = {
    readProjectRegistration: () => {
      expect(isProjectLockHeld(root)).toBe(true);
      return { projectId: '00001', path: root };
    },
  };
  return { root, doc, layout, input, ports };
}

describe('manuscriptExportSnapshot on v2 sharded canon/*.yaml projects', () => {
  it('captures ordered chapters, passes schema validation, and binds canon/outline.yaml changes', async () => {
    const f = createV2ShardedFixture();
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    expect(manuscriptExportSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(snapshot.chapters.map((c) => [c.id, c.sortOrder])).toEqual([
      ['chapter1', 0],
      ['chapter2', 1],
    ]);
    expect(snapshot.document.sha256).toBe(snapshot.document.sourceRef.contentHash);
    expect(snapshot.document.sha256).not.toBe(
      sha(fs.readFileSync(path.join(f.root, 'project.yaml'))),
    );
    await expect(assertManuscriptExportSnapshotCurrent(snapshot, f.ports)).resolves.toBeUndefined();

    // Mutating canon/outline.yaml alone (without touching project.yaml or chapters/*.md) must invalidate snapshot.
    const outlinePath = path.join(f.root, 'canon', 'outline.yaml');
    fs.appendFileSync(outlinePath, '\n# external outline mutation\n');
    await expect(assertManuscriptExportSnapshotCurrent(snapshot, f.ports)).rejects.toMatchObject({
      code: 'source-changed',
    });
  });

  it('fails closed when a declared canon shard is missing', async () => {
    const f = createV2ShardedFixture();
    fs.unlinkSync(path.join(f.root, 'canon', 'outline.yaml'));
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'project-read-failed',
      relativePath: 'canon/outline.yaml',
    });
  });

  it('fails closed when a canon shard is replaced by a symlink', async () => {
    const f = createV2ShardedFixture();
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shard-outside-'));
    createdRoots.push(outsideDir);
    const outsideFile = path.join(outsideDir, 'outline.yaml');
    const outlinePath = path.join(f.root, 'canon', 'outline.yaml');
    fs.copyFileSync(outlinePath, outsideFile);
    fs.unlinkSync(outlinePath);
    fs.symlinkSync(outsideFile, outlinePath, 'file');
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'path-rejected',
      relativePath: 'canon/outline.yaml',
    });
  });

  it('fails closed when canon directory is a symlink even with undeclared shards', async () => {
    const f = createV2ShardedFixture();
    const rootPath = path.join(f.root, 'project.yaml');
    const parsed = yaml.parse(fs.readFileSync(rootPath, 'utf8')) as Record<string, unknown>;
    delete parsed.canon_shards;
    fs.writeFileSync(rootPath, yaml.stringify(parsed));
    const emptyOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'canon-empty-outside-'));
    createdRoots.push(emptyOutside);
    const canonDir = path.join(f.root, 'canon');
    fs.renameSync(canonDir, path.join(f.root, 'retained-canon'));
    fs.symlinkSync(emptyOutside, canonDir, 'junction');
    await expect(captureManuscriptExportSnapshot(f.input, f.ports)).rejects.toMatchObject({
      code: 'path-rejected',
      relativePath: 'canon/outline.yaml',
    });
  });

  it('fails closed when cumulative root + shard bytes exceed projectDocumentBytes', async () => {
    const f = createV2ShardedFixture();
    const rootBytes = fs.statSync(path.join(f.root, 'project.yaml')).size;
    await expect(
      captureManuscriptExportSnapshot(f.input, f.ports, {
        projectDocumentBytes: rootBytes + 10,
      }),
    ).rejects.toMatchObject({
      code: 'limit-exceeded',
    });
  });

  it('fails closed on corrupt non-object shard YAML and invalid canon_shards manifest', async () => {
    const corrupt = createV2ShardedFixture();
    fs.writeFileSync(path.join(corrupt.root, 'canon', 'outline.yaml'), '- not-an-object\n');
    await expect(
      captureManuscriptExportSnapshot(corrupt.input, corrupt.ports),
    ).rejects.toMatchObject({
      code: 'project-read-failed',
      relativePath: 'canon/outline.yaml',
    });

    const badManifest = createV2ShardedFixture();
    const rootPath = path.join(badManifest.root, 'project.yaml');
    const parsed = yaml.parse(fs.readFileSync(rootPath, 'utf8')) as Record<string, unknown>;
    parsed.canon_shards = { outline: 'not-a-sha' };
    fs.writeFileSync(rootPath, yaml.stringify(parsed));
    await expect(
      captureManuscriptExportSnapshot(badManifest.input, badManifest.ports),
    ).rejects.toMatchObject({
      code: 'project-read-failed',
      relativePath: 'project.yaml',
    });
  });

  it('ignores disallowed root keys injected inside a canon shard', async () => {
    const f = createV2ShardedFixture();
    const outlinePath = path.join(f.root, 'canon', 'outline.yaml');
    const outlineDoc = yaml.parse(fs.readFileSync(outlinePath, 'utf8')) as Record<string, unknown>;
    outlineDoc.meta = {
      id: 'spoofed-work',
      project_id: '99999',
      name: 'spoofed',
      type: 'novel',
      version: 99,
      created_at: '2026-10-21T00:00:00.000Z',
      updated_at: '2026-10-21T00:00:00.000Z',
    };
    fs.writeFileSync(outlinePath, yaml.stringify(outlineDoc));
    const snapshot = await captureManuscriptExportSnapshot(f.input, f.ports);
    expect(snapshot.work.workId).toBe('v2-work-a');
    expect(snapshot.work.registryId).toBe('00001');
  });
});

describe('v2 sharded sibling bare-project.yaml guards', () => {
  it('projectMetaHandler returns assembled v2 shards and strips adult entries from shards on public track', async () => {
    const f = createV2ShardedFixture({
      extraDoc: {
        asset_cards: [
          { id: 'c_safe', type: 'character', name: 'Safe Hero' },
          { id: 'c_adult', type: 'character', name: 'Adult Secret', adultOnly: true },
        ],
        episode_outlines: [
          { id: 'ep1', index: 0, title: 'Safe Ep' },
          { id: 'ep2', index: 1, title: 'Adult Ep', ratingScope: 'adult_only' },
        ],
        scene_graph: {
          nodes: [{ id: 'sc_adult', title: 'Adult Scene', adultOnly: true }],
          edges: [],
        },
      },
    });
    const res = await projectMetaHandler({
      params: {},
      projectDir: f.root,
      sessionId: 'test-v2-meta',
      abort: new AbortController().signal,
    });
    expect(res.metadata?.ok).toBe(true);
    const parsed = yaml.parse(String(res.output)) as Record<string, any>;
    expect(parsed.novel.chapters.map((c: any) => c.id)).toEqual(['chapter1', 'chapter2']);
    expect(parsed.asset_cards.map((c: any) => c.id)).toEqual(['c_safe']);
    expect(parsed.episode_outlines.map((e: any) => e.id)).toEqual(['ep1']);

    fs.unlinkSync(path.join(f.root, 'canon', 'cards.yaml'));
    const corrupt = await projectMetaHandler({
      params: {},
      projectDir: f.root,
      sessionId: 'test-v2-meta-corrupt',
      abort: new AbortController().signal,
    });
    expect(corrupt.metadata?.ok).toBe(false);
    expect(corrupt.metadata?.reason).toBe('project-document-invalid');
  });

  it('collectSafeDeleteAdultScopeAsync and isTrashManifestAdultRestrictedAsync inspect v2 canon shards', async () => {
    const f = createV2ShardedFixture({
      extraDoc: {
        asset_cards: [
          { id: 'c_adult', type: 'character', name: 'Hidden', ratingScope: 'adult_only' },
        ],
        scene_graph: {
          nodes: [{ id: 'sc_adult', title: 'Scene', explicitAdult: true }],
          edges: [],
        },
      },
    });
    const scope = await collectSafeDeleteAdultScopeAsync(f.root, '00001', {}, null);
    expect(scope.adultCardIds.has('c_adult')).toBe(true);
    expect(scope.adultSceneIds.has('sc_adult')).toBe(true);

    const trashDir = path.join(f.root, '.closure', 'trash', 'op1');
    fs.mkdirSync(trashDir, { recursive: true });
    const cardsBackup = path.join(trashDir, 'cards.yaml.bak');
    fs.copyFileSync(path.join(f.root, 'canon', 'cards.yaml'), cardsBackup);
    const manifestFile = path.join(trashDir, 'manifest.json');
    const restricted = await isTrashManifestAdultRestrictedAsync(
      f.root,
      {
        version: 1,
        opId: 'op1',
        projectId: '00001',
        createdAt: '2026-10-21T00:00:00.000Z',
        target: { kind: 'setting_card', id: 'c_adult', label: 'Hidden' },
        backedUpFiles: [
          {
            relativePath: 'canon/cards.yaml',
            backupFile: 'cards.yaml.bak',
            existed: true,
          },
        ],
      } as any,
      manifestFile,
      {},
      null,
      {
        ...scope,
        adultCardIds: new Set(),
        adultSceneIds: new Set(),
        adultSubjectIds: new Set(),
      },
    );
    expect(restricted).toBe(true);
  });

  it('assertMutationAllowedForTrack guards canon/*.yaml shards under public track when allowProjectYaml is true', async () => {
    const f = createV2ShardedFixture({
      extraDoc: {
        asset_cards: [
          { id: 'c_safe', type: 'character', name: 'Safe' },
          { id: 'c_adult', type: 'character', name: 'Secret', adultOnly: true },
        ],
      },
    });
    const cardsPath = path.join(f.root, 'canon', 'cards.yaml');
    const diskCards = yaml.parse(fs.readFileSync(cardsPath, 'utf8')) as Record<string, any>;
    const safeChanged = structuredClone(diskCards);
    safeChanged.asset_cards[0].name = 'Safe Updated';
    await expect(
      assertMutationAllowedForTrack({
        projectPath: f.root,
        relPath: 'canon/cards.yaml',
        incomingContent: yaml.stringify(safeChanged),
        scope: undefined,
        operationName: 'undoEntityRename',
        assertWritablePath: () => undefined,
        allowProjectYaml: true,
      }),
    ).resolves.toBeUndefined();

    const adultMutated = structuredClone(diskCards);
    adultMutated.asset_cards[1].name = 'Tampered';
    await expect(
      assertMutationAllowedForTrack({
        projectPath: f.root,
        relPath: 'canon/cards.yaml',
        incomingContent: yaml.stringify(adultMutated),
        scope: undefined,
        operationName: 'undoEntityRename',
        assertWritablePath: () => undefined,
        allowProjectYaml: true,
      }),
    ).rejects.toThrow(/rating-track-blocked/);
  });
});
