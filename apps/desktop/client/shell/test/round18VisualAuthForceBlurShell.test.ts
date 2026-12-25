/**
 * Round 18 (P1 #14) Regression Suite:
 * 1. [Macro P1-1] Visual IPC sender project-scope binding across all 10 visual channels,
 *    `visual-publish:run` outputDir project-boundary & internal-metadata guard, and
 *    `visual-studio:assets-list(migrateLegacy)` 00000 sandbox & writable-path block.
 * 2. [Micro P1 #3] Full-chain `blurOverride === 'force_blur'` public-export interception
 *    in `visualDiskScanAuthority`, `manuscriptExportVisuals`, and `visualDirectorIpc`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { VISUAL_STUDIO_IPC_CHANNELS } from '@closure/shared-contracts';
import { buildSyntheticPngWithTextChunks } from '@closure/shared-contracts/server';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round18-vis-auth',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);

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

import { closeDb, getDb } from '../main/db/index';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  getProject,
  registerEphemeralShowcaseProject,
} from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { listVisualAssets, upsertVisualAsset } from '../main/db/visualRegistryRepository';
import {
  buildExportVisualPreflightReport,
  buildManuscriptVisualExport,
  type BuildManuscriptVisualExportResult,
} from '../main/fs/manuscriptExportVisuals';
import {
  authorizePosterAvatarPath,
  enforceAuthoritativeExportVisualBindings,
  loadProjectVisualPathAuthorityMap,
} from '../main/imageStudio/visualDiskScanAuthority';
import type { RunVisualPublishPipelineResult } from '../main/imageStudio/visualPublishService';
import {
  allowPath,
  allowReadableStaticRoot,
  initProjectsRoot,
  revokePath,
  revokeReadableStaticRoot,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_A = path.join(DOCS_ROOT, 'Closure', 'r18-book-all-ages');
const PROJ_B = path.join(DOCS_ROOT, 'Closure', 'r18-book-r18');
const PROJ_HYB = path.join(DOCS_ROOT, 'Closure', 'r18-book-hybrid');
const PROJ_SHOWCASE = path.join(
  DOCS_ROOT,
  'Closure',
  'showcase-sandbox',
  'magical-girl-rice-shower',
);
const READONLY_STATIC_DIR = path.join(TEST_HOME, 'readonly-static-r18');

const SENDER_A = 18001;
const SENDER_B = 18002;
const SENDER_HYB = 18003;
const SENDER_SHOWCASE = 18004;
const SENDER_UNBOUND = 18005;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function makePng(tag: string, width = 16, height = 16): Buffer {
  return Buffer.from(
    buildSyntheticPngWithTextChunks(width, height, [
      { kind: 'tEXt', keyword: 'Description', text: tag },
    ]),
  );
}

function writeBook(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
) {
  fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'images', 'covers'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.closure'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.orison'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  fs.writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  name: ${path.basename(dir)}\n`,
    'utf-8',
  );
}

function seedAsset(
  projectId: string,
  projectDir: string,
  relPath: string,
  opts: {
    assetId?: string;
    ratingScope?: 'general' | 'adult_only';
    blurOverride?: 'auto' | 'force_blur' | 'force_clear';
    deduplicateBySha256?: boolean;
  } = {},
) {
  const abs = path.join(projectDir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const bytes = makePng(
    `${projectId}:${relPath}:${opts.assetId ?? ''}:${opts.blurOverride ?? 'auto'}`,
  );
  fs.writeFileSync(abs, bytes);
  return upsertVisualAsset({
    ...(opts.assetId ? { assetId: opts.assetId } : {}),
    projectId,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    relativePath: relPath,
    mimeType: 'image/png',
    byteLength: bytes.byteLength,
    width: 16,
    height: 16,
    originKind: 'generated',
    ratingScope: opts.ratingScope ?? 'general',
    blurOverride: opts.blurOverride ?? 'auto',
    deduplicateBySha256: opts.deduplicateBySha256 ?? false,
  }).asset;
}

describe.skipIf(!sqliteUsable)(
  'Round 18 (P1 #14) — Visual IPC Scope/Path Guards & Full-Chain force_blur Blocking',
  () => {
    let pidA = '';
    let pidB = '';
    let pidHyb = '';
    let disposeVisual: (() => void) | null = null;

    beforeAll(() => {
      closeDb();
      resetSqliteVecState();
      rmBestEffort(TEST_HOME);
      fs.mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
      fs.mkdirSync(READONLY_STATIC_DIR, { recursive: true });
      initProjectsRoot(DOCS_ROOT);

      writeBook(PROJ_A, 'public_serialized');
      writeBook(PROJ_B, 'adult_native_r18');
      writeBook(PROJ_HYB, 'dual_track_hybrid');
      writeBook(PROJ_SHOWCASE, 'public_serialized');

      allowPath(PROJ_A);
      allowPath(PROJ_B);
      allowPath(PROJ_HYB);
      allowReadableStaticRoot(PROJ_SHOWCASE);
      allowReadableStaticRoot(READONLY_STATIC_DIR);

      ensureProject({
        name: 'R18BookA',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_A),
        path: path.resolve(PROJ_A),
      });
      ensureProject({
        name: 'R18BookB',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_B),
        path: path.resolve(PROJ_B),
      });
      ensureProject({
        name: 'R18BookHyb',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_HYB),
        path: path.resolve(PROJ_HYB),
      });
      pidA = getProject(path.resolve(PROJ_A))!.projectId;
      pidB = getProject(path.resolve(PROJ_B))!.projectId;
      pidHyb = getProject(path.resolve(PROJ_HYB))!.projectId;
    });

    afterAll(() => {
      registerShowcaseSenderProjectResolver(null);
      clearEphemeralShowcaseProject();
      closeDb();
      resetSqliteVecState();
      revokePath(PROJ_A);
      revokePath(PROJ_B);
      revokePath(PROJ_HYB);
      revokeReadableStaticRoot(PROJ_SHOWCASE);
      revokeReadableStaticRoot(READONLY_STATIC_DIR);
      rmBestEffort(TEST_HOME);
    });

    beforeEach(() => {
      ipcHandlers.clear();
      watchedBySender.clear();
      watchedBySender.set(SENDER_A, PROJ_A);
      watchedBySender.set(SENDER_B, PROJ_B);
      watchedBySender.set(SENDER_HYB, PROJ_HYB);
      watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
      registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));
      registerEphemeralShowcaseProject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        name: '示范书',
        type: 'novel',
        localFingerprint: PROJ_SHOWCASE,
        path: PROJ_SHOWCASE,
        identityBackfillPending: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const db = getDb();
      db.exec('DELETE FROM closure_visual_asset_uses');
      db.exec('DELETE FROM closure_visual_derivations');
      db.exec('DELETE FROM closure_visual_assets');

      disposeVisual = registerVisualDirectorIpc({
        profileDir: path.join(TEST_HOME, 'userData'),
        renderPosterImage: async ({ spec }) => ({
          bytes: makePng('poster-rendered', 16, 16),
          width: 16,
          height: 16,
          mimeType: spec.format === 'jpeg' ? 'image/jpeg' : 'image/png',
        }),
      });
    });

    afterEach(() => {
      disposeVisual?.();
      disposeVisual = null;
      registerShowcaseSenderProjectResolver(null);
      clearEphemeralShowcaseProject();
    });

    it('[Macro P1-1] visual-publish:run enforces sender project scope, project containment, and internal metadata path blocking', async () => {
      const assetA = seedAsset(pidA, PROJ_A, 'assets/images/safe-a.png');
      const assetB = seedAsset(pidB, PROJ_B, 'assets/images/safe-b.png');
      const publishRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
      const evA = makeMainEvent(SENDER_A);
      const evShowcase = makeMainEvent(SENDER_SHOWCASE);

      const makeReq = (projectId: string, assetId: string, outputDir: string, jobId: string) => ({
        jobId,
        projectId,
        sourceAssetIds: [assetId],
        useHardlinkStaging: true,
        detachBeforeWrite: true,
        metadataPolicy: 'wipe_all_for_public_release' as const,
        outputFormat: 'png' as const,
        renameSegments: [{ kind: 'sequence' as const, padWidth: 3 }],
        outputDir,
      });

      // 1. Cross-project attacks from Window A targeting Book B rejected
      await expect(
        publishRun(evA, {
          projectPath: PROJ_B,
          request: makeReq(
            pidB,
            assetB.assetId,
            path.join(PROJ_B, 'exports', 'hijack-1'),
            'r18-pub-x1',
          ),
        }),
      ).rejects.toThrow(/VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN/);

      await expect(
        publishRun(evA, {
          projectPath: PROJ_A,
          request: makeReq(
            pidB,
            assetB.assetId,
            path.join(PROJ_A, 'exports', 'hijack-2'),
            'r18-pub-x2',
          ),
        }),
      ).rejects.toThrow(/VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN/);

      await expect(
        publishRun(evA, {
          projectId: pidB,
          projectPath: PROJ_A,
          request: makeReq(
            pidA,
            assetA.assetId,
            path.join(PROJ_A, 'exports', 'hijack-3'),
            'r18-pub-x3',
          ),
        }),
      ).rejects.toThrow(/VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN/);

      // 2. Showcase 00000 window spoofing Book A rejected by sandbox guard
      await expect(
        publishRun(evShowcase, {
          projectPath: PROJ_A,
          request: makeReq(
            pidA,
            assetA.assetId,
            path.join(PROJ_A, 'exports', 'sc-hijack'),
            'r18-pub-sc',
          ),
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);

      // 3. outputDir escaping into another book (Book B) rejected
      const crossBookOut = path.join(PROJ_B, 'exports', 'cross-book-drop');
      await expect(
        publishRun(evA, {
          projectPath: PROJ_A,
          request: makeReq(pidA, assetA.assetId, crossBookOut, 'r18-pub-other-book'),
        }),
      ).rejects.toThrow(/escapes project directory/i);
      expect(fs.existsSync(crossBookOut)).toBe(false);

      // 4. outputDir targeting internal project metadata (.git / .closure / .orison / Windows trailing-dot variant) rejected
      for (const badSub of [
        path.join(PROJ_A, '.git', 'hooks'),
        path.join(PROJ_A, '.closure', 'poison'),
        path.join(PROJ_A, '.orison', 'poison'),
        path.join(PROJ_A, '.GIT.', 'hooks'),
      ]) {
        await expect(
          publishRun(evA, {
            projectPath: PROJ_A,
            request: makeReq(pidA, assetA.assetId, badSub, `r18-pub-meta-${path.basename(badSub)}`),
          }),
        ).rejects.toThrow(/internal project metadata/i);
        expect(fs.existsSync(badSub)).toBe(false);
      }

      // 5. Symlink/junction inside Book A pointing to Book B rejected
      const symEscapeDir = path.join(PROJ_A, 'exports', 'sym-to-b');
      fs.mkdirSync(path.dirname(symEscapeDir), { recursive: true });
      let symCreated = false;
      try {
        fs.symlinkSync(PROJ_B, symEscapeDir, process.platform === 'win32' ? 'junction' : 'dir');
        symCreated = true;
      } catch {
        // OS without symlink/junction permission
      }
      if (symCreated) {
        await expect(
          publishRun(evA, {
            projectPath: PROJ_A,
            request: makeReq(pidA, assetA.assetId, path.join(symEscapeDir, 'drop'), 'r18-pub-sym'),
          }),
        ).rejects.toThrow(/escapes project directory/i);
        fs.unlinkSync(symEscapeDir);
      }

      // 6. Legitimate same-project publish inside `<projectPath>/exports/visuals` succeeds
      const okOut = path.join(PROJ_A, 'exports', 'visuals-ok');
      const res = (await publishRun(evA, {
        projectPath: PROJ_A,
        bookTitle: '合法书',
        request: makeReq(pidA, assetA.assetId, okOut, 'r18-pub-ok'),
      })) as RunVisualPublishPipelineResult;
      expect(res.artifacts).toHaveLength(1);
      expect(fs.existsSync(res.artifacts[0]!.outputPath)).toBe(true);
    });

    it('[Macro P1-1] visual-studio:assets-list enforces sender binding & blocks 00000 migrateLegacy cross-book SQLite writes', async () => {
      // Seed a legacy maps/atlas.json entry in Book B that migrateLegacy would write into SQLite
      const legacyMapAbs = path.join(PROJ_B, 'maps', 'assets', 'legacy-map-b.png');
      fs.mkdirSync(path.dirname(legacyMapAbs), { recursive: true });
      fs.writeFileSync(legacyMapAbs, makePng('legacy-map-b'));
      fs.writeFileSync(
        path.join(PROJ_B, 'maps', 'atlas.json'),
        JSON.stringify({
          assets: {
            'legacy-map-asset-b': {
              assetId: 'legacy-map-asset-b',
              relativePath: 'assets/legacy-map-b.png',
            },
          },
          maps: {},
        }),
        'utf-8',
      );

      const assetsList = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetsList)!;
      const evA = makeMainEvent(SENDER_A);
      const evB = makeMainEvent(SENDER_B);
      const evShowcase = makeMainEvent(SENDER_SHOWCASE);
      const evUnbound = makeMainEvent(SENDER_UNBOUND);

      // 1. Showcase 00000 window trying migrateLegacy against Book B MUST be blocked with zero SQLite writes
      await expect(
        assetsList(evShowcase, { projectId: pidB, projectPath: PROJ_B, migrateLegacy: true }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
      expect(listVisualAssets(pidB)).toHaveLength(0);

      // 2. Showcase 00000 window listing Book B without migrateLegacy blocked by sender binding
      await expect(assetsList(evShowcase, { projectId: pidB })).rejects.toThrow(
        /VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/,
      );

      // 3. Window A listing or migrating Book B blocked by sender binding
      await expect(
        assetsList(evA, { projectId: pidB, projectPath: PROJ_B, migrateLegacy: true }),
      ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
      expect(listVisualAssets(pidB)).toHaveLength(0);

      // 4. Unbound sender calling migrateLegacy on a readable-only static root rejected by assertWritableSafePath
      await expect(
        assetsList(evUnbound, {
          projectId: 'unregistered-ro',
          projectPath: READONLY_STATIC_DIR,
          migrateLegacy: true,
        }),
      ).rejects.toThrow(/outside writable scope/i);

      // 5. Legitimate 00000 showcase read-only hydration (even with migrateLegacy: true) skips migration & succeeds
      const scList = (await assetsList(evShowcase, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        projectPath: PROJ_SHOWCASE,
        migrateLegacy: true,
      })) as { assets: unknown[]; migration?: unknown };
      expect(Array.isArray(scList.assets)).toBe(true);
      expect(scList.migration).toBeUndefined();

      // 6. Legitimate Book B window succeeds and migrates its own legacy atlas asset
      const bList = (await assetsList(evB, {
        projectId: pidB,
        projectPath: PROJ_B,
        migrateLegacy: true,
      })) as { assets: Array<{ relativePath: string }>; migration?: { migratedAssets: number } };
      expect(bList.migration?.migratedAssets).toBeGreaterThanOrEqual(1);
      expect(bList.assets.some((a) => a.relativePath.includes('legacy-map-b.png'))).toBe(true);
    });

    it('[Macro P1-1] enforces sender project scope across asset-detail, asset-import, style-explore-{run,review,branch}, publish-export-poster, and visual-export:{preflight,build-bundle}', async () => {
      const assetB = seedAsset(pidB, PROJ_B, 'assets/images/detail-b.png');
      const evA = makeMainEvent(SENDER_A);
      const evB = makeMainEvent(SENDER_B);
      const evShowcase = makeMainEvent(SENDER_SHOWCASE);

      const assetDetail = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetDetail)!;
      const assetImport = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetImport)!;
      const styleExploreRun = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.styleExploreRun)!;
      const styleExploreReview = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.styleExploreReview)!;
      const styleExploreBranch = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.styleExploreBranch)!;
      const exportPoster = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishExportPoster)!;
      const exportPreflight = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualPreflight)!;
      const exportBundle = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;

      // 1. asset-detail (blocks cross-project projectId AND spoofed cross-project projectDir)
      await expect(assetDetail(evA, { projectId: pidB, assetId: assetB.assetId })).rejects.toThrow(
        /VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(
        assetDetail(evA, { projectId: pidA, projectDir: PROJ_B, assetId: assetB.assetId }),
      ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
      await expect(
        assetDetail(evShowcase, { projectId: pidB, assetId: assetB.assetId }),
      ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/);
      expect(
        (
          (await assetDetail(evB, { projectId: pidB, assetId: assetB.assetId })) as {
            asset: { assetId: string } | null;
          }
        ).asset?.assetId,
      ).toBe(assetB.assetId);

      // 2. asset-import
      const importPayloadB = {
        projectId: pidB,
        projectPath: PROJ_B,
        sha256: 'a'.repeat(64),
        relativePath: 'assets/images/injected-b.png',
        mimeType: 'image/png',
        byteLength: 64,
        width: 16,
        height: 16,
      };
      await expect(assetImport(evA, importPayloadB)).rejects.toThrow(
        /VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(assetImport(evShowcase, importPayloadB)).rejects.toThrow(
        /showcase-sandbox-readonly/,
      );
      expect(
        ((await assetImport(evB, importPayloadB)) as { asset: { projectId: string } }).asset
          .projectId,
      ).toBe(pidB);

      // 3. style-explore-{run, review, branch}
      const crossoverBase = {
        requestId: 'r18-explore-req',
        mode: 'deep_evolution',
        familyId: 'family-b',
        rootParentSetId: 'root-gen1-b',
        parents: [
          {
            parentId: 'p1',
            artistWeights: [{ artistId: 'artist_alpha', weight: 0.7, role: 'primary' }],
            preference: 0.9,
            isRootAncestor: true,
          },
          {
            parentId: 'p2',
            artistWeights: [{ artistId: 'artist_beta', weight: 0.5, role: 'companion' }],
            preference: 0.8,
          },
        ],
        samplingConfig: {
          lower: 0.1,
          upper: 1.5,
          mode: 0.5,
          leftDispersion: 0.4,
          rightDispersion: 0.4,
          softBalanceStrength: 0,
          minArtistCount: 2,
          maxArtistCount: 4,
        },
        candidateCount: 2,
      };
      await expect(styleExploreRun(evA, { ...crossoverBase, projectId: pidB })).rejects.toThrow(
        /VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(styleExploreBranch(evA, { ...crossoverBase, projectId: pidB })).rejects.toThrow(
        /VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN/,
      );
      const roundB = (await styleExploreRun(evB, { ...crossoverBase, projectId: pidB })) as {
        roundId: string;
      };
      expect(roundB.roundId).toBeTruthy();

      // Cross-project review by roundId alone (without passing projectId) MUST be blocked!
      await expect(
        styleExploreReview(evA, { roundId: roundB.roundId, candidateId: '0', decision: 'discard' }),
      ).rejects.toThrow(/VISUAL_STYLE_EXPLORE_CROSS_PROJECT_FORBIDDEN/);
      await expect(
        styleExploreReview(evShowcase, {
          roundId: roundB.roundId,
          candidateId: '0',
          decision: 'discard',
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
      expect(
        (await styleExploreReview(evB, {
          roundId: roundB.roundId,
          candidateId: '0',
          decision: 'favorite',
        })) as {
          ok: boolean;
        },
      ).toMatchObject({ ok: true });
      expect(
        (
          (await styleExploreBranch(evB, { ...crossoverBase, projectId: pidB })) as {
            backcross: boolean;
          }
        ).backcross,
      ).toBe(true);

      // 4. publish-export-poster
      const posterSpec = {
        posterKind: 'character_dossier_sheet',
        format: 'png',
        width: 800,
        height: 600,
        includeAvatars: true,
        publicOnlyRedaction: true,
        metadataPolicy: 'wipe_all_for_public_release',
      };
      await expect(
        exportPoster(evA, {
          projectId: pidB,
          projectPath: PROJ_B,
          bookTitle: 'B',
          spec: posterSpec,
        }),
      ).rejects.toThrow(/VISUAL_PUBLISH_CROSS_PROJECT_FORBIDDEN/);
      await expect(
        exportPoster(evShowcase, {
          projectId: pidB,
          projectPath: PROJ_B,
          bookTitle: 'B',
          spec: posterSpec,
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);
      expect(
        (
          (await exportPoster(evB, {
            projectId: pidB,
            projectPath: PROJ_B,
            bookTitle: 'B',
            spec: posterSpec,
          })) as { ok: boolean }
        ).ok,
      ).toBe(true);

      // 5. visual-export:preflight & visual-export:build-bundle
      const exportPayloadB = {
        projectId: pidB,
        projectPath: PROJ_B,
        title: 'Book B',
        format: 'txt',
        chapters: [{ id: 'ch-1', title: '第一章', body: '正文' }],
      };
      await expect(exportPreflight(evA, exportPayloadB)).rejects.toThrow(
        /VISUAL_EXPORT_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(exportPreflight(evShowcase, exportPayloadB)).rejects.toThrow(
        /VISUAL_EXPORT_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(exportBundle(evA, exportPayloadB)).rejects.toThrow(
        /VISUAL_EXPORT_CROSS_PROJECT_FORBIDDEN/,
      );
      await expect(exportBundle(evShowcase, exportPayloadB)).rejects.toThrow(
        /VISUAL_EXPORT_CROSS_PROJECT_FORBIDDEN/,
      );
      expect(
        ((await exportPreflight(evB, exportPayloadB)) as { readyToExport: boolean }).readyToExport,
      ).toBe(true);
      expect(((await exportBundle(evB, exportPayloadB)) as { ok: boolean }).ok).toBe(true);
    });

    it('[Micro P1 #3] loadProjectVisualPathAuthorityMap Fail-Closed merges blur_override and blocks force_blur covers/volumes/illustrations/inline-images in public exports while preserving private full_archive', async () => {
      // 1. Fail-Closed merge across Windows case-variant rows: force_clear + force_blur => force_blur
      const blurCoverA = seedAsset(pidA, PROJ_A, 'assets/images/covers/blur-cover.png', {
        assetId: 'cov-blur-lower',
        blurOverride: 'force_blur',
      });
      seedAsset(pidA, PROJ_A, 'assets/images/covers/Blur-Cover.PNG', {
        assetId: 'cov-blur-upper-clear',
        blurOverride: 'force_clear',
      });
      const volBlurA = seedAsset(pidA, PROJ_A, 'assets/images/vol1-blur.png', {
        blurOverride: 'force_blur',
      });
      const chBlurA = seedAsset(pidA, PROJ_A, 'assets/images/ch1-blur.png', {
        blurOverride: 'force_blur',
      });
      const chSafeA = seedAsset(pidA, PROJ_A, 'assets/images/ch1-safe.png', {
        blurOverride: 'auto',
      });
      seedAsset(pidA, PROJ_A, 'assets/images/inline-blur.png', { blurOverride: 'force_blur' });
      seedAsset(pidA, PROJ_A, 'assets/images/inline-safe.png', { blurOverride: 'auto' });

      const authMapA = loadProjectVisualPathAuthorityMap(pidA);
      expect(authMapA.byRelPath.get('assets/images/covers/blur-cover.png')?.blurOverride).toBe(
        'force_blur',
      );
      expect(authMapA.byAssetId.get(blurCoverA.assetId)?.blurOverride).toBe('force_blur');

      const bindingsA = {
        cover: {
          assetId: blurCoverA.assetId,
          relativePath: 'assets/images/covers/blur-cover.png',
          blurOverride: 'force_clear' as const,
        },
        volumes: [
          {
            volumeId: 'vol-1',
            volumeTitle: '第一卷',
            chapterIds: ['ch-1'],
            cover: {
              assetId: volBlurA.assetId,
              relativePath: volBlurA.relativePath,
              caption: '模糊卷封',
            },
          },
        ],
        chapterIllustrations: [
          {
            chapterId: 'ch-1',
            asset: {
              assetId: chBlurA.assetId,
              relativePath: chBlurA.relativePath,
              caption: '模糊插图',
            },
          },
          {
            chapterId: 'ch-1',
            asset: {
              assetId: chSafeA.assetId,
              relativePath: chSafeA.relativePath,
              caption: '安全插图',
            },
          },
        ],
      };
      const chaptersA = [
        {
          id: 'ch-1',
          title: '第一章',
          body: '正文。\n\n![模糊行内图](assets/images/inline-blur.png)\n\n![安全行内图](assets/images/inline-safe.png)',
        },
      ];

      // 2. enforceAuthoritativeExportVisualBindings strips force_blur in public mode (even if renderer spoofs force_clear/publicOnlyRedaction=false)
      const enforcedPub = enforceAuthoritativeExportVisualBindings({
        projectId: pidA,
        allowAdult: false,
        exportInput: {
          projectPath: PROJ_A,
          exportScope: 'full_archive',
          visualOptions: {
            includeCover: true,
            includeVolumeCovers: true,
            includeChapterIllustrations: true,
            publicOnlyRedaction: false,
          },
          bindings: bindingsA,
          chapters: chaptersA,
        },
      });
      expect(enforcedPub.bindings?.cover).toBeNull();
      expect(enforcedPub.bindings?.volumes?.[0]?.cover).toBeNull();
      expect(enforcedPub.bindings?.chapterIllustrations?.map((i) => i.asset.assetId)).toEqual([
        chSafeA.assetId,
      ]);

      // 3. Direct manuscriptExportVisuals (bypassing enforceAuthoritativeExportVisualBindings) blocks force_blur via checkAuthEntries & inline guard
      const directPreflight = buildExportVisualPreflightReport({
        projectPath: PROJ_A,
        projectId: pidA,
        chapters: chaptersA,
        bindings: bindingsA,
        visualOptions: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: true,
        },
      });
      expect(directPreflight.hasCover).toBe(false);
      expect(directPreflight.volumeCoverCoverage).toEqual({ covered: 0, total: 1 });
      expect(directPreflight.chapterIllustrationCount).toBe(1);
      expect(directPreflight.redactedHiddenCount).toBe(3);
      expect(
        directPreflight.issues.filter((i) => i.code === 'masquerade_spoiler_redacted'),
      ).toHaveLength(3);

      const directPdf = await buildManuscriptVisualExport({
        projectPath: PROJ_A,
        projectId: pidA,
        title: '公开导出防模糊泄露',
        format: 'pdf',
        chapters: chaptersA,
        bindings: bindingsA,
        visualOptions: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: true,
        },
      });
      expect(directPdf.visualBundle.cover).toBeNull();
      expect(directPdf.visualBundle.volumeCovers).toHaveLength(0);
      expect(directPdf.visualBundle.chapterIllustrations.map((i) => i.asset.assetId)).toEqual([
        chSafeA.assetId,
      ]);
      expect(directPdf.html).toContain('安全插图');
      expect(directPdf.html).toContain('安全行内图');
      expect(directPdf.html).not.toContain('模糊卷封');
      expect(directPdf.html).not.toContain('模糊插图');
      expect(directPdf.html).not.toContain('模糊行内图');
      expect(directPdf.embeddedAssetCount).toBe(2);

      // 4. End-to-end IPC visual-export:build-bundle (EPUB3) on hybrid book:
      //    - public_only strips force_blur cover/volume/illustration/inline
      //    - explicit full_archive + publicOnlyRedaction=false preserves force_blur assets!
      const hybBlurCov = seedAsset(pidHyb, PROJ_HYB, 'assets/images/covers/hyb-blur.png', {
        blurOverride: 'force_blur',
      });
      const hybBlurVol = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-vol-blur.png', {
        blurOverride: 'force_blur',
      });
      const hybBlurIll = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-ch-blur.png', {
        blurOverride: 'force_blur',
      });
      const hybSafeIll = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-ch-safe.png', {
        blurOverride: 'auto',
      });
      const hybBindings = {
        cover: { assetId: hybBlurCov.assetId, relativePath: hybBlurCov.relativePath },
        volumes: [
          {
            volumeId: 'v1',
            volumeTitle: '卷一',
            chapterIds: ['ch-1'],
            cover: { assetId: hybBlurVol.assetId, relativePath: hybBlurVol.relativePath },
          },
        ],
        chapterIllustrations: [
          {
            chapterId: 'ch-1',
            asset: { assetId: hybBlurIll.assetId, relativePath: hybBlurIll.relativePath },
          },
          {
            chapterId: 'ch-1',
            asset: { assetId: hybSafeIll.assetId, relativePath: hybSafeIll.relativePath },
          },
        ],
      };
      const buildBundle = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;
      const evHyb = makeMainEvent(SENDER_HYB);

      const hybPublic = (await buildBundle(evHyb, {
        projectId: pidHyb,
        projectPath: PROJ_HYB,
        title: '双轨公开',
        format: 'epub3',
        exportScope: 'public_only',
        chapters: [{ id: 'ch-1', title: '第一章', body: '正文。' }],
        bindings: hybBindings,
        visualOptions: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: true,
        },
      })) as BuildManuscriptVisualExportResult;
      expect(hybPublic.visualBundle.cover).toBeNull();
      expect(hybPublic.visualBundle.volumeCovers).toHaveLength(0);
      expect(hybPublic.visualBundle.chapterIllustrations.map((i) => i.asset.assetId)).toEqual([
        hybSafeIll.assetId,
      ]);
      const pubZip = await JSZip.loadAsync(hybPublic.buffer!);
      expect(Object.keys(pubZip.files).some((k) => k.includes(hybBlurCov.assetId))).toBe(false);

      const hybArchive = (await buildBundle(evHyb, {
        projectId: pidHyb,
        projectPath: PROJ_HYB,
        title: '双轨私档',
        format: 'epub3',
        exportScope: 'full_archive',
        chapters: [{ id: 'ch-1', title: '第一章', body: '正文。' }],
        bindings: hybBindings,
        visualOptions: {
          includeCover: true,
          includeVolumeCovers: true,
          includeChapterIllustrations: true,
          publicOnlyRedaction: false,
        },
      })) as BuildManuscriptVisualExportResult;
      expect(hybArchive.visualBundle.cover?.assetId).toBe(hybBlurCov.assetId);
      expect(hybArchive.visualBundle.volumeCovers.map((v) => v.asset.assetId)).toEqual([
        hybBlurVol.assetId,
      ]);
      expect(hybArchive.visualBundle.chapterIllustrations.map((i) => i.asset.assetId)).toEqual([
        hybBlurIll.assetId,
        hybSafeIll.assetId,
      ]);
    });

    it('[Micro P1 #3] authorizePosterAvatarPath & visual-publish:export-poster block force_blur avatars on public release and retain them on private archive', async () => {
      const blurAvatarA = seedAsset(pidA, PROJ_A, 'assets/images/char-blur-a.png', {
        blurOverride: 'force_blur',
      });
      const safeAvatarA = seedAsset(pidA, PROJ_A, 'assets/images/char-safe-a.png', {
        blurOverride: 'auto',
      });
      const blurAvatarB = seedAsset(pidB, PROJ_B, 'assets/images/char-blur-b.png', {
        blurOverride: 'force_blur',
      });
      const safeAvatarB = seedAsset(pidB, PROJ_B, 'assets/images/char-safe-b.png', {
        blurOverride: 'auto',
      });

      const authB = loadProjectVisualPathAuthorityMap(pidB);
      // Direct authorizePosterAvatarPath matrix
      expect(
        authorizePosterAvatarPath({
          projectPath: PROJ_B,
          allowAdult: false,
          publicOnlyRedaction: false,
          authority: authB,
          relativePath: blurAvatarB.relativePath,
          assetId: blurAvatarB.assetId,
        }),
      ).toBeNull();
      expect(
        authorizePosterAvatarPath({
          projectPath: PROJ_B,
          allowAdult: true,
          publicOnlyRedaction: true,
          authority: authB,
          relativePath: blurAvatarB.relativePath,
          assetId: blurAvatarB.assetId,
        }),
      ).toBeNull();
      expect(
        authorizePosterAvatarPath({
          projectPath: PROJ_B,
          allowAdult: true,
          authority: authB,
          relativePath: blurAvatarB.relativePath,
          assetId: blurAvatarB.assetId,
        }),
      ).toBeNull();
      expect(
        authorizePosterAvatarPath({
          projectPath: PROJ_B,
          allowAdult: true,
          publicOnlyRedaction: false,
          authority: authB,
          relativePath: blurAvatarB.relativePath,
          assetId: blurAvatarB.assetId,
        }),
      ).toBe(blurAvatarB.relativePath);

      const exportPoster = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishExportPoster)!;
      const evA = makeMainEvent(SENDER_A);
      const evB = makeMainEvent(SENDER_B);

      // 1. Public book (all-ages): force_blur avatar stripped to text_only even if renderer spoofs publicOnlyRedaction=false + restore_original_for_archive
      const pubPoster = (await exportPoster(evA, {
        projectId: pidA,
        projectPath: PROJ_A,
        bookTitle: '公开海报',
        slots: [
          {
            subjectId: 'char-blur',
            label: '隐身角色',
            assetId: blurAvatarA.assetId,
            relativePath: blurAvatarA.relativePath,
            sha256: blurAvatarA.sha256,
            avatarMode: 'authored',
          },
          {
            subjectId: 'char-safe',
            label: '公开角色',
            assetId: safeAvatarA.assetId,
            relativePath: safeAvatarA.relativePath,
            sha256: safeAvatarA.sha256,
            avatarMode: 'authored',
          },
        ],
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: false,
          metadataPolicy: 'restore_original_for_archive',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(pubPoster.avatarSlots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
        relativePath: null,
        avatarMode: 'text_only',
      });
      expect(pubPoster.avatarSlots.find((s) => s.subjectId === 'char-safe')).toMatchObject({
        relativePath: safeAvatarA.relativePath,
        avatarMode: 'authored',
      });

      // 2. R18 book + wipe_all_for_public_release: force_blur avatar stripped to text_only
      const r18PublicPoster = (await exportPoster(evB, {
        projectId: pidB,
        projectPath: PROJ_B,
        bookTitle: 'R18公开发布海报',
        slots: [
          {
            subjectId: 'char-blur',
            label: '模糊角色',
            assetId: blurAvatarB.assetId,
            relativePath: blurAvatarB.relativePath,
            sha256: blurAvatarB.sha256,
            avatarMode: 'authored',
          },
          {
            subjectId: 'char-safe',
            label: '普通角色',
            assetId: safeAvatarB.assetId,
            relativePath: safeAvatarB.relativePath,
            sha256: safeAvatarB.sha256,
            avatarMode: 'authored',
          },
        ],
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: false,
          metadataPolicy: 'wipe_all_for_public_release',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(r18PublicPoster.avatarSlots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
        relativePath: null,
        avatarMode: 'text_only',
      });
      expect(
        r18PublicPoster.avatarSlots.find((s) => s.subjectId === 'char-safe')?.relativePath,
      ).toBe(safeAvatarB.relativePath);

      // 3. R18 book + private archive (restore_original_for_archive + publicOnlyRedaction: false): retains force_blur avatar
      const r18ArchivePoster = (await exportPoster(evB, {
        projectId: pidB,
        projectPath: PROJ_B,
        bookTitle: 'R18私人归档海报',
        slots: [
          {
            subjectId: 'char-blur',
            label: '模糊角色',
            assetId: blurAvatarB.assetId,
            relativePath: blurAvatarB.relativePath,
            sha256: blurAvatarB.sha256,
            avatarMode: 'authored',
          },
        ],
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: false,
          metadataPolicy: 'restore_original_for_archive',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(r18ArchivePoster.avatarSlots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
        relativePath: blurAvatarB.relativePath,
        avatarMode: 'authored',
      });

      // 4. [P2-1] dual_track_hybrid poster export:
      //    (a) public_only -> blocks BOTH force_blur and adult_only avatars
      //    (b) full_archive + wipe_all_for_public_release -> blocks force_blur, retains non-blur adult_only
      //    (c) full_archive + restore_original_for_archive + publicOnlyRedaction=false -> retains BOTH force_blur and adult_only
      const hybBlurAvatar = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-char-blur.png', {
        blurOverride: 'force_blur',
      });
      const hybAdultAvatar = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-char-adult.png', {
        ratingScope: 'adult_only',
        blurOverride: 'auto',
      });
      const hybSafeAvatar = seedAsset(pidHyb, PROJ_HYB, 'assets/images/hyb-char-safe.png', {
        blurOverride: 'auto',
      });
      const evHyb = makeMainEvent(SENDER_HYB);
      const hybSlots = [
        {
          subjectId: 'char-blur',
          label: '模糊角色',
          assetId: hybBlurAvatar.assetId,
          relativePath: hybBlurAvatar.relativePath,
          sha256: hybBlurAvatar.sha256,
          avatarMode: 'authored',
        },
        {
          subjectId: 'char-adult',
          label: '成人角色',
          assetId: hybAdultAvatar.assetId,
          relativePath: hybAdultAvatar.relativePath,
          sha256: hybAdultAvatar.sha256,
          avatarMode: 'authored',
        },
        {
          subjectId: 'char-safe',
          label: '公开角色',
          assetId: hybSafeAvatar.assetId,
          relativePath: hybSafeAvatar.relativePath,
          sha256: hybSafeAvatar.sha256,
          avatarMode: 'authored',
        },
      ];

      const hybPubPoster = (await exportPoster(evHyb, {
        projectId: pidHyb,
        projectPath: PROJ_HYB,
        bookTitle: '双轨公开海报',
        exportScope: 'public_only',
        slots: hybSlots,
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: true,
          metadataPolicy: 'restore_original_for_archive',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(hybPubPoster.avatarSlots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
        relativePath: null,
        avatarMode: 'text_only',
      });
      expect(hybPubPoster.avatarSlots.find((s) => s.subjectId === 'char-adult')).toMatchObject({
        relativePath: null,
        avatarMode: 'text_only',
      });
      expect(hybPubPoster.avatarSlots.find((s) => s.subjectId === 'char-safe')).toMatchObject({
        relativePath: hybSafeAvatar.relativePath,
        avatarMode: 'authored',
      });

      const hybFullWipePoster = (await exportPoster(evHyb, {
        projectId: pidHyb,
        projectPath: PROJ_HYB,
        bookTitle: '双轨全书抹除海报',
        exportScope: 'full_archive',
        slots: hybSlots,
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: false,
          metadataPolicy: 'wipe_all_for_public_release',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(hybFullWipePoster.avatarSlots.find((s) => s.subjectId === 'char-blur')).toMatchObject({
        relativePath: null,
        avatarMode: 'text_only',
      });
      expect(hybFullWipePoster.avatarSlots.find((s) => s.subjectId === 'char-adult')).toMatchObject(
        { relativePath: hybAdultAvatar.relativePath, avatarMode: 'authored' },
      );
      expect(hybFullWipePoster.avatarSlots.find((s) => s.subjectId === 'char-safe')).toMatchObject({
        relativePath: hybSafeAvatar.relativePath,
        avatarMode: 'authored',
      });

      const hybPrivateArchivePoster = (await exportPoster(evHyb, {
        projectId: pidHyb,
        projectPath: PROJ_HYB,
        bookTitle: '双轨私人全书归档海报',
        exportScope: 'full_archive',
        slots: hybSlots,
        spec: {
          posterKind: 'character_dossier_sheet',
          format: 'png',
          width: 800,
          height: 600,
          includeAvatars: true,
          publicOnlyRedaction: false,
          metadataPolicy: 'restore_original_for_archive',
        },
      })) as {
        avatarSlots: Array<{ subjectId: string; relativePath: string | null; avatarMode: string }>;
      };
      expect(
        hybPrivateArchivePoster.avatarSlots.find((s) => s.subjectId === 'char-blur'),
      ).toMatchObject({ relativePath: hybBlurAvatar.relativePath, avatarMode: 'authored' });
      expect(
        hybPrivateArchivePoster.avatarSlots.find((s) => s.subjectId === 'char-adult'),
      ).toMatchObject({ relativePath: hybAdultAvatar.relativePath, avatarMode: 'authored' });
      expect(
        hybPrivateArchivePoster.avatarSlots.find((s) => s.subjectId === 'char-safe'),
      ).toMatchObject({ relativePath: hybSafeAvatar.relativePath, avatarMode: 'authored' });
    });
  },
);
