import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  visualStylePackSchema,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { getIpcChannelPolicy } from '../../../../../packages/shared-contracts/src/ipc/channelRegistry';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round24-vis-sec',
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
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { setScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';
import {
  MAX_PNG_DECODE_PIXELS,
  buildRawPngChunk,
  encodeRawPixelsToPng,
  hasPngStealthPayloadSync,
  isValidPngIhdrDimensions,
  wipePngMetadataAndStealthSync,
} from '../main/imageStudio/visualPixelCodec';
import { allowPath, initProjectsRoot, revokePath } from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { isVisualStylePackAdultOnly } from '../main/ipc/visualDirectorAuthHelpers';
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
const PROJ_ALL_AGES = path.join(DOCS_ROOT, 'Closure', 'r24-book-all-ages');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'r24-book-r18');
const PROJ_SHOWCASE = path.join(
  DOCS_ROOT,
  'Closure',
  'showcase-sandbox',
  'magical-girl-rice-shower',
);

const SENDER_ALL_AGES = 24001;
const SENDER_R18 = 24002;
const SENDER_SHOWCASE = 24003;
const SENDER_GLOBAL = 24004;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function writeProject(dir: string, profile: 'public_serialized' | 'adult_native_r18'): void {
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  mkdirSync(path.join(dir, '.closure'), { recursive: true });
  writeFileSync(
    path.join(dir, 'settings', 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }),
    'utf-8',
  );
  writeFileSync(path.join(dir, 'project.yaml'), `meta:\n  name: ${path.basename(dir)}\n`, 'utf-8');
}

function makeStylePack(
  packId: string,
  scope: 'project' | 'global',
  projectId?: string | null,
  overrides: Partial<VisualStylePack> = {},
): VisualStylePack {
  const now = '2026-11-27T04:00:00.000Z';
  const base: VisualStylePack = {
    packId,
    formatVersion: 1,
    name: `Style Pack ${packId}`,
    scope,
    projectId: projectId ?? null,
    targetPrimaryEngine: 'novelai',
    genreTags: ['fantasy'],
    novelAiConfig: {
      defaultModel: 'nai-diffusion-5-full',
      artistString: 'artist:clean-watercolor',
      artistWeights: [{ artistId: 'clean-watercolor', weight: 1, role: 'primary' }],
      eraAndMediumTags: ['watercolor'],
      qualityPrefix: 'masterpiece, best quality',
      negativeGuardUc: 'lowres, bad anatomy, nsfw, explicit',
      antiSplitMode: 'anti_split',
      sampler: 'k_euler_ancestral',
      steps: 28,
      cfgScale: 5.5,
      cfgRescale: 0,
      decrisper: false,
      vibeEncodings: [],
    },
    naturalLanguageStyleGuide: {
      medium: 'digital watercolor',
      lighting: 'warm morning light',
      palette: 'soft pastel',
      brushworkAndTexture: 'clean linework',
      cameraLanguage: 'medium portrait',
      avoidances: ['nsfw', 'gore'],
    },
    motifCardIds: [],
    previewAssetIds: [],
    lockedForBook: false,
    createdAt: now,
    updatedAt: now,
  };
  return {
    ...base,
    ...overrides,
    novelAiConfig: {
      ...base.novelAiConfig,
      ...(overrides.novelAiConfig ?? {}),
    },
    naturalLanguageStyleGuide: {
      ...base.naturalLanguageStyleGuide,
      ...(overrides.naturalLanguageStyleGuide ?? {}),
    },
  };
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function buildCraftedPngWithIhdr(
  width: number,
  height: number,
  options?: { includeIdat?: boolean; truncateIhdrBytes?: number; colorType?: number },
): Buffer {
  const ihdrFull = Buffer.alloc(13);
  ihdrFull.writeUInt32BE(width >>> 0, 0);
  ihdrFull.writeUInt32BE(height >>> 0, 4);
  ihdrFull[8] = 8; // bit depth
  ihdrFull[9] = options?.colorType ?? 6; // RGBA
  const ihdrData =
    options?.truncateIhdrBytes !== undefined
      ? ihdrFull.subarray(0, options.truncateIhdrBytes)
      : ihdrFull;

  const parts: Buffer[] = [PNG_SIG, buildRawPngChunk('IHDR', ihdrData)];
  if (options?.includeIdat !== false) {
    // Small compressed payload that would fail or allocate huge memory if IHDR is unchecked
    parts.push(buildRawPngChunk('IDAT', deflateSync(Buffer.alloc(32))));
  }
  parts.push(buildRawPngChunk('tEXt', Buffer.from('Comment\0secret prompt', 'latin1')));
  parts.push(buildRawPngChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

describe('Round 24 Visual Security Fixes — Micro P2-5 (visualPixelCodec IHDR bounds)', () => {
  it('rejects oversized, overflow, zero-dimension, and truncated PNG IHDR before scanline decoding', () => {
    expect(MAX_PNG_DECODE_PIXELS).toBe(24_000_000);
    expect(isValidPngIhdrDimensions(1, 1)).toBe(true);
    expect(isValidPngIhdrDimensions(6000, 4000)).toBe(true);
    expect(isValidPngIhdrDimensions(5000, 5000)).toBe(false);
    expect(isValidPngIhdrDimensions(0, 64)).toBe(false);
    expect(isValidPngIhdrDimensions(64, 0)).toBe(false);
    expect(isValidPngIhdrDimensions(-1, 64)).toBe(false);
    expect(isValidPngIhdrDimensions(0xffffffff, 0xffffffff)).toBe(false);

    // 5000 x 5000 = 25,000,000 > 24,000,000
    const overLimitPng = buildCraftedPngWithIhdr(5000, 5000);
    expect(hasPngStealthPayloadSync(overLimitPng)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(overLimitPng)).toThrow(
      /VISUAL_PNG_IHDR_LIMIT_EXCEEDED/,
    );

    // 65536 x 65536 = 4,294,967,296 (would OOM / RangeError without guard)
    const hugePng = buildCraftedPngWithIhdr(65_536, 65_536);
    expect(hasPngStealthPayloadSync(hugePng)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(hugePng)).toThrow(/VISUAL_PNG_IHDR_LIMIT_EXCEEDED/);

    // Max uint32 dimensions (product exceeds Number.MAX_SAFE_INTEGER)
    const maxUint32Png = buildCraftedPngWithIhdr(0xffffffff, 0xffffffff);
    expect(hasPngStealthPayloadSync(maxUint32Png)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(maxUint32Png)).toThrow(
      /VISUAL_PNG_IHDR_LIMIT_EXCEEDED/,
    );

    // Zero width / zero height malformed IHDR
    const zeroWidthPng = buildCraftedPngWithIhdr(0, 64);
    expect(hasPngStealthPayloadSync(zeroWidthPng)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(zeroWidthPng)).toThrow(
      /VISUAL_PNG_IHDR_LIMIT_EXCEEDED/,
    );

    const zeroHeightPng = buildCraftedPngWithIhdr(64, 0);
    expect(hasPngStealthPayloadSync(zeroHeightPng)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(zeroHeightPng)).toThrow(
      /VISUAL_PNG_IHDR_LIMIT_EXCEEDED/,
    );

    // Oversized IHDR even without IDAT must still be rejected Fail-Closed
    const overLimitNoIdat = buildCraftedPngWithIhdr(10_000, 3_000, { includeIdat: false });
    expect(() => wipePngMetadataAndStealthSync(overLimitNoIdat)).toThrow(
      /VISUAL_PNG_IHDR_LIMIT_EXCEEDED/,
    );

    // Truncated IHDR (< 13 bytes)
    const truncatedIhdr = buildCraftedPngWithIhdr(16, 16, { truncateIhdrBytes: 8 });
    expect(hasPngStealthPayloadSync(truncatedIhdr)).toBe(false);
    expect(() => wipePngMetadataAndStealthSync(truncatedIhdr)).toThrow(/VISUAL_PNG_IHDR_INVALID/);
  });

  it('continues wiping valid within-limit PNGs normally', () => {
    const validPixels = Buffer.alloc(8 * 8 * 4, 255);
    const basePng = encodeRawPixelsToPng(validPixels, 8, 8, 6);
    // Inject a tEXt chunk before IEND
    const iendLen = 12;
    const withMeta = Buffer.concat([
      basePng.subarray(0, basePng.length - iendLen),
      buildRawPngChunk('tEXt', Buffer.from('Description\0private prompt', 'latin1')),
      basePng.subarray(basePng.length - iendLen),
    ]);
    const res = wipePngMetadataAndStealthSync(withMeta);
    expect(res.wiped).toBe(true);
    expect(res.bytes.toString('latin1')).not.toContain('private prompt');
  });
});

describe('Round 24 Visual Security Fixes — Macro P1-2 (Style Pack Dual-Track, Sandbox & Lock)', () => {
  let pidAllAges = '';
  let pidR18 = '';

  beforeAll(() => {
    closeDb();
    resetSqliteVecState();
    rmBestEffort(TEST_HOME);
    mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
    writeProject(PROJ_ALL_AGES, 'public_serialized');
    writeProject(PROJ_R18, 'adult_native_r18');
    writeProject(PROJ_SHOWCASE, 'public_serialized');

    initProjectsRoot(DOCS_ROOT);
    allowPath(PROJ_ALL_AGES);
    allowPath(PROJ_R18);
    allowPath(PROJ_SHOWCASE);

    if (sqliteUsable) {
      getDb();
      ensureProject({
        name: 'R24 All Ages',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_ALL_AGES),
        path: path.resolve(PROJ_ALL_AGES),
      });
      ensureProject({
        name: 'R24 Adult Book',
        type: 'novel',
        localFingerprint: path.resolve(PROJ_R18),
        path: path.resolve(PROJ_R18),
      });
      pidAllAges = getProject(path.resolve(PROJ_ALL_AGES))!.projectId;
      pidR18 = getProject(path.resolve(PROJ_R18))!.projectId;
    }
  });

  beforeEach(() => {
    ipcHandlers.clear();
    watchedBySender.clear();
    watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
    watchedBySender.set(SENDER_R18, PROJ_R18);
    watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
    registerShowcaseSenderProjectResolver((senderId) => watchedBySender.get(senderId));
    // Clean style pack files between tests
    for (const file of [
      path.join(TEST_HOME, 'visual-style-packs.json'),
      path.join(PROJ_ALL_AGES, 'assets', 'images', 'visual-style-packs.json'),
      path.join(PROJ_R18, 'assets', 'images', 'visual-style-packs.json'),
      path.join(PROJ_SHOWCASE, 'assets', 'images', 'visual-style-packs.json'),
    ]) {
      rmBestEffort(file);
    }
    setScopePrefs({ includeLocalAdultRail: false }, { profileDir: TEST_HOME });
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
  });

  afterAll(() => {
    closeDb();
    resetSqliteVecState();
    revokePath(PROJ_ALL_AGES);
    revokePath(PROJ_R18);
    revokePath(PROJ_SHOWCASE);
    rmBestEffort(TEST_HOME);
  });

  it('validates optional ratingScope on visualStylePackSchema and avoids false positives on negativeGuardUc/avoidances', () => {
    const legacyRaw = makeStylePack('pack-legacy', 'global', null);
    delete (legacyRaw as { ratingScope?: unknown }).ratingScope;
    const parsedLegacy = visualStylePackSchema.parse(legacyRaw);
    expect(parsedLegacy.ratingScope).toBeUndefined();
    // Negative prompts mentioning nsfw/explicit MUST NOT misclassify an all-ages pack as adult_only
    expect(isVisualStylePackAdultOnly(parsedLegacy)).toBe(false);

    const explicitAdult = visualStylePackSchema.parse(
      makeStylePack('pack-explicit-adult', 'global', null, { ratingScope: 'adult_only' }),
    );
    expect(explicitAdult.ratingScope).toBe('adult_only');
    expect(isVisualStylePackAdultOnly(explicitAdult)).toBe(true);

    const detectedByTag = visualStylePackSchema.parse(
      makeStylePack('pack-tag-adult', 'global', null, {
        ratingScope: 'general',
        genreTags: ['r18'],
      }),
    );
    expect(isVisualStylePackAdultOnly(detectedByTag)).toBe(true);

    expect(() =>
      visualStylePackSchema.parse({ ...legacyRaw, ratingScope: 'unrestricted' }),
    ).toThrow();
  });

  it('aligns channelRegistry sandboxPolicy (deny-showcase-write) with runtime 00000 showcase rejection', async () => {
    expect(getIpcChannelPolicy(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)?.sandboxPolicy).toBe(
      'deny-showcase-write',
    );
    const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
    try {
      const spSave = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)!;
      const evShowcase = makeMainEvent(SENDER_SHOWCASE);

      await expect(
        spSave(evShowcase, {
          projectDir: PROJ_SHOWCASE,
          pack: makeStylePack('sc-proj', 'project', '00000'),
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);

      await expect(
        spSave(evShowcase, {
          pack: makeStylePack('sc-global', 'global', null),
        }),
      ).rejects.toThrow(/showcase-sandbox-readonly/);

      expect(existsSync(path.join(TEST_HOME, 'visual-style-packs.json'))).toBe(false);
      expect(
        existsSync(path.join(PROJ_SHOWCASE, 'assets', 'images', 'visual-style-packs.json')),
      ).toBe(false);
    } finally {
      dispose();
    }
  });

  it.skipIf(!sqliteUsable)(
    'enforces dual-track isolation on style-pack-save and style-pack-list and blocks same-id adult washout',
    async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const spList = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackList)!;
        const spSave = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)!;
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evShowcase = makeMainEvent(SENDER_SHOWCASE);
        const evGlobal = makeMainEvent(SENDER_GLOBAL);

        // 1. R18 project saves: (a) explicit adult_only global pack, (b) marker-detected adult global pack, (c) clean general global pack
        const savedAdultExplicit = (await spSave(evR18, {
          pack: makeStylePack('g-adult-explicit', 'global', null, { ratingScope: 'adult_only' }),
        })) as { saved: boolean; pack: VisualStylePack };
        expect(savedAdultExplicit.saved).toBe(true);
        expect(savedAdultExplicit.pack.ratingScope).toBe('adult_only');

        const savedAdultDetected = (await spSave(evR18, {
          pack: makeStylePack('g-adult-detected', 'global', null, {
            name: 'R18 Midnight Velvet',
            genreTags: ['r18'],
          }),
        })) as { saved: boolean; pack: VisualStylePack };
        expect(savedAdultDetected.saved).toBe(true);
        expect(savedAdultDetected.pack.ratingScope).toBe('adult_only');

        const savedGeneralGlobal = (await spSave(evR18, {
          pack: makeStylePack('g-clean-watercolor', 'global', null),
        })) as { saved: boolean; pack: VisualStylePack };
        expect(savedGeneralGlobal.saved).toBe(true);
        expect(savedGeneralGlobal.pack.ratingScope).toBe('general');

        // Also seed an adult_only project pack directly in PROJ_ALL_AGES disk store (e.g. legacy downgrade scenario)
        writeFileSync(
          path.join(PROJ_ALL_AGES, 'assets', 'images', 'visual-style-packs.json'),
          JSON.stringify(
            [
              makeStylePack('p-aa-clean', 'project', pidAllAges, { ratingScope: 'general' }),
              makeStylePack('p-aa-stale-adult', 'project', pidAllAges, {
                ratingScope: 'adult_only',
              }),
            ],
            null,
            2,
          ),
          'utf-8',
        );

        // 2. style-pack-list filtering: R18 sees all global packs; All-Ages (even with spoofed allowAdult) & 00000 see ONLY general
        const r18List = (await spList(evR18, { projectDir: PROJ_R18 })) as {
          globalPacks: VisualStylePack[];
          allPacks: VisualStylePack[];
        };
        expect(r18List.globalPacks.map((p) => p.packId).sort()).toEqual([
          'g-adult-detected',
          'g-adult-explicit',
          'g-clean-watercolor',
        ]);

        const aaList = (await spList(evAllAges, {
          projectDir: PROJ_ALL_AGES,
          allowAdult: true,
        })) as {
          projectPacks: VisualStylePack[];
          globalPacks: VisualStylePack[];
          allPacks: VisualStylePack[];
        };
        expect(aaList.projectPacks.map((p) => p.packId)).toEqual(['p-aa-clean']);
        expect(aaList.globalPacks.map((p) => p.packId)).toEqual(['g-clean-watercolor']);
        expect(aaList.allPacks.map((p) => p.packId).sort()).toEqual([
          'g-clean-watercolor',
          'p-aa-clean',
        ]);

        const scList = (await spList(evShowcase, {
          projectDir: PROJ_SHOWCASE,
          allowAdult: true,
        })) as {
          globalPacks: VisualStylePack[];
          allPacks: VisualStylePack[];
        };
        expect(scList.globalPacks.map((p) => p.packId)).toEqual(['g-clean-watercolor']);
        expect(scList.allPacks.map((p) => p.packId)).toEqual(['g-clean-watercolor']);

        // Unbound global caller defaults to Fail-Closed (includeLocalAdultRail=false)
        const globalListClosed = (await spList(evGlobal, { allowAdult: true })) as {
          globalPacks: VisualStylePack[];
        };
        expect(globalListClosed.globalPacks.map((p) => p.packId)).toEqual(['g-clean-watercolor']);

        // 3. All-ages project Fail-Closed rejections on style-pack-save
        await expect(
          spSave(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            pack: makeStylePack('aa-try-explicit', 'project', pidAllAges, {
              ratingScope: 'adult_only',
            }),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        await expect(
          spSave(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            ratingScope: 'adult_only',
            pack: makeStylePack('aa-try-req-flag', 'project', pidAllAges),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        await expect(
          spSave(evAllAges, {
            pack: makeStylePack('aa-try-smuggle-marker', 'global', null, {
              ratingScope: 'general',
              novelAiConfig: {
                ...makeStylePack('tmp', 'global', null).novelAiConfig,
                qualityPrefix: 'masterpiece, nsfw, explicit sex',
              },
            }),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        // 4. Anti-washout: all-ages track MUST NOT overwrite an existing adult_only global pack with same packId
        await expect(
          spSave(evAllAges, {
            pack: makeStylePack('g-adult-explicit', 'global', null, {
              name: 'Innocent Washout Attempt',
              ratingScope: 'general',
            }),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        // Verify on-disk global store still preserves g-adult-explicit untouched with ratingScope: 'adult_only'
        const rawGlobalOnDisk = JSON.parse(
          readFileSync(path.join(TEST_HOME, 'visual-style-packs.json'), 'utf-8'),
        ) as VisualStylePack[];
        const preservedAdult = rawGlobalOnDisk.find((p) => p.packId === 'g-adult-explicit');
        expect(preservedAdult?.ratingScope).toBe('adult_only');
        expect(preservedAdult?.name).toBe('Style Pack g-adult-explicit');

        // 5. Updating an existing adult_only pack from R18 without specifying ratingScope preserves 'adult_only'
        const updatedFromR18 = (await spSave(evR18, {
          pack: makeStylePack('g-adult-explicit', 'global', null, {
            name: 'Updated R18 Pack Without RatingScope Field',
          }),
        })) as { saved: boolean; pack: VisualStylePack };
        expect(updatedFromR18.saved).toBe(true);
        expect(updatedFromR18.pack.ratingScope).toBe('adult_only');

        // 6. Global caller with explicit main-process includeLocalAdultRail=true sees adult global packs
        setScopePrefs({ includeLocalAdultRail: true }, { profileDir: TEST_HOME });
        const globalListUnlocked = (await spList(evGlobal, {})) as {
          globalPacks: VisualStylePack[];
        };
        expect(globalListUnlocked.globalPacks.map((p) => p.packId).sort()).toEqual([
          'g-adult-detected',
          'g-adult-explicit',
          'g-clean-watercolor',
        ]);
      } finally {
        dispose();
      }
    },
  );

  it.skipIf(!sqliteUsable)(
    'serializes project-scoped style-pack-save under withProjectLock without lost updates',
    async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const spSave = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)!;
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const storePath = path.join(PROJ_ALL_AGES, 'assets', 'images', 'visual-style-packs.json');

        let releaseGate!: () => void;
        let lockEntered!: () => void;
        const gatePromise = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        const enteredPromise = new Promise<void>((resolve) => {
          lockEntered = resolve;
        });

        // Hold the project write lock externally first
        const holder = withProjectLock(PROJ_ALL_AGES, async () => {
          lockEntered();
          await gatePromise;
        });
        await enteredPromise;

        let save1Completed = false;
        const save1 = Promise.resolve(
          spSave(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            pack: makeStylePack('p-lock-1', 'project', pidAllAges),
          }),
        ).then((res) => {
          save1Completed = true;
          return res;
        });

        const save2 = Promise.resolve(
          spSave(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            pack: makeStylePack('p-lock-2', 'project', pidAllAges),
          }),
        );

        // Yield microtasks/macrotask: save1 MUST still be waiting for withProjectLock
        await new Promise((r) => setTimeout(r, 40));
        expect(save1Completed).toBe(false);
        expect(existsSync(storePath)).toBe(false);

        // Release external lock -> both project saves serialize cleanly with zero lost updates
        releaseGate();
        await holder;
        await Promise.all([save1, save2]);

        expect(save1Completed).toBe(true);
        const persisted = JSON.parse(readFileSync(storePath, 'utf-8')) as VisualStylePack[];
        expect(persisted.map((p) => p.packId).sort()).toEqual(['p-lock-1', 'p-lock-2']);
        expect(persisted.every((p) => p.ratingScope === 'general')).toBe(true);
      } finally {
        dispose();
      }
    },
  );
});
