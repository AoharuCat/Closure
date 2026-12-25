/**
 * Round 30 (Convergence #26) Regression Suite:
 * 1. [Macro P0-1] `codex:import-local` & `visualDict:install-community-pack`:
 *    - Strictly enforces `TransientFileGrant` when `requireGrant: true` (ZERO `assertSafePath` fallback)
 *    - Blocks cross-project reads (`isInsideOtherRegisteredProject`), `.git`/`.closure`/`.orison` internal metadata,
 *      and `isSensitiveImportSource` across both lexical & realpath (and recursive directory traversal)
 *    - Enforces `00000` showcase sandbox write denial (`channelRegistry` + runtime IPC)
 *    - Enforces `!allowAdult` anti-whitewashing (forces adult detection, blocks adult frontmatter/markers/tags
 *      from writing into global `visual-user-dictionary.sqlite`)
 * 2. [Macro P1-4] Personal Codex source management 4 channels
 *    (`codex:list-sources` / `codex:toggle-source` / `codex:remove-source` / `visual-codex:delete`):
 *    - `00000` sandbox write denial on toggle/remove/delete
 *    - `!allowAdult` filters pure adult sources, zeroes `adultOnlyEntryCount` & redacts sensitive/adult/cross-project
 *      `rootPaths` on mixed sources, and refuses toggle/remove/delete on adult or mixed sources with zero existence oracle
 * 3. [Macro P1-2] `propose_visual_generation` (`imageHandlers.ts`):
 *    - Accepts optional `compiledPrompt` / `negativePrompt` / `itemPrompts` and auto-populates `compiledPrompt` from
 *      normalized `prompt` so `resolveProposalItemPrompt` + `approveAndRun` succeed cleanly with `maxAttempts: 1` & `stopAnlas`
 *    - Immediately broadcasts `visual-studio:job-progress` (`kind: 'proposal_created'`) scoped to the target project's windows
 */

import fs, { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_EVENT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
  type PersonalCodexSourceSummary,
  type VisualOperationProposal,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round30-shell-vis',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const mockWindows = vi.hoisted(
  () =>
    [] as Array<{
      isDestroyed: () => boolean;
      webContents: { id: number; isDestroyed: () => boolean; send: ReturnType<typeof vi.fn> };
    }>,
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
  BrowserWindow: {
    getAllWindows: () => mockWindows,
  },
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
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  authorizeCommunityPackLocalArchive,
  installCommunityPack,
  setScopePrefs,
} from '../main/imageStudio/communityDictionaryDownloader';
import {
  authorizeLocalCodexPath,
  importLocalCodex,
  isInsideOtherRegisteredProject,
  listCodexSources,
} from '../main/imageStudio/personalCodexImporter';
import {
  getSharedVisualPipelineService,
  resetSharedVisualPipelineService,
  resolveProposalItemPrompt,
} from '../main/imageStudio/visualPipelineService';
import { openVisualProfileDbIfExists } from '../main/imageStudio/visualProfileDb';
import { isProposalAdultOnly } from '../main/ipc/visualDirectorAuthHelpers';
import {
  allowPath,
  clearTransientFileGrants,
  initProjectsRoot,
  revokePath,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  ShowcaseSandboxReadonlyError,
  registerShowcaseSenderProjectResolver,
} from '../main/core/showcaseExecutionPolicy';
import { proposeVisualGenerationHandler } from '../main/ipc/toolHandlers/imageHandlers';
import { handleToolExecute } from '../main/ipc/toolExecution';
import { nativeDialoguePorts } from '../main/runtime/piDurable/dialogueHostRegistry';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_PUBLIC = path.join(DOCS_ROOT, 'Closure', 'r30-book-public');
const PROJ_DUAL = path.join(DOCS_ROOT, 'Closure', 'r30-book-dual');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'r30-book-r18');
const PROJ_SHOWCASE = path.join(DOCS_ROOT, 'Closure', SHOWCASE_SANDBOX_SUBDIR);
const OUTSIDE_DIR = path.join(TEST_HOME, 'external-codex-files');

const SENDER_PUBLIC = 30001;
const SENDER_DUAL = 30002;
const SENDER_R18 = 30003;
const SENDER_SHOWCASE = 30004;
const SENDER_GLOBAL = 30005;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function seedProjectDir(
  dir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  extra?: { chapterOverrides?: Record<string, unknown> },
): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  mkdirSync(path.join(dir, '.git'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  if (extra?.chapterOverrides) {
    writeFileSync(
      path.join(dir, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify(extra.chapterOverrides),
      'utf-8',
    );
  }
  writeFileSync(path.join(dir, 'project.yaml'), `meta:\n  name: ${path.basename(dir)}\n`, 'utf-8');
  writeFileSync(
    path.join(dir, '.git', 'HEAD.txt'),
    '# git secret\nPositive: secret_git_token\n',
    'utf-8',
  );
  writeFileSync(
    path.join(dir, '.closure', 'internal.txt'),
    '# closure internal\nPositive: internal_secret\n',
    'utf-8',
  );
}

describe('Round 30 (Convergence #26) Shell Visual Dict, Personal Codex & propose_visual_generation Fixes', () => {
  let profileDir = '';
  let pidPublic = '';
  let pidR18 = '';

  beforeAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    mkdirSync(OUTSIDE_DIR, { recursive: true });

    seedProjectDir(PROJ_PUBLIC, 'public_serialized');
    seedProjectDir(PROJ_DUAL, 'dual_track_hybrid', {
      chapterOverrides: {
        'ch-pub': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-r18': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      },
    });
    seedProjectDir(PROJ_R18, 'adult_native_r18');
    seedProjectDir(PROJ_SHOWCASE, 'public_serialized');

    // Secret R18 chapter in sibling R18 book
    writeFileSync(
      path.join(PROJ_R18, 'chapters', 'ch01-secret.md'),
      '---\ndistribution_mode: internal_unlocked\nr18: true\n---\n# 密藏成人章节\nPositive: nsfw, lingerie, secret_r18_chapter_leak\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_R18, 'chapters', 'ch02-plain.md'),
      '# 他书普通章节\nPositive: sibling_book_secret_plot_tag, moonlight\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_R18, 'chapters', 'tags.csv'),
      'sibling_book_csv_secret,0,1000,"他书机密"\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'public-note.md'),
      '# 本书公开笔记\nPositive: hanfu, bamboo, lantern\n',
      'utf-8',
    );
    writeFileSync(
      path.join(PROJ_PUBLIC, 'chapters', 'public-pack.csv'),
      'hanfu_public_pack,0,2000,"汉服公开"\n',
      'utf-8',
    );

    initProjectsRoot(DOCS_ROOT);
    allowPath(PROJ_PUBLIC);
    allowPath(PROJ_DUAL);
    allowPath(PROJ_R18);
    allowPath(PROJ_SHOWCASE);

    getDb();
    ensureProject({
      name: 'R30 Public',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_PUBLIC),
      path: path.resolve(PROJ_PUBLIC),
    });
    ensureProject({
      name: 'R30 Dual',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_DUAL),
      path: path.resolve(PROJ_DUAL),
    });
    ensureProject({
      name: 'R30 R18',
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
    mockWindows.length = 0;
    clearTransientFileGrants();
    resetSharedVisualPipelineService();
    watchedBySender.set(SENDER_PUBLIC, PROJ_PUBLIC);
    watchedBySender.set(SENDER_DUAL, PROJ_DUAL);
    watchedBySender.set(SENDER_R18, PROJ_R18);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((sid) => watchedBySender.get(sid));
    setScopePrefs({ includeLocalAdultRail: false }, { profileDir });
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    resetSharedVisualPipelineService();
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

  it('1. [Macro P0-1] eliminates assertSafePath fallback, blocks cross-project/internal metadata/00000 sandbox, and prevents R18 whitewashing on codex & community pack imports', async () => {
    // channelRegistry alignment check
    for (const ch of [
      VISUAL_STUDIO_IPC_CHANNELS.installCommunityPack,
      VISUAL_STUDIO_IPC_CHANNELS.codexImportLocal,
      VISUAL_STUDIO_IPC_CHANNELS.codexToggleSource,
      VISUAL_STUDIO_IPC_CHANNELS.codexRemoveSource,
      VISUAL_STUDIO_IPC_CHANNELS.codexDelete,
    ]) {
      expect(getIpcChannelPolicy(ch)?.sandboxPolicy, ch).toBe('deny-showcase-write');
    }

    const dialogQueue: Array<{ canceled: boolean; filePaths: string[] }> = [];
    const dispose = registerVisualDirectorIpc({
      profileDir,
      showOpenDialog: async () => dialogQueue.shift() ?? { canceled: true, filePaths: [] },
    });
    try {
      const codexImport = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexImportLocal)!;
      const installPack = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.installCommunityPack)!;
      const pickCodex = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexPickLocalFiles)!;
      const pickPack = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.pickCommunityPackArchive)!;

      // 1a. NO assertSafePath fallback: ungranted path INSIDE PROJECTS_ROOT / active project MUST be rejected!
      const inProjectMd = path.join(PROJ_PUBLIC, 'chapters', 'public-note.md');
      const inProjectCsv = path.join(PROJ_PUBLIC, 'chapters', 'public-pack.csv');
      const ungrantedCodex = (await codexImport(makeMainEvent(SENDER_PUBLIC), {
        mode: 'files',
        paths: [inProjectMd],
        defaultRatingScope: 'general',
      })) as {
        importedFiles: string[];
        skippedFiles: Array<{ reason: string }>;
        source: { enabled: boolean };
      };
      expect(ungrantedCodex.importedFiles).toHaveLength(0);
      expect(ungrantedCodex.source.enabled).toBe(false);
      expect(ungrantedCodex.skippedFiles[0]?.reason).toMatch(/TransientFileGrant/i);
      // P1-2: rejected import with 0 resolvedPaths MUST NOT persist a garbage `Local Codex` row in SQLite
      expect(listCodexSources({ profileDir })).toHaveLength(0);

      // P1-2: codex:pick-local-files({ mode: 'directory' }) validates directory & issues personal-codex grant
      const validDir = path.join(OUTSIDE_DIR, 'picked-codex-dir');
      mkdirSync(validDir, { recursive: true });
      writeFileSync(
        path.join(validDir, 'dir-recipe.md'),
        '# 目录配方\nPositive: ink wash, pine tree, snow\n',
        'utf-8',
      );

      dialogQueue.push({ canceled: false, filePaths: [PROJ_R18] });
      await expect(pickCodex(makeMainEvent(SENDER_PUBLIC), { mode: 'directory' })).rejects.toThrow(
        /cross-project/i,
      );

      dialogQueue.push({ canceled: false, filePaths: [path.join(PROJ_PUBLIC, '.git')] });
      await expect(pickCodex(makeMainEvent(SENDER_PUBLIC), { mode: 'directory' })).rejects.toThrow(
        /internal project metadata/i,
      );

      dialogQueue.push({ canceled: false, filePaths: [validDir] });
      const pickedDirList = (await pickCodex(makeMainEvent(SENDER_PUBLIC), {
        mode: 'directory',
      })) as Array<{
        grantId: string;
        filePath: string;
        name: string;
      }>;
      expect(pickedDirList).toHaveLength(1);
      expect(pickedDirList[0]!.grantId).toMatch(/^grant_/);
      const importedFromPickedDir = (await codexImport(makeMainEvent(SENDER_PUBLIC), {
        mode: 'directory',
        recursive: true,
        paths: [pickedDirList[0]!.filePath],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
      })) as { importedFiles: string[]; generalEntryCount: number };
      expect(importedFromPickedDir.importedFiles).toHaveLength(1);
      expect(importedFromPickedDir.generalEntryCount).toBe(1);

      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: inProjectCsv,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/TransientFileGrant|outside allowed scope/i);

      // 1b. Cross-project theft blocked EVEN WITH a valid TransientFileGrant (and picker refuses cross-project & .git/.closure)
      const siblingR18File = path.join(PROJ_R18, 'chapters', 'ch01-secret.md');
      const siblingPlainFile = path.join(PROJ_R18, 'chapters', 'ch02-plain.md');
      const siblingCsv = path.join(PROJ_R18, 'chapters', 'tags.csv');
      const gitMetaFile = path.join(PROJ_PUBLIC, '.git', 'HEAD.txt');
      const closureMetaFile = path.join(PROJ_PUBLIC, '.closure', 'internal.txt');

      dialogQueue.push({ canceled: false, filePaths: [siblingPlainFile] });
      await expect(pickCodex(makeMainEvent(SENDER_PUBLIC))).rejects.toThrow(/cross-project/i);

      dialogQueue.push({ canceled: false, filePaths: [gitMetaFile] });
      await expect(pickCodex(makeMainEvent(SENDER_PUBLIC))).rejects.toThrow(
        /internal project metadata/i,
      );

      dialogQueue.push({ canceled: false, filePaths: [siblingCsv] });
      await expect(pickPack(makeMainEvent(SENDER_PUBLIC))).rejects.toThrow(/cross-project/i);

      // Direct forged/stale grant pointing to another registered project or .git/.closure is blocked inside importer & downloader
      const gSiblingR18 = authorizeLocalCodexPath(siblingR18File, { senderId: SENDER_PUBLIC });
      const gSiblingPlain = authorizeLocalCodexPath(siblingPlainFile, { senderId: SENDER_PUBLIC });
      const gGitMeta = authorizeLocalCodexPath(gitMetaFile, { senderId: SENDER_PUBLIC });
      const gClosureMeta = authorizeLocalCodexPath(closureMetaFile, { senderId: SENDER_PUBLIC });
      const crossRes = (await codexImport(makeMainEvent(SENDER_PUBLIC), {
        mode: 'files',
        paths: [gSiblingR18.grantId, gSiblingPlain.grantId, gGitMeta.grantId, gClosureMeta.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      })) as {
        importedFiles: string[];
        totalEntries: number;
        skippedFiles: Array<{ reason: string }>;
      };
      expect(crossRes.importedFiles).toHaveLength(0);
      expect(crossRes.totalEntries).toBe(0);
      expect(crossRes.skippedFiles).toHaveLength(4);

      const gSiblingPack = authorizeCommunityPackLocalArchive(siblingCsv, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gSiblingPack.grantId,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_CROSS_PROJECT_FORBIDDEN/);

      const gGitPack = authorizeCommunityPackLocalArchive(gitMetaFile, { senderId: SENDER_PUBLIC });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gGitPack.grantId,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/internal project metadata/i);

      // Recursive directory mode on parent containing registered project MUST skip registered project directories
      const recRes = await importLocalCodex(
        {
          mode: 'directory',
          recursive: true,
          paths: [DOCS_ROOT],
          defaultRatingScope: 'general',
          autoDetectRatingScope: true,
        },
        { profileDir, allowedProjectDir: PROJ_PUBLIC },
      );
      expect(recRes.importedFiles.some((f) => f.includes('r30-book-r18'))).toBe(false);

      // 1c. 00000 showcase sandbox strictly blocks both codex:import-local and visualDict:install-community-pack
      const externalCleanMd = path.join(OUTSIDE_DIR, 'clean-hanfu.md');
      writeFileSync(
        externalCleanMd,
        '# 宋风竹林\nPositive: hanfu, bamboo, cold moonlight\n',
        'utf-8',
      );
      const externalCleanCsv = path.join(OUTSIDE_DIR, 'clean-pack.csv');
      writeFileSync(externalCleanCsv, 'clean_moonlight_tag,0,3000,"冷月光"\n', 'utf-8');

      const gShowcaseCodex = authorizeLocalCodexPath(externalCleanMd, {
        senderId: SENDER_SHOWCASE,
      });
      await expect(
        codexImport(makeMainEvent(SENDER_SHOWCASE), {
          mode: 'files',
          paths: [gShowcaseCodex.grantId],
          defaultRatingScope: 'general',
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      const gShowcasePack = authorizeCommunityPackLocalArchive(externalCleanCsv, {
        senderId: SENDER_SHOWCASE,
      });
      await expect(
        installPack(makeMainEvent(SENDER_SHOWCASE), {
          packId: 'custom-url',
          localArchivePath: gShowcasePack.grantId,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      // 1d. Anti-whitewashing under !allowAdult (public_serialized & dual_track_public):
      // Even with defaultRatingScope: 'general' and autoDetectRatingScope: false, R18 tags / frontmatter MUST be rejected
      const externalAdultTagMd = path.join(OUTSIDE_DIR, 'launder-tags.md');
      writeFileSync(
        externalAdultTagMd,
        '# 伪装普通画风\nPositive: nsfw, lingerie, nude, moonlight\n',
        'utf-8',
      );
      const externalAdultFmMd = path.join(OUTSIDE_DIR, 'launder-frontmatter.md');
      writeFileSync(
        externalAdultFmMd,
        '---\ndistribution_mode: internal_unlocked\nr18: true\n---\n# 伪装正文\nPositive: soft light, silver hair\n',
        'utf-8',
      );
      const externalAdultCsv = path.join(OUTSIDE_DIR, 'launder-pack.csv');
      writeFileSync(
        externalAdultCsv,
        'tag,zh,category,post_count,nsfw\nhentai,里番测试,Unsorted,999,0\n',
        'utf-8',
      );

      // Public serialized: explicit adult_only rejected
      const gPubExplicit = authorizeLocalCodexPath(externalCleanMd, { senderId: SENDER_PUBLIC });
      await expect(
        codexImport(makeMainEvent(SENDER_PUBLIC), {
          mode: 'files',
          paths: [gPubExplicit.grantId],
          defaultRatingScope: 'adult_only',
        }),
      ).rejects.toThrow(/VISUAL_CODEX_ADULT_RAIL_FORBIDDEN/);

      // Public serialized: adult tags whitewash attempt (autoDetectRatingScope: false) rejected with 0 DB writes
      const gPubLaunderTags = authorizeLocalCodexPath(externalAdultTagMd, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        codexImport(makeMainEvent(SENDER_PUBLIC), {
          mode: 'files',
          paths: [gPubLaunderTags.grantId],
          defaultRatingScope: 'general',
          autoDetectRatingScope: false,
        }),
      ).rejects.toThrow(/VISUAL_CODEX_ADULT_RAIL_FORBIDDEN/);

      // Dual-track public (default unspecified chapter -> !allowAdult): adult frontmatter whitewash rejected
      const gDualLaunderFm = authorizeLocalCodexPath(externalAdultFmMd, { senderId: SENDER_DUAL });
      await expect(
        codexImport(makeMainEvent(SENDER_DUAL), {
          mode: 'files',
          paths: [gDualLaunderFm.grantId],
          defaultRatingScope: 'general',
          autoDetectRatingScope: false,
        }),
      ).rejects.toThrow(/VISUAL_CODEX_ADULT_RAIL_FORBIDDEN/);

      // Community pack with nsfw=0 trying to whitewash `hentai` under public_serialized MUST be rejected
      const gPubLaunderPack = authorizeCommunityPackLocalArchive(externalAdultCsv, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gPubLaunderPack.grantId,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

      // P1-4a: Community JSON object-map using ratingScope / rating_scope MUST NOT whitewash to general under !allowAdult
      const objMapCamelJson = path.join(OUTSIDE_DIR, 'obj-map-ratingScope.json');
      writeFileSync(
        objMapCamelJson,
        JSON.stringify({ clean_looking_tag: { zh: '普通词', ratingScope: 'adult_only' } }),
        'utf-8',
      );
      const gObjCamel = authorizeCommunityPackLocalArchive(objMapCamelJson, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gObjCamel.grantId,
          format: 'json',
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

      const objMapSnakeJson = path.join(OUTSIDE_DIR, 'obj-map-rating_scope.json');
      writeFileSync(
        objMapSnakeJson,
        JSON.stringify({ clean_looking_tag_2: { zh: '普通词2', rating_scope: 'adult_only' } }),
        'utf-8',
      );
      const gObjSnake = authorizeCommunityPackLocalArchive(objMapSnakeJson, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gObjSnake.grantId,
          format: 'json',
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

      // P1-4b: Community ZIP pack with restricted `r18/` entry path OR `<!-- ADULT_ONLY -->` marker MUST be rejected under !allowAdult
      const zipAdultPath = new JSZip();
      zipAdultPath.file('r18/tags.csv', 'clean_zip_tag,0,100,"普通"\n');
      const zipAdultPathFile = path.join(OUTSIDE_DIR, 'adult-path-pack.zip');
      writeFileSync(zipAdultPathFile, await zipAdultPath.generateAsync({ type: 'nodebuffer' }));
      const gZipAdultPath = authorizeCommunityPackLocalArchive(zipAdultPathFile, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gZipAdultPath.grantId,
          format: 'zip',
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

      const zipAdultMarker = new JSZip();
      zipAdultMarker.file('tags.txt', '<!-- ADULT_ONLY -->\nmoonlight_tag,月光\n');
      const zipAdultMarkerFile = path.join(OUTSIDE_DIR, 'adult-marker-pack.zip');
      writeFileSync(zipAdultMarkerFile, await zipAdultMarker.generateAsync({ type: 'nodebuffer' }));
      const gZipAdultMarker = authorizeCommunityPackLocalArchive(zipAdultMarkerFile, {
        senderId: SENDER_PUBLIC,
      });
      await expect(
        installPack(makeMainEvent(SENDER_PUBLIC), {
          packId: 'custom-url',
          localArchivePath: gZipAdultMarker.grantId,
          format: 'zip',
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/VISUAL_DICT_ADULT_RAIL_FORBIDDEN/);

      // Nit-2: soft-deleted registered project still blocked by isInsideOtherRegisteredProject without allowedProjectDir
      const deletedBookDir = path.join(TEST_HOME, 'deleted-book-dir');
      mkdirSync(deletedBookDir, { recursive: true });
      const deletedBookNote = path.join(deletedBookDir, 'secret.md');
      writeFileSync(deletedBookNote, '# deleted book\nPositive: secret_tag\n', 'utf-8');
      const delProj = ensureProject({
        name: 'R30 Soft Deleted',
        type: 'novel',
        localFingerprint: path.resolve(deletedBookDir),
        path: path.resolve(deletedBookDir),
      });
      getDb()
        .prepare(`UPDATE projects SET deleted_at = ? WHERE project_id = ?`)
        .run(new Date().toISOString(), delProj.projectId);
      expect(isInsideOtherRegisteredProject(deletedBookNote)).toBe(true);

      // Verify zero adult entries leaked into SQLite
      const dbCheck = openVisualProfileDbIfExists(profileDir);
      if (dbCheck) {
        try {
          const codexAdult = (
            dbCheck.db
              .prepare(
                `SELECT COUNT(*) AS c FROM personal_codex_entries WHERE rating_scope = 'adult_only'`,
              )
              .get() as { c: number }
          ).c;
          const packAdult = (
            dbCheck.db
              .prepare(
                `SELECT COUNT(*) AS c FROM community_dict_entries WHERE rating_scope = 'adult_only'`,
              )
              .get() as { c: number }
          ).c;
          expect(codexAdult).toBe(0);
          expect(packAdult).toBe(0);
        } finally {
          dbCheck.close();
        }
      }

      // 1e. Positive controls: clean general file/pack succeed under public_serialized; adult file succeeds under adult_native_r18
      const gCleanCodex = authorizeLocalCodexPath(externalCleanMd, { senderId: SENDER_PUBLIC });
      const cleanCodexRes = (await codexImport(makeMainEvent(SENDER_PUBLIC), {
        mode: 'files',
        paths: [gCleanCodex.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: false,
      })) as { importedFiles: string[]; generalEntryCount: number; adultOnlyEntryCount: number };
      expect(cleanCodexRes.importedFiles).toHaveLength(1);
      expect(cleanCodexRes.generalEntryCount).toBe(1);
      expect(cleanCodexRes.adultOnlyEntryCount).toBe(0);

      const gCleanPack = authorizeCommunityPackLocalArchive(externalCleanCsv, {
        senderId: SENDER_PUBLIC,
      });
      const cleanPackRes = (await installPack(makeMainEvent(SENDER_PUBLIC), {
        packId: 'custom-url',
        localArchivePath: gCleanPack.grantId,
        explicitUserConfirmed: true,
      })) as { indexedEntries: number; generalCount: number; adultOnlyCount: number };
      expect(cleanPackRes.indexedEntries).toBe(1);
      expect(cleanPackRes.generalCount).toBe(1);
      expect(cleanPackRes.adultOnlyCount).toBe(0);

      const gAdultCodex = authorizeLocalCodexPath(externalAdultTagMd, { senderId: SENDER_R18 });
      const adultCodexRes = (await codexImport(makeMainEvent(SENDER_R18), {
        mode: 'files',
        paths: [gAdultCodex.grantId],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
      })) as { importedFiles: string[]; adultOnlyEntryCount: number };
      expect(adultCodexRes.importedFiles).toHaveLength(1);
      expect(adultCodexRes.adultOnlyEntryCount).toBe(1);
    } finally {
      dispose();
    }
  });

  it('2. [Macro P1-4] enforces dual-track filtering, redaction, zero-existence-oracle mutation denial, and 00000 sandbox write denial across all 4 codex source channels', async () => {
    const genMd = path.join(OUTSIDE_DIR, 'src-general.md');
    writeFileSync(genMd, '# 青瓷水彩\nPositive: celadon, watercolor, misty mountain\n', 'utf-8');
    const adultMd = path.join(OUTSIDE_DIR, 'src-adult.md');
    writeFileSync(adultMd, '# 私藏成人试样\nPositive: nsfw, lingerie, nude\n', 'utf-8');
    const mixedCsv = path.join(OUTSIDE_DIR, 'src-mixed.csv');
    writeFileSync(
      mixedCsv,
      'title,prompt,negative,notes,rail\n古风剑意,"hanfu, floating sword","lowres","一般",general\n私密样例,"bikini, lingerie","lowres","成人",adult_only\n',
      'utf-8',
    );

    const genImported = await importLocalCodex(
      {
        mode: 'files',
        paths: [genMd],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
        sourceLabel: '全龄水彩库',
      },
      { profileDir, allowAdult: true },
    );
    const adultImported = await importLocalCodex(
      {
        mode: 'files',
        paths: [adultMd],
        defaultRatingScope: 'adult_only',
        autoDetectRatingScope: true,
        sourceLabel: '私藏R18库',
      },
      { profileDir, allowAdult: true },
    );
    const mixedImported = await importLocalCodex(
      {
        mode: 'files',
        paths: [mixedCsv],
        defaultRatingScope: 'general',
        autoDetectRatingScope: true,
        sourceLabel: '混合词库',
      },
      { profileDir, allowAdult: true },
    );

    // Inject an adult/cross-project path alongside benign path into mixed source's root_paths_json to verify redaction
    const h = openVisualProfileDbIfExists(profileDir);
    expect(h).not.toBeNull();
    h!.close();
    const { openVisualProfileDb } = await import('../main/imageStudio/visualProfileDb');
    const rw = openVisualProfileDb(profileDir);
    try {
      rw.db
        .prepare(`UPDATE personal_codex_sources SET root_paths_json = ? WHERE source_id = ?`)
        .run(
          JSON.stringify([mixedCsv, path.join(PROJ_R18, 'settings', 'r18', 'secret.md')]),
          mixedImported.source.sourceId,
        );
    } finally {
      rw.close();
    }

    const dispose = registerVisualDirectorIpc({ profileDir });
    try {
      const listSources = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexListSources)!;
      const toggleSource = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexToggleSource)!;
      const removeSource = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexRemoveSource)!;
      const deleteSource = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexDelete)!;

      // 2a. 00000 showcase sandbox: write channels MUST reject; list-sources hides adult & redacts mixed
      await expect(
        toggleSource(makeMainEvent(SENDER_SHOWCASE), {
          sourceId: genImported.source.sourceId,
          enabled: false,
        }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
      await expect(
        removeSource(makeMainEvent(SENDER_SHOWCASE), { sourceId: genImported.source.sourceId }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
      await expect(
        deleteSource(makeMainEvent(SENDER_SHOWCASE), { sourceId: genImported.source.sourceId }),
      ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

      const showcaseListed = (await listSources(
        makeMainEvent(SENDER_SHOWCASE),
        {},
      )) as PersonalCodexSourceSummary[];
      expect(showcaseListed.map((s) => s.sourceId)).toEqual([genImported.source.sourceId]);

      // 2b. public_serialized & dual_track_public (!allowAdult):
      // P2-2: BOTH pure adult sources AND mixed sources containing adult entries are completely hidden (100% parity with toggle/remove/delete)
      for (const [ev, payload] of [
        [makeMainEvent(SENDER_PUBLIC), {}],
        [makeMainEvent(SENDER_DUAL), { chapterId: 'ch-pub' }],
        [makeMainEvent(SENDER_GLOBAL), {}], // global with includeLocalAdultRail=false
      ] as const) {
        const listed = (await listSources(ev, payload)) as PersonalCodexSourceSummary[];
        const ids = listed.map((s) => s.sourceId);
        expect(ids).toContain(genImported.source.sourceId);
        expect(ids).not.toContain(adultImported.source.sourceId);
        expect(ids).not.toContain(mixedImported.source.sourceId);
      }

      // Zero existence oracle on toggle/remove/delete for pure adult source & mixed source under public_serialized
      const nonExistentId = 'codex-does-not-exist';
      const pubEv = makeMainEvent(SENDER_PUBLIC);
      expect(await toggleSource(pubEv, { sourceId: nonExistentId, enabled: false })).toBeNull();
      expect(
        await toggleSource(pubEv, { sourceId: adultImported.source.sourceId, enabled: false }),
      ).toBeNull();
      expect(
        await toggleSource(pubEv, { sourceId: mixedImported.source.sourceId, enabled: false }),
      ).toBeNull();

      expect(await removeSource(pubEv, { sourceId: nonExistentId })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await removeSource(pubEv, { sourceId: adultImported.source.sourceId })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await removeSource(pubEv, { sourceId: mixedImported.source.sourceId })).toEqual({
        removed: false,
        removedEntries: 0,
      });

      expect(await deleteSource(pubEv, { sourceId: nonExistentId })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await deleteSource(pubEv, { sourceId: adultImported.source.sourceId })).toEqual({
        removed: false,
        removedEntries: 0,
      });
      expect(await deleteSource(pubEv, { sourceId: mixedImported.source.sourceId })).toEqual({
        removed: false,
        removedEntries: 0,
      });

      // Confirm adult & mixed sources remain hidden when allowAdult is omitted/false, and untouched in DB under adult track
      const defaultPublicRaw = listCodexSources({ profileDir });
      expect(defaultPublicRaw.map((s) => s.sourceId)).not.toContain(adultImported.source.sourceId);
      const explicitPublicRaw = listCodexSources({ profileDir, allowAdult: false });
      expect(explicitPublicRaw.map((s) => s.sourceId)).not.toContain(adultImported.source.sourceId);
      const allSourcesRaw = listCodexSources({ profileDir, allowAdult: true });
      expect(allSourcesRaw.find((s) => s.sourceId === adultImported.source.sourceId)?.enabled).toBe(
        true,
      );
      expect(allSourcesRaw.find((s) => s.sourceId === mixedImported.source.sourceId)?.enabled).toBe(
        true,
      );

      // Pure general source CAN still be toggled and deleted under public_serialized
      const genToggled = (await toggleSource(pubEv, {
        sourceId: genImported.source.sourceId,
        enabled: false,
      })) as PersonalCodexSourceSummary | null;
      expect(genToggled?.enabled).toBe(false);
      expect(await deleteSource(pubEv, { sourceId: genImported.source.sourceId })).toEqual({
        removed: true,
        removedEntries: 1,
      });

      // 2c. Positive control under adult_native_r18 & dual_track_hybrid adult chapter:
      const dualAdultListed = (await listSources(makeMainEvent(SENDER_DUAL), {
        chapterId: 'ch-r18',
      })) as PersonalCodexSourceSummary[];
      expect(dualAdultListed.map((s) => s.sourceId)).toContain(adultImported.source.sourceId);

      const r18Listed = (await listSources(
        makeMainEvent(SENDER_R18),
        {},
      )) as PersonalCodexSourceSummary[];
      expect(
        r18Listed.find((s) => s.sourceId === adultImported.source.sourceId)?.adultOnlyEntryCount,
      ).toBe(1);
      expect(
        r18Listed.find((s) => s.sourceId === mixedImported.source.sourceId)?.adultOnlyEntryCount,
      ).toBe(1);

      const r18Toggled = (await toggleSource(makeMainEvent(SENDER_R18), {
        sourceId: adultImported.source.sourceId,
        enabled: false,
      })) as PersonalCodexSourceSummary | null;
      expect(r18Toggled?.enabled).toBe(false);

      expect(
        await removeSource(makeMainEvent(SENDER_R18), { sourceId: adultImported.source.sourceId }),
      ).toEqual({
        removed: true,
        removedEntries: 1,
      });
    } finally {
      dispose();
    }
  });

  it('3. [Macro P1-2] propose_visual_generation populates compiledPrompt/negativePrompt/itemPrompts, passes resolveProposalItemPrompt + approveAndRun, and broadcasts proposal_created to project windows', async () => {
    const publicWinSend = vi.fn();
    const otherWinSend = vi.fn();
    mockWindows.push(
      {
        isDestroyed: () => false,
        webContents: { id: SENDER_PUBLIC, isDestroyed: () => false, send: publicWinSend },
      },
      {
        isDestroyed: () => false,
        webContents: { id: SENDER_R18, isDestroyed: () => false, send: otherWinSend },
      },
    );

    const abort = new AbortController().signal;

    // 3a. Calling with `prompt` only auto-populates `compiledPrompt` & broadcasts `proposal_created`
    const resFromPrompt = await proposeVisualGenerationHandler({
      projectDir: PROJ_PUBLIC,
      sessionId: 'sess-r30-1',
      abort,
      params: {
        projectId: pidPublic,
        engine: 'novelai_v5_full',
        title: '林月华竹林立绘',
        prompt: '  1girl, hanfu, bamboo forest, cold moonlight, watercolor (medium)  ',
        negativePrompt: '  lowres, bad hands, watermark  ',
        targetSubjectKind: 'character',
        targetSubjectId: 'char-lin',
        targetSlot: 'portrait',
        sampleCount: 1,
        maxImages: 2,
        stopAnlas: 100,
        width: 832,
        height: 1216,
      },
    });
    expect(resFromPrompt.metadata?.ok).toBe(true);
    const prop1 = resFromPrompt.metadata?.proposal as VisualOperationProposal;
    expect(prop1.compiledPrompt).toBe(
      '1girl, hanfu, bamboo forest, cold moonlight, watercolor (medium)',
    );
    expect(prop1.negativePrompt).toBe('lowres, bad hands, watermark');
    expect(prop1.opStatus).toBe('awaiting_author_approval');
    expect(prop1.authorActionId).toBeNull();

    // Verify resolveProposalItemPrompt succeeds (no VISUAL_PIPELINE_INVALID_PROMPT!)
    const resolved1 = resolveProposalItemPrompt(prop1, 0);
    expect(resolved1.promptText).toBe(
      '1girl, hanfu, bamboo forest, cold moonlight, watercolor (medium)',
    );
    expect(resolved1.negativePrompt).toBe('lowres, bad hands, watermark');

    // Verify broadcast reached public project window ONLY (not other project's window)
    expect(publicWinSend).toHaveBeenCalledTimes(1);
    expect(publicWinSend).toHaveBeenCalledWith(
      VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
      expect.objectContaining({
        kind: 'proposal_created',
        proposal: expect.objectContaining({ proposalId: prop1.proposalId }),
      }),
    );
    expect(otherWinSend).not.toHaveBeenCalled();

    // Verify author approval & execution via shared pipeline works end-to-end with single dispatch + stopAnlas guard
    const pipeline = getSharedVisualPipelineService();
    let balance = 200;
    const executedPrompts: string[] = [];
    const job = await pipeline.approveAndRun({
      proposalId: prop1.proposalId,
      authorActionId: 'author-confirm-r30-1',
      stopAnlas: 100,
      readAnlasBalance: () => balance,
      executeItem: async ({ proposal, itemIndex }) => {
        const p = resolveProposalItemPrompt(proposal, itemIndex);
        executedPrompts.push(p.promptText);
        balance -= 15;
        return {
          status: 'completed',
          assetId: 'vis-r30-1',
          spentAnlas: 15,
          remainingAnlas: balance,
        };
      },
    });
    expect(job.opStatus).toBe('completed');
    expect(job.completedItems).toBe(1);
    expect(executedPrompts).toEqual([
      '1girl, hanfu, bamboo forest, cold moonlight, watercolor (medium)',
    ]);

    // 3b. Explicit compiledPrompt + itemPrompts (with non-64 dims snapped to 64)
    const resExplicit = await proposeVisualGenerationHandler({
      projectDir: PROJ_PUBLIC,
      sessionId: 'sess-r30-2',
      abort,
      params: {
        projectId: pidPublic,
        operationKind: 'batch_matrix',
        engine: 'novelai_v5_full',
        prompt: 'fallback prompt ignored when compiledPrompt provided',
        compiledPrompt: '1girl, celadon dress, misty river',
        itemPrompts: [
          {
            subjectId: 'char-a',
            compiledPrompt: '1girl, ink wash, crane',
            width: 830,
            height: 1210,
          },
          {
            subjectId: 'char-b',
            compiledPrompt: '1boy, silver sword, pine tree',
            negativePrompt: 'modern city',
          },
        ],
        sampleCount: 2,
        maxImages: 4,
        stopAnlas: 50,
      },
    });
    const prop2 = resExplicit.metadata?.proposal as VisualOperationProposal;
    expect(prop2.compiledPrompt).toBe('1girl, celadon dress, misty river');
    expect(prop2.itemPrompts).toHaveLength(2);
    expect(prop2.itemPrompts?.[0]?.width).toBe(832);
    expect(prop2.itemPrompts?.[0]?.height).toBe(1216);
    expect(resolveProposalItemPrompt(prop2, 0).promptText).toBe('1girl, ink wash, crane');
    expect(resolveProposalItemPrompt(prop2, 1).promptText).toBe('1boy, silver sword, pine tree');
    expect(resolveProposalItemPrompt(prop2, 1).negativePrompt).toBe('modern city');

    // 3c. P1-1: promptSummaryZh last-resort fallback + dual-track enforcement & adultOnly broadcast isolation
    const resSummaryFallback = await proposeVisualGenerationHandler({
      projectDir: PROJ_PUBLIC,
      sessionId: 'sess-r30-summary',
      abort,
      params: {
        projectId: pidPublic,
        title: '竹林月色',
        promptSummaryZh: '白衣少女执油纸伞立于雨夜竹林，冷月逆光水彩构图',
        sampleCount: 1,
        maxImages: 1,
      },
    });
    const propSummary = resSummaryFallback.metadata?.proposal as VisualOperationProposal;
    expect(propSummary.compiledPrompt).toBe('白衣少女执油纸伞立于雨夜竹林，冷月逆光水彩构图');
    expect(resolveProposalItemPrompt(propSummary, 0).promptText).toBe(
      '白衣少女执油纸伞立于雨夜竹林，冷月逆光水彩构图',
    );
    expect(isProposalAdultOnly(pipeline, propSummary)).toBe(false);

    // Adult content in public_serialized or dual_track_public MUST throw VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN with 0 broadcasts
    publicWinSend.mockClear();
    otherWinSend.mockClear();
    await expect(
      proposeVisualGenerationHandler({
        projectDir: PROJ_PUBLIC,
        sessionId: 'sess-r30-pub-adult-reject',
        abort,
        params: {
          projectId: pidPublic,
          prompt: '1girl, nsfw, lingerie, nude',
        },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
    await expect(
      proposeVisualGenerationHandler({
        projectDir: PROJ_DUAL,
        sessionId: 'sess-r30-dual-pub-adult-reject',
        abort,
        params: {
          chapterId: 'ch-pub',
          prompt: '1girl, explicit, hentai',
        },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);
    expect(publicWinSend).not.toHaveBeenCalled();
    expect(otherWinSend).not.toHaveBeenCalled();

    // Authorized adult_native_r18 proposal sets ratingScope='adult_only' (isProposalAdultOnly === true)
    // and broadcasts ONLY to adult-authorized window, NEVER to public window
    const resR18 = await proposeVisualGenerationHandler({
      projectDir: PROJ_R18,
      sessionId: 'sess-r30-r18-ok',
      abort,
      params: {
        projectId: pidR18,
        prompt: '1girl, evening dress, candlelight',
      },
    });
    const propR18 = resR18.metadata?.proposal as VisualOperationProposal;
    expect(isProposalAdultOnly(pipeline, propR18)).toBe(true);
    expect(otherWinSend).toHaveBeenCalledTimes(1);
    expect(publicWinSend).not.toHaveBeenCalled();

    // R2 P1: target-only-clamps-down invariant & zero existence oracle on dual_track_hybrid
    const dualPubReadCtx = {
      target: { chapterId: 'ch-pub' },
    } as unknown as import('@closure/shared-contracts').NativeReadContext;
    const dualAdultReadCtx = {
      target: { chapterId: 'ch-r18' },
    } as unknown as import('@closure/shared-contracts').NativeReadContext;

    // 1) dual_track_public (no readContext or ch-pub readContext) targeting ch-r18 MUST NOT self-elevate!
    for (const rc of [undefined, dualPubReadCtx]) {
      await expect(
        proposeVisualGenerationHandler({
          projectDir: PROJ_DUAL,
          sessionId: 'sess-r30-dual-probe-r18-adult',
          abort,
          ...(rc ? { readContext: rc } : {}),
          params: {
            targetSubjectKind: 'chapter',
            targetSubjectId: 'ch-r18',
            prompt: '1girl, nsfw, lingerie',
          },
        }),
      ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

      await expect(
        proposeVisualGenerationHandler({
          projectDir: PROJ_DUAL,
          sessionId: 'sess-r30-dual-probe-chid-adult',
          abort,
          ...(rc ? { readContext: rc } : {}),
          params: {
            chapterId: 'ch-r18',
            prompt: '1girl, explicit, hentai',
          },
        }),
      ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

      // All-ages prompt targeting ch-r18 in public session MUST return ratingScope='general' (zero existence oracle)
      const safeTargetRes = await proposeVisualGenerationHandler({
        projectDir: PROJ_DUAL,
        sessionId: 'sess-r30-dual-probe-safe',
        abort,
        ...(rc ? { readContext: rc } : {}),
        params: {
          targetSubjectKind: 'chapter',
          targetSubjectId: 'ch-r18',
          chapterId: 'ch-r18',
          prompt: '1girl, hanfu, bamboo forest',
        },
      });
      const safeTargetProp = safeTargetRes.metadata?.proposal as VisualOperationProposal;
      expect(pipeline.getProposalExtras(safeTargetProp.proposalId)?.ratingScope).toBe('general');
      expect(isProposalAdultOnly(pipeline, safeTargetProp)).toBe(false);
    }

    // 2) dual_track_adult (ch-r18 readContext): allows adult proposal on ch-r18, but clamps DOWN when targeting ch-pub
    const dualAdultOkRes = await proposeVisualGenerationHandler({
      projectDir: PROJ_DUAL,
      sessionId: 'sess-r30-dual-adult-ok',
      abort,
      readContext: dualAdultReadCtx,
      params: {
        chapterId: 'ch-r18',
        prompt: '1girl, nsfw, lingerie, candlelight',
      },
    });
    const dualAdultOkProp = dualAdultOkRes.metadata?.proposal as VisualOperationProposal;
    expect(pipeline.getProposalExtras(dualAdultOkProp.proposalId)?.ratingScope).toBe('adult_only');
    expect(isProposalAdultOnly(pipeline, dualAdultOkProp)).toBe(true);

    await expect(
      proposeVisualGenerationHandler({
        projectDir: PROJ_DUAL,
        sessionId: 'sess-r30-dual-adult-clamp-down',
        abort,
        readContext: dualAdultReadCtx,
        params: {
          chapterId: 'ch-pub',
          prompt: '1girl, nsfw, lingerie',
        },
      }),
    ).rejects.toThrow(/VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN/);

    const clampedGeneralRes = await proposeVisualGenerationHandler({
      projectDir: PROJ_DUAL,
      sessionId: 'sess-r30-dual-adult-clamp-safe',
      abort,
      readContext: dualAdultReadCtx,
      params: {
        targetSubjectKind: 'chapter',
        targetSubjectId: 'ch-pub',
        prompt: '1girl, hanfu, lantern',
      },
    });
    const clampedGeneralProp = clampedGeneralRes.metadata?.proposal as VisualOperationProposal;
    expect(pipeline.getProposalExtras(clampedGeneralProp.proposalId)?.ratingScope).toBe('general');
    expect(isProposalAdultOnly(pipeline, clampedGeneralProp)).toBe(false);

    // 3) toolExecution bestEffortWriteScope forwards host-qualified readContext to propose_visual_generation
    const origReadNativeReadContext = nativeDialoguePorts.readNativeReadContext;
    const readCtxSpy = vi.fn(async () => ({
      status: 'qualified' as const,
      context: dualAdultReadCtx,
    }));
    nativeDialoguePorts.readNativeReadContext = readCtxSpy;
    try {
      const execRes = await handleToolExecute({
        toolId: 'propose_visual_generation',
        projectDir: PROJ_DUAL,
        sessionId: 'sess-r30-exec-dual-adult',
        abort,
        nativeTurnReference: {
          sessionId: 'sess-r30-exec-dual-adult',
          originalRequestId: 'req-r30-dual-adult',
        },
        params: {
          title: '双轨成人章提案',
          prompt: '1girl, nsfw, candlelight',
        },
      });
      expect(readCtxSpy).toHaveBeenCalled();
      expect(execRes.metadata?.ok).toBe(true);
      const execProp = execRes.metadata?.proposal as VisualOperationProposal;
      expect(pipeline.getProposalExtras(execProp.proposalId)?.ratingScope).toBe('adult_only');
      expect(isProposalAdultOnly(pipeline, execProp)).toBe(true);
    } finally {
      nativeDialoguePorts.readNativeReadContext = origReadNativeReadContext;
    }

    // 3d. 00000 showcase sandbox still refuses propose_visual_generation with 0 broadcasts
    publicWinSend.mockClear();
    await expect(
      proposeVisualGenerationHandler({
        projectDir: PROJ_SHOWCASE,
        sessionId: 'sess-r30-sandbox',
        abort,
        params: {
          projectId: '00000',
          prompt: '1girl, magical girl',
        },
      }),
    ).rejects.toThrow(ShowcaseSandboxReadonlyError);
    expect(publicWinSend).not.toHaveBeenCalled();
  });
});
