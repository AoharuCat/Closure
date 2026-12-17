import { EventEmitter } from 'node:events';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import git from 'isomorphic-git';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  windows: [] as any[],
  showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  trashItem: vi.fn(async () => undefined),
  schedulePendingIndexAutoBackfill: vi.fn(() => true),
  resetAutoBackfillCooldown: vi.fn(),
  isEmbeddingSweepInflight: vi.fn(() => false),
  startBackgroundEmbeddingSweep: vi.fn(() => true),
  rebuildProjectVectorSources: vi.fn(async () => ({ gaps: [], payloads: {}, originalUnits: 0 })),
  getProjectById: vi.fn(),
  getProject: vi.fn(),
  listProjects: vi.fn(() => [] as Array<{ projectId: string; path: string }>),
  getDb: vi.fn(),
  stopAndDrainAllInquiryRunsForProject: vi.fn(async (_p: string, _t?: number) => undefined),
  stopAndDrainAllReadingSessionsForProject: vi.fn(async (_p: string, _t?: number) => undefined),
  closeDeepInquiryStoreForProject: vi.fn((_p: string) => undefined),
  callOrder: [] as string[],
  derivedPublish: vi.fn(),
  mammothConvertToHtml: vi.fn(async () => ({ value: '<h1>Converted</h1><p>Body</p>' })),
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  ipcMain: {
    handle: vi.fn((ch: string, fn: (...args: any[]) => any) => {
      mocks.handlers.set(ch, fn);
    }),
  },
  BrowserWindow: {
    getAllWindows: () => mocks.windows,
  },
  dialog: { showOpenDialog: mocks.showOpenDialog },
  shell: { trashItem: mocks.trashItem },
}));

vi.mock('mammoth', () => ({
  default: { convertToHtml: mocks.mammothConvertToHtml },
  convertToHtml: mocks.mammothConvertToHtml,
}));

vi.mock('../main/db/embeddingAutoBackfill', () => ({
  schedulePendingIndexAutoBackfill: mocks.schedulePendingIndexAutoBackfill,
  resetAutoBackfillCooldown: mocks.resetAutoBackfillCooldown,
}));

vi.mock('../main/db/embeddingSweepGate', () => ({
  isEmbeddingSweepInflight: mocks.isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep: mocks.startBackgroundEmbeddingSweep,
}));

vi.mock('../main/db/vectorRebuild', () => ({
  rebuildProjectVectorSources: mocks.rebuildProjectVectorSources,
}));

vi.mock('../main/db/vectorIntegration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/vectorIntegration')>();
  return {
    ...actual,
    qualifyWriterEntries: async (_lane: 'entry' | 'craft', ids: readonly string[]) => [...ids],
    hasCurrentVectorProjection: async () => true,
    vectorIntegrationAvailable: () => true,
    vectorIntegrationDescriptor: () => ({ model: 'test-embed-v1' }),
  };
});

vi.mock('../main/db/projectRepository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/projectRepository')>();
  return {
    ...actual,
    getProjectById: mocks.getProjectById,
    getProject: mocks.getProject,
    listProjects: mocks.listProjects,
    SHOWCASE_SANDBOX_PROJECT_ID: '00000',
    getEphemeralShowcaseProject: () => undefined,
  };
});

vi.mock('../main/db', () => ({
  getDb: mocks.getDb,
  isDbOpen: () => false,
}));

vi.mock('../main/db/derivedIndexBus', () => ({
  getDerivedIndexBus: () => ({ publish: mocks.derivedPublish }),
  cancelAndDrainProject: vi.fn(async () => undefined),
}));

vi.mock('../main/runtime/deepInquiry/inquiryGraphV20', () => ({
  stopAndDrainAllInquiryRunsForProject: (projectPath: string, timeoutMs?: number) => {
    mocks.callOrder.push('stopInquiryRuns');
    return mocks.stopAndDrainAllInquiryRunsForProject(projectPath, timeoutMs);
  },
}));

vi.mock('../main/runtime/deepInquiry/readingEngine', () => ({
  stopAndDrainAllReadingSessionsForProject: (projectPath: string, timeoutMs?: number) => {
    mocks.callOrder.push('stopReadingSessions');
    return mocks.stopAndDrainAllReadingSessionsForProject(projectPath, timeoutMs);
  },
}));

vi.mock('../main/runtime/deepInquiry/sqliteStore', () => ({
  closeDeepInquiryStoreForProject: (projectPath: string) => {
    mocks.callOrder.push('closeDeepInquiryStore');
    return mocks.closeDeepInquiryStoreForProject(projectPath);
  },
}));

vi.mock('../main/model/localEmbedding/catalog', async () => {
  const { createHash: sha } = await import('node:crypto');
  const paths = [
    'README.md',
    'chat_template.jinja',
    'config.json',
    'config_sentence_transformers.json',
    'onnx/model_quantized.onnx',
    'onnx/model_quantized.onnx_data',
    'onnx/vision_encoder_quantized.onnx',
    'onnx/vision_encoder_quantized.onnx_data',
    'preprocessor_config.json',
    'processor_config.json',
    'tokenizer.json',
    'tokenizer_config.json',
  ];
  return {
    MODEL: 'fixture/model',
    REVISION: 'a'.repeat(40),
    ARTIFACT_ID: 'fixture-catalog',
    ARTIFACT_FILES: paths.map((name) => {
      const bytes = Buffer.from(`r17-fixture:${name}`);
      return { path: name, size: bytes.length, sha256: sha('sha256').update(bytes).digest('hex') };
    }),
  };
});

vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { registerProjectMetaIpc } from '../main/ipc/projectMetaIpc';
import { registerProjectIpc } from '../main/ipc/projectIpc';
import { checkoutBranch, initRepo, registerGitIpc } from '../main/ipc/gitIpc';
import { registerClosureIndexIpc } from '../main/ipc/closureIndexIpc';
import { sendWorldChanged } from '../main/ipc/worldNotify';
import { sendMaterialChanged } from '../main/ipc/materialNotify';
import { sendDeconProgress } from '../main/ipc/deconNotify';
import { sendCraftDistillProgress } from '../main/ipc/craftDistillNotify';
import { ArtifactStore } from '../main/model/localEmbedding/artifactStore';
import {
  allowPath,
  clearTransientFileGrants,
  getProjectsRoot,
  initProjectsRoot,
  issueTransientFileGrant,
  revokePath,
} from '../main/ipc/pathGuard';
import {
  clearSenderProjectBootstrapGrants,
  hasSenderProjectBootstrapGrant,
  registerShowcaseSenderProjectResolver,
} from '../main/ipc/showcaseExecutionPolicy';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

const MAIN_FRAME = { isDestroyed: () => false };
function makeEvent(
  senderId: number,
  senderExtra?: { once?: (ev: string, fn: () => void) => void },
) {
  return {
    sender: { id: senderId, mainFrame: MAIN_FRAME, isDestroyed: () => false, ...senderExtra },
    senderFrame: MAIN_FRAME,
  };
}

function getHandler(channel: string): (...args: any[]) => Promise<any> {
  const fn = mocks.handlers.get(channel);
  if (!fn) throw new Error(`Handler not registered: ${channel}`);
  return fn;
}

describe('Round 17 (P1 #13): IPC sender binding, 00000 backfill guard, notify isolation & artifact cleanup', () => {
  let tmpRoot: string;
  let projA: string;
  let projB: string;
  let showcaseDir: string;
  let externalSources: string;
  const senderBindings = new Map<number, string>();

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.windows = [];
    mocks.callOrder.length = 0;
    senderBindings.clear();
    clearTransientFileGrants();
    clearSenderProjectBootstrapGrants();

    tmpRoot = fs.realpathSync.native(mkdtempSync(path.join(tmpdir(), 'closure-r17-')));
    initProjectsRoot(tmpRoot);
    projA = path.join(tmpRoot, 'projA');
    projB = path.join(tmpRoot, 'projB');
    showcaseDir = path.join(tmpRoot, 'showcase-sandbox', 'magical-girl-rice-shower');
    externalSources = path.join(tmpRoot, 'external-sources');
    for (const dir of [projA, projB, showcaseDir, externalSources]) {
      mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    }
    allowPath(projA);
    allowPath(projB);
    allowPath(showcaseDir);

    saveProject(projA, createEmptyProjectDocument('Book A', 'novel'));
    saveProject(projB, createEmptyProjectDocument('Book B', 'novel'));
    saveProject(showcaseDir, createEmptyProjectDocument('Showcase', 'novel'));

    const registry = [
      { projectId: '00001', path: projA },
      { projectId: '00002', path: projB },
      { projectId: '00000', path: showcaseDir },
    ];
    mocks.listProjects.mockReturnValue(registry);
    mocks.getProjectById.mockImplementation((id: string) =>
      registry.find((r) => r.projectId === id),
    );
    mocks.getProject.mockImplementation((p: string) => {
      const norm = path.resolve(p).replace(/\\/g, '/').toLowerCase();
      return registry.find((r) => path.resolve(r.path).replace(/\\/g, '/').toLowerCase() === norm);
    });

    // Sender 10 -> Project A, Sender 20 -> Project B, Sender 30 -> 00000 Showcase, Sender 99 -> Unbound (Bookshelf)
    senderBindings.set(10, projA);
    senderBindings.set(20, projB);
    senderBindings.set(30, showcaseDir);
    registerShowcaseSenderProjectResolver((sid) => senderBindings.get(sid));

    registerProjectIpc();
    registerProjectFileIpc({ trashItem: mocks.trashItem });
    registerProjectMetaIpc();
    registerGitIpc();
    registerClosureIndexIpc({ autoBackfillOnStatus: true });
  });

  afterEach(() => {
    registerShowcaseSenderProjectResolver(null);
    clearSenderProjectBootstrapGrants();
    revokePath(projA);
    revokePath(projB);
    revokePath(showcaseDir);
    clearTransientFileGrants();
    rmBestEffort(tmpRoot);
  });

  describe('1. projectFileIpc: cross-project binding, internal metadata read blocking & P2-2 non-chapter lock', () => {
    it('blocks bound sender A and 00000 sandbox from accessing Project B while allowing unbound bookshelf and own project A', async () => {
      const chA = path.join(projA, 'chapters', 'ch1.md');
      const chB = path.join(projB, 'chapters', 'ch1.md');
      const pngB = path.join(projB, 'cover.png');
      writeFileSync(chA, 'alpha', 'utf-8');
      writeFileSync(chB, 'beta', 'utf-8');
      writeFileSync(pngB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const evA = makeEvent(10);
      const evShowcase = makeEvent(30);
      const evBookshelf = makeEvent(99);

      // Own project A and unbound bookshelf succeed
      expect(await getHandler('project:read-file')(evA, chA)).toBe('alpha');
      expect(await getHandler('project:read-file')(evBookshelf, chB)).toBe('beta');
      expect(await getHandler('project:path-exists')(evBookshelf, chB)).toBe(true);

      // Cross-project reads & writes from Project A -> Project B must fail closed
      await expect(getHandler('project:read-file')(evA, chB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:read-file-binary')(evA, pngB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:write-file')(evA, chB, 'hijack')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:delete-file')(evA, projB, 'chapters/ch1.md'),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('project:delete-entry')(evA, chB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:rename-entry')(evA, chB, path.join(projB, 'chapters', 'ch2.md')),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('project:rename-entry')(evA, chA, path.join(projB, 'chapters', 'escaped.md')),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('project:create-entry')(evA, path.join(projB, 'evil.md'), false),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('project:move-file')(evA, projB, 'chapters/ch1.md', 'chapters/ch2.md'),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('project:import-files')(evA, projB, 'inbox', [])).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:import-file-buffers')(evA, projB, 'inbox', []),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('project:copy-cover-image')(evA, pngB, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:search')(evA, projB, 'beta')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:path-exists')(evA, chB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:word-count')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:save-base64-image')(evA, projB, {
          b64Json: Buffer.from('x').toString('base64'),
          mimeType: 'image/png',
          directory: 'assets/images',
        }),
      ).rejects.toThrow('cross-project access denied');

      // 00000 showcase window reading Project B is also strictly blocked
      await expect(getHandler('project:read-file')(evShowcase, chB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:read-file-binary')(evShowcase, pngB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:search')(evShowcase, projB, 'beta')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:word-count')(evShowcase, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      expect(readFileSync(chB, 'utf-8')).toBe('beta');
    });

    it('blocks project:read-file and project:read-file-binary from reading .git, .closure, and .orison metadata paths', async () => {
      const evA = makeEvent(10);
      mkdirSync(path.join(projA, '.git'), { recursive: true });
      mkdirSync(path.join(projA, '.closure'), { recursive: true });
      mkdirSync(path.join(projA, '.orison'), { recursive: true });
      const gitConfig = path.join(projA, '.git', 'config');
      const closureSecret = path.join(projA, '.closure', 'state.json');
      const orisonPng = path.join(projA, '.orison', 'preview.png');
      const gitignore = path.join(projA, '.gitignore');
      const validPng = path.join(projA, 'cover.png');
      writeFileSync(gitConfig, '[core]\n', 'utf-8');
      writeFileSync(closureSecret, '{}', 'utf-8');
      writeFileSync(orisonPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      writeFileSync(gitignore, '.closure/\n', 'utf-8');
      writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      await expect(getHandler('project:read-file')(evA, gitConfig)).rejects.toThrow(
        'internal project metadata',
      );
      await expect(getHandler('project:read-file')(evA, closureSecret)).rejects.toThrow(
        'internal project metadata',
      );
      await expect(getHandler('project:read-file-binary')(evA, orisonPng)).rejects.toThrow(
        'internal project metadata',
      );
      await expect(
        getHandler('project:read-file-binary')(evA, path.join(projA, '.git', 'x.png')),
      ).rejects.toThrow('internal project metadata');

      // .gitignore and normal binary assets remain readable
      expect(await getHandler('project:read-file')(evA, gitignore)).toBe('.closure/\n');
      const binRes = await getHandler('project:read-file-binary')(evA, validPng);
      expect(binRes?.mimeType).toBe('image/png');
    });

    it('serializes non-chapter project:import-files and project:import-file-buffers behind withProjectLock (Macro P2-2)', async () => {
      const evA = makeEvent(10);
      const srcTxt = path.join(externalSources, 'note.txt');
      writeFileSync(srcTxt, 'external note', 'utf-8');
      const grant = issueTransientFileGrant(srcTxt, {
        senderId: 10,
        purpose: 'import-file',
        maxUses: 2,
      });

      let releaseLock1!: () => void;
      const lock1Held = new Promise<void>((r) => {
        releaseLock1 = r;
      });
      const lock1 = withProjectLock(projA, async () => {
        await lock1Held;
      });

      let import1Done = false;
      const import1Promise = getHandler('project:import-files')(evA, projA, 'inbox', [
        grant.grantId,
      ]).then((r) => {
        import1Done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(import1Done).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'note.txt'))).toBe(false);

      releaseLock1();
      await lock1;
      const res1 = await import1Promise;
      expect(res1).toEqual(['/inbox/note.txt']);
      expect(existsSync(path.join(projA, 'inbox', 'note.txt'))).toBe(true);

      let releaseLock2!: () => void;
      const lock2Held = new Promise<void>((r) => {
        releaseLock2 = r;
      });
      const lock2 = withProjectLock(projA, async () => {
        await lock2Held;
      });

      let import2Done = false;
      const import2Promise = getHandler('project:import-file-buffers')(evA, projA, 'inbox', [
        { name: 'buf-note.txt', bytes: Buffer.from('buffer content', 'utf-8') },
      ]).then((r) => {
        import2Done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(import2Done).toBe(false);
      expect(existsSync(path.join(projA, 'inbox', 'buf-note.txt'))).toBe(false);

      releaseLock2();
      await lock2;
      const res2 = await import2Promise;
      expect(res2).toEqual(['/inbox/buf-note.txt']);
      expect(readFileSync(path.join(projA, 'inbox', 'buf-note.txt'), 'utf-8')).toBe(
        'buffer content',
      );
    });
  });

  describe('2. projectMetaIpc: sender binding, subdir read-directory & hardened project:docx-to-markdown', () => {
    it('enforces sender binding across projectMetaIpc channels while permitting bookshelf unbound reads and active-project subdirs', async () => {
      const evA = makeEvent(10);
      const evBookshelf = makeEvent(99);
      const docxB = path.join(projB, 'draft.docx');
      writeFileSync(docxB, Buffer.from('PK\x03\x04'));

      // Unbound bookshelf can load meta/document
      expect(await getHandler('project:load-meta')(evBookshelf, projB)).toMatchObject({
        name: 'Book B',
      });
      expect(await getHandler('project:load-document')(evBookshelf, projB)).toBeTruthy();

      // Bound Project A can read its own root AND subdirectories (e.g. chapters/)
      expect(await getHandler('project:load-meta')(evA, projA)).toMatchObject({ name: 'Book A' });
      expect(Array.isArray(await getHandler('project:read-directory')(evA, projA))).toBe(true);
      expect(
        Array.isArray(
          await getHandler('project:read-directory')(evA, path.join(projA, 'chapters'), 1),
        ),
      ).toBe(true);

      // Bound Project A cannot touch Project B
      await expect(getHandler('project:load-meta')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:load-document')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:save-meta')(evA, projB, { name: 'Hacked' })).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:ensure-document')(evA, projB, { name: 'Hacked' }),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('project:sync-chapters-meta')(evA, projB, [])).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:read-directory')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:read-directory')(evA, path.join(projB, 'chapters')),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('project:docx-to-html')(evA, docxB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:import-docx')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
    });

    it('hardens project:docx-to-markdown with sender binding, project containment, metadata guard, lock & derived bus publish', async () => {
      const evA = makeEvent(10);
      const docxA = path.join(projA, 'chapters', 'ch_doc.docx');
      const docxB = path.join(projB, 'chapters', 'ch_b.docx');
      const hiddenDocx = path.join(projA, '.closure', 'secret.docx');
      mkdirSync(path.join(projA, '.closure'), { recursive: true });
      writeFileSync(docxA, Buffer.from('PK\x03\x04'));
      writeFileSync(docxB, Buffer.from('PK\x03\x04'));
      writeFileSync(hiddenDocx, Buffer.from('PK\x03\x04'));

      // Cross-project projectDir rejected
      await expect(getHandler('project:docx-to-markdown')(evA, docxB, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      // fullPath outside projectDir rejected
      await expect(getHandler('project:docx-to-markdown')(evA, docxB, projA)).rejects.toThrow(
        'Path escapes project directory',
      );
      // Internal metadata path rejected
      await expect(getHandler('project:docx-to-markdown')(evA, hiddenDocx, projA)).rejects.toThrow(
        'internal project metadata',
      );

      // Serialized behind withProjectLock + publishes to DerivedIndexBus
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((r) => {
        releaseLock = r;
      });
      const lock = withProjectLock(projA, async () => {
        await lockHeld;
      });

      let done = false;
      const convertPromise = getHandler('project:docx-to-markdown')(evA, docxA, projA).then(
        (res) => {
          done = true;
          return res;
        },
      );
      await new Promise((r) => setTimeout(r, 30));
      expect(done).toBe(false);
      expect(existsSync(path.join(projA, 'chapters', 'ch_doc.md'))).toBe(false);

      releaseLock();
      await lock;
      const dest = await convertPromise;
      expect(dest).toBe(path.join(projA, 'chapters', 'ch_doc.md'));
      expect(existsSync(dest)).toBe(true);
      expect(mocks.derivedPublish).toHaveBeenCalledTimes(1);
    });
  });

  describe('3. gitIpc: sender binding across 12+ channels & standalone checkoutBranch DeepInquiry drain (P2-3b)', () => {
    it('blocks bound sender A from calling any project git channel on Project B while permitting Project A', async () => {
      await initRepo(projA);
      await initRepo(projB);
      const oidB = await git.resolveRef({ fs, dir: projB, ref: 'HEAD' });
      const evA = makeEvent(10);

      // Own project A works
      expect(await getHandler('git:is-repo')(evA, projA)).toBe(true);
      expect(await getHandler('git:current-branch')(evA, projA)).toBe('main');

      // Cross-project Project B must fail closed (never swallowed into [] / false / 0)
      await expect(getHandler('git:is-repo')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:init')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:log')(evA, projB, 10)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:commit-diff')(evA, projB, oidB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('git:file-at-commit')(evA, projB, oidB, 'project.yaml'),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('git:file-at-commit')(evA, {
          projectPath: projB,
          oid: oidB,
          filepath: 'project.yaml',
        }),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('git:file-diff-at-commit')(evA, {
          projectPath: projB,
          oid: oidB,
          filepath: 'project.yaml',
        }),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('git:create-node')(evA, projB, 'hijack')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:list-branches')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:branch-list')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:current-branch')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:create-branch')(evA, projB, 'if/evil')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('git:checkout-branch')(evA, projB, 'main')).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('git:branch-switch')(evA, { projectPath: projB, branchName: 'main' }),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('git:status-count')(evA, projB)).rejects.toThrow(
        'cross-project access denied',
      );
    });

    it('drains DeepInquiry runs and reading sessions BEFORE closing DeepInquiry store in standalone checkoutBranch (Macro P2-3b)', async () => {
      await initRepo(projA);
      await git.branch({ fs, dir: projA, ref: 'if/alt' });
      mocks.callOrder.length = 0;

      await checkoutBranch(projA, 'if/alt');

      expect(mocks.stopAndDrainAllInquiryRunsForProject).toHaveBeenCalledWith(projA, 3_000);
      expect(mocks.stopAndDrainAllReadingSessionsForProject).toHaveBeenCalledWith(projA, 3_000);
      expect(mocks.closeDeepInquiryStoreForProject).toHaveBeenCalledWith(projA);
      const closeIdx = mocks.callOrder.indexOf('closeDeepInquiryStore');
      expect(closeIdx).toBeGreaterThan(-1);
      expect(mocks.callOrder.indexOf('stopInquiryRuns')).toBeLessThan(closeIdx);
      expect(mocks.callOrder.indexOf('stopReadingSessions')).toBeLessThan(closeIdx);
    });
  });

  describe('4. closureIndexIpc: 00000 zero-auto-backfill & explicit projectId sender binding (Macro P1-5)', () => {
    beforeEach(() => {
      mocks.getDb.mockReturnValue({
        prepare: (sql: string) => ({
          get: () => {
            if (sql.includes('COUNT(*)')) return { n: 2 };
            if (sql.includes('SELECT model')) return { model: 'test-embed-v1' };
            return undefined;
          },
          all: () => {
            if (sql.includes('DISTINCT model')) return [{ model: 'test-embed-v1' }];
            if (sql.includes('closure_craft_entry')) {
              return [{ id: 'c1', source_kind: 'bundled', content_hash: null, entry_type: null }];
            }
            return [{ id: 'e1', source_kind: 'chapter', content_hash: null, entry_type: null }];
          },
        }),
      });
    });

    it('never triggers auto-backfill (even for craftPending > 0) when target or sender is 00000 sandbox', async () => {
      const statusHandler = getHandler('closure:index-status');
      const evShowcase = makeEvent(30);
      const evBookshelf = makeEvent(99);

      // 00000 sender requesting global status (projectId omitted) with craftPending > 0
      await statusHandler(evShowcase, { triggerAutoBackfill: true });
      expect(mocks.schedulePendingIndexAutoBackfill).not.toHaveBeenCalled();

      // 00000 sender requesting 00000 status explicitly with craftPending > 0
      await statusHandler(evShowcase, { projectId: '00000', triggerAutoBackfill: true });
      expect(mocks.schedulePendingIndexAutoBackfill).not.toHaveBeenCalled();

      // Unbound sender explicitly passing projectId: '00000' with craftPending > 0
      await statusHandler(evBookshelf, { projectId: '00000', triggerAutoBackfill: true });
      expect(mocks.schedulePendingIndexAutoBackfill).not.toHaveBeenCalled();

      // Normal project A sender DOES trigger auto-backfill
      const evA = makeEvent(10);
      await statusHandler(evA, { projectId: '00001', triggerAutoBackfill: true });
      expect(mocks.schedulePendingIndexAutoBackfill).toHaveBeenCalledTimes(1);
    });

    it('enforces assertSenderBoundToProject on explicit projectId for closure:index-status and closure:rebuild-story-index', async () => {
      const evA = makeEvent(10);
      const evShowcase = makeEvent(30);

      await expect(getHandler('closure:index-status')(evA, { projectId: '00002' })).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('closure:index-status')(evShowcase, { projectId: '00001' }),
      ).rejects.toThrow('cross-project access denied');
      await expect(
        getHandler('closure:rebuild-story-index')(evA, { projectId: '00002' }),
      ).rejects.toThrow('cross-project access denied');
    });
  });

  describe('5. Event broadcasters: isDestroyed() guard & watchedDir project isolation (Macro P2-1)', () => {
    it('skips destroyed windows and isolates project-scoped notifications while preserving global/unbound delivery', () => {
      const sendA = vi.fn();
      const sendB = vi.fn();
      const sendGlobal = vi.fn();
      const sendDestroyedWin = vi.fn();
      const sendDestroyedWc = vi.fn();

      mocks.windows = [
        {
          isDestroyed: () => false,
          webContents: { id: 10, isDestroyed: () => false, send: sendA },
        },
        {
          isDestroyed: () => false,
          webContents: { id: 20, isDestroyed: () => false, send: sendB },
        },
        {
          isDestroyed: () => false,
          webContents: { id: 99, isDestroyed: () => false, send: sendGlobal },
        },
        {
          isDestroyed: () => true,
          webContents: { id: 10, isDestroyed: () => false, send: sendDestroyedWin },
        },
        {
          isDestroyed: () => false,
          webContents: { id: 10, isDestroyed: () => true, send: sendDestroyedWc },
        },
      ];

      // world:changed for project 00001 -> only winA and unbound winGlobal
      sendWorldChanged({ projectId: '00001', kind: 'backfill' });
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendGlobal).toHaveBeenCalledTimes(1);
      expect(sendB).not.toHaveBeenCalled();
      expect(sendDestroyedWin).not.toHaveBeenCalled();
      expect(sendDestroyedWc).not.toHaveBeenCalled();

      // material:changed project-scoped for 00002 -> only winB and winGlobal
      sendA.mockClear();
      sendB.mockClear();
      sendGlobal.mockClear();
      const matProject = sendMaterialChanged({
        scope: 'project',
        projectId: '00002',
        reason: 'imported',
      });
      expect(matProject).toEqual({ sent: 2, failed: 0 });
      expect(sendB).toHaveBeenCalledTimes(1);
      expect(sendGlobal).toHaveBeenCalledTimes(1);
      expect(sendA).not.toHaveBeenCalled();

      // material:changed global-scoped -> all 3 live windows, none destroyed
      sendA.mockClear();
      sendB.mockClear();
      sendGlobal.mockClear();
      const matGlobal = sendMaterialChanged({
        scope: 'global',
        projectId: null,
        reason: 'imported',
      });
      expect(matGlobal).toEqual({ sent: 3, failed: 0 });
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendB).toHaveBeenCalledTimes(1);
      expect(sendGlobal).toHaveBeenCalledTimes(1);
      expect(sendDestroyedWin).not.toHaveBeenCalled();
      expect(sendDestroyedWc).not.toHaveBeenCalled();

      // decon:progress with optional projectPath -> isolated to matching project + unbound
      sendA.mockClear();
      sendB.mockClear();
      sendGlobal.mockClear();
      sendDeconProgress({ jobId: 'j1', status: 'running', pass: 'p1a', projectPath: projA } as any);
      expect(sendA).toHaveBeenCalledTimes(1);
      expect(sendGlobal).toHaveBeenCalledTimes(1);
      expect(sendB).not.toHaveBeenCalled();
      expect(sendDestroyedWin).not.toHaveBeenCalled();

      // craft:distill-progress with optional projectId -> isolated to matching project + unbound
      sendA.mockClear();
      sendB.mockClear();
      sendGlobal.mockClear();
      sendCraftDistillProgress({
        materialId: 'm1',
        status: 'running',
        phase: 'extracting',
        elapsedMs: 10,
        projectId: '00002',
      } as any);
      expect(sendB).toHaveBeenCalledTimes(1);
      expect(sendGlobal).toHaveBeenCalledTimes(1);
      expect(sendA).not.toHaveBeenCalled();
      expect(sendDestroyedWc).not.toHaveBeenCalled();
    });
  });

  describe('6. ArtifactStore.download: cleans up temporary workDir immediately after verified replace (Micro P2 #5)', () => {
    it('removes .embedding-model-* workDir (including previous backup) upon successful atomic publish', async () => {
      const storeParent = path.join(tmpRoot, 'embedding-cache');
      const writableRoot = path.join(storeParent, 'active');
      const packageRoot = path.join(tmpRoot, 'packaged-none');
      mkdirSync(writableRoot, { recursive: true });
      writeFileSync(path.join(writableRoot, 'stale.bin'), Buffer.from('old-version'));

      const prefix = `/fixture/model/resolve/${'a'.repeat(40)}/`;
      const store = new ArtifactStore({
        writableRoot,
        packageRoot,
        mirrors: ['https://hf-mirror.com'],
        logError: vi.fn(),
        urlGuard: async () => undefined,
        request: (url, onResponse) => {
          const fileName = decodeURIComponent(url.pathname.slice(prefix.length));
          const payload = Buffer.from(`r17-fixture:${fileName}`);
          const res = Object.assign(Readable.from([payload]), {
            statusCode: 200,
            headers: { 'content-length': String(payload.length) },
          });
          const req = Object.assign(new EventEmitter(), {
            destroyed: false,
            destroy() {
              if (!req.destroyed) {
                req.destroyed = true;
                res.destroy();
                queueMicrotask(() => req.emit('close'));
              }
              return req;
            },
          });
          queueMicrotask(() => onResponse(res as any));
          return req as any;
        },
      });

      await store.download('fixture-catalog');

      expect(readFileSync(path.join(writableRoot, 'README.md'), 'utf-8')).toBe(
        'r17-fixture:README.md',
      );
      const siblings = readdirSync(storeParent);
      expect(siblings.filter((name) => name.startsWith('.embedding-model-'))).toEqual([]);
      expect(siblings).toEqual(['active']);
    });
  });

  describe('7. Sender-scoped bootstrap grants: create-directory & pick-directory (BLOCKER-1 & BLOCKER-2)', () => {
    it('creates a novel in the external folder picked by this window only (#1)', async () => {
      const event = makeEvent(99);
      const create = getHandler('project:create-directory');
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [externalSources] });
      const picked = await getHandler('project:pick-directory')(event);
      const name = '我的小说';
      const expected = path.join(externalSources, name);
      try {
        await expect(create(makeEvent(98), picked, name)).rejects.toThrow(/outside/i);
        await expect(create(event, path.join(picked, 'chapters'), name)).rejects.toThrow(
          /outside/i,
        );
        await expect(create(event, picked, '.git')).rejects.toThrow(/internal project metadata/i);
        expect(existsSync(expected)).toBe(false);

        const created = await create(event, picked, name);
        expect(created).toBe(expected);
        expect(existsSync(expected)).toBe(true);
        expect(existsSync(path.join(getProjectsRoot(), name))).toBe(false);
        expect(
          await getHandler('project:save-meta')(event, created, { name, type: 'novel' }),
        ).toEqual({ ok: true });
      } finally {
        revokePath(expected);
        revokePath(externalSources);
      }
    });

    it('requires a fresh pick after the external folder grant expires', async () => {
      const event = makeEvent(99);
      const pick = getHandler('project:pick-directory');
      const create = getHandler('project:create-directory');
      const selection = { canceled: false, filePaths: [externalSources] };
      mocks.showOpenDialog.mockResolvedValueOnce(selection).mockResolvedValueOnce(selection);
      const picked = await pick(event);
      const later = Date.now() + 6 * 60_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      const expected = path.join(externalSources, 'Retry');
      try {
        await expect(create(event, picked, 'Retry')).rejects.toThrow(/select the folder again/i);
        expect(existsSync(expected)).toBe(false);
        await expect(create(event, await pick(event), 'Retry')).resolves.toBe(expected);
      } finally {
        clock.mockRestore();
        revokePath(expected);
        revokePath(externalSources);
      }
    });

    it('rejects a project directory linked out of the picked folder even to another writable root', async () => {
      const event = makeEvent(99);
      fs.symlinkSync(projB, path.join(externalSources, 'link'), 'junction');
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [externalSources] });
      const picked = await getHandler('project:pick-directory')(event);
      try {
        await expect(getHandler('project:create-directory')(event, picked, 'link')).rejects.toThrow(
          /strictly inside/i,
        );
      } finally {
        revokePath(externalSources);
      }
    });

    it('allows bound Project A window to create new project B and run copy-cover-image/save-meta/path-exists while blocking ungranted C and non-bootstrap channels', async () => {
      const destroyHandlers: Array<() => void> = [];
      const evA = makeEvent(10, {
        once: (_ev, fn) => {
          destroyHandlers.push(fn);
        },
      });
      const evOtherWindow = makeEvent(20);
      const projC = path.join(tmpRoot, 'projC');
      mkdirSync(projC, { recursive: true });
      allowPath(projC);
      saveProject(projC, createEmptyProjectDocument('Book C', 'novel'));

      const coverSrc = path.join(externalSources, 'new-cover.png');
      writeFileSync(coverSrc, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const coverGrant = issueTransientFileGrant(coverSrc, {
        senderId: 10,
        purpose: 'cover-image',
        maxUses: 2,
      });

      // Bound Project A calls project:create-directory -> receives sender-scoped bootstrap grant for newDir
      const newDir = await getHandler('project:create-directory')(
        evA,
        getProjectsRoot(),
        'NewBookFromTopBar',
      );
      expect(hasSenderProjectBootstrapGrant(10, newDir)).toBe(true);
      expect(hasSenderProjectBootstrapGrant(20, newDir)).toBe(false);

      // Bootstrap allowlist channels succeed for granted newDir
      expect(await getHandler('project:path-exists')(evA, newDir)).toBe(true);
      const copiedCover = await getHandler('project:copy-cover-image')(
        evA,
        coverGrant.grantId,
        newDir,
      );
      expect(existsSync(copiedCover)).toBe(true);
      expect(
        await getHandler('project:save-meta')(evA, newDir, {
          name: 'NewBookFromTopBar',
          type: 'novel',
        }),
      ).toEqual({ ok: true });

      // Non-bootstrap channels on newDir remain strictly blocked while still bound to Project A
      await expect(
        getHandler('project:write-file')(evA, path.join(newDir, 'chapters', 'ch1.md'), 'nope'),
      ).rejects.toThrow('cross-project access denied');
      await expect(getHandler('git:log')(evA, newDir)).rejects.toThrow(
        'cross-project access denied',
      );

      // Ungranted Project C remains strictly blocked even on bootstrap channels
      await expect(getHandler('project:save-meta')(evA, projC, { name: 'Evil' })).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(getHandler('project:load-meta')(evA, projC)).rejects.toThrow(
        'cross-project access denied',
      );

      // Another window (sender 20) cannot use sender 10's bootstrap grant
      await expect(
        getHandler('project:save-meta')(evOtherWindow, newDir, { name: 'Hijack' }),
      ).rejects.toThrow('cross-project access denied');

      // Window destroy revokes sender 10's bootstrap grants immediately
      for (const fn of destroyHandlers) fn();
      expect(hasSenderProjectBootstrapGrant(10, newDir)).toBe(false);
      await expect(
        getHandler('project:save-meta')(evA, newDir, { name: 'AfterDestroy' }),
      ).rejects.toThrow('cross-project access denied');
      revokePath(projC);
    });

    it('allows bound Project A and 00000 windows to preview picked dir via project:pick-directory while keeping 00000 write-blocked and ungranted C blocked', async () => {
      const evA = makeEvent(10);
      const evShowcase = makeEvent(30);
      const projC = path.join(tmpRoot, 'projC-pick');
      mkdirSync(projC, { recursive: true });
      allowPath(projC);
      saveProject(projC, createEmptyProjectDocument('Book C Pick', 'novel'));

      // Bound Project A picks projB via OS dialog
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [projB] });
      const pickedA = await getHandler('project:pick-directory')(evA);
      expect(pickedA).toBeTruthy();
      expect(await getHandler('project:load-meta')(evA, projB)).toMatchObject({ name: 'Book B' });
      expect(
        await getHandler('project:ensure-document')(evA, projB, { name: 'Book B', type: 'novel' }),
      ).toEqual({ ok: true });
      // Ungranted C and regular read/write on B remain blocked
      await expect(getHandler('project:load-meta')(evA, projC)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:read-file')(evA, path.join(projB, 'project.yaml')),
      ).rejects.toThrow('cross-project access denied');

      // 00000 showcase window picks projB -> read-only load-meta preview allowed, writes & ungranted C strictly blocked
      mocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [projB] });
      const pickedShowcase = await getHandler('project:pick-directory')(evShowcase);
      expect(pickedShowcase).toBeTruthy();
      expect(await getHandler('project:load-meta')(evShowcase, projB)).toMatchObject({
        name: 'Book B',
      });
      await expect(getHandler('project:load-meta')(evShowcase, projC)).rejects.toThrow(
        'cross-project access denied',
      );
      await expect(
        getHandler('project:save-meta')(evShowcase, projB, { name: 'Bypass' }),
      ).rejects.toThrow('showcase-sandbox-readonly');
      await expect(
        getHandler('project:ensure-document')(evShowcase, projB, { name: 'Bypass' }),
      ).rejects.toThrow('showcase-sandbox-readonly');
      revokePath(projC);
    });
  });
});
