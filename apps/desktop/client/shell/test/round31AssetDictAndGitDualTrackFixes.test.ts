/**
 * Round 31 (Convergence #27) Regression Suite:
 * 1. [Macro P2-1] `assetIpc.ts` (`asset:list` / `asset:upsert` / `asset:update` / `asset:delete`):
 *    - Enforces authoritative dual-track guard (`resolveProjectEffectiveRatingTrack` + `loadProjectVisualPathAuthorityMap`
 *      + relative path / adult marker detection) when `!allowAdult`.
 *    - Refuses mutating, reindexing, writing, or deleting `adult_only` assets (by `assetId`, `relativePath`, legacy row,
 *      or adult path/tags) with zero existence oracle while keeping benign assets and `adult_native_r18` fully functional.
 * 2. [Macro P2-2] `channelRegistry.ts` + `visualDirectorIpc.ts` + `communityDictionaryDownloader.ts`:
 *    - Upgrades `visualDict:remove-community-pack` `sandboxPolicy` to `'deny-showcase-write'`.
 *    - Enforces `00000` showcase sandbox write denial and authoritative `allowAdult` on `visualDict:list-community-packs`
 *      and `visualDict:remove-community-pack`.
 *    - Under `!allowAdult`, hides installed adult/mixed community packs (zero existence oracle) and returns
 *      `{ removed: false, removedEntries: 0 }` on removal attempts without touching SQLite or cached archive files.
 * 3. [Macro P2-3] `gitIpc.ts` (`git:commit-diff` / `git:file-at-commit` / `git:file-diff-at-commit`):
 *    - Resolves authoritative `resolveProjectEffectiveRatingTrack` on all 3 history read channels.
 *    - Under `!allowAdult`, filters restricted paths (`isRestrictedAdultRelativePath`, current & historical adult chapters,
 *      `settings/chapter-rule-overrides.json`, adult frontmatter blobs), returns `null` (zero existence oracle) on
 *      restricted targets for `git:file-at-commit` & `git:file-diff-at-commit`, and strips inline restricted blocks
 *      (`stripRestrictedTextBlocks`) from normal historical files and diffs.
 */

import fs, { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import git from 'isomorphic-git';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  type CommunityDictionaryPackDescriptor,
  type GitFileDiff,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round31-shell-auth',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const reindexMocks = vi.hoisted(() => ({
  reindexAsset: vi.fn(async () => undefined),
  reindexAssetDelete: vi.fn(async () => undefined),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'userData' ? path.join(TEST_HOME, 'userData') : TEST_HOME),
    isPackaged: false,
    on: vi.fn(),
    once: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })) },
  safeStorage: { isEncryptionAvailable: () => false },
  shell: { trashItem: vi.fn(async () => undefined) },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler);
      },
    ),
    on: vi.fn(),
    once: vi.fn(),
    removeHandler: vi.fn((channel: string) => {
      ipcHandlers.delete(channel);
    }),
  },
}));

vi.mock('../main/db/closureIndexer', () => ({
  reindexAsset: reindexMocks.reindexAsset,
  reindexAssetDelete: reindexMocks.reindexAssetDelete,
}));

import { listAssets, upsertAsset } from '../main/db/assetRepository';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { upsertVisualAsset } from '../main/db/visualRegistryRepository';
import {
  installCommunityPack,
  listCommunityPacks,
  setScopePrefs,
} from '../main/imageStudio/communityDictionaryDownloader';
import { registerAssetIpc } from '../main/ipc/assetIpc';
import { createNode, registerGitIpc, type GitFileAtCommitDetail } from '../main/ipc/gitIpc';
import { allowPath, initProjectsRoot, revokePath } from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_PUBLIC = path.join(DOCS_ROOT, 'Closure', 'r31-book-public');
const PROJ_DUAL = path.join(DOCS_ROOT, 'Closure', 'r31-book-dual');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'r31-book-r18');
const PROJ_SHOWCASE = path.join(DOCS_ROOT, 'Closure', SHOWCASE_SANDBOX_SUBDIR);
const PACK_SOURCE_DIR = path.join(TEST_HOME, 'pack-sources');

const SENDER_PUBLIC = 31001;
const SENDER_DUAL = 31002;
const SENDER_R18 = 31003;
const SENDER_SHOWCASE = 31004;
const SENDER_GLOBAL = 31005;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function seedProject(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapterOverrides?: Record<string, unknown>,
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  if (chapterOverrides) {
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(chapterOverrides),
      'utf-8',
    );
  }
  writeFileSync(path.join(dir, 'project.yaml'), `meta:\n  name: ${path.basename(dir)}\n`, 'utf-8');
}

describe('Round 31 (Convergence #27) Shell assetIpc, communityDictionary & gitIpc Dual-Track Fixes', () => {
  let profileDir = '';
  let pidPublic = '';
  let pidR18 = '';

  beforeAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(PACK_SOURCE_DIR, { recursive: true });

    seedProject(PROJ_PUBLIC, 'public_serialized');
    seedProject(PROJ_DUAL, 'dual_track_hybrid', {
      'ch-pub': { distributionPolicy: { distributionMode: 'public_platform' } },
      'ch-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
    });
    seedProject(PROJ_R18, 'adult_native_r18');
    seedProject(PROJ_SHOWCASE, 'public_serialized');

    initProjectsRoot(DOCS_ROOT);
    allowPath(PROJ_PUBLIC);
    allowPath(PROJ_DUAL);
    allowPath(PROJ_R18);
    allowPath(PROJ_SHOWCASE);

    getDb();
    ensureProject({
      name: 'R31 Public',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_PUBLIC),
      path: path.resolve(PROJ_PUBLIC),
    });
    ensureProject({
      name: 'R31 Dual',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_DUAL),
      path: path.resolve(PROJ_DUAL),
    });
    ensureProject({
      name: 'R31 R18',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_R18),
      path: path.resolve(PROJ_R18),
    });
    pidPublic = getProject(path.resolve(PROJ_PUBLIC))!.projectId;
    pidR18 = getProject(path.resolve(PROJ_R18))!.projectId;
  });

  beforeEach(() => {
    profileDir = fs.mkdtempSync(path.join(TEST_HOME, 'profile-'));
    ipcHandlers.clear();
    watchedBySender.clear();
    reindexMocks.reindexAsset.mockClear();
    reindexMocks.reindexAssetDelete.mockClear();
    watchedBySender.set(SENDER_PUBLIC, PROJ_PUBLIC);
    watchedBySender.set(SENDER_DUAL, PROJ_DUAL);
    watchedBySender.set(SENDER_R18, PROJ_R18);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));
    setScopePrefs({ includeLocalAdultRail: false }, { profileDir });
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
  });

  afterAll(() => {
    closeDb();
    resetSqliteVecState();
    revokePath(PROJ_PUBLIC);
    revokePath(PROJ_DUAL);
    revokePath(PROJ_R18);
    revokePath(PROJ_SHOWCASE);
    rmBestEffort(TEST_HOME);
  });

  it('1. [Macro P2-1] assetIpc blocks adult_only upsert/update/delete & reindex under !allowAdult with zero existence oracle, while allowing benign & adult_native_r18 mutations', async () => {
    // Seed public project with stranded adult assets (matching assetId, mismatched legacy assetId sharing relPath, and adult-path legacy row) + benign asset
    const pubAdultDirectId = 'pub-adult-direct';
    const pubAdultLegacyId = 'pub-adult-legacy-alias';
    const pubAdultPathOnlyId = 'pub-adult-path-only';
    const pubBenignId = 'pub-benign-1';

    upsertVisualAsset({
      assetId: pubAdultDirectId,
      projectId: pidPublic,
      sha256: 'a'.repeat(64),
      relativePath: 'assets/images/stranded-adult.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 16,
      height: 16,
      originKind: 'imported',
      ratingScope: 'adult_only',
    });
    upsertAsset({
      assetId: pubAdultDirectId,
      projectId: pidPublic,
      assetType: 'image',
      assetName: 'Stranded Direct',
      relativePath: 'assets/images/stranded-adult.png',
    });
    upsertAsset({
      assetId: pubAdultLegacyId,
      projectId: pidPublic,
      assetType: 'image',
      assetName: 'Stranded Legacy Alias',
      relativePath: 'assets/images/stranded-adult.png',
    });
    upsertAsset({
      assetId: pubAdultPathOnlyId,
      projectId: pidPublic,
      assetType: 'image',
      assetName: 'Path Only Secret',
      relativePath: 'assets/images/r18/hidden-scene.png',
    });
    upsertAsset({
      assetId: pubBenignId,
      projectId: pidPublic,
      assetType: 'image',
      assetName: 'Bamboo Pavilion',
      relativePath: 'assets/images/bamboo.png',
    });

    // Seed R18 project with an adult_only asset for positive control
    const r18AdultId = 'r18-adult-ok';
    upsertVisualAsset({
      assetId: r18AdultId,
      projectId: pidR18,
      sha256: 'b'.repeat(64),
      relativePath: 'assets/images/r18/portrait.png',
      mimeType: 'image/png',
      byteLength: 128,
      width: 16,
      height: 16,
      originKind: 'imported',
      ratingScope: 'adult_only',
    });
    upsertAsset({
      assetId: r18AdultId,
      projectId: pidR18,
      assetType: 'image',
      assetName: 'R18 Portrait',
      relativePath: 'assets/images/r18/portrait.png',
    });

    registerAssetIpc();
    const assetList = ipcHandlers.get('asset:list')!;
    const assetUpsert = ipcHandlers.get('asset:upsert')!;
    const assetUpdate = ipcHandlers.get('asset:update')!;
    const assetDelete = ipcHandlers.get('asset:delete')!;

    const pubEv = makeMainEvent(SENDER_PUBLIC);
    const r18Ev = makeMainEvent(SENDER_R18);

    // asset:list hides ALL adult rows (including path-only r18/ legacy row) under public_serialized
    const pubListed = (await assetList(pubEv, pidPublic)) as Array<{ assetId: string }>;
    expect(pubListed.map((r) => r.assetId)).toEqual([pubBenignId]);

    // 1a. asset:upsert refused silently (zero existence oracle, 0 DB writes, 0 reindex) for:
    // - existing adult assetId (even with spoofed benign path)
    await expect(
      assetUpsert(pubEv, {
        assetId: pubAdultDirectId,
        projectId: pidPublic,
        assetType: 'image',
        assetName: 'Hijacked Benign Name',
        relativePath: 'assets/images/innocent.png',
      }),
    ).resolves.toBeUndefined();
    // - new assetId pointing to an adult_only relativePath in closure_visual_assets
    await expect(
      assetUpsert(pubEv, {
        assetId: 'pub-new-stealing-rel',
        projectId: pidPublic,
        assetType: 'image',
        assetName: 'Steal Rel',
        relativePath: 'assets/images/stranded-adult.png',
      }),
    ).resolves.toBeUndefined();
    // - new asset at restricted r18/ relativePath or with adult tags/markers
    await expect(
      assetUpsert(pubEv, {
        assetId: 'pub-new-r18-path',
        projectId: pidPublic,
        assetType: 'image',
        assetName: 'Clean Name',
        relativePath: 'assets/images/r18/new-secret.png',
      }),
    ).resolves.toBeUndefined();
    await expect(
      assetUpsert(pubEv, {
        assetId: 'pub-new-nsfw-tag',
        projectId: pidPublic,
        assetType: 'image',
        assetName: 'NSFW Sketch',
        assetGroup: 'r18',
        relativePath: 'assets/images/normal-name.png',
      }),
    ).resolves.toBeUndefined();
    expect(reindexMocks.reindexAsset).not.toHaveBeenCalled();

    // 1b. asset:update refused silently (same `undefined` as non-existent assetId) on adult assets & adult-marker injection
    const missingUpdateRes = await assetUpdate(pubEv, pidPublic, 'does-not-exist', {
      assetName: 'noop',
    });
    expect(missingUpdateRes).toBeUndefined();
    reindexMocks.reindexAsset.mockClear();

    expect(
      await assetUpdate(pubEv, pidPublic, pubAdultDirectId, { assetName: 'Mutated Direct' }),
    ).toBeUndefined();
    expect(
      await assetUpdate(pubEv, pidPublic, pubAdultLegacyId, { assetName: 'Mutated Legacy' }),
    ).toBeUndefined();
    expect(
      await assetUpdate(pubEv, pidPublic, pubAdultPathOnlyId, { assetName: 'Mutated PathOnly' }),
    ).toBeUndefined();
    expect(
      await assetUpdate(pubEv, pidPublic, pubBenignId, { summary: '<!-- ADULT_ONLY --> hidden' }),
    ).toBeUndefined();
    expect(reindexMocks.reindexAsset).not.toHaveBeenCalled();

    // 1c. asset:delete refused silently (same `undefined` as non-existent assetId) on adult assets
    const missingDeleteRes = await assetDelete(pubEv, pidPublic, 'does-not-exist');
    expect(missingDeleteRes).toBeUndefined();
    reindexMocks.reindexAssetDelete.mockClear();

    expect(await assetDelete(pubEv, pidPublic, pubAdultDirectId)).toBeUndefined();
    expect(await assetDelete(pubEv, pidPublic, pubAdultLegacyId)).toBeUndefined();
    expect(await assetDelete(pubEv, pidPublic, pubAdultPathOnlyId)).toBeUndefined();
    expect(reindexMocks.reindexAssetDelete).not.toHaveBeenCalled();

    // Verify ALL stranded adult rows remain completely untouched in SQLite, and unauthorized inserts never landed
    const rawPubRows = listAssets(pidPublic);
    expect(rawPubRows.find((r) => r.assetId === pubAdultDirectId)?.assetName).toBe(
      'Stranded Direct',
    );
    expect(rawPubRows.find((r) => r.assetId === pubAdultLegacyId)?.assetName).toBe(
      'Stranded Legacy Alias',
    );
    expect(rawPubRows.find((r) => r.assetId === pubAdultPathOnlyId)?.assetName).toBe(
      'Path Only Secret',
    );
    expect(rawPubRows.find((r) => r.assetId === pubBenignId)?.summary).toBeUndefined();
    expect(rawPubRows.find((r) => r.assetId === 'pub-new-stealing-rel')).toBeUndefined();
    expect(rawPubRows.find((r) => r.assetId === 'pub-new-r18-path')).toBeUndefined();
    expect(rawPubRows.find((r) => r.assetId === 'pub-new-nsfw-tag')).toBeUndefined();

    // 1d. Positive control under public_serialized: benign upsert/update/delete still succeed
    await assetUpsert(pubEv, {
      assetId: 'pub-benign-2',
      projectId: pidPublic,
      assetType: 'image',
      assetName: 'Autumn Maple',
      relativePath: 'assets/images/autumn-maple.png',
    });
    await assetUpdate(pubEv, pidPublic, 'pub-benign-2', { assetName: 'Autumn Maple Revised' });
    expect(listAssets(pidPublic).find((r) => r.assetId === 'pub-benign-2')?.assetName).toBe(
      'Autumn Maple Revised',
    );
    await assetDelete(pubEv, pidPublic, 'pub-benign-2');
    expect(listAssets(pidPublic).find((r) => r.assetId === 'pub-benign-2')).toBeUndefined();
    expect(reindexMocks.reindexAsset).toHaveBeenCalledTimes(2);
    expect(reindexMocks.reindexAssetDelete).toHaveBeenCalledTimes(1);

    // 1e. Positive control under adult_native_r18: adult asset update & delete succeed
    await assetUpdate(r18Ev, pidR18, r18AdultId, { assetName: 'R18 Portrait Updated' });
    expect(listAssets(pidR18).find((r) => r.assetId === r18AdultId)?.assetName).toBe(
      'R18 Portrait Updated',
    );
    await assetDelete(r18Ev, pidR18, r18AdultId);
    expect(listAssets(pidR18).find((r) => r.assetId === r18AdultId)).toBeUndefined();
  });

  it('2. [Macro P2-2] upgrades visualDict:remove-community-pack to deny-showcase-write and enforces dual-track hiding & zero-oracle removal denial', async () => {
    expect(getIpcChannelPolicy(VISUAL_STUDIO_IPC_CHANNELS.removeCommunityPack)?.sandboxPolicy).toBe(
      'deny-showcase-write',
    );

    const mixedCsv = path.join(PACK_SOURCE_DIR, 'mixed-danbooru.csv');
    writeFileSync(
      mixedCsv,
      'tag,zh,category,post_count,nsfw\ncelestial_pavilion,仙阁,Environment,5000,0\nnsfw_secret_tag,成人密词,Unsorted,4000,1\n',
      'utf-8',
    );
    const cleanCsv = path.join(PACK_SOURCE_DIR, 'clean-custom.csv');
    writeFileSync(
      cleanCsv,
      'tag,zh,category,post_count,nsfw\nink_bamboo_r31,水墨竹影,Environment,3000,0\n',
      'utf-8',
    );

    const adultPackInstall = await installCommunityPack(
      {
        packId: 'a1111-danbooru-full',
        localArchivePath: mixedCsv,
        format: 'csv',
        explicitUserConfirmed: true,
      },
      { profileDir, allowAdult: true },
    );
    expect(adultPackInstall.adultOnlyCount).toBe(1);
    expect(fs.existsSync(adultPackInstall.localArchivePath)).toBe(true);

    const cleanPackInstall = await installCommunityPack(
      {
        packId: 'custom-url',
        localArchivePath: cleanCsv,
        format: 'csv',
        explicitUserConfirmed: true,
      },
      { profileDir, allowAdult: false },
    );
    expect(cleanPackInstall.adultOnlyCount).toBe(0);
    expect(cleanPackInstall.generalCount).toBe(1);

    const dispose = registerVisualDirectorIpc({ profileDir });
    try {
      const listPacks = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.listCommunityPacks)!;
      const removePack = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.removeCommunityPack)!;

      // 2a. 00000 showcase sandbox rejects removal (both object & bare string payload)
      await expect(
        removePack(makeMainEvent(SENDER_SHOWCASE), { packId: 'custom-url' }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
      await expect(
        removePack(makeMainEvent(SENDER_SHOWCASE), 'a1111-danbooru-full'),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      // 2b. Under !allowAdult (public_serialized, dual_track public chapter, showcase, global with includeLocalAdultRail=false):
      // adult/mixed pack `a1111-danbooru-full` appears completely uninstalled (zero existence oracle);
      // pure-general `custom-url` remains visible as installed.
      for (const [ev, payload] of [
        [makeMainEvent(SENDER_PUBLIC), {}],
        [makeMainEvent(SENDER_DUAL), { chapterId: 'ch-pub' }],
        [makeMainEvent(SENDER_SHOWCASE), {}],
        [makeMainEvent(SENDER_GLOBAL), {}],
      ] as const) {
        const listed = (await listPacks(ev, payload)) as CommunityDictionaryPackDescriptor[];
        const adultPackView = listed.find((p) => p.id === 'a1111-danbooru-full')!;
        expect(adultPackView.installed).toBe(false);
        expect(adultPackView.entryCount).toBe(0);
        expect(adultPackView.enabled).toBe(false);
        expect(adultPackView.installedAt).toBeUndefined();

        const cleanPackView = listed.find((p) => p.id === 'custom-url')!;
        expect(cleanPackView.installed).toBe(true);
        expect(cleanPackView.entryCount).toBe(1);
        expect(cleanPackView.enabled).toBe(true);
      }

      // 2c. Zero existence oracle on removeCommunityPack under !allowAdult:
      // removing installed adult pack returns exact same `{ removed: false, removedEntries: 0 }` as uninstalled `dso-zh-full`
      const pubEv = makeMainEvent(SENDER_PUBLIC);
      expect(await removePack(pubEv, { packId: 'dso-zh-full' })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await removePack(pubEv, { packId: 'a1111-danbooru-full' })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await removePack(pubEv, 'a1111-danbooru-full')).toEqual({
        removed: false,
        removedEntries: 0,
      });

      // Adult pack DB row & cached archive file MUST be completely untouched
      expect(
        listCommunityPacks({ profileDir, allowAdult: true }).find(
          (p) => p.id === 'a1111-danbooru-full',
        )?.installed,
      ).toBe(true);
      expect(fs.existsSync(adultPackInstall.localArchivePath)).toBe(true);

      // Pure-general `custom-url` pack CAN still be removed under public_serialized
      expect(await removePack(pubEv, { packId: 'custom-url' })).toEqual({
        removed: true,
        removedEntries: 1,
      });

      // 2d. Positive controls under dual_track adult chapter & adult_native_r18:
      const dualAdultListed = (await listPacks(makeMainEvent(SENDER_DUAL), {
        chapterId: 'ch-r18',
      })) as CommunityDictionaryPackDescriptor[];
      expect(dualAdultListed.find((p) => p.id === 'a1111-danbooru-full')?.installed).toBe(true);

      const r18Listed = (await listPacks(
        makeMainEvent(SENDER_R18),
        {},
      )) as CommunityDictionaryPackDescriptor[];
      expect(r18Listed.find((p) => p.id === 'a1111-danbooru-full')?.entryCount).toBe(2);

      expect(
        await removePack(makeMainEvent(SENDER_R18), { packId: 'a1111-danbooru-full' }),
      ).toEqual({
        removed: true,
        removedEntries: 2,
      });
      expect(fs.existsSync(adultPackInstall.localArchivePath)).toBe(false);
    } finally {
      dispose();
    }
  });

  it('3. [Macro P2-3] gitIpc filters restricted historical paths/frontmatter, preserves zero existence oracle, and sanitizes inline adult blocks under !allowAdult', async () => {
    // Initialize public_serialized Git repo (!allowAdult — strictly Fail-Closed even for author UI;
    // dual_track_hybrid unlocks book-level author UI management via canManageAuthorDualTrackProject)
    await git.init({ fs, dir: PROJ_PUBLIC, defaultBranch: 'main' });
    mkdirSync(path.join(PROJ_PUBLIC, 'settings', 'r18'), { recursive: true });
    mkdirSync(path.join(PROJ_PUBLIC, 'notes'), { recursive: true });

    // Commit 1: includes benign chapter (with inline adult blocks), current adult chapter, historical adult chapter,
    // r18/ path file, and adult-frontmatter note
    writeFileSync(
      path.join(PROJ_PUBLIC, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-pub': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
        'ch-hist-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      }),
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-pub.md'),
      '# 公开第一章\n月落乌啼霜满天。\n<!-- ADULT_ONLY -->\nR18_INLINE_SECRET_V1\n<!-- /ADULT_ONLY -->\n江枫渔火对愁眠。\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-r18.md'),
      '# 暗线成人章\nR18_CURRENT_CHAPTER_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-hist-r18.md'),
      '# 历史已删成人章\nR18_HISTORICAL_CHAPTER_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'settings', 'r18', 'secret.md'),
      '# 成人设定\nR18_PATH_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'fm-adult.md'),
      '---\nrating_scope: adult_only\n---\n# 前言密档\nR18_FRONTMATTER_SECRET\n',
      'utf-8',
    );
    const c1 = (await createNode(PROJ_PUBLIC, 'c1-seed')).oid;

    // Commit 2: edit ch-pub (both visible & inline adult), edit r18/secret.md, delete ch-hist-r18 and remove it from overrides
    writeFileSync(
      path.join(PROJ_PUBLIC, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-pub': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      }),
      'utf-8',
    );
    fs.rmSync(path.join(PROJ_PUBLIC, 'chapters', 'ch-hist-r18.md'));
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-pub.md'),
      '# 公开第一章\n月落乌啼霜满天（修订版）。\n<!-- ADULT_ONLY -->\nR18_INLINE_SECRET_V2\n<!-- /ADULT_ONLY -->\n<adult_only>XML_ADULT_SECRET_V2</adult_only>\n江枫渔火对愁眠。\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'settings', 'r18', 'secret.md'),
      '# 成人设定\nR18_PATH_SECRET_V2\n',
      'utf-8',
    );
    const c2 = (await createNode(PROJ_PUBLIC, 'c2-revise')).oid;

    // Commit 3: modify ONLY the inline adult block inside ch-pub (zero visible diff under !allowAdult)
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-pub.md'),
      '# 公开第一章\n月落乌啼霜满天（修订版）。\n<!-- ADULT_ONLY -->\nR18_INLINE_SECRET_V3_ONLY\n<!-- /ADULT_ONLY -->\n<adult_only>XML_ADULT_SECRET_V3_ONLY</adult_only>\n江枫渔火对愁眠。\n',
      'utf-8',
    );
    const c3 = (await createNode(PROJ_PUBLIC, 'c3-adult-inline-only')).oid;

    // Also initialize R18 repo for positive control
    await git.init({ fs, dir: PROJ_R18, defaultBranch: 'main' });
    mkdirSync(path.join(PROJ_R18, 'settings', 'r18'), { recursive: true });
    writeFileSync(
      path.join(PROJ_R18, 'settings', 'r18', 'secret.md'),
      'R18_ALLOWED_CONTENT\n',
      'utf-8',
    );
    const r18C1 = (await createNode(PROJ_R18, 'r18-seed')).oid;

    registerGitIpc();
    const commitDiff = ipcHandlers.get('git:commit-diff')!;
    const fileAtCommit = ipcHandlers.get('git:file-at-commit')!;
    const fileDiffAtCommit = ipcHandlers.get('git:file-diff-at-commit')!;

    const pubEv = makeMainEvent(SENDER_PUBLIC);
    const r18Ev = makeMainEvent(SENDER_R18);

    // 3a. git:commit-diff under !allowAdult filters out ALL restricted files (r18 path, current adult chapter,
    // historical adult chapter, adult frontmatter note, chapter-rule-overrides.json)
    const c1Diffs = (await commitDiff(pubEv, PROJ_PUBLIC, c1)) as GitFileDiff[];
    const c1Paths = c1Diffs.map((d) => d.filepath);
    expect(c1Paths).toContain('chapters/ch-pub.md');
    expect(c1Paths).not.toContain('chapters/ch-r18.md');
    expect(c1Paths).not.toContain('chapters/ch-hist-r18.md');
    expect(c1Paths).not.toContain('settings/r18/secret.md');
    expect(c1Paths).not.toContain('notes/fm-adult.md');
    expect(c1Paths).not.toContain('settings/chapter-rule-overrides.json');

    const c2Diffs = (await commitDiff(pubEv, PROJ_PUBLIC, c2)) as GitFileDiff[];
    expect(c2Diffs.map((d) => d.filepath)).toEqual(['chapters/ch-pub.md']);

    // Commit 3 changed ONLY inline adult blocks -> completely hidden from all-ages commit diff!
    const c3Diffs = (await commitDiff(pubEv, PROJ_PUBLIC, c3)) as GitFileDiff[];
    expect(c3Diffs).toEqual([]);

    // 3b. git:file-at-commit & git:file-diff-at-commit return `null` (zero existence oracle) for all restricted targets
    const missingPlain = await fileAtCommit(pubEv, PROJ_PUBLIC, c1, 'chapters/does-not-exist.md');
    const missingDiff = await fileDiffAtCommit(pubEv, {
      projectPath: PROJ_PUBLIC,
      oid: c1,
      filepath: 'chapters/does-not-exist.md',
    });
    expect(missingPlain).toBeNull();
    expect(missingDiff).toBeNull();

    for (const restrictedPath of [
      'chapters/ch-r18.md',
      'chapters/ch-hist-r18.md',
      'settings/r18/secret.md',
      'notes/fm-adult.md',
      'settings/chapter-rule-overrides.json',
    ]) {
      expect(
        await fileAtCommit(pubEv, PROJ_PUBLIC, c1, restrictedPath),
        `plain:${restrictedPath}`,
      ).toBeNull();
      expect(
        await fileAtCommit(pubEv, {
          projectPath: PROJ_PUBLIC,
          oid: c1,
          filepath: restrictedPath,
          includeDiff: true,
        }),
        `objDiff:${restrictedPath}`,
      ).toBeNull();
      expect(
        await fileDiffAtCommit(pubEv, {
          projectPath: PROJ_PUBLIC,
          oid: c1,
          filepath: restrictedPath,
        }),
        `fileDiff:${restrictedPath}`,
      ).toBeNull();
    }

    // 3c. Normal file with inline restricted blocks is sanitized across content, parentContent, and unifiedDiff
    const chPubPlain = (await fileAtCommit(pubEv, PROJ_PUBLIC, c2, 'chapters/ch-pub.md')) as string;
    expect(chPubPlain).toContain('月落乌啼霜满天（修订版）。');
    expect(chPubPlain).toContain('江枫渔火对愁眠。');
    expect(chPubPlain).not.toContain('R18_INLINE_SECRET_V2');
    expect(chPubPlain).not.toContain('XML_ADULT_SECRET_V2');

    const chPubDiff = (await fileDiffAtCommit(pubEv, {
      projectPath: PROJ_PUBLIC,
      oid: c2,
      filepath: 'chapters/ch-pub.md',
    })) as GitFileAtCommitDetail;
    expect(chPubDiff).not.toBeNull();
    expect(chPubDiff.status).toBe('modified');
    expect(chPubDiff.content).toContain('月落乌啼霜满天（修订版）。');
    expect(chPubDiff.content).not.toContain('R18_INLINE_SECRET_V2');
    expect(chPubDiff.content).not.toContain('XML_ADULT_SECRET_V2');
    expect(chPubDiff.parentContent).toContain('月落乌啼霜满天。');
    expect(chPubDiff.parentContent).not.toContain('R18_INLINE_SECRET_V1');
    expect(chPubDiff.unifiedDiff).toContain('+月落乌啼霜满天（修订版）。');
    expect(chPubDiff.unifiedDiff).not.toContain('R18_INLINE_SECRET');
    expect(chPubDiff.unifiedDiff).not.toContain('XML_ADULT_SECRET');

    // 3d. Positive control under adult_native_r18: full historical read & diff remain accessible
    const r18Diffs = (await commitDiff(r18Ev, PROJ_R18, r18C1)) as GitFileDiff[];
    expect(r18Diffs.map((d) => d.filepath)).toContain('settings/r18/secret.md');
    const r18Plain = await fileAtCommit(r18Ev, PROJ_R18, r18C1, 'settings/r18/secret.md');
    expect(r18Plain).toContain('R18_ALLOWED_CONTENT');
    const r18Detail = (await fileDiffAtCommit(r18Ev, {
      projectPath: PROJ_R18,
      oid: r18C1,
      filepath: 'settings/r18/secret.md',
    })) as GitFileAtCommitDetail;
    expect(r18Detail?.content).toContain('R18_ALLOWED_CONTENT');
  });

  it('4. [Review P1 + Nit-2] gitIpc blocks historical project.yaml adult YAML variants/deleted cards, Round 31 Markdown frontmatter variants/malformed YAML, nested distributionPolicy chapters & NUL-ASCII binary blobs', async () => {
    await git.init({ fs, dir: PROJ_PUBLIC, defaultBranch: 'main' });
    mkdirSync(path.join(PROJ_PUBLIC, 'notes'), { recursive: true });
    mkdirSync(path.join(PROJ_PUBLIC, 'assets', 'images'), { recursive: true });

    // Commit 1: historical card-schema with adult customCategory, historical project.yaml with adult cards/chapters
    // (using YAML tags:[r18], track:dual_track_adult, quoted rating_scope:'adult_only', content_rating:{r18:true},
    // nested distributionPolicy chapter, and adult customCategory), plus Round 31 Markdown frontmatter variants & NUL-ASCII binary
    writeFileSync(
      path.join(PROJ_PUBLIC, 'settings', 'card-schema.yaml'),
      'customCategories:\n  - id: secret_bond\n    label: 私密羁绊\n    adultOnly: true\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'project.yaml'),
      [
        'meta:',
        '  name: r31-book-public',
        'novel:',
        '  chapters:',
        '    - id: ch-yaml-dp',
        '      title: 嵌套分发暗章',
        '      distributionPolicy:',
        '        distributionMode: internal_unlocked',
        '      sections:',
        '        - id: s1',
        '          content_file: chapters/ch-yaml-dp-file.md',
        'cards:',
        '  - id: card-tags-r18',
        '    tags: [r18]',
        '    summary: HIST_YAML_TAGS_SECRET',
        '  - id: card-cat-secret',
        '    customCategory: secret_bond',
        '    summary: HIST_YAML_CUSTOM_CAT_SECRET',
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'ch-yaml-dp-file.md'),
      '# 嵌套暗章正文\nHIST_NESTED_DP_CHAPTER_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'md-dual-track-alias.md'),
      '---\nrating_scope: dual_track_adult\n---\nMD_DUAL_TRACK_ALIAS_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'md-comma-tags.md'),
      '---\ntags: 设定, adult_only\n---\nMD_COMMA_TAGS_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'md-malformed-yaml.md'),
      '---\ntags: [magic, r18\n---\nMD_MALFORMED_YAML_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'md-unclosed-fm.md'),
      '---\nrating_scope: dual_track_adult\n\nMD_UNCLOSED_FM_SECRET\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'assets', 'images', 'nul-ascii.bin'),
      Buffer.from('HDR\x00PURE_ASCII_BINARY_BYTES', 'ascii'),
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'notes', 'clean.md'),
      '# 清白笔记\nPUBLIC_SAFE_NOTE\n',
      'utf-8',
    );
    const h1 = (await createNode(PROJ_PUBLIC, 'hist-with-adult-yaml-and-md')).oid;

    // Commit 2: project.yaml with quoted rating_scope & content_rating:{r18:true} & track:dual_track_adult
    writeFileSync(
      path.join(PROJ_PUBLIC, 'project.yaml'),
      [
        'meta:',
        '  name: r31-book-public',
        'cards:',
        '  - id: card-cr',
        '    track: dual_track_adult',
        "    rating_scope: 'adult_only'",
        '    content_rating:',
        '      r18: true',
        '    summary: HIST_YAML_CR_SECRET',
      ].join('\n') + '\n',
      'utf-8',
    );
    const h2 = (await createNode(PROJ_PUBLIC, 'hist-yaml-cr')).oid;

    // Commit 3: clean up project.yaml & remove adult chapter so current disk project.yaml is 100% clean
    writeFileSync(
      path.join(PROJ_PUBLIC, 'project.yaml'),
      'meta:\n  name: r31-book-public\n',
      'utf-8',
    );
    fs.rmSync(path.join(PROJ_PUBLIC, 'chapters', 'ch-yaml-dp-file.md'));
    const h3 = (await createNode(PROJ_PUBLIC, 'clean-disk-now')).oid;

    registerGitIpc();
    const commitDiff = ipcHandlers.get('git:commit-diff')!;
    const fileAtCommit = ipcHandlers.get('git:file-at-commit')!;
    const fileDiffAtCommit = ipcHandlers.get('git:file-diff-at-commit')!;
    const pubEv = makeMainEvent(SENDER_PUBLIC);

    // Commit 1 diff hides historical adult project.yaml, nested distributionPolicy chapter, and all 3 MD variants;
    // keeps clean.md and non-restricted NUL-ASCII binary file
    const h1Diffs = (await commitDiff(pubEv, PROJ_PUBLIC, h1)) as GitFileDiff[];
    const h1Paths = h1Diffs.map((d) => d.filepath);
    expect(h1Paths).toContain('notes/clean.md');
    expect(h1Paths).toContain('assets/images/nul-ascii.bin');
    expect(h1Paths).not.toContain('project.yaml');
    expect(h1Paths).not.toContain('chapters/ch-yaml-dp-file.md');
    expect(h1Paths).not.toContain('notes/md-dual-track-alias.md');
    expect(h1Paths).not.toContain('notes/md-comma-tags.md');
    expect(h1Paths).not.toContain('notes/md-malformed-yaml.md');
    expect(h1Paths).not.toContain('notes/md-unclosed-fm.md');

    // Commit 2 & Commit 3 diffs also hide project.yaml (parent or current blob carries adult YAML signal)
    expect(
      ((await commitDiff(pubEv, PROJ_PUBLIC, h2)) as GitFileDiff[]).map((d) => d.filepath),
    ).not.toContain('project.yaml');
    expect(
      ((await commitDiff(pubEv, PROJ_PUBLIC, h3)) as GitFileDiff[]).map((d) => d.filepath),
    ).not.toContain('project.yaml');
    expect(
      ((await commitDiff(pubEv, PROJ_PUBLIC, h3)) as GitFileDiff[]).map((d) => d.filepath),
    ).not.toContain('chapters/ch-yaml-dp-file.md');

    // Zero existence oracle (`null`) for all restricted historical targets across plain & diff reads
    for (const [oid, fp] of [
      [h1, 'project.yaml'],
      [h2, 'project.yaml'],
      [h1, 'chapters/ch-yaml-dp-file.md'],
      [h1, 'notes/md-dual-track-alias.md'],
      [h1, 'notes/md-comma-tags.md'],
      [h1, 'notes/md-malformed-yaml.md'],
      [h1, 'notes/md-unclosed-fm.md'],
    ] as const) {
      expect(await fileAtCommit(pubEv, PROJ_PUBLIC, oid, fp), `plain:${fp}`).toBeNull();
      expect(
        await fileDiffAtCommit(pubEv, { projectPath: PROJ_PUBLIC, oid, filepath: fp }),
        `diff:${fp}`,
      ).toBeNull();
    }

    // Nit-2: NUL-containing pure-ASCII binary blob is treated as binary (`text: null`) -> `null` on text read
    expect(await fileAtCommit(pubEv, PROJ_PUBLIC, h1, 'assets/images/nul-ascii.bin')).toBeNull();
    // Clean historical note & clean Commit 3 project.yaml plain read (no adult content at h3) work cleanly
    expect(await fileAtCommit(pubEv, PROJ_PUBLIC, h1, 'notes/clean.md')).toContain(
      'PUBLIC_SAFE_NOTE',
    );
    expect(await fileAtCommit(pubEv, PROJ_PUBLIC, h3, 'project.yaml')).toContain('r31-book-public');
    // Commit 3 diff on project.yaml still returns null because parent h2 blob was adult-restricted!
    expect(
      await fileDiffAtCommit(pubEv, {
        projectPath: PROJ_PUBLIC,
        oid: h3,
        filepath: 'project.yaml',
      }),
    ).toBeNull();
  });
});
