import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import type { OptionalLocalVisualToolDescriptor } from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const state = vi.hoisted(() => ({
  homeDir: '',
  userDataDir: '',
  senderProjectById: new Map<number, string>(),
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  safeStorageAvailable: true,
  safeStorageBackend: 'gnome_libsecret',
  encryptString: vi.fn((plaintext: string) => Buffer.from(`v10${plaintext}`, 'utf-8')),
  decryptString: vi.fn((buf: Buffer) => {
    const raw = buf.toString('utf-8');
    if (!raw.startsWith('v10') && !raw.startsWith('v11')) throw new Error('bad cipher');
    return raw.slice(3);
  }),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const wrapped = {
    ...actual,
    homedir: () => state.homeDir || actual.homedir(),
  };
  return { ...wrapped, default: wrapped };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return state.userDataDir || state.homeDir;
      if (name === 'documents') return path.join(state.homeDir, 'Documents');
      return state.homeDir;
    },
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) => {
      state.handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      state.handlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
  Menu: {
    buildFromTemplate: vi.fn((tpl: unknown) => tpl),
    setApplicationMenu: vi.fn(),
  },
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  shell: {
    trashItem: vi.fn(async () => undefined),
  },
  safeStorage: {
    isEncryptionAvailable: () => state.safeStorageAvailable,
    getSelectedStorageBackend: () => state.safeStorageBackend,
    encryptString: state.encryptString,
    decryptString: state.decryptString,
  },
}));

vi.mock('@closure/shell-core/core/watchedProjectRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shell-core/core/watchedProjectRegistry')>()),
  getSenderWatchedProjectDir: (senderId: number) => state.senderProjectById.get(senderId),
}));

import { closeDb } from '@closure/storage-engine/db';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  getProject,
  registerEphemeralShowcaseProject,
} from '@closure/storage-engine/db/projectRepository';
import {
  getActiveCraftKbLocale,
  setActiveCraftKbLocale,
} from '@closure/storage-engine/db/craftKbPaths';
import {
  recordVisualDerivation,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import {
  allowPath,
  allowReadableStaticRoot,
  clearShowcaseWriteGuards,
  clearTransientFileGrants,
  getProjectsRoot,
  initProjectsRoot,
  revokePath,
} from '@closure/shell-core/core/pathGuard';
import {
  installShowcasePathWriteGuard,
  registerShowcaseSenderProjectResolver,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { registerCraftKbAndPresetHubIpc } from '../main/ipc/craftKbAndPresetHubIpc';
import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import { executeSafeDelete } from '../main/ipc/safeDelete/executeEntityAndAssetDelete';
import { CREDITS_READ_ELECTRON_NOTICE_CHANNEL, registerCreditsIpc } from '../main/ipc/creditsIpc';
import { _setCraftKbLocaleReindexForTest } from '../main/config/modelConfigWriters';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { authorizeLocalCodexPath } from '@closure/media-research/imageStudio/personalCodexImporter';
import { authorizeCommunityPackLocalArchive } from '@closure/media-research/imageStudio/communityDictionaryDownloader';
import { OptionalLocalVisualToolManager } from '@closure/media-research/imageStudio/visualPipelineService';
import {
  readNovelAiCredentialFromMainVault,
  resetStudioPreferencesCacheForTest,
  saveStudioAccount,
  saveStudioRelayAccount,
} from '@closure/media-research/imageStudio/studioPreferencesStore';
import {
  ArtifactSecurityError,
  downloadVerifiedArtifactToBuffer,
  downloadVerifiedArtifactToFile,
  extractVerifiedZipArchive,
  preScanZipCentralDirectory,
} from '@closure/shell-core/tools/verifiedArtifactDownloader';
import afterPackSlim from '../build/afterPackSlim.mjs';

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const TEST_MAIN_FRAME = { isDestroyed: () => false };
const TEST_SUB_FRAME = { isDestroyed: () => false };
function makeMainEvent(senderId = 1) {
  return {
    sender: { id: senderId, mainFrame: TEST_MAIN_FRAME, isDestroyed: () => false },
    senderFrame: TEST_MAIN_FRAME,
  };
}
function makeSubframeEvent(senderId = 1) {
  return {
    sender: { id: senderId, mainFrame: TEST_MAIN_FRAME, isDestroyed: () => false },
    senderFrame: TEST_SUB_FRAME,
  };
}

function makeMinimalPng(): Buffer {
  // Minimal valid PNG header + IHDR (1x1) + IEND
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.from([
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
  ]);
  const iend = Buffer.from([
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  return Buffer.concat([sig, ihdr, iend]);
}

function writeProjectFiles(dir: string, files: Record<string, string | Buffer>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(abs, content);
    else fs.writeFileSync(abs, content, 'utf8');
  }
}

describe('Wave E security/review regression suite (CR-waves-acd-1/4/5/6/7/9/10/13/14)', () => {
  let rootTmp = '';
  let profileDir = '';
  const origAppDataDir = process.env.CLOSURE_APP_DATA_DIR;
  beforeAll(() => {
    rootTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-we-fix-rev-sec-'));
    state.homeDir = path.join(rootTmp, 'home');
    state.userDataDir = path.join(rootTmp, 'userData');
    profileDir = path.join(rootTmp, 'profile');
    fs.mkdirSync(path.join(state.homeDir, 'Documents'), { recursive: true });
    fs.mkdirSync(state.userDataDir, { recursive: true });
    fs.mkdirSync(profileDir, { recursive: true });
    initProjectsRoot(path.join(state.homeDir, 'Documents'));
    registerShowcaseSenderProjectResolver((senderId) => state.senderProjectById.get(senderId));
    installShowcasePathWriteGuard();
  });
  beforeEach(() => {
    state.handlers.clear();
    state.senderProjectById.clear();
    clearTransientFileGrants();
    clearEphemeralShowcaseProject();
    state.safeStorageAvailable = true;
    state.safeStorageBackend = 'gnome_libsecret';
    process.env.CLOSURE_APP_DATA_DIR = path.join(rootTmp, 'studio-appdata');
    fs.mkdirSync(process.env.CLOSURE_APP_DATA_DIR, { recursive: true });
    resetStudioPreferencesCacheForTest();
    setActiveCraftKbLocale('zh-CN');
    _setCraftKbLocaleReindexForTest(null);
  });

  afterEach(() => {
    clearTransientFileGrants();
    clearEphemeralShowcaseProject();
    _setCraftKbLocaleReindexForTest(null);
  });

  afterAll(() => {
    clearShowcaseWriteGuards();
    try {
      closeDb();
    } catch {
      // ignore
    }
    if (origAppDataDir === undefined) delete process.env.CLOSURE_APP_DATA_DIR;
    else process.env.CLOSURE_APP_DATA_DIR = origAppDataDir;
    rmBestEffort(rootTmp);
  });

  it('CR-waves-acd-1: enforces requireGrant on visualDirectorIpc codex:import-local & visualDict:install-community-pack', async () => {
    const dispose = registerVisualDirectorIpc({ profileDir });
    try {
      const outsideDir = path.join(rootTmp, 'outside-user-desktop');
      fs.mkdirSync(outsideDir, { recursive: true });
      const codexFile = path.join(outsideDir, 'my-notes.md');
      fs.writeFileSync(codexFile, '# Rain\nPositive: hanfu, rain, lantern\n', 'utf8');
      const packCsv = path.join(outsideDir, 'custom-tags.csv');
      fs.writeFileSync(packCsv, 'hanfu,0,5000,"汉服"\n', 'utf8');

      const codexImport = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexImportLocal)!;
      const installPack = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.installCommunityPack)!;

      // 1. Bare ungranted external file is refused on codex:import-local
      const ungrantedCodex = (await codexImport(makeMainEvent(10), {
        mode: 'files',
        paths: [codexFile],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[]; skippedFiles: Array<{ reason: string }> };
      expect(ungrantedCodex.importedFiles).toHaveLength(0);
      expect(ungrantedCodex.skippedFiles[0]?.reason).toMatch(/grant|allowed scope/i);

      // 2. Grant bound to sender 10 is rejected for sender 99, then succeeds for sender 10
      const codexGrant = authorizeLocalCodexPath(codexFile, { senderId: 10 });
      const wrongSender = (await codexImport(makeMainEvent(99), {
        mode: 'files',
        paths: [codexGrant.grantId],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[]; skippedFiles: Array<{ reason: string }> };
      expect(wrongSender.importedFiles).toHaveLength(0);
      expect(wrongSender.skippedFiles[0]?.reason).toMatch(/sender mismatch/i);

      const grantedCodex = (await codexImport(makeMainEvent(10), {
        mode: 'files',
        paths: [codexGrant.grantId],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[]; totalEntries: number };
      expect(grantedCodex.importedFiles).toHaveLength(1);
      expect(grantedCodex.totalEntries).toBeGreaterThan(0);

      // 3. Bare ungranted localArchivePath is refused on visualDict:install-community-pack
      await expect(
        installPack(makeMainEvent(10), {
          packId: 'custom-url',
          localArchivePath: packCsv,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/outside allowed scope/i);

      // 4. Granted localArchivePath succeeds for matching sender
      const packGrant = authorizeCommunityPackLocalArchive(packCsv, { senderId: 10 });
      const installed = (await installPack(makeMainEvent(10), {
        packId: 'custom-url',
        localArchivePath: packGrant.grantId,
        explicitUserConfirmed: true,
      })) as { indexedEntries: number };
      expect(installed.indexedEntries).toBeGreaterThan(0);
    } finally {
      dispose();
    }
  });

  it('CR-waves-acd-1 closure: native pickers codex:pick-local-files & visualDict:pick-local-pack issue single-use sender-bound grants and reject executables/subframes', async () => {
    const outsideDir = path.join(rootTmp, 'outside-picker-closure');
    fs.mkdirSync(outsideDir, { recursive: true });
    const codexMd = path.join(outsideDir, 'picked-codex.md');
    fs.writeFileSync(codexMd, '# Bamboo\nPositive: ink wash, bamboo, mist\n', 'utf8');
    const packCsv = path.join(outsideDir, 'picked-pack.csv');
    fs.writeFileSync(packCsv, 'bamboo_mist,0,2500,"墨竹"\n', 'utf8');
    const evilExe = path.join(outsideDir, 'evil.exe');
    fs.writeFileSync(evilExe, 'MZ', 'utf8');
    const evilLnk = path.join(outsideDir, 'shortcut.lnk');
    fs.writeFileSync(evilLnk, 'LNK', 'utf8');

    const dialogQueue: Array<{ canceled: boolean; filePaths: string[] }> = [];
    const dispose = registerVisualDirectorIpc({
      profileDir,
      showOpenDialog: async () => dialogQueue.shift() ?? { canceled: true, filePaths: [] },
    });
    try {
      const pickCodex = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexPickLocalFiles)!;
      const codexImport = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.codexImportLocal)!;
      const pickPack = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.pickCommunityPackArchive)!;
      const installPack = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.installCommunityPack)!;

      const mainFrame = { isDestroyed: () => false };
      const subFrame = { isDestroyed: () => false };
      const mainEvent10 = {
        sender: { id: 10, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };
      const subEvent10 = {
        sender: { id: 10, mainFrame, isDestroyed: () => false },
        senderFrame: subFrame,
      };

      // 1. Subframe calls are blocked before opening any OS dialog
      await expect(pickCodex(subEvent10)).rejects.toThrow(/untrusted-frame/i);
      await expect(pickPack(subEvent10)).rejects.toThrow(/untrusted-frame/i);

      // 2. Dangerous executables selected in OS dialog are rejected with zero grants leaked
      dialogQueue.push({ canceled: false, filePaths: [codexMd, evilExe] });
      await expect(pickCodex(mainEvent10)).rejects.toThrow(/dangerous executable/i);
      const leakedCodex = (await codexImport(mainEvent10, {
        mode: 'files',
        paths: [codexMd],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[] };
      expect(leakedCodex.importedFiles).toHaveLength(0);

      dialogQueue.push({ canceled: false, filePaths: [evilLnk] });
      await expect(pickPack(mainEvent10)).rejects.toThrow(/dangerous executable/i);

      // 3. Valid native pick for codex: returns real readable path + single-use grant bound to sender 10
      dialogQueue.push({ canceled: false, filePaths: [codexMd] });
      const pickedCodex = (await pickCodex(mainEvent10)) as Array<{
        grantId: string;
        filePath: string;
        name: string;
      }>;
      expect(pickedCodex).toHaveLength(1);
      expect(pickedCodex[0]!.grantId).toMatch(/^grant_/);
      expect(pickedCodex[0]!.name).toBe('picked-codex.md');

      // Wrong sender cannot consume path grant
      const wrongSenderCodex = (await codexImport(makeMainEvent(99), {
        mode: 'files',
        paths: [pickedCodex[0]!.filePath],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[] };
      expect(wrongSenderCodex.importedFiles).toHaveLength(0);

      // Matching sender succeeds once, then replay is denied
      const importedCodex = (await codexImport(mainEvent10, {
        mode: 'files',
        paths: [pickedCodex[0]!.filePath],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[]; totalEntries: number; source: { label: string } };
      expect(importedCodex.importedFiles).toHaveLength(1);
      expect(importedCodex.totalEntries).toBeGreaterThan(0);
      expect(importedCodex.source.label).toBe('picked-codex.md');

      const replayCodex = (await codexImport(mainEvent10, {
        mode: 'files',
        paths: [pickedCodex[0]!.filePath],
        defaultRatingScope: 'general',
      })) as { importedFiles: string[] };
      expect(replayCodex.importedFiles).toHaveLength(0);

      // 4. Valid native pick for community pack: succeeds for matching sender, then replay denied
      dialogQueue.push({ canceled: false, filePaths: [packCsv] });
      const pickedPack = (await pickPack(mainEvent10)) as {
        grantId: string;
        filePath: string;
        name: string;
      } | null;
      expect(pickedPack).not.toBeNull();
      expect(pickedPack!.grantId).toMatch(/^grant_/);

      await expect(
        installPack(makeMainEvent(99), {
          packId: 'custom-url',
          localArchivePath: pickedPack!.filePath,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/outside allowed scope/i);

      const installedPack = (await installPack(mainEvent10, {
        packId: 'custom-url',
        localArchivePath: pickedPack!.filePath,
        explicitUserConfirmed: true,
      })) as { indexedEntries: number };
      expect(installedPack.indexedEntries).toBeGreaterThan(0);

      await expect(
        installPack(mainEvent10, {
          packId: 'custom-url',
          localArchivePath: pickedPack!.filePath,
          explicitUserConfirmed: true,
        }),
      ).rejects.toThrow(/outside allowed scope/i);
    } finally {
      dispose();
    }
  });

  it('CR-waves-acd-4: routes OptionalLocalVisualToolManager.downloadTool strictly through VerifiedArtifactDownloader', async () => {
    const manager = new OptionalLocalVisualToolManager();
    const toolsRoot = path.join(rootTmp, 'visual-tools-cr4');
    const zipFixture = new JSZip();
    zipFixture.file('realesrgan-ncnn-vulkan.exe', Buffer.from('MZ-verified-realesrgan-win32'));
    zipFixture.file(
      'realesrgan-ncnn-vulkan',
      Buffer.from('#!/bin/sh\necho verified-realesrgan-posix\n'),
    );
    const zipBytes = await zipFixture.generateAsync({ type: 'uint8array' });
    const payload = Buffer.allocUnsafe(zipBytes.byteLength);
    payload.set(zipBytes);
    const validSha = sha256(payload);

    const makeDescriptor = (downloadUrl: string): OptionalLocalVisualToolDescriptor => ({
      toolId: 'realesrgan_ncnn_vulkan',
      name: 'Real-ESRGAN ncnn-Vulkan',
      category: 'upscaler',
      bundledByDefault: false,
      requiresExplicitUserConfirmation: true,
      license: 'BSD-3-Clause',
      upstreamAuthor: 'xinntao',
      upstreamUrl: 'https://github.com/xinntao/Real-ESRGAN',
      version: 'v0.2.5.0',
      downloadUrl,
      sha256: validSha,
      approxSizeBytes: payload.byteLength,
      supportedPlatforms: ['win32-x64'],
      supportsRatingRailSplit: false,
      models: [],
    });

    const officialUrl =
      'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-windows.zip';
    const trustedManifestOverride = {
      realesrgan_ncnn_vulkan: { version: 'v0.2.5.0', downloadUrl: officialUrl, sha256: validSha },
    };
    const noopFetch = vi.fn(async () => new Response(payload, { status: 200 }));

    // 1. Rejects non-HTTPS, untrusted host, SSRF loopback, and wrong GitHub repo before touching fetch
    for (const badUrl of [
      'http://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/a.zip',
      'https://evil.example/realesrgan.zip',
      'https://127.0.0.1:8080/internal',
      'https://github.com/attacker/evil-repo/releases/download/v1/pwn.zip',
    ]) {
      await expect(
        manager.downloadTool(makeDescriptor(badUrl), {
          toolsRootDir: toolsRoot,
          explicitUserConfirmed: true,
          trustedManifestOverride,
          fetchImpl: noopFetch,
        }),
      ).rejects.toThrow();
    }
    expect(noopFetch).not.toHaveBeenCalled();

    // 2. Rejects 302 redirect to loopback SSRF
    await expect(
      manager.downloadTool(makeDescriptor(officialUrl), {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        trustedManifestOverride,
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data' },
          }),
      }),
    ).rejects.toThrow(/private\/loopback|allowlist/i);

    // 3. Enforces streaming maxBytes cap
    await expect(
      manager.downloadTool(makeDescriptor(officialUrl), {
        toolsRootDir: toolsRoot,
        explicitUserConfirmed: true,
        trustedManifestOverride,
        maxBytes: 10,
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toThrow(/safety cap|safety limit/i);

    // 4. Succeeds across official GitHub -> objects.githubusercontent.com redirect with matching SHA-256
    const status = await manager.downloadTool(makeDescriptor(officialUrl), {
      toolsRootDir: toolsRoot,
      explicitUserConfirmed: true,
      trustedManifestOverride,
      fetchImpl: async (url) => {
        if (url === officialUrl) {
          return new Response(null, {
            status: 302,
            headers: {
              location:
                'https://objects.githubusercontent.com/github-production-release-asset/realesrgan.zip',
            },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      },
    });
    expect(status.installed).toBe(true);
    expect(status.verifiedSha256).toBe(validSha);
    manager.dispose();
  });

  it('CR-waves-acd-5: saveStudioAccount preserves existing NovelAI vault key on empty/undefined token unless clearToken: true', () => {
    const originalToken = 'pst-preserve-novelai-secret-11223344';
    const first = saveStudioAccount({
      token: originalToken,
      baseUrl: 'https://image.novelai.net',
      mode: 'official',
    });
    expect(first.hasToken).toBe(true);
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(originalToken);

    // Empty string token without clearToken MUST NOT wipe the saved key
    const afterEmptyTokenSave = saveStudioAccount({
      token: '',
      baseUrl: 'https://relay.example.invalid',
      mode: 'relay',
    });
    expect(afterEmptyTokenSave.hasToken).toBe(true);
    expect(afterEmptyTokenSave.mode).toBe('relay');
    expect(afterEmptyTokenSave.baseUrl).toBe('https://relay.example.invalid');
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(originalToken);

    // Omitted token also preserves existing key
    const afterUndefinedTokenSave = saveStudioAccount({
      baseUrl: 'https://image.novelai.net',
      mode: 'official',
    });
    expect(afterUndefinedTokenSave.hasToken).toBe(true);
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(originalToken);

    // Relay save with empty apiKey also preserves existing key
    const afterEmptyRelay = saveStudioRelayAccount({
      baseUrl: 'https://relay-2.example.invalid',
      apiKey: '',
      enabled: true,
    });
    expect(afterEmptyRelay.hasToken).toBe(true);
    expect(readNovelAiCredentialFromMainVault()?.apiKey).toBe(originalToken);

    // Explicit clearToken: true clears the key cleanly
    const afterClear = saveStudioAccount({ clearToken: true });
    expect(afterClear.hasToken).toBe(false);
    expect(afterClear.tokenPreview).toBe('');
    expect(readNovelAiCredentialFromMainVault()?.apiKey ?? '').toBe('');
  });

  it('CR-waves-acd-6: permanentDeleteConfirmed deletes an allowPath-registered project cleanly while blocking protected roots', async () => {
    const projectsRoot = getProjectsRoot();
    const targetProj = path.join(projectsRoot, 'perm-delete-real-proj');
    const siblingProj = path.join(projectsRoot, 'parent-group', 'sibling-proj');
    fs.mkdirSync(targetProj, { recursive: true });
    fs.mkdirSync(siblingProj, { recursive: true });

    const doc = createEmptyProjectDocument('永久删除测试作品');
    const reg = ensureProject({
      name: '永久删除测试作品',
      type: 'novel',
      localFingerprint: targetProj,
      path: targetProj,
    });
    (doc.meta as Record<string, unknown>).project_id = reg.projectId;
    saveProject(targetProj, doc);

    // Production always calls allowPath(projectPath) when creating/opening a project!
    allowPath(targetProj);
    allowPath(siblingProj);

    const res = await executeSafeDelete({
      projectPath: targetProj,
      target: { kind: 'project', id: reg.projectId },
      permanentDeleteConfirmed: true,
    });
    expect(res.ok).toBe(true);
    expect(res.applied).toBe(true);
    expect(fs.existsSync(targetProj)).toBe(false);
    expect(getProject(targetProj)?.deletedAt).toBeTruthy();

    // Protected roots (PROJECTS_ROOT, homedir, showcase 00000, parent containing siblingProj) MUST still be rejected!
    const parentGroup = path.join(projectsRoot, 'parent-group');
    const parentReg = ensureProject({
      name: '非法父目录',
      type: 'novel',
      localFingerprint: parentGroup,
      path: parentGroup,
    });
    const parentDoc = createEmptyProjectDocument('非法父目录');
    (parentDoc.meta as Record<string, unknown>).project_id = parentReg.projectId;
    saveProject(parentGroup, parentDoc);

    await expect(
      executeSafeDelete({
        projectPath: parentGroup,
        target: { kind: 'project', id: parentReg.projectId },
        permanentDeleteConfirmed: true,
      }),
    ).rejects.toThrow(/protected root/i);
    expect(fs.existsSync(siblingProj)).toBe(true);

    const projectsRootDelete = await executeSafeDelete({
      projectPath: projectsRoot,
      target: { kind: 'project', id: '00001' },
      permanentDeleteConfirmed: true,
    });
    expect(projectsRootDelete.ok).toBe(false);
    expect(fs.existsSync(projectsRoot)).toBe(true);

    revokePath(siblingProj);
  });

  it('CR-waves-acd-7: enforces R18 isolation on assetDetail, publishRun, and craftKbAndPresetHubIpc watchedProjectDir precedence', async () => {
    const projectsRoot = getProjectsRoot();
    const allAgesDir = path.join(projectsRoot, 'cr7-all-ages');
    const dualTrackDir = path.join(projectsRoot, 'cr7-dual-track');
    const showcaseDir = path.join(rootTmp, 'cr7-showcase-00000');
    const pngBytes = makeMinimalPng();

    writeProjectFiles(allAgesDir, {
      'project.yaml': 'meta:\n  id: cr7-all-ages\n  title: 全龄作品\n',
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'public_serialized',
      }),
      'assets/images/gen.png': pngBytes,
      'assets/images/adult.png': pngBytes,
    });
    writeProjectFiles(dualTrackDir, {
      'project.yaml': [
        'meta:',
        '  id: cr7-dual-track',
        '  title: 双轨作品',
        'novel:',
        '  chapters:',
        '    - id: ch-public',
        '      title: 公开章',
        '      sort_order: 0',
        '      distributionMode: public_platform',
        '    - id: ch-adult',
        '      title: 成人章',
        '      sort_order: 1',
        '      distributionMode: internal_unlocked',
      ].join('\n'),
      'settings/writing-rules.json': JSON.stringify({
        version: 1,
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      'settings/chapter-rule-overrides.json': JSON.stringify({
        'ch-public': { distributionPolicy: { distributionMode: 'public_platform' } },
        'ch-adult': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      }),
      'assets/images/gen.png': pngBytes,
      'assets/images/adult.png': pngBytes,
    });
    writeProjectFiles(showcaseDir, {
      'project.yaml': 'meta:\n  id: showcase-demo\n  title: 示范书\n',
    });

    allowPath(allAgesDir);
    allowPath(dualTrackDir);
    allowReadableStaticRoot(showcaseDir);
    const allAgesReg = ensureProject({
      name: '全龄作品',
      type: 'novel',
      localFingerprint: allAgesDir,
      path: allAgesDir,
    });
    const dualReg = ensureProject({
      name: '双轨作品',
      type: 'novel',
      localFingerprint: dualTrackDir,
      path: dualTrackDir,
    });
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: '示范书',
      type: 'novel',
      localFingerprint: showcaseDir,
      path: showcaseDir,
      identityBackfillPending: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const genAsset = upsertVisualAsset({
      projectId: allAgesReg.projectId,
      sha256: sha256(Buffer.from('gen-1')),
      relativePath: 'assets/images/gen.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 1,
      height: 1,
      ratingScope: 'general',
    }).asset;
    const adultAsset = upsertVisualAsset({
      projectId: allAgesReg.projectId,
      sha256: sha256(Buffer.from('adult-1')),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 1,
      height: 1,
      ratingScope: 'adult_only',
    }).asset;
    recordVisualDerivation({
      projectId: allAgesReg.projectId,
      parentAssetId: genAsset.assetId,
      childAssetId: adultAsset.assetId,
      derivationKind: 'variant',
    });

    const dualAdultAsset = upsertVisualAsset({
      projectId: dualReg.projectId,
      sha256: sha256(Buffer.from('dual-adult-1')),
      relativePath: 'assets/images/adult.png',
      mimeType: 'image/png',
      byteLength: pngBytes.byteLength,
      width: 1,
      height: 1,
      ratingScope: 'adult_only',
    }).asset;

    const disposeVisual = registerVisualDirectorIpc({ profileDir });
    const disposeCraft = registerCraftKbAndPresetHubIpc();
    try {
      const assetDetail = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.assetDetail)!;
      const publishRun = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
      const listDocs = state.handlers.get(CRAFT_KB_IPC_CHANNELS.listDocs)!;
      const listPacks = state.handlers.get(PRESET_HUB_IPC_CHANNELS.listPacks)!;

      // 1. All-ages project rejects spoofed cross-project projectDir and hides adult_only asset on assetDetail
      state.senderProjectById.set(201, allAgesDir);
      await expect(
        assetDetail(makeMainEvent(201), {
          projectId: allAgesReg.projectId,
          assetId: adultAsset.assetId,
          projectDir: dualTrackDir,
          chapterId: 'ch-adult',
        }),
      ).rejects.toThrow(/VISUAL_ASSET_CROSS_PROJECT_FORBIDDEN|cross-project access denied/);
      const deniedDetail = (await assetDetail(makeMainEvent(201), {
        projectId: allAgesReg.projectId,
        assetId: adultAsset.assetId,
        chapterId: 'ch-adult',
      })) as { asset: unknown };
      expect(deniedDetail.asset).toBeNull();

      // 2. General parent asset's derivationTree strips adult_only descendants on all-ages track
      const genDetail = (await assetDetail(makeMainEvent(201), {
        projectId: allAgesReg.projectId,
        assetId: genAsset.assetId,
      })) as {
        asset: { assetId: string } | null;
        derivationTree: { descendants: Array<{ assetId: string }> } | null;
      };
      expect(genDetail.asset?.assetId).toBe(genAsset.assetId);
      expect(genDetail.derivationTree?.descendants).toEqual([]);

      // 3. Dual-track project allows adult_only detail ONLY on adult chapter, denies on public chapter
      state.senderProjectById.set(202, dualTrackDir);
      const dualPublicDetail = (await assetDetail(makeMainEvent(202), {
        projectId: dualReg.projectId,
        assetId: dualAdultAsset.assetId,
        chapterId: 'ch-public',
      })) as { asset: unknown };
      expect(dualPublicDetail.asset).toBeNull();

      const dualAdultDetail = (await assetDetail(makeMainEvent(202), {
        projectId: dualReg.projectId,
        assetId: dualAdultAsset.assetId,
        chapterId: 'ch-adult',
      })) as { asset: { assetId: string } | null };
      expect(dualAdultDetail.asset?.assetId).toBe(dualAdultAsset.assetId);

      // 4. publishRun rejects exporting adult_only asset on all-ages project and dual-track public chapter
      const outDirAllAges = path.join(allAgesDir, 'publish-out');
      await expect(
        publishRun(makeMainEvent(201), {
          projectPath: allAgesDir,
          request: {
            jobId: 'pub-r18-deny',
            projectId: allAgesReg.projectId,
            sourceAssetIds: [adultAsset.assetId],
            outputDir: outDirAllAges,
            useHardlinkStaging: true,
            detachBeforeWrite: true,
            metadataPolicy: 'wipe_all_for_public_release',
            outputFormat: 'png',
            renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          },
        }),
      ).rejects.toThrow(/adult_only/i);

      // 5. craftKbAndPresetHubIpc: watchedProjectDir (all-ages / 00000) CANNOT be overridden by explicitProjectDir
      await expect(
        listDocs(makeMainEvent(201), {
          projectDir: dualTrackDir,
          chapterId: 'ch-adult',
          allowAdult: true,
        }),
      ).rejects.toThrow(/cross-project access denied/);

      // Unbound sender passing unauthorized path outside pathGuard fails closed to allowAdult: false
      const unauthorizedOutsideDir = path.join(rootTmp, 'unregistered-r18-spoof');
      writeProjectFiles(unauthorizedOutsideDir, {
        'settings/writing-rules.json': JSON.stringify({
          version: 1,
          bookDistributionProfile: 'adult_only_private',
        }),
      });
      const unauthPacks = (await listPacks(makeMainEvent(999), {
        projectDir: unauthorizedOutsideDir,
        allowAdult: true,
      })) as { items?: Array<{ ratingScope?: string; adultOnly?: boolean }> };
      const packItems = Array.isArray(unauthPacks) ? unauthPacks : (unauthPacks?.items ?? []);
      expect(packItems.every((p) => p.ratingScope !== 'adult_only' && p.adultOnly !== true)).toBe(
        true,
      );
    } finally {
      disposeVisual();
      disposeCraft();
    }
  });

  it('CR-waves-acd-9: tail-scans ZIP EOCD (resists spoofed PK\\x01\\x02 in payload, avoids false DoS) and cancels aborted streams', async () => {
    // 1. Legitimate ZIP whose file payload contains raw PK\x01\x02 + fake symlink bits MUST NOT false-positive!
    const fakeCdHeader = Buffer.alloc(60, 0);
    fakeCdHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
    fakeCdHeader.writeUInt16LE(8, 28); // nameLen
    fakeCdHeader.writeUInt16LE(0xffff, 30); // huge fake extraLen
    fakeCdHeader.writeUInt32LE((0o120000 << 16) >>> 0, 38); // fake symlink mode
    fakeCdHeader.write('../pwn!!', 46, 'utf8');

    const benignZip = new JSZip();
    benignZip.file('binary-with-magic.bin', fakeCdHeader, { compression: 'STORE' });
    const benignBuf = await benignZip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    expect(() => preScanZipCentralDirectory(benignBuf, 100)).not.toThrow();

    const benignZipPath = path.join(rootTmp, 'benign-magic.zip');
    const benignOutDir = path.join(rootTmp, 'benign-magic-out');
    fs.writeFileSync(benignZipPath, benignBuf);
    const extracted = await extractVerifiedZipArchive(benignZipPath, benignOutDir);
    expect(extracted.extractedFiles).toBe(1);

    // 2. Malicious ZIP embedding fake PK\x01\x02 with huge extraLen in payload to skip a REAL ZipSlip CD entry MUST BE CAUGHT!
    const attackZip = new JSZip();
    attackZip.file('decoy.bin', fakeCdHeader, { compression: 'STORE' });
    attackZip.file('aa/escape.txt', 'pwn', { compression: 'STORE' });
    const attackBuf = Buffer.from(
      await attackZip.generateAsync({ type: 'nodebuffer', compression: 'STORE' }),
    );
    let cur = 0;
    while (true) {
      const idx = attackBuf.indexOf(Buffer.from('aa/escape.txt'), cur);
      if (idx === -1) break;
      Buffer.from('../escape.txt').copy(attackBuf, idx);
      cur = idx + 13;
    }
    expect(() => preScanZipCentralDirectory(attackBuf, 100)).toThrow(/越界路径/);

    // 3. Garbage non-ZIP buffer missing EOCD fails closed
    expect(() => preScanZipCentralDirectory(Buffer.from('not-a-zip-archive-at-all'), 100)).toThrow(
      ArtifactSecurityError,
    );

    // 4. Stream cancel() is awaited BEFORE releaseLock() on maxBytes overflow (buffer + file)
    const bufferCancelSpy = vi.fn(async () => undefined);
    const makeOversizeStreamResponse = (cancelSpy: () => Promise<void>) => {
      let emitted = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(new Uint8Array(64));
          } else {
            controller.enqueue(new Uint8Array(64));
          }
        },
        cancel: () => cancelSpy(),
      });
      return new Response(body, { status: 200 });
    };

    await expect(
      downloadVerifiedArtifactToBuffer({
        url: 'https://github.com/org/repo/releases/download/v1/big.bin',
        allowedDomains: ['github.com'],
        guard: async () => undefined,
        fetchFn: async () => makeOversizeStreamResponse(bufferCancelSpy),
        maxBytes: 32,
        requireSha256: false,
      }),
    ).rejects.toThrow(/safety cap/i);
    expect(bufferCancelSpy).toHaveBeenCalledTimes(1);

    const fileCancelSpy = vi.fn(async () => undefined);
    await expect(
      downloadVerifiedArtifactToFile({
        urls: ['https://github.com/org/repo/releases/download/v1/big.bin'],
        destPath: path.join(rootTmp, 'oversize.bin'),
        allowedDomains: ['github.com'],
        guard: async () => undefined,
        fetchFn: async () => makeOversizeStreamResponse(fileCancelSpy),
        maxBytes: 32,
        requireSha256: false,
      }),
    ).rejects.toThrow(/safety cap/i);
    expect(fileCancelSpy).toHaveBeenCalledTimes(1);
  });

  it('CR-waves-acd-10/13/14: aligns macOS afterPackSlim license pruning, fails closed in creditsIpc, and triggers craft-kb reindex on locale change', async () => {
    // 1. macOS afterPackSlim: MUST keep Closure.app/Contents/Resources/LICENSES/electron/LICENSES.chromium.html
    //    when LICENSES.chromium.html only exists OUTSIDE Closure.app!
    const macOut = path.join(rootTmp, 'mac-out-1');
    const macRes = path.join(macOut, 'Closure.app', 'Contents', 'Resources');
    const macDupLicense = path.join(macRes, 'LICENSES', 'electron', 'LICENSES.chromium.html');
    fs.mkdirSync(path.dirname(macDupLicense), { recursive: true });
    fs.mkdirSync(path.join(macRes, 'visual-kb'), { recursive: true });
    fs.writeFileSync(
      path.join(macRes, 'visual-kb', 'visual-dictionary.sqlite'),
      'SQLite format 3\0',
      'utf8',
    );
    fs.writeFileSync(
      path.join(macOut, 'LICENSES.chromium.html'),
      '<div class="product">outer</div>',
      'utf8',
    );
    fs.writeFileSync(macDupLicense, '<div class="product">inner</div>', 'utf8');

    await afterPackSlim({
      electronPlatformName: 'darwin',
      arch: 3, // arm64
      appOutDir: macOut,
      packager: { appInfo: { productFilename: 'Closure' } },
    });
    expect(fs.existsSync(macDupLicense)).toBe(true);

    // When Contents/LICENSES.chromium.html exists INSIDE Closure.app, pruning the duplicate IS safe
    fs.writeFileSync(
      path.join(macOut, 'Closure.app', 'Contents', 'LICENSES.chromium.html'),
      '<div class="product">contents</div>',
      'utf8',
    );
    await afterPackSlim({
      electronPlatformName: 'darwin',
      arch: 3,
      appOutDir: macOut,
      packager: { appInfo: { productFilename: 'Closure' } },
    });
    expect(fs.existsSync(macDupLicense)).toBe(false);

    // 2. creditsIpc: omitted options MUST fail closed (never skip mainFrame check)
    registerCreditsIpc();
    const readCreditNoOpts = state.handlers.get(CREDITS_READ_ELECTRON_NOTICE_CHANNEL)!;
    const validMainFrame = { url: 'file:///app/index.html' };
    const validEvent = {
      sender: {
        mainFrame: validMainFrame,
        isDestroyed: () => false,
        getURL: () => 'file:///app/index.html',
      },
      senderFrame: validMainFrame,
    };
    await expect(readCreditNoOpts(validEvent, 'electron-bundled/1')).rejects.toThrow(
      /credits\/untrusted-sender/,
    );
    await expect(readCreditNoOpts({}, 'electron-bundled/1')).rejects.toThrow(/untrusted-frame/);

    // 3. configIpc: switching locale triggers craft-kb hot reindex; unchanged locale does not
    const reindexSpy = vi.fn(async () => undefined);
    _setCraftKbLocaleReindexForTest(reindexSpy);
    registerConfigIpc();
    const savePrefs = state.handlers.get('config:save-user-preferences')!;

    await savePrefs(validEvent, { theme: 'system', locale: 'en-US' });
    expect(getActiveCraftKbLocale()).toBe('en-US');
    expect(reindexSpy).toHaveBeenCalledTimes(1);

    await savePrefs(validEvent, { theme: 'dark', locale: 'en-US' });
    expect(reindexSpy).toHaveBeenCalledTimes(1);

    await savePrefs(validEvent, { theme: 'dark', locale: 'ja-JP' });
    expect(getActiveCraftKbLocale()).toBe('ja-JP');
    expect(reindexSpy).toHaveBeenCalledTimes(2);
  });

  it('CR-delta-1: rejects subframes on newly hardened IPC modules and blocks readableStaticRoots writes via assertWritableSafePath', async () => {
    const readonlyStaticDir = path.join(rootTmp, 'readonly-static-wallpapers');
    const writableProjectDir = path.join(rootTmp, 'writable-project-cr-delta-1');
    fs.mkdirSync(readonlyStaticDir, { recursive: true });
    fs.mkdirSync(writableProjectDir, { recursive: true });
    allowReadableStaticRoot(readonlyStaticDir);
    allowPath(writableProjectDir);

    const disposeVisual = registerVisualDirectorIpc({ profileDir });
    const disposeCraft = registerCraftKbAndPresetHubIpc();
    registerProjectMetaIpc();
    registerWorldIpc();
    try {
      const stylePackList = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackList)!;
      const stylePackSave = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)!;
      const publishRun = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.publishRun)!;
      const exportVisualBundle = state.handlers.get(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)!;
      const saveOverlay = state.handlers.get(CRAFT_KB_IPC_CHANNELS.saveOverlay)!;
      const saveMeta = state.handlers.get('project:save-meta')!;
      const worldOverview = state.handlers.get('world:overview')!;
      const worldUpsert = state.handlers.get('world:custom-table-upsert')!;

      const subEv = makeSubframeEvent(301);
      const mainEv = makeMainEvent(301);

      // 1. Subframe calls are strictly rejected across all newly hardened modules
      await expect(stylePackSave(subEv, { packId: 'x' })).rejects.toThrow(/untrusted-frame/i);
      await expect(publishRun(subEv, { projectPath: writableProjectDir })).rejects.toThrow(
        /untrusted-frame/i,
      );
      await expect(exportVisualBundle(subEv, { projectPath: writableProjectDir })).rejects.toThrow(
        /untrusted-frame/i,
      );
      expect(() => saveOverlay(subEv, { id: 'any', body: 'x' })).toThrow(/untrusted-frame/i);
      await expect(saveMeta(subEv, writableProjectDir, { name: 'x' })).rejects.toThrow(
        /untrusted-frame/i,
      );
      await expect(worldOverview(subEv, { projectId: '00001' })).rejects.toThrow(
        /untrusted-frame/i,
      );
      await expect(worldUpsert(subEv, { projectId: '00001' })).rejects.toThrow(/untrusted-frame/i);

      // 2. visualDirectorIpc: stylePackList may still read readableStaticRoots, while write paths MUST reject them
      const listRes = (await stylePackList(mainEv, { projectDir: readonlyStaticDir })) as {
        projectPacks: unknown[];
      };
      expect(listRes.projectPacks).toEqual([]);

      await expect(
        stylePackSave(mainEv, {
          projectDir: readonlyStaticDir,
          pack: {
            packId: 'vpack-readonly-test',
            formatVersion: 1,
            name: 'Readonly Root Write Attempt',
            scope: 'project',
            targetPrimaryEngine: 'novelai',
            genreTags: ['fantasy'],
            novelAiConfig: {
              defaultModel: 'nai-diffusion-5-full',
              artistString: '',
              artistWeights: [],
              eraAndMediumTags: [],
              qualityPrefix: '',
              negativeGuardUc: '',
              antiSplitMode: 'anti_split',
              sampler: 'k_euler_ancestral',
              steps: 28,
              cfgScale: 5,
              cfgRescale: 0,
              decrisper: false,
              vibeEncodings: [],
            },
            naturalLanguageStyleGuide: {
              medium: 'watercolor',
              lighting: 'soft',
              palette: 'muted',
              brushworkAndTexture: 'fine',
              cameraLanguage: 'medium shot',
              avoidances: [],
            },
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }),
      ).rejects.toThrow(/outside writable scope/i);

      await expect(
        publishRun(mainEv, {
          projectPath: writableProjectDir,
          request: {
            jobId: 'pub-readonly-out',
            projectId: '00001',
            sourceAssetIds: ['a1'],
            outputDir: path.join(readonlyStaticDir, 'out'),
            useHardlinkStaging: true,
            detachBeforeWrite: true,
            metadataPolicy: 'wipe_all_for_public_release',
            outputFormat: 'png',
            renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          },
        }),
      ).rejects.toThrow(/outside writable scope/i);

      await expect(
        publishRun(mainEv, {
          projectPath: readonlyStaticDir,
          request: {
            jobId: 'pub-readonly-proj',
            projectId: '00001',
            sourceAssetIds: ['a1'],
            outputDir: path.join(writableProjectDir, 'out'),
            useHardlinkStaging: true,
            detachBeforeWrite: true,
            metadataPolicy: 'wipe_all_for_public_release',
            outputFormat: 'png',
            renameSegments: [{ kind: 'sequence', padWidth: 3 }],
          },
        }),
      ).rejects.toThrow(/outside writable scope/i);

      // exportVisualBundle is a pure in-memory read-only builder: readableStaticRoots are allowed via assertSafePath,
      // while unallowed paths outside safe scope are still rejected (and subframes are rejected above).
      const roExportRes = (await exportVisualBundle(mainEv, {
        projectPath: readonlyStaticDir,
        format: 'txt',
        title: 'Readonly Static Export',
        chapters: [{ id: 'ch-1', title: '第一章', body: '纯内存只读导出正文。', order: 0 }],
      })) as { ok: boolean; format: string; text?: string };
      expect(roExportRes.ok).toBe(true);
      expect(roExportRes.format).toBe('txt');
      expect(roExportRes.text).toContain('纯内存只读导出正文');

      await expect(
        exportVisualBundle(mainEv, {
          projectPath: path.join(rootTmp, 'unregistered-outside-export-dir'),
          format: 'txt',
          title: 'Blocked',
          chapters: [],
        }),
      ).rejects.toThrow(/access denied|outside|not allowed/i);

      // 3. projectMetaIpc: write paths MUST also reject readableStaticRoots
      await expect(
        saveMeta(mainEv, readonlyStaticDir, { name: 'Should Not Write' }),
      ).rejects.toThrow(/outside writable scope/i);
    } finally {
      disposeVisual();
      disposeCraft();
      revokePath(readonlyStaticDir);
      revokePath(writableProjectDir);
    }
  });
});
