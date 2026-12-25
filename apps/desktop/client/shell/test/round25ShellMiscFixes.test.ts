import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VISUAL_STUDIO_IPC_CHANNELS,
  projectDocumentSchema,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { WORKBENCH_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-round25-shell-misc',
);
const watchedBySender = vi.hoisted(() => new Map<number, string>());
const ipcHandlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>(),
);
const dialogueFixture = vi.hoisted(() => ({
  answerNativeWorkbenchExecution: vi.fn(),
  revokeNativeWorkbenchExecution: vi.fn(),
  setNativeWorkbenchMode: vi.fn(),
  captureProjectDocumentParserStateRead: vi.fn(async () => () => {}),
  ensureDocumentParserOwnerForProject: vi.fn(async () => {}),
}));
const workIdentityFixture = vi.hoisted(() => ({
  resolveProjectWorkIdentity: vi.fn((_projectPath: string) => ({
    ok: true as const,
    identity: { namespace: 'project' as const, workId: 'r25-work-id', registryId: '00025' },
  })),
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

vi.mock('../main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: (senderId: number) => watchedBySender.get(senderId),
  getSenderWatchedProjectAssociation: (senderId: number) => {
    const dir = watchedBySender.get(senderId);
    return dir ? { projectDir: dir, sender: { id: senderId } } : undefined;
  },
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: {
    answerNativeWorkbenchExecution: dialogueFixture.answerNativeWorkbenchExecution,
    revokeNativeWorkbenchExecution: dialogueFixture.revokeNativeWorkbenchExecution,
    setNativeWorkbenchMode: dialogueFixture.setNativeWorkbenchMode,
  },
  captureProjectDocumentParserStateRead: dialogueFixture.captureProjectDocumentParserStateRead,
  ensureDocumentParserOwnerForProject: dialogueFixture.ensureDocumentParserOwnerForProject,
  captureNativeOperationForAuthor: vi.fn(),
}));

vi.mock('../main/fs/sourceObserver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/fs/sourceObserver')>();
  return {
    ...actual,
    resolveProjectWorkIdentity: (projectPath: string) =>
      workIdentityFixture.resolveProjectWorkIdentity(projectPath),
  };
});

import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import { captureManuscriptExportSnapshot } from '../main/fs/manuscriptExportSnapshot';
import { setScopePrefs } from '../main/imageStudio/communityDictionaryDownloader';
import { registerDocumentParseIpc } from '../main/ipc/documentParseIpc';
import {
  allowPath,
  initProjectsRoot,
  issueTransientFileGrant,
  revokePath,
} from '../main/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '../main/core/showcaseExecutionPolicy';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { registerWorkbenchIpc } from '../main/ipc/workbenchIpc';
import {
  getDocumentParseIndexResources,
  registerDocumentParseNativeOwner,
  runDocumentParseAction,
  withDocumentParseNativeOwnerOpening,
} from '../main/research/documentParseService';
import type { ClosurePiDurableRuntime } from '../main/runtime/piDurable/factory';
import { applyFieldPatches } from '../main/sync/projectFieldPatches';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const DOCS_ROOT = path.join(TEST_HOME, 'Documents');
const PROJ_WORKBENCH = path.join(DOCS_ROOT, 'Closure', 'R25-Workbench-Book');
const PROJ_ALL_AGES = path.join(DOCS_ROOT, 'Closure', 'R25-All-Ages-Book');
const PROJ_R18 = path.join(DOCS_ROOT, 'Closure', 'R25-Adult-R18-Book');
const PROJ_SHOWCASE = path.join(
  DOCS_ROOT,
  'Closure',
  'showcase-sandbox',
  'magical-girl-rice-shower',
);
const PROJ_PARSE = path.join(DOCS_ROOT, 'Closure', 'R25-Parse-MixedCase');
const PROJ_PATCH = path.join(DOCS_ROOT, 'Closure', 'R25-Field-Patch-Book');

const SENDER_WORKBENCH = 25001;
const SENDER_ALL_AGES = 25002;
const SENDER_R18 = 25003;
const SENDER_SHOWCASE = 25004;
const SENDER_UNBOUND = 25005;
const SENDER_PARSE = 25006;

function makeMainEvent(id: number): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  const sender = { id, mainFrame: frame, isDestroyed: () => false };
  return { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
}

function writeVisualProject(dir: string, profile: 'public_serialized' | 'adult_native_r18'): void {
  fs.mkdirSync(path.join(dir, 'settings'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.closure'), { recursive: true });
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

function makeStylePack(packId: string, overrides: Partial<VisualStylePack> = {}): VisualStylePack {
  const now = '2026-11-27T05:00:00.000Z';
  const base: VisualStylePack = {
    packId,
    formatVersion: 1,
    name: `Style Pack ${packId}`,
    scope: 'global',
    projectId: null,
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
    novelAiConfig: { ...base.novelAiConfig, ...(overrides.novelAiConfig ?? {}) },
    naturalLanguageStyleGuide: {
      ...base.naturalLanguageStyleGuide,
      ...(overrides.naturalLanguageStyleGuide ?? {}),
    },
  };
}

beforeAll(() => {
  closeDb();
  resetSqliteVecState();
  rmBestEffort(TEST_HOME);
  fs.mkdirSync(path.join(TEST_HOME, '.closure', 'data'), { recursive: true });
  fs.mkdirSync(PROJ_WORKBENCH, { recursive: true });
  fs.mkdirSync(PROJ_PARSE, { recursive: true });
  fs.mkdirSync(PROJ_PATCH, { recursive: true });
  writeVisualProject(PROJ_ALL_AGES, 'public_serialized');
  writeVisualProject(PROJ_R18, 'adult_native_r18');
  writeVisualProject(PROJ_SHOWCASE, 'public_serialized');

  initProjectsRoot(DOCS_ROOT);
  for (const dir of [
    PROJ_WORKBENCH,
    PROJ_ALL_AGES,
    PROJ_R18,
    PROJ_SHOWCASE,
    PROJ_PARSE,
    PROJ_PATCH,
  ]) {
    allowPath(dir);
  }
  if (sqliteUsable) {
    getDb();
    ensureProject({
      name: 'R25 All Ages',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_ALL_AGES),
      path: path.resolve(PROJ_ALL_AGES),
    });
    ensureProject({
      name: 'R25 R18',
      type: 'novel',
      localFingerprint: path.resolve(PROJ_R18),
      path: path.resolve(PROJ_R18),
    });
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  ipcHandlers.clear();
  watchedBySender.clear();
  watchedBySender.set(SENDER_WORKBENCH, PROJ_WORKBENCH);
  watchedBySender.set(SENDER_ALL_AGES, PROJ_ALL_AGES);
  watchedBySender.set(SENDER_R18, PROJ_R18);
  watchedBySender.set(SENDER_SHOWCASE, PROJ_SHOWCASE);
  watchedBySender.set(SENDER_PARSE, PROJ_PARSE);
  registerShowcaseSenderProjectResolver((senderId) => watchedBySender.get(senderId));
  setScopePrefs({ includeLocalAdultRail: false }, { profileDir: TEST_HOME });
});

afterEach(() => {
  registerShowcaseSenderProjectResolver(null);
});

afterAll(() => {
  closeDb();
  resetSqliteVecState();
  for (const dir of [
    PROJ_WORKBENCH,
    PROJ_ALL_AGES,
    PROJ_R18,
    PROJ_SHOWCASE,
    PROJ_PARSE,
    PROJ_PATCH,
  ]) {
    revokePath(dir);
  }
  rmBestEffort(TEST_HOME);
});

describe('Round 25 — Micro P1-3: workbenchIpc readonly pre-check on answerExecution & revokeExecution', () => {
  const scope = {
    taskId: 'write-1',
    goal: 'Revise chapter 1',
    targets: [{ domain: 'chapter' as const, id: 'chapter-1' }],
    toolIds: ['rewrite_passage'],
    termination: { kind: 'task' as const, taskId: 'write-1' },
  };
  const answerInput = {
    projectPath: PROJ_WORKBENCH,
    sessionId: 'ro-session-1',
    id: 'answer-1',
    questionId: 'q-1',
    text: '允许修改第一章',
    allow: true,
    expectedRevision: 3,
    scope,
  };
  const revokeInput = {
    projectPath: PROJ_WORKBENCH,
    sessionId: 'ro-session-1',
    expectedRevision: 4,
  };

  it('rejects answerExecution and revokeExecution when session has permissionMode=readonly or capabilityMode=readonly', async () => {
    const refreshWorkbenchAuthority = vi.fn();
    const resolveQuestion = vi.fn();
    let currentSession: { permissionMode?: string; capabilityMode?: string } | undefined = {
      permissionMode: 'readonly',
      capabilityMode: 'execution',
    };

    registerWorkbenchIpc({
      runtime: () => ({
        refreshWorkbenchAuthority,
        resolveQuestion,
        getSession: () => currentSession as never,
      }),
    });

    const ev = makeMainEvent(SENDER_WORKBENCH);
    const answerHandler = ipcHandlers.get(WORKBENCH_CHANNELS.answerExecution)!;
    const revokeHandler = ipcHandlers.get(WORKBENCH_CHANNELS.revokeExecution)!;

    // permissionMode === 'readonly' (allow: true AND allow: false)
    await expect(answerHandler(ev, answerInput)).rejects.toThrow(
      'workbench-readonly-session-cannot-escalate',
    );
    await expect(
      answerHandler(ev, { ...answerInput, allow: false, scope: undefined }),
    ).rejects.toThrow('workbench-readonly-session-cannot-escalate');
    await expect(revokeHandler(ev, revokeInput)).rejects.toThrow(
      'workbench-readonly-session-cannot-escalate',
    );

    // capabilityMode === 'readonly' even if permissionMode is 'discussion'
    currentSession = { permissionMode: 'discussion', capabilityMode: 'readonly' };
    await expect(answerHandler(ev, answerInput)).rejects.toThrow(
      'workbench-readonly-session-cannot-escalate',
    );
    await expect(revokeHandler(ev, revokeInput)).rejects.toThrow(
      'workbench-readonly-session-cannot-escalate',
    );

    expect(dialogueFixture.answerNativeWorkbenchExecution).not.toHaveBeenCalled();
    expect(dialogueFixture.revokeNativeWorkbenchExecution).not.toHaveBeenCalled();
    expect(refreshWorkbenchAuthority).not.toHaveBeenCalled();
    expect(resolveQuestion).not.toHaveBeenCalled();
  });

  it('allows non-readonly sessions to complete answerExecution and revokeExecution normally', async () => {
    const authority = {
      version: 1,
      workId: 'w1',
      sessionId: 'rw-session-1',
      state: 'execution',
      revision: 5,
    };
    const refreshWorkbenchAuthority = vi.fn().mockResolvedValue(authority);
    const resolveQuestion = vi.fn().mockReturnValue({ kind: 'write', text: answerInput.text });
    dialogueFixture.answerNativeWorkbenchExecution.mockResolvedValue(authority);
    dialogueFixture.revokeNativeWorkbenchExecution.mockResolvedValue({
      ...authority,
      state: 'discussion',
    });

    registerWorkbenchIpc({
      runtime: () => ({
        refreshWorkbenchAuthority,
        resolveQuestion,
        getSession: () => ({ permissionMode: 'execution', capabilityMode: 'execution' }) as never,
      }),
    });

    const ev = makeMainEvent(SENDER_WORKBENCH);
    const answerHandler = ipcHandlers.get(WORKBENCH_CHANNELS.answerExecution)!;
    const revokeHandler = ipcHandlers.get(WORKBENCH_CHANNELS.revokeExecution)!;

    await expect(answerHandler(ev, { ...answerInput, sessionId: 'rw-session-1' })).resolves.toEqual(
      authority,
    );
    await expect(revokeHandler(ev, { ...revokeInput, sessionId: 'rw-session-1' })).resolves.toEqual(
      authority,
    );
    expect(dialogueFixture.answerNativeWorkbenchExecution).toHaveBeenCalledTimes(1);
    expect(dialogueFixture.revokeNativeWorkbenchExecution).toHaveBeenCalledTimes(1);
    expect(refreshWorkbenchAuthority).toHaveBeenCalledTimes(2);
    expect(resolveQuestion).toHaveBeenCalledTimes(1);
  });
});

describe('Round 25 — Micro P1-4: Windows path case folding & documentParseIpc unbound Fail-Closed', () => {
  it('manuscriptExportSnapshot folds registration.path and realProjectPath on win32 and rejects mismatched roots', async () => {
    const snapRoot = fs.mkdtempSync(path.join(DOCS_ROOT, 'r25-export-snap-'));
    allowPath(snapRoot);
    try {
      fs.mkdirSync(path.join(snapRoot, 'chapters'), { recursive: true });
      fs.writeFileSync(
        path.join(snapRoot, 'chapters', 'ch1.md'),
        '---\norder: 0\n---\n正文内容。\n',
        'utf-8',
      );
      const doc = projectDocumentSchema.parse({
        meta: {
          id: 'r25-work-snap',
          project_id: '00025',
          name: '快照测试',
          type: 'novel',
          version: 1,
          created_at: '2026-11-27T00:00:00.000Z',
          updated_at: '2026-11-27T00:00:00.000Z',
        },
        storyboard: { shots: [] },
        novel: {
          chapters: [
            {
              id: 'ch1',
              title: '第一章',
              sort_order: 0,
              sections: [
                { id: 'ch1_main', title: '正文', sort_order: 0, content_file: 'chapters/ch1.md' },
              ],
            },
          ],
        },
      });
      fs.writeFileSync(
        path.join(snapRoot, 'project.yaml'),
        yaml.stringify(doc, { schema: 'json' }),
        'utf-8',
      );

      // Simulate Windows differing drive/folder casing returned by realpathSync for registration.path vs projectPath
      const realResolved = fs.realpathSync(snapRoot);
      const syntheticRegPath = path.join(snapRoot, '__CASE_VARIANT_REG__');
      const customRealpath = ((p: fs.PathLike, opts?: unknown) => {
        if (String(p) === syntheticRegPath) {
          return process.platform === 'win32' ? realResolved.toUpperCase() : realResolved;
        }
        return fs.realpathSync(p, opts as never);
      }) as typeof fs.realpathSync;
      customRealpath.native = fs.realpathSync.native;

      const snapshot = await captureManuscriptExportSnapshot(
        { projectPath: snapRoot, registryId: '00025', workId: 'r25-work-snap' },
        {
          readProjectRegistration: () => ({ projectId: '00025', path: syntheticRegPath }),
          fs: { realpathSync: customRealpath },
        },
      );
      expect(snapshot.work.registryId).toBe('00025');
      expect(snapshot.chapters).toHaveLength(1);

      // Genuinely different registration path must still fail with identity-mismatch
      await expect(
        captureManuscriptExportSnapshot(
          { projectPath: snapRoot, registryId: '00025', workId: 'r25-work-snap' },
          {
            readProjectRegistration: () => ({ projectId: '00025', path: PROJ_ALL_AGES }),
          },
        ),
      ).rejects.toMatchObject({ code: 'identity-mismatch' });
    } finally {
      revokePath(snapRoot);
    }
  });

  it('documentParseIpc rejects unbound sender even when projectPath === process.cwd(), and folds Windows path case', async () => {
    registerDocumentParseIpc();
    const stateHandler = ipcHandlers.get('research:document-parse-state')!;
    const actionHandler = ipcHandlers.get('research:document-parse-action')!;
    const assetHandler = ipcHandlers.get('research:document-parse-asset')!;

    // Allow process.cwd() so assertSafePath passes — only Fail-Closed watched check can block this bypass!
    const cwd = process.cwd();
    allowPath(cwd);
    try {
      const evUnbound = makeMainEvent(SENDER_UNBOUND);
      const cwdTarget = { scope: 'project' as const, projectPath: cwd, materialId: 'mat-1' };

      await expect(stateHandler(evUnbound, cwdTarget)).rejects.toThrow(
        'mineru-project-frame-mismatch',
      );
      await expect(
        actionHandler(evUnbound, {
          target: cwdTarget,
          action: 'start',
          expectedConfigRevision: 'rev-1',
        }),
      ).rejects.toThrow('mineru-project-frame-mismatch');
      expect(() =>
        assetHandler(evUnbound, cwdTarget, '00000000-0000-4000-8000-000000000001', 'a'.repeat(64)),
      ).toThrow('mineru-project-frame-mismatch');

      // Whitespace-only watched dir must also fail closed
      watchedBySender.set(SENDER_UNBOUND, '   ');
      await expect(stateHandler(evUnbound, cwdTarget)).rejects.toThrow(
        'mineru-project-frame-mismatch',
      );

      // Direct service call with unbound sender and process.cwd() also fails closed
      watchedBySender.delete(SENDER_UNBOUND);
      await expect(
        runDocumentParseAction(
          { target: cwdTarget, action: 'start', expectedConfigRevision: 'rev-1' },
          evUnbound,
        ),
      ).rejects.toThrow('mineru-project-frame-mismatch');
    } finally {
      revokePath(cwd);
    }

    // Bound sender with different project path still rejected
    const evParse = makeMainEvent(SENDER_PARSE);
    await expect(
      stateHandler(evParse, { scope: 'project', projectPath: PROJ_ALL_AGES, materialId: 'mat-1' }),
    ).rejects.toThrow('mineru-project-frame-mismatch');

    // On win32, case-variant projectPath matching watchedDir passes targetFor without frame-mismatch
    if (process.platform === 'win32') {
      const upperCaseProject = PROJ_PARSE.toUpperCase();
      const lowerCaseProject = PROJ_PARSE.toLowerCase();
      watchedBySender.set(SENDER_PARSE, upperCaseProject);
      const state = (await stateHandler(evParse, {
        scope: 'project',
        projectPath: lowerCaseProject,
        materialId: 'mat-1',
      })) as { jobs: unknown[]; unavailableReason?: string };
      expect(state.jobs).toEqual([]);
      expect(state.unavailableReason).toBe('mineru-native-owner-unavailable');
    }
  });

  it('documentParseService folds ownerKey and sameIndexNamespace on win32 and blocks duplicate case-variant owners', () => {
    const fakeRuntime = () =>
      ({
        adapter: { appendBeforeCommitHook: () => () => {} },
      }) as unknown as ClosurePiDurableRuntime;
    const unregister = withDocumentParseNativeOwnerOpening(() =>
      registerDocumentParseNativeOwner({
        runtime: fakeRuntime(),
        namespace: {
          kind: 'project',
          projectPath: PROJ_PARSE,
          workId: 'r25-work-id',
          registryId: '00025',
        },
        artifactRoot: path.join(PROJ_PARSE, 'artifacts'),
        assertCurrent: () => {},
      }),
    );

    try {
      const queryPath = process.platform === 'win32' ? PROJ_PARSE.toLowerCase() : PROJ_PARSE;
      const resources = getDocumentParseIndexResources({
        kind: 'project',
        projectPath: queryPath,
        workId: 'r25-work-id',
        registryId: '00025',
      });
      expect(typeof resources.documentParseIndexRead).toBe('function');

      if (process.platform === 'win32') {
        const resourcesUpper = getDocumentParseIndexResources({
          kind: 'project',
          projectPath: PROJ_PARSE.toUpperCase(),
          workId: 'r25-work-id',
          registryId: '00025',
        });
        expect(resourcesUpper).toBe(resources);

        // Registering same project with different casing must be rejected as already registered
        expect(() =>
          withDocumentParseNativeOwnerOpening(() =>
            registerDocumentParseNativeOwner({
              runtime: fakeRuntime(),
              namespace: {
                kind: 'project',
                projectPath: PROJ_PARSE.toUpperCase(),
                workId: 'r25-work-id',
                registryId: '00025',
              },
              artifactRoot: path.join(PROJ_PARSE, 'artifacts'),
              assertCurrent: () => {},
            }),
          ),
        ).toThrow('mineru-native-owner-already-registered');
      }

      // Mismatched workId still fails namespace verification
      expect(() =>
        getDocumentParseIndexResources({
          kind: 'project',
          projectPath: queryPath,
          workId: 'different-work',
          registryId: '00025',
        }),
      ).toThrow('mineru-index-namespace-mismatch');
    } finally {
      unregister();
    }
  });
});

describe('Round 25 — Micro P2-1: projectFieldPatches merge restricted strictly to plain objects', () => {
  function seedPatchProject(extra: Record<string, unknown> = {}): string {
    const dir = fs.mkdtempSync(path.join(PROJ_PATCH, 'case-'));
    const now = '2026-11-27T05:00:00.000Z';
    const doc = projectDocumentSchema.parse({
      meta: {
        id: 'r25-patch-work',
        project_id: '00026',
        name: '字段补丁测试',
        type: 'novel',
        version: 1,
        created_at: now,
        updated_at: now,
      },
      storyboard: { shots: [] },
      ...extra,
    });
    fs.writeFileSync(
      path.join(dir, 'project.yaml'),
      yaml.stringify(doc, { schema: 'json' }),
      'utf-8',
    );
    return dir;
  }

  it('merges plain-object + plain-object and concatenates array + array properly', () => {
    const dir = seedPatchProject({
      creative_brief: { rawRequirement: '悬疑奇幻长篇', theme: '宿命', genre: '奇幻' },
      episode_outlines: [{ id: 'ep-1', index: 0, title: '序章', summary: '开端' }],
    });

    const updated = applyFieldPatches(dir, {
      runId: 'run-merge-ok',
      createdAt: '2026-11-27T05:00:00.000Z',
      patches: [
        {
          field: 'creative_brief',
          action: 'merge',
          fieldVersion: 1,
          generatedBy: 'test',
          data: { tone: '冷峻' },
        },
        {
          field: 'episode_outlines',
          action: 'merge',
          fieldVersion: 1,
          generatedBy: 'test',
          data: [{ id: 'ep-2', index: 1, title: '第二集', summary: '推进' }],
        },
      ],
    });

    expect(updated.creative_brief).toMatchObject({
      rawRequirement: '悬疑奇幻长篇',
      theme: '宿命',
      genre: '奇幻',
      tone: '冷峻',
    });
    expect(updated.episode_outlines?.map((e) => e.id)).toEqual(['ep-1', 'ep-2']);
  });

  it('does NOT objectify arrays or swallow null during merge', () => {
    const dir = seedPatchProject({
      creative_brief: { rawRequirement: '悬疑奇幻长篇', theme: '宿命', genre: '奇幻' },
      episode_outlines: [{ id: 'ep-1', index: 0, title: '序章', summary: '开端' }],
    });

    // 1. Plain object merged with array: must NOT silently objectify array into { theme, genre, '0': ... }
    expect(() =>
      applyFieldPatches(dir, {
        runId: 'run-obj-merge-arr',
        createdAt: '2026-11-27T05:00:00.000Z',
        patches: [
          {
            field: 'creative_brief',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'test',
            data: ['unexpected-array-item'],
          },
        ],
      }),
    ).toThrow();

    // 2. Plain object merged with null: must NOT silently swallow null and keep old object
    expect(() =>
      applyFieldPatches(dir, {
        runId: 'run-obj-merge-null',
        createdAt: '2026-11-27T05:00:00.000Z',
        patches: [
          {
            field: 'creative_brief',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'test',
            data: null,
          },
        ],
      }),
    ).toThrow();

    // 3. Array merged with plain object: must NOT silently objectify array into { '0': ep1, foo: 1 }
    expect(() =>
      applyFieldPatches(dir, {
        runId: 'run-arr-merge-obj',
        createdAt: '2026-11-27T05:00:00.000Z',
        patches: [
          {
            field: 'episode_outlines',
            action: 'merge',
            fieldVersion: 1,
            generatedBy: 'test',
            data: { rogue: true },
          },
        ],
      }),
    ).toThrow();

    // Verify on-disk project.yaml remains completely uncorrupted
    const onDisk = yaml.parse(fs.readFileSync(path.join(dir, 'project.yaml'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(onDisk.creative_brief).toMatchObject({
      rawRequirement: '悬疑奇幻长篇',
      theme: '宿命',
      genre: '奇幻',
    });
    expect(Array.isArray(onDisk.episode_outlines)).toBe(true);
  });
});

describe('Round 25 — Macro P2-1: visual-studio:style-pack-import-vpack dual-track enforcement', () => {
  it.skipIf(!sqliteUsable)(
    'blocks adult source paths and adult style/prompt packs for non-adult/showcase callers while allowing authorized R18 & clean packs',
    async () => {
      const dispose = registerVisualDirectorIpc({ profileDir: TEST_HOME });
      try {
        const importHandler = ipcHandlers.get(VISUAL_STUDIO_IPC_CHANNELS.stylePackImportVpack)!;
        const evAllAges = makeMainEvent(SENDER_ALL_AGES);
        const evR18 = makeMainEvent(SENDER_R18);
        const evShowcase = makeMainEvent(SENDER_SHOWCASE);
        const evUnbound = makeMainEvent(SENDER_UNBOUND);

        const cleanPack = makeStylePack('r25-clean');
        const explicitAdultPack = makeStylePack('r25-adult-explicit', {
          ratingScope: 'adult_only',
        });
        const markerAdultPack = makeStylePack('r25-adult-marker', {
          ratingScope: 'general',
          genreTags: ['r18'],
        });

        // Write clean and adult files on disk
        const cleanFileInAllAges = path.join(PROJ_ALL_AGES, 'assets', 'images', 'clean.vpack');
        fs.writeFileSync(cleanFileInAllAges, JSON.stringify(cleanPack), 'utf-8');

        const r18PathInAllAges = path.join(
          PROJ_ALL_AGES,
          'settings',
          'r18',
          'clean-inside-r18.vpack',
        );
        fs.mkdirSync(path.dirname(r18PathInAllAges), { recursive: true });
        fs.writeFileSync(r18PathInAllAges, JSON.stringify(cleanPack), 'utf-8');

        const adultContentCleanPath = path.join(
          PROJ_ALL_AGES,
          'assets',
          'images',
          'smuggled.vpack',
        );
        fs.writeFileSync(adultContentCleanPath, JSON.stringify(explicitAdultPack), 'utf-8');

        const r18PathInR18 = path.join(PROJ_R18, 'settings', 'r18', 'adult-style.vpack');
        fs.mkdirSync(path.dirname(r18PathInR18), { recursive: true });
        fs.writeFileSync(r18PathInR18, JSON.stringify(explicitAdultPack), 'utf-8');

        const externalAdultDir = path.join(TEST_HOME, 'imports', 'adult_only');
        fs.mkdirSync(externalAdultDir, { recursive: true });
        const externalAdultPath = path.join(externalAdultDir, 'pack.vpack');
        fs.writeFileSync(externalAdultPath, JSON.stringify(cleanPack), 'utf-8');
        const externalGrant = issueTransientFileGrant(externalAdultPath, {
          senderId: SENDER_ALL_AGES,
          purpose: 'vpack-import',
        });

        // 1. Non-adult project: restricted adult source paths rejected (even if spoofed allowAdult: true or content is clean)
        await expect(
          importHandler(evAllAges, {
            projectDir: PROJ_ALL_AGES,
            allowAdult: true,
            filePath: r18PathInAllAges,
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        await expect(
          importHandler(evAllAges, {
            filePath: externalAdultPath,
            grantId: externalGrant,
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        // 2. Non-adult project: adult vpack content via jsonText or clean filePath rejected
        await expect(
          importHandler(evAllAges, {
            allowAdult: true,
            jsonText: JSON.stringify(explicitAdultPack),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        await expect(
          importHandler(evAllAges, {
            jsonText: JSON.stringify(markerAdultPack),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        await expect(
          importHandler(evAllAges, {
            filePath: adultContentCleanPath,
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        // 3. Non-adult project: adult promptcard_json rejected; clean promptcard_json (with nsfw in negativePrompt) allowed
        await expect(
          importHandler(evAllAges, {
            jsonText: JSON.stringify({
              packName: 'R18 Midnight Cards',
              cards: [{ id: 'c1', category: 'r18', name: 'Secret', prompt: 'explicit nsfw scene' }],
            }),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        const cleanCardsRes = (await importHandler(evAllAges, {
          jsonText: JSON.stringify({
            packName: 'Watercolor Portraits',
            cards: [
              {
                id: 'c1',
                category: 'style',
                name: 'Morning Light',
                prompt: 'soft watercolor, morning sunlight',
                negativePrompt: 'nsfw, explicit, lowres',
              },
            ],
          }),
        })) as { format: string; cardPack: { cards: unknown[] } };
        expect(cleanCardsRes.format).toBe('promptcard_json');
        expect(cleanCardsRes.cardPack.cards).toHaveLength(1);

        // 4. Non-adult project: clean vpack via jsonText and filePath succeeds (no false positive on negativeGuardUc)
        const cleanJsonRes = (await importHandler(evAllAges, {
          jsonText: JSON.stringify(cleanPack),
        })) as { format: string; stylePack: VisualStylePack };
        expect(cleanJsonRes.format).toBe('vpack');
        expect(cleanJsonRes.stylePack.packId).toBe('r25-clean');

        const cleanFileRes = (await importHandler(evAllAges, {
          filePath: cleanFileInAllAges,
        })) as { format: string; stylePack: VisualStylePack };
        expect(cleanFileRes.format).toBe('vpack');
        expect(cleanFileRes.stylePack.packId).toBe('r25-clean');

        // 5. 00000 showcase sandbox: rejects adult vpack even with spoofed allowAdult: true
        await expect(
          importHandler(evShowcase, {
            projectDir: PROJ_SHOWCASE,
            allowAdult: true,
            jsonText: JSON.stringify(explicitAdultPack),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        // 6. R18 project: allows importing adult vpack both from settings/r18/ path and jsonText
        const r18FileRes = (await importHandler(evR18, {
          projectDir: PROJ_R18,
          filePath: r18PathInR18,
        })) as { format: string; stylePack: VisualStylePack };
        expect(r18FileRes.format).toBe('vpack');
        expect(r18FileRes.stylePack.packId).toBe('r25-adult-explicit');
        expect(r18FileRes.stylePack.ratingScope).toBe('adult_only');

        const r18JsonRes = (await importHandler(evR18, {
          jsonText: JSON.stringify(markerAdultPack),
        })) as { format: string; stylePack: VisualStylePack };
        expect(r18JsonRes.format).toBe('vpack');
        expect(r18JsonRes.stylePack.packId).toBe('r25-adult-marker');

        // 7. Unbound global caller: Fail-Closed by default, allowed when includeLocalAdultRail=true
        await expect(
          importHandler(evUnbound, {
            allowAdult: true,
            jsonText: JSON.stringify(explicitAdultPack),
          }),
        ).rejects.toThrow(/VISUAL_STYLE_PACK_ADULT_RAIL_FORBIDDEN/);

        setScopePrefs({ includeLocalAdultRail: true }, { profileDir: TEST_HOME });
        const globalUnlockedRes = (await importHandler(evUnbound, {
          jsonText: JSON.stringify(explicitAdultPack),
        })) as { format: string; stylePack: VisualStylePack };
        expect(globalUnlockedRes.format).toBe('vpack');
        expect(globalUnlockedRes.stylePack.packId).toBe('r25-adult-explicit');

        // Verify project registry lookup worked in this sqlite-enabled run
        expect(getProject(path.resolve(PROJ_ALL_AGES))?.projectId).toBeTruthy();
        expect(createHash('sha256').update(r18FileRes.stylePack.packId).digest('hex')).toHaveLength(
          64,
        );
      } finally {
        dispose();
      }
    },
  );
});
