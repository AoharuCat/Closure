/** Actual UI -> native zero-iframe IPC/store in fresh owned files.
 * Electron, registry/DB and project-watch leaves are substituted, never App processes. */
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { render, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import type {
  ImageStudioRequest,
  ImageStudioView,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import type { InvokeCommand } from '@closure/novelai-core/commands';

const h = vi.hoisted(() => ({
  project: null as { path: string } | null,
  root: '',
  copyRoot: '',
  handler: undefined as any,
  event: undefined as any,
  association: undefined as any,
  document: undefined as any,
  senderSequence: 100000,
  destroyed: [] as (() => void)[],
  failWrites: false,
  lastView: undefined as ImageStudioView | undefined,
  request: vi.fn(),
  beforeClose: undefined as undefined | (() => Promise<void>),
  confirmClose: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(async () => true),
  editingWait: undefined as Promise<void> | undefined,
  commitWait: undefined as Promise<void> | undefined,
  editingStarted: vi.fn(),
  commitStarted: vi.fn(),
  t: (key: string) => key,
}));
vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: Object.assign(
    (select: any) =>
      select({ currentProject: h.project, resolvedLocale: 'en-US', novelChapters: [] }),
    {
      getState: () => ({
        resolvedLocale: 'en-US',
        flushDirty: async () => ({ failed: [] }),
        hasUnsavedProjectChanges: () => false,
      }),
    },
  ),
}));
vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({ t: h.t }),
  translate: (_: string, key: string) => key,
}));
vi.mock('../src/shared/store/confirmStore', () => ({
  useConfirmStore: (select: any) => select({ requestConfirm: h.confirm }),
}));
vi.mock('../src/shared/store/toastStore', () => ({
  useToastStore: { getState: () => ({ showToast: h.toast }) },
}));
vi.mock('../src/shared/components/fluent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/components/fluent')>();
  return {
    ...actual,
    Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  };
});
vi.mock('electron', () => ({
  ipcMain: {
    handle: (_: string, callback: any) => {
      h.handler = callback;
    },
  },
  nativeImage: {},
  net: {},
}));
vi.mock('../../shell/node_modules/electron', () => ({
  ipcMain: {
    handle: (_: string, callback: any) => {
      h.handler = callback;
    },
  },
  nativeImage: {},
  net: {},
}));
vi.mock('../../shell/node_modules/electron/index.js', () => ({
  ipcMain: {
    handle: (_: string, callback: any) => {
      h.handler = callback;
    },
  },
  nativeImage: {},
  net: {},
}));
vi.mock('../../shell/main/ipc/projectIpc', () => ({
  getSenderWatchedProjectDir: () => h.project?.path,
  getSenderWatchedProjectAssociation: () => h.association,
}));
vi.mock('../../shell/main/ipc/pathGuard', () => ({
  assertSafePath(root: string) {
    if (root !== h.root && root !== h.copyRoot) throw new Error('unapproved fixture root');
  },
  assertWithinProject(root: string, file: string) {
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('fixture escape');
  },
}));
vi.mock('../../shell/main/ipc/projectIdentity', () => ({
  loadVerifiedProjectDocument: async () => ({ document: h.document }),
}));
vi.mock('../../shell/main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: (root: string) =>
    root === h.root || root === h.copyRoot
      ? { projectId: root === h.root ? '00001' : '00002' }
      : undefined,
}));
vi.mock('../../shell/main/db/assetRepository', () => ({
  listAssets: () => [],
  upsertAsset: () => {
    throw new Error('unexpected image index');
  },
}));
vi.mock('../../shell/main/fs/projectWriteLock', () => ({
  withProjectLock: async (_: string, callback: () => Promise<unknown>) => callback(),
  assertProjectRestoreAdmissionOpen: () => {},
  registerShadowWorkspaceLockResolver: () => {},
}));
vi.mock('../../shell/main/ipc/toolNotify', () => ({
  notifyUI: () => {},
  registerShadowWorkspaceNotifyChecker: () => {},
}));
vi.mock('../../shell/main/fs/sourceObserver', () => ({ reportProjectDocumentSaved: () => {} }));
vi.mock('../../shell/main/sync', () => ({
  saveProject: () => {
    throw new Error('unexpected canonical cover write');
  },
}));
vi.mock('@closure/shared-contracts/fs/atomicWrite', async () => {
  const actual = await vi.importActual<typeof import('@closure/shared-contracts/fs/atomicWrite')>(
    '@closure/shared-contracts/fs/atomicWrite',
  );
  return {
    ...actual,
    atomicWriteFileSync(file: string, content: string, encoding: any) {
      if (h.failWrites) throw new Error('fixture draft persistence refused');
      return actual.atomicWriteFileSync(file, content, encoding);
    },
  };
});
import { registerImageStudioIpc } from '../../shell/main/ipc/imageStudioIpc';
import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import {
  readRetainedStudioDraftsForProject,
  retainStudioDraft,
} from '../src/features/editor/visualAssets/studio/studioDraftRecovery';
import {
  discardCloseSaveParticipants,
  prepareCloseSaveParticipants,
  registerCloseSaveParticipant,
} from '../src/shared/hooks/closeSaveParticipants';
import { useCloseGuard } from '../src/shared/hooks/useCloseGuard';
import { WorkbenchConnection } from '@closure/novelai-core/workbenchConnection';
function Guard() {
  useCloseGuard();
  return null;
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const workbenchFile = () => path.join(h.root, 'assets/studio/workbench.json');

let tempParentDir: string | null = null;

beforeEach(async () => {
  const baseRoot = process.env.IMAGE_HOST_TEST_ROOT || os.tmpdir();
  const parent = mkdtempSync(path.join(baseRoot, 'recovery-'));
  tempParentDir = process.env.IMAGE_HOST_TEST_ROOT ? null : parent;
  h.root = path.join(parent, 'original').replace(/\\/g, '/');
  h.copyRoot = path.join(parent, 'copy').replace(/\\/g, '/');
  mkdirSync(h.root);
  mkdirSync(h.copyRoot);
  h.project = { path: h.root };
  h.document = { meta: { id: randomUUID(), version: 1, name: 'Owned fixture' } };
  h.destroyed = [];
  h.failWrites = false;
  h.editingWait = undefined;
  h.commitWait = undefined;
  h.editingStarted.mockClear();
  h.commitStarted.mockClear();
  h.confirmClose.mockClear();
  h.lastView = undefined;
  const sender = {
    id: ++h.senderSequence,
    mainFrame: {},
    isDestroyed: () => false,
    once: (_: string, callback: () => void) => {
      h.destroyed.push(callback);
    },
  };
  h.event = { sender, senderFrame: sender.mainFrame };
  h.association = { sender };
  registerImageStudioIpc();
  h.request
    .mockReset()
    .mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
      if (input.action === 'command' && input.name === 'workbench.editing') {
        h.editingStarted();
        await h.editingWait;
      }
      if (input.action === 'command' && input.name === 'workbench.commit') {
        const payload = input.input as { base?: unknown; next?: unknown } | undefined;
        const isDirtyCommit =
          !payload || JSON.stringify(payload.base) !== JSON.stringify(payload.next);
        if (isDirtyCommit) {
          h.commitStarted();
          await h.commitWait;
        }
      }
      const result = await h.handler(h.event, input);
      if (input.action === 'open' && result.ok) h.lastView = result.view;
      return result;
    });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      imageStudio: { request: h.request },
      system: {
        onBeforeClose(callback: () => Promise<void>) {
          h.beforeClose = callback;
          return () => {
            if (h.beforeClose === callback) h.beforeClose = undefined;
          };
        },
        confirmClose: h.confirmClose,
      },
    },
  });
  const seed = await h.request({ action: 'open', projectDir: h.root, documentId: randomUUID() });
  if (!seed.ok) throw new Error(seed.error.message);
  const created = await h.request({
    action: 'command',
    projectDir: h.root,
    binding: seed.view.binding,
    name: 'workbench.new',
    input: { name: 'Original work' },
  });
  if (!created.ok) throw new Error(created.error.message);
  await h.request({ action: 'close', projectDir: h.root, binding: seed.view.binding });
  h.lastView = undefined;
});
afterEach(async () => {
  cleanup();
  discardCloseSaveParticipants();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (const destroyed of h.destroyed) destroyed();
  if (tempParentDir) {
    try {
      rmSync(tempParentDir, { recursive: true, force: true });
    } catch {
      /* ignore EBUSY on Windows */
    }
    tempParentDir = null;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function retainFailedDraft(projectDir: string, promptRaw: string) {
  const opened = await h.request({ action: 'open', projectDir, documentId: randomUUID() });
  if (!opened.ok) throw new Error(opened.error.message);
  const binding = opened.view.binding;
  const base = structuredClone(opened.view.workbench) as any;
  const next = structuredClone(base);
  next.tabs[0].project.prompt_structure.base_prompt_raw = promptRaw;
  retainStudioDraft(
    binding.closureProjectId,
    {
      base,
      next,
      binding,
      projectPath: projectDir,
      error: 'fixture draft persistence refused',
      status: 'failed',
    },
    () => {
      void h.request({ action: 'close', projectDir, binding });
    },
  );
  return binding;
}

function nativeInvoke(projectDir: string, binding: ImageStudioView['binding']): InvokeCommand {
  return async (name, input) => {
    const result = await h.request({ action: 'command', projectDir, binding, name, input });
    return result.ok ? { ok: true, data: result.data as any } : result;
  };
}

describe('actual native capacity and deferred Studio persistence', () => {
  it.each(['success', 'failure'])(
    'releases recovery busy after owner hydration and late %s without changing the new native document',
    async (outcome) => {
      h.failWrites = true;
      await retainFailedDraft(h.root, 'original retained recipe');
      const retained = readRetainedStudioDraftsForProject(h.root)[0];
      expect(retained?.status).toBe('failed');
      const opening = deferred(),
        settlement = deferred();
      const normal = h.request.getMockImplementation()!;
      let opened: StudioWireResult | undefined, retryResult: StudioWireResult | undefined;
      const openingAnswerRef: { current?: StudioWireResult } = {};
      h.request.mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
        if (input.action === 'open') {
          opened = await normal(input);
          await opening.promise;
          return openingAnswerRef.current!;
        }
        if (
          input.action === 'draft-handoff' &&
          input.binding.hostSessionId === retained.binding.hostSessionId
        ) {
          retryResult = await normal(input);
          await settlement.promise;
          return retryResult!;
        }
        return normal(input);
      });
      h.lastView = undefined;
      const editor = render(<ImageStudioEditor />);
      await waitFor(() => expect(opened?.ok).toBe(true));
      expect(editor.container.querySelector('iframe')).toBeNull();
      expect(
        (editor.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      h.failWrites = outcome === 'failure';
      fireEvent.click(editor.getByText('imageStudio.retryDraft'));
      await waitFor(() => expect(retryResult).toBeDefined());
      expect(readRetainedStudioDraftsForProject(h.root)[0]?.status).toBe('pending');
      h.failWrites = false;
      if (!opened?.ok) throw new Error('expected actual native open');
      const author = await normal({
        action: 'command',
        projectDir: h.root,
        binding: opened.view.binding,
        name: 'workbench.new',
        input: { name: 'New document author edits' },
      });
      if (!author.ok) throw new Error(author.error.message);
      openingAnswerRef.current = author;
      const currentBinding = author.view.binding;
      const authorBytes = readFileSync(workbenchFile(), 'utf8');
      await act(async () => opening.resolve());
      expect(
        (editor.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement).disabled,
      ).toBe(true);
      await act(async () => settlement.resolve());
      await waitFor(() =>
        expect(
          (editor.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement)
            .disabled,
        ).toBe(false),
      );
      const remaining = readRetainedStudioDraftsForProject(h.root);
      if (outcome === 'success') expect(remaining).toEqual([]);
      else {
        expect(remaining).toHaveLength(1);
        expect(remaining[0].bufferId).toBe(retained.bufferId);
        expect(remaining[0].status).toBe('failed');
        expect((editor.getByText('imageStudio.retryDraft') as HTMLButtonElement).disabled).toBe(
          false,
        );
        expect((editor.getByText('imageStudio.discardDraft') as HTMLButtonElement).disabled).toBe(
          false,
        );
      }
      expect(readFileSync(workbenchFile(), 'utf8')).toBe(authorBytes);
      expect(
        h.request.mock.calls.filter(
          ([input]) =>
            input.action === 'close' &&
            input.binding.hostSessionId === currentBinding.hostSessionId,
        ),
      ).toHaveLength(0);
      expect(
        h.request.mock.calls.filter(
          ([input]) =>
            input.action === 'close' &&
            input.binding.hostSessionId === retained.binding.hostSessionId,
        ),
      ).toHaveLength(outcome === 'success' ? 1 : 0);
      expect(
        (
          await nativeInvoke(h.root, currentBinding)('workbench.new', {
            name: 'Still usable after hydration',
          })
        ).ok,
      ).toBe(true);
    },
  );

  it('recovers at the actual sixteen-owner refusal, releases only selected original capabilities and preserves newer CAS work', async () => {
    h.failWrites = true;
    for (let i = 0; i < 16; i++) {
      await retainFailedDraft(h.root, 'retained-' + i);
      const drafts = readRetainedStudioDraftsForProject(h.root);
      expect(drafts).toHaveLength(i + 1);
      expect(drafts.every((draft) => draft.status === 'failed')).toBe(true);
    }
    h.lastView = undefined;
    const ids = readRetainedStudioDraftsForProject(h.root).map((draft) => draft.bufferId);
    let editor = render(<ImageStudioEditor />);
    await editor.findByText('too many unclosed studio documents');
    expect(editor.getAllByText('imageStudio.discardDraft')).toHaveLength(16);
    expect(h.lastView).toBeUndefined();
    // Same UUID at another registered path does not expose the original recovery.
    h.project = { path: h.copyRoot };
    editor.rerender(<ImageStudioEditor />);
    await editor.findByText('too many unclosed studio documents');
    expect(editor.queryByText('imageStudio.discardDraft')).toBeNull();
    editor.unmount();
    h.project = { path: h.root };
    editor = render(<ImageStudioEditor />);
    await editor.findByText('too many unclosed studio documents');
    fireEvent.click(editor.getAllByText('imageStudio.discardDraft')[0]);
    await waitFor(() =>
      expect(readRetainedStudioDraftsForProject(h.root).map((draft) => draft.bufferId)).toEqual(
        ids.slice(1),
      ),
    );
    editor.unmount();
    editor = render(<ImageStudioEditor />);
    await waitFor(() => expect(h.lastView?.binding.documentId).toBeTruthy());
    const stillFull = await h.request({
      action: 'open',
      projectDir: h.root,
      documentId: randomUUID(),
    });
    expect(stillFull.ok).toBe(false);
    expect(stillFull.error.message).toContain('too many');
    h.failWrites = false;
    fireEvent.click(editor.getAllByText('imageStudio.retryDraft')[0]);
    await waitFor(() => expect(readRetainedStudioDraftsForProject(h.root)).toHaveLength(14));
    expect(readRetainedStudioDraftsForProject(h.root).map((draft) => draft.bufferId)).toEqual(
      ids.slice(2),
    );
    expect(
      JSON.parse(readFileSync(workbenchFile(), 'utf8')).workbench.tabs[0].project.metadata
        .prompt_raw,
    ).toBe('retained-1');
    await waitFor(() => expect(editor.queryAllByText('imageStudio.retryDraft').length).toBe(14));
    await waitFor(() =>
      expect((editor.getAllByText('imageStudio.retryDraft')[0] as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(editor.getAllByText('imageStudio.retryDraft')[0]);
    await waitFor(() =>
      expect(readRetainedStudioDraftsForProject(h.root)[0]?.error).toContain('edit base changed'),
    );
    expect(readRetainedStudioDraftsForProject(h.root).map((draft) => draft.bufferId)).toEqual(
      ids.slice(2),
    );
    expect(
      JSON.parse(readFileSync(workbenchFile(), 'utf8')).workbench.tabs[0].project.metadata
        .prompt_raw,
    ).toBe('retained-1');
  });

  it('holds normal close until a recipe edit arriving during editing acknowledgement is actually persisted', async () => {
    const editing = deferred(),
      commit = deferred();
    h.editingWait = editing.promise;
    h.commitWait = commit.promise;
    render(<Guard />);
    const opened = await h.request({
      action: 'open',
      projectDir: h.root,
      documentId: randomUUID(),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const invoke = nativeInvoke(h.root, opened.view.binding);
    const connection = new WorkbenchConnection(
      invoke,
      () => {},
      (message) => {
        throw new Error(message);
      },
    );
    const release = registerCloseSaveParticipant('studio-workbench-test-1', {
      labelKey: 'imageStudio.title',
      prepare: () => connection.prepare(),
      discard: () => connection.dispose(),
    });
    try {
      connection.hydrate(structuredClone(opened.view.workbench) as any);
      let closing!: Promise<void>;
      await act(async () => {
        closing = h.beforeClose!();
      });
      await waitFor(() => expect(h.editingStarted).toHaveBeenCalled());
      const next = structuredClone(connection.current);
      next.tabs[0].project!.prompt_structure.base_prompt_raw = 'late recipe retained';
      connection.update(next);
      await waitFor(() => expect(h.commitStarted).toHaveBeenCalled());
      editing.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.confirmClose).not.toHaveBeenCalled();
      await act(async () => {
        commit.resolve();
        await closing;
      });
      expect(h.confirmClose).toHaveBeenCalledTimes(1);
      expect(connection.handoff()).toBeNull();
      expect(
        JSON.parse(readFileSync(workbenchFile(), 'utf8')).workbench.tabs[0].project.metadata
          .prompt_raw,
      ).toBe('late recipe retained');
    } finally {
      release();
      connection.dispose();
      await h.request({ action: 'close', projectDir: h.root, binding: opened.view.binding });
    }
  });

  it('keeps a refused late recipe edit available for an actual prepare retry instead of closing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const editing = deferred();
    h.editingWait = editing.promise;
    render(<Guard />);
    const opened = await h.request({
      action: 'open',
      projectDir: h.root,
      documentId: randomUUID(),
    });
    if (!opened.ok) throw new Error(opened.error.message);
    const errors: string[] = [];
    const invoke = nativeInvoke(h.root, opened.view.binding);
    const connection = new WorkbenchConnection(
      invoke,
      () => {},
      (message) => {
        errors.push(message);
      },
    );
    const release = registerCloseSaveParticipant('studio-workbench-test-2', {
      labelKey: 'imageStudio.title',
      prepare: () => connection.prepare(),
      discard: () => connection.dispose(),
    });
    try {
      connection.hydrate(structuredClone(opened.view.workbench) as any);
      let closing!: Promise<void>;
      await act(async () => {
        closing = h.beforeClose!();
      });
      await waitFor(() => expect(h.editingStarted).toHaveBeenCalled());
      h.failWrites = true;
      const next = structuredClone(connection.current);
      next.tabs[0].project!.prompt_structure.base_prompt_raw = 'late failed recipe';
      connection.update(next);
      await waitFor(() => expect(errors.length).toBeGreaterThan(0));
      await act(async () => {
        editing.resolve();
        await closing;
      });
      expect(h.confirmClose).not.toHaveBeenCalled();
      expect(connection.handoff()?.next.tabs[0].project!.prompt_structure.base_prompt_raw).toBe(
        'late failed recipe',
      );
      expect(
        JSON.parse(readFileSync(workbenchFile(), 'utf8')).workbench.tabs[0].project.metadata
          .prompt_raw,
      ).not.toBe('late failed recipe');
      h.failWrites = false;
      h.editingWait = undefined;
      await act(async () => {
        await h.beforeClose!();
      });
      expect(h.confirmClose).toHaveBeenCalledTimes(1);
      expect(connection.handoff()).toBeNull();
      expect(
        JSON.parse(readFileSync(workbenchFile(), 'utf8')).workbench.tabs[0].project.metadata
          .prompt_raw,
      ).toBe('late failed recipe');
    } finally {
      release();
      connection.dispose();
      await h.request({ action: 'close', projectDir: h.root, binding: opened.view.binding });
    }
    expect(await prepareCloseSaveParticipants()).toEqual([]);
  });
});
