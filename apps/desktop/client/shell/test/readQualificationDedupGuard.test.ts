import path from 'node:path';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildNativeReadContext, projectDocumentSchema } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => fixture.home,
    default: { ...actual, homedir: () => fixture.home },
  };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import * as assetCardSourceModule from '../main/db/assetCardSource';
import * as settingLinkQualificationModule from '../main/db/settingLinkQualification';
import { reindexAssetCards } from '../main/db/assetCardsIndexer';
import { reindexAllSettingMd } from '../main/db/settingMdIndexer';
import { NarrativeReadScope } from '../main/db/narrativeReadQualification';
import { readNativeChapterProjectDocumentWithShaReadonly } from '@closure/storage-engine/fs/nativeProjectDocument';
import { invalidateNativeProjectDocumentCache } from '@closure/storage-engine/fs/nativeProjectDocumentCache';
import { rmBestEffort } from './rmBestEffort';

let dir = '';
let projectDir = '';
let projectId = '';

const makeCards = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `card-${i + 1}`,
    type: 'character' as const,
    name: `Character ${i + 1}`,
    status: 'active' as const,
  }));

const settingBody = (id: string, title: string, linked = 'card-1') =>
  `---\nid: ${id}\ntype: setting\nsummary: Setting ${id}\nlinked_entities: [${linked}]\n---\n# ${title}\nCanonical prose for ${id}.\n`;

beforeEach(() => {
  fixture.home = mkdtempSync(path.join(tmpdir(), 'closure-read-qual-dedup-'));
  dir = fixture.home;
  projectDir = path.join(dir, 'work');
  mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
  allowPath(projectDir);
  invalidateNativeProjectDocumentCache();
  const doc = projectDocumentSchema.parse({
    ...createEmptyProjectDocument('Dedup Guard Work'),
    meta: {
      ...createEmptyProjectDocument('Dedup Guard Work').meta,
      id: 'work-dedup-guard',
      version: 1,
    },
    asset_cards: makeCards(12),
    episode_outlines: [{ id: 'ep-1', index: 1, title: 'Ep 1' }],
  });
  saveProject(projectDir, doc);
  for (const id of ['lore-a', 'lore-b', 'lore-c']) {
    writeFileSync(
      path.join(projectDir, 'settings', `${id}.md`),
      settingBody(id, `Title ${id}`),
      'utf8',
    );
  }
  ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(projectDir),
    path: path.resolve(projectDir),
  });
  projectId = getProject(path.resolve(projectDir))!.projectId;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  resetSqliteVecState();
  revokePath(projectDir);
  invalidateNativeProjectDocumentCache();
  rmBestEffort(dir);
});

async function openAuthorScope(validateReadContext: () => Promise<void> = async () => {}) {
  const project = getProject(projectDir)!;
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath: projectDir,
    workId: 'work-dedup-guard',
    sessionId: 'session-dedup',
    originalRequestId: 'req-dedup',
    targetEpisodeId: 'ep-1',
    episodeOutlines: [{ id: 'ep-1', index: 1, title: 'Ep 1' }],
    novelChapters: [],
    storyTimeEndByEpisode: [],
    characterCardIds: makeCards(12).map((c) => c.id),
    hash: (value) => canonicalJsonHash(value as never),
    provenance: { source: 'manual-chapter', manualActionId: 'fixture-host' },
  });
  if (!built.ok) throw new Error(`read-context failed: ${built.reason}`);
  return NarrativeReadScope.open(project.projectId, {
    projectDir,
    sessionId: 'session-dedup',
    params: {},
    abort: new AbortController().signal,
    readContext: built.context,
    validateReadContext,
  });
}

describe('NarrativeReadScope reference assertion deduplication', () => {
  it('runs assetCardSource.assertCurrent() 1x and links.assertCurrent() 1x across 12 cards and 3 settings per pass while failing closed on mutations', async () => {
    await reindexAssetCards(projectDir, { force: true });
    await reindexAllSettingMd(projectDir, { force: true });

    let cardAssertCalls = 0;
    const origReadAssetCardSource = assetCardSourceModule.readAssetCardSource;
    vi.spyOn(assetCardSourceModule, 'readAssetCardSource').mockImplementation((...args) => {
      const source = origReadAssetCardSource(...args);
      return {
        ...source,
        assertCurrent() {
          cardAssertCalls += 1;
          source.assertCurrent();
        },
      };
    });

    let settingAssertCalls = 0;
    const origQualifySettingLinkIndex = settingLinkQualificationModule.qualifySettingLinkIndex;
    vi.spyOn(settingLinkQualificationModule, 'qualifySettingLinkIndex').mockImplementation(
      (...args) => {
        const result = origQualifySettingLinkIndex(...args);
        return {
          ...result,
          assertCurrent() {
            settingAssertCalls += 1;
            result.assertCurrent();
          },
        };
      },
    );

    const scope = await openAuthorScope();
    const prepared = await scope.prepareEntries();
    expect(prepared.length).toBe(15);
    expect(scope.proofs.size).toBe(15);

    cardAssertCalls = 0;
    settingAssertCalls = 0;
    scope.assertSourcesCurrent();
    expect(cardAssertCalls).toBe(1);
    expect(settingAssertCalls).toBe(1);

    cardAssertCalls = 0;
    settingAssertCalls = 0;
    await scope.revalidate();
    expect(cardAssertCalls).toBe(1);
    expect(settingAssertCalls).toBe(1);

    // referenceBody() still validates freshness through the shared assertion keys.
    cardAssertCalls = 0;
    expect(scope.referenceBody('card-12')).toContain('Character 12');
    expect(cardAssertCalls).toBe(1);
    settingAssertCalls = 0;
    expect(scope.referenceBody(`${projectId}:lore-c`)).toContain('Canonical prose for lore-c.');
    expect(settingAssertCalls).toBe(1);

    // Immediate (<100ms) setting_md mutation must fail closed.
    const settingPath = path.join(projectDir, 'settings', 'lore-b.md');
    writeFileSync(settingPath, settingBody('lore-b', 'Mutated Title'), 'utf8');
    expect(() => scope.assertSourcesCurrent()).toThrow(/setting-link/);
    expect(() => scope.referenceBody(`${projectId}:lore-b`)).toThrow(/setting-link/);

    // Restore setting and verify immediate (<100ms) asset_cards mutation also fails closed.
    writeFileSync(settingPath, settingBody('lore-b', 'Title lore-b'), 'utf8');
    const canonDir = path.join(projectDir, 'canon');
    const candidates = [
      path.join(projectDir, 'project.yaml'),
      ...(() => {
        try {
          return readdirSync(canonDir).map((name) => path.join(canonDir, name));
        } catch {
          return [];
        }
      })(),
    ];
    const targetCardFile = candidates.find((p) => {
      try {
        return readFileSync(p, 'utf8').includes('Character 7');
      } catch {
        return false;
      }
    });
    expect(targetCardFile).toBeDefined();
    const rawCards = readFileSync(targetCardFile!, 'utf8');
    const mutatedCards = rawCards.replace('Character 7', 'Character 7 Mutated');
    expect(mutatedCards).not.toBe(rawCards);
    writeFileSync(targetCardFile!, mutatedCards, 'utf8');
    expect(() => scope.assertSourcesCurrent()).toThrow(
      /read-source-changed:creative-field:asset_cards/,
    );
    expect(() => scope.referenceBody('card-7')).toThrow(/asset-card-source/);
  });

  it('readAssetCardSource reads deep-frozen project.yaml without mutating it', () => {
    const readonlyDoc = readNativeChapterProjectDocumentWithShaReadonly(projectDir);
    expect(Object.isFrozen(readonlyDoc.doc)).toBe(true);
    const source = assetCardSourceModule.readAssetCardSource(projectDir, projectId);
    expect(source.cards).toHaveLength(12);
    expect(source.byId.get('card-1')?.name).toBe('Character 1');
  });

  it('revalidate() catches post-await entrySnapshots drift and worldGenerationSnapshots drift', async () => {
    await reindexAssetCards(projectDir, { force: true });
    let mutateDuringValidate = false;
    let validateCalls = 0;
    const scope = await openAuthorScope(async () => {
      validateCalls += 1;
      if (mutateDuringValidate && validateCalls === 2) {
        getDb()
          .prepare(
            "UPDATE closure_entry SET name = 'Drifted' WHERE project_id = ? AND entry_id = 'card-1'",
          )
          .run(projectId);
      }
    });
    expect((await scope.prepareEntries()).length).toBe(12);
    mutateDuringValidate = true;
    validateCalls = 0;
    await expect(scope.revalidate()).rejects.toThrow(/read-index-changed:card-1/);

    const wgScope = await openAuthorScope();
    (
      wgScope as unknown as { worldGenerationSnapshots: Map<string, string> }
    ).worldGenerationSnapshots.set('ep-1', '"stale-world-gen"');
    await expect(wgScope.revalidate()).rejects.toThrow(/read-dependency-changed:ep-1/);
  });
});
