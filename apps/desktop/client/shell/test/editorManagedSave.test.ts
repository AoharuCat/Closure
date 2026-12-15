import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  handle: vi.fn(),
  history: vi.fn(),
  selfWrite: vi.fn(),
  degrade: vi.fn(async () => undefined),
  observe: vi.fn(),
  report: vi.fn(),
  warn: vi.fn(),
  root: '',
}));
vi.mock('electron', () => ({ ipcMain: { handle: ports.handle } }));
vi.mock('../main/ipc/gitIpc', () => ({
  initRepo: vi.fn(),
  isGitRepo: vi.fn(() => false),
  statusCount: vi.fn(() => 0),
  createNode: vi.fn(),
}));
vi.mock('../main/ipc/toolNotify', () => ({
  notifyUI: vi.fn(),
  registerShadowWorkspaceNotifyChecker: vi.fn(),
}));
vi.mock('../main/ipc/toolHandlers/fileHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/toolHandlers/fileHandlers')>()),
  searchProjectFiles: vi.fn(),
}));
vi.mock('../main/fs/localHistory', () => ({
  findProjectRootFor: () => ports.root,
  snapshotToLocalHistory: ports.history,
  snapshotTreeToLocalHistory: vi.fn(),
}));
vi.mock('../main/fs/projectWatcher', () => ({ registerSelfWrite: ports.selfWrite }));
vi.mock('../main/runtime/piDurable/workbenchWriteGuard', () => ({
  assertWorkbenchWriteGuard: vi.fn(async () => undefined),
}));
vi.mock('../main/db/mentionLedgerDegrade', () => ({
  chapterIdOfChapterFilePath: (file: string) =>
    file.endsWith('chapter-1.md') ? 'chapter-1' : undefined,
  degradeMentionLedgerForChapterFile: ports.degrade,
}));
vi.mock('../main/fs/sourceObserver', () => ({
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { namespace: 'project', workId: 'work-a', registryId: '00001' },
  }),
  observeSourceLive: ports.observe,
  sourceObserverPort: { reportSourceObservation: ports.report },
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn: ports.warn }) }));

import { registerProjectFileIpc } from '../main/ipc/projectFileIpc';
import { initProjectsRoot } from '../main/ipc/pathGuard';
import { withProjectLock } from '../main/fs/projectWriteLock';

let file: string;
let write: (
  event: unknown,
  file: string,
  content: string,
  expected?: string | null,
) => Promise<boolean>;
const mainFrame = { isDestroyed: () => false };
const subFrame = { isDestroyed: () => false };
const mainEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};
const subframeEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: subFrame,
};
beforeEach(() => {
  vi.clearAllMocks();
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'editor-managed-save-'));
  ports.root = path.join(fixture, 'Closure', 'Novel');
  mkdirSync(path.join(ports.root, 'chapters'), { recursive: true });
  writeFileSync(path.join(ports.root, 'project.yaml'), 'original metadata');
  initProjectsRoot(fixture);
  file = path.join(ports.root, 'chapters', 'chapter-1.md');
  writeFileSync(file, 'original text');
  ports.observe.mockImplementation((_project, identity) => ({
    ok: true,
    observation: {
      ref: {
        ...identity,
        clock: 'chapter-file-sha',
        revision: createHash('sha256').update(readFileSync(file)).digest('hex'),
      },
      channel: 'reopen-reconcile',
      present: true,
      observedAtMs: 100,
    },
  }));
  ports.report.mockImplementation(() => undefined);
  registerProjectFileIpc();
  write = ports.handle.mock.calls.find((call) => call[0] === 'project:write-file')![1];
});

describe('editor save through the existing project writer lock', () => {
  it('persists matched text and reports the actual new chapter as managed-save', async () => {
    await expect(write(subframeEvent, file, '非法子帧', 'original text')).rejects.toThrow(
      'native IPC: untrusted-frame',
    );
    expect(await write(mainEvent, file, '新的正文', 'original text')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('新的正文');
    expect(ports.history).toHaveBeenCalledOnce();
    expect(ports.selfWrite).toHaveBeenCalledWith(file);
    expect(ports.selfWrite).toHaveBeenCalledWith(path.join(ports.root, 'project.yaml'));
    expect(ports.report).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: 'managed-save',
        present: true,
        ref: expect.objectContaining({
          sourceId: 'chapter-1',
          revision: createHash('sha256').update('新的正文').digest('hex'),
        }),
      }),
    );
  });
  it('refuses external changes before any write, history or source-success effect', async () => {
    writeFileSync(file, 'external edit');
    expect(await write(mainEvent, file, 'my stale edit', 'original text')).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('external edit');
    expect(ports.history).not.toHaveBeenCalled();
    expect(ports.selfWrite).not.toHaveBeenCalled();
    expect(ports.report).not.toHaveBeenCalled();
  });
  it('requires genuine absence for a null precondition and does not overwrite an existing file', async () => {
    expect(await write(mainEvent, file, 'replace', null)).toBe(false);
    const missing = path.join(ports.root, 'chapters', 'new.md');
    expect(await write(mainEvent, missing, 'restored text', null)).toBe(true);
    expect(readFileSync(missing, 'utf8')).toBe('restored text');
  });
  it('does not treat managed project metadata as an ordinary text file', async () => {
    const metadata = path.join(ports.root, 'project.yaml');
    expect(await write(mainEvent, metadata, 'unstructured rewrite', 'original metadata')).toBe(
      false,
    );
    expect(readFileSync(metadata, 'utf8')).toBe('original metadata');
    expect(ports.report).not.toHaveBeenCalled();
  });
  it('checks the precondition after the preceding project writer releases its lock', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const prior = withProjectLock(ports.root, async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      writeFileSync(file, 'preceding writer');
    });
    await started;
    const pending = write(mainEvent, file, 'late stale save', 'original text');
    release();
    await prior;
    expect(await pending).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('preceding writer');
    expect(ports.report).not.toHaveBeenCalled();
  });
  it('preserves the legacy two-argument writer while the editor uses an explicit base', async () => {
    expect(await write(mainEvent, file, 'legacy write')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('legacy write');
  });
  it('reports an observation failure honestly without denying an already persisted write', async () => {
    ports.report.mockImplementation(() => {
      throw new Error('observation unavailable');
    });
    expect(await write(mainEvent, file, 'persisted edit', 'original text')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('persisted edit');
    expect(ports.warn).toHaveBeenCalledOnce();
  });
});
