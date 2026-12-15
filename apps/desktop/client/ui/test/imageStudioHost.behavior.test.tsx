/** Actual native zero-iframe image_gen host component, studioAttachment/bridge,
 * WorkbenchConnection CAS store, close-guard and retained-draft recovery. */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { render, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import type {
  ImageStudioRequest,
  StudioWireResult,
  ImageStudioView,
} from '@closure/shared-contracts/contracts/image-studio';

const h = vi.hoisted(() => ({
  project: { path: 'C:/Projects/A' } as { path: string } | null,
  t: (key: string) => key,
  locale: 'en-US',
  ordinaryDirty: false,
  hasUnsaved: vi.fn(() => false),
  flushDirty: vi.fn(async () => ({ failed: [], error: undefined })),
  beforeClose: undefined as undefined | (() => Promise<void>),
  confirmClose: vi.fn(),
  toast: vi.fn(),
  request: vi.fn(),
  projection: null as any,
  confirm: vi.fn(async () => true),
}));

vi.mock('../src/shared/store/appStore', () => ({
  useAppStore: Object.assign(
    (select: any) =>
      select({ currentProject: h.project, resolvedLocale: h.locale, novelChapters: [] }),
    {
      getState: () => ({
        resolvedLocale: h.locale,
        flushDirty: h.flushDirty,
        hasUnsavedProjectChanges: h.hasUnsaved,
      }),
    },
  ),
}));
vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({ t: h.t }),
  translate: (_locale: string, key: string) => key,
}));
vi.mock('../src/shared/store/confirmStore', () => ({
  useConfirmStore: (select: any) => select({ requestConfirm: h.confirm }),
}));
vi.mock('../src/shared/components/fluent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/components/fluent')>();
  return {
    ...actual,
    Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  };
});
vi.mock('../src/shared/store/toastStore', () => ({
  useToastStore: { getState: () => ({ showToast: h.toast }) },
}));

import { ImageStudioEditor } from '../src/features/editor/visualAssets/studio/ImageStudioEditor';
import {
  readRetainedStudioDrafts,
  forgetRetainedStudioDraft,
  retainStudioDraft,
  failStudioDraft,
} from '../src/features/editor/visualAssets/studio/studioDraftRecovery';
import { WorkbenchConnection } from '@closure/novelai-core/workbenchConnection';
import { loadStudioState, applyStudioCommand } from '../../shell/main/imageStudio/store';
import { useCloseGuard } from '../src/shared/hooks/useCloseGuard';
import {
  prepareCloseSaveParticipants,
  discardCloseSaveParticipants,
} from '../src/shared/hooks/closeSaveParticipants';

function Guard() {
  useCloseGuard();
  return null;
}

let sequence = 0;
function view(projectDir: string, documentId: string): ImageStudioView {
  return {
    binding: {
      closureProjectId: projectDir.toLowerCase().endsWith('/b') ? 'novel-b' : 'novel-a',
      hostSessionId: 'native-' + ++sequence,
      documentId,
    },
    revision: 0,
    projectRevision: 1,
    workbench: { version: 2, tabs: [], activeTabId: '' },
    media: [],
    uses: [],
  };
}
const views = new Map<string, ImageStudioView>();

beforeEach(() => {
  h.project = { path: 'C:/Projects/A' };
  views.clear();
  h.request.mockReset();
  discardCloseSaveParticipants();
  h.t = (key) => key;
  h.locale = 'en-US';
  h.confirmClose.mockClear();
  h.flushDirty.mockClear();
  h.ordinaryDirty = false;
  h.hasUnsaved.mockReset().mockImplementation(() => h.ordinaryDirty);
  h.flushDirty.mockImplementation(async () => {
    h.ordinaryDirty = false;
    return { failed: [], error: undefined };
  });
  h.request.mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
    if (input.action === 'open') {
      const next = view(input.projectDir, input.documentId);
      views.set(input.projectDir, next);
      return { ok: true, data: null, view: next };
    }
    if (input.action === 'close')
      return { ok: false, error: { code: 'unavailable', message: 'closed' } };
    return { ok: true, data: null, view: views.get(input.projectDir)! };
  });
  Object.defineProperty(window, 'closureDesktop', {
    configurable: true,
    value: {
      imageStudio: { request: h.request },
      system: {
        onBeforeClose: (callback: () => Promise<void>) => {
          h.beforeClose = callback;
          return () => {
            if (h.beforeClose === callback) h.beforeClose = undefined;
          };
        },
        confirmClose: h.confirmClose,
      },
    },
  });
});

afterEach(async () => {
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  discardCloseSaveParticipants();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('real Closure native zero-iframe Studio host', () => {
  it('acknowledges the same failed author buffer after further edits through the real connection and CAS store', async () => {
    const state = loadStudioState({
      novelId: 'novel-a',
      registryId: '00001',
      assertCurrent() {},
      readState: () => null,
    }).state;
    applyStudioCommand(state, 'workbench.new', {});
    let refuse = true;
    const normal = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
      if (input.action !== 'command') {
        const result = await normal(input);
        if (result.ok) result.view.workbench = structuredClone(state.workbench);
        return result;
      }
      if (input.name === 'workbench.commit' && refuse) {
        refuse = false;
        return {
          ok: false,
          error: { code: 'response_failed', message: 'first publication refused' },
        };
      }
      const result = applyStudioCommand(state, input.name, input.input);
      return {
        ok: true,
        data: result.data,
        view: { ...views.get('c:/projects/a')!, workbench: structuredClone(state.workbench) },
      };
    });

    const ui = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    expect(ui.container.querySelector('iframe')).toBeNull();
    const binding = views.get('c:/projects/a')!.binding;

    const errors: string[] = [];
    const connection = new WorkbenchConnection(
      async (name, input) => {
        const res = await h.request({
          projectDir: 'c:/projects/a',
          action: 'command',
          binding,
          name,
          input,
        });
        return res.ok ? { ok: true, data: res.data } : res;
      },
      () => {},
      (msg) => {
        errors.push(msg);
      },
    );
    connection.hydrate(structuredClone(state.workbench));
    const edit = (field: 'base_prompt_raw' | 'base_undesired_raw', value: string) =>
      connection.update((previous) => ({
        ...previous,
        tabs: previous.tabs.map((tab) => ({
          ...tab,
          project: {
            ...tab.project!,
            prompt_structure: { ...tab.project!.prompt_structure!, [field]: value },
          },
        })),
      }));

    await act(async () => {
      edit('base_prompt_raw', 'author A # % 中文');
      await expect(connection.flush()).rejects.toThrow('first publication refused');
    });
    expect(errors).toContain('first publication refused');
    expect(connection.handoff()?.next.tabs[0].project!.prompt_structure!.base_prompt_raw).toBe(
      'author A # % 中文',
    );

    await act(async () => {
      edit('base_undesired_raw', 'author negative B');
      await connection.flush();
    });
    expect(state.workbench.tabs[0].project!.metadata.prompt_raw).toBe('author A # % 中文');
    expect(state.workbench.tabs[0].project!.metadata.negative_prompt).toBe('author negative B');
    const commits = h.request.mock.calls.filter(
      ([input]) => input.action === 'command' && input.name === 'workbench.commit',
    );
    expect(commits).toHaveLength(2);
    expect(commits[0][0].input.bufferId).toBeTypeOf('string');
    expect(commits[1][0].input.bufferId).toBe(commits[0][0].input.bufferId);
    expect(connection.handoff()).toBeNull();
    connection.dispose();
  });

  it('surfaces save-draft failures on the native host and clears them on project switch', async () => {
    const normal = h.request.getMockImplementation()!;
    const failSave = true;
    h.request.mockImplementation(async (input: ImageStudioRequest) => {
      if (input.action === 'command' && input.name === 'workbench.commit' && failSave) {
        return {
          ok: false,
          error: { code: 'response_failed', message: 'EPERM publication refused' },
        };
      }
      return normal(input);
    });
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    fireEvent.click(rendered.getByRole('button', { name: 'imageStudio.save' }));
    await rendered.findByText('EPERM publication refused');

    h.project = { path: 'C:/Projects/B' };
    rendered.rerender(<ImageStudioEditor />);
    await waitFor(() => expect(views.has('c:/projects/b')).toBe(true));
    expect(rendered.queryByText('EPERM publication refused')).toBeNull();
  });

  it('does not let an old retry settlement clear a newer project operation after navigation and remount', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' },
      releaseA = vi.fn(),
      releaseB = vi.fn();
    const a = { closureProjectId: 'novel-a', hostSessionId: 'retained-a', documentId: 'old-a' };
    const b = { closureProjectId: 'novel-b', hostSessionId: 'retained-b', documentId: 'old-b' };
    retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding: a,
        projectPath: 'c:/projects/a',
        error: 'old failure',
        status: 'failed',
      },
      releaseA,
    );
    retainStudioDraft(
      'novel-b',
      {
        base: empty,
        next: empty,
        binding: b,
        projectPath: 'c:/projects/b',
        error: 'new failure',
        status: 'failed',
      },
      releaseB,
    );
    const normal = h.request.getMockImplementation()!;
    let finishA!: (result: StudioWireResult) => void, finishB!: (result: StudioWireResult) => void;
    h.request.mockImplementation((input: ImageStudioRequest) => {
      if (input.action !== 'draft-handoff') return normal(input);
      return new Promise((resolve) => {
        if (input.binding.hostSessionId === a.hostSessionId) finishA = resolve;
        else finishB = resolve;
      });
    });
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    fireEvent.click(rendered.getByText('imageStudio.retryDraft'));
    await waitFor(() => expect(readRetainedStudioDrafts('novel-a')[0]?.status).toBe('pending'));
    h.project = { path: 'C:/Projects/B' };
    rendered.rerender(<ImageStudioEditor />);
    await waitFor(() => expect(views.has('c:/projects/b')).toBe(true));
    fireEvent.click(rendered.getByText('imageStudio.retryDraft'));
    await waitFor(() => expect(readRetainedStudioDrafts('novel-b')[0]?.status).toBe('pending'));
    await act(async () => finishA({ ok: true, data: null, view: views.get('c:/projects/a')! }));
    expect(releaseA).toHaveBeenCalledTimes(1);
    expect(releaseB).not.toHaveBeenCalled();
    expect(
      (rendered.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((rendered.getByText('imageStudio.discardDraft') as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () =>
      finishB({ ok: false, error: { code: 'conflict', message: 'current operation failed' } }),
    );
    await waitFor(() =>
      expect(
        (rendered.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
    expect(readRetainedStudioDrafts('novel-b')[0]?.status).toBe('failed');
    expect(readRetainedStudioDrafts('novel-a')).toEqual([]);
    expect(releaseB).not.toHaveBeenCalled();
  });

  it.each(['text', 'chapter', 'project'])(
    'keeps a late ordinary %s edit after deferred Studio preparation until retry or explicit discard',
    async () => {
      const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
      let finishFlush: (() => void) | null = null;
      let automatic = false;
      h.flushDirty.mockImplementation(async () => {
        if (automatic) {
          h.ordinaryDirty = false;
          return { failed: [], error: undefined };
        }
        await new Promise<void>((resolve) => {
          finishFlush = resolve;
        });
        return { failed: [], error: undefined };
      });
      render(
        <>
          <Guard />
          <ImageStudioEditor />
        </>,
      );
      await waitFor(() => expect(views.size).toBe(1));

      async function lateEdit() {
        finishFlush = null;
        let closing!: Promise<void>;
        await act(async () => {
          closing = h.beforeClose!();
        });
        await waitFor(() => expect(finishFlush).toBeTypeOf('function'));
        expect(h.ordinaryDirty).toBe(false);
        h.ordinaryDirty = true;
        await act(async () => {
          finishFlush!();
          await closing;
        });
        expect(h.hasUnsaved).toHaveLastReturnedWith(true);
      }

      await lateEdit();
      expect(h.confirmClose).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalled();

      automatic = true;
      await act(async () => {
        await h.beforeClose!();
      });
      expect(h.ordinaryDirty).toBe(false);
      expect(h.confirmClose).toHaveBeenCalledTimes(1);

      h.confirmClose.mockClear();
      automatic = false;
      confirm.mockReturnValue(true);
      await lateEdit();
      expect(h.confirmClose).toHaveBeenCalledTimes(1);
      expect(h.ordinaryDirty).toBe(true);
    },
  );

  it('settles a successful retained retry after navigation without touching the new document or blocking close', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' },
      release = vi.fn();
    const binding = {
      closureProjectId: 'novel-a',
      hostSessionId: 'retained-owner',
      documentId: 'retained-document',
    };
    const id = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding,
        projectPath: 'c:/projects/a',
        error: 'failed',
        status: 'failed',
      },
      release,
    );
    let finish!: (result: StudioWireResult) => void;
    const normal = h.request.getMockImplementation()!;
    h.request.mockImplementation((input: ImageStudioRequest) =>
      input.action === 'draft-handoff'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : normal(input),
    );
    const rendered = render(
      <>
        <Guard />
        <ImageStudioEditor />
      </>,
    );
    await waitFor(() => expect(views.size).toBe(1));
    fireEvent.click(rendered.getByText('imageStudio.retryDraft'));
    await waitFor(() =>
      expect(readRetainedStudioDrafts('novel-a').find((d) => d.bufferId === id)?.status).toBe(
        'pending',
      ),
    );
    h.project = { path: 'C:/Projects/B' };
    rendered.rerender(
      <>
        <Guard />
        <ImageStudioEditor />
      </>,
    );
    await waitFor(() => expect(views.has('c:/projects/b')).toBe(true));
    const b = views.get('c:/projects/b')!;
    await act(async () => finish({ ok: true, data: null, view: views.get('c:/projects/a')! }));
    await waitFor(() => expect(readRetainedStudioDrafts('novel-a')).toEqual([]));
    expect(release).toHaveBeenCalledTimes(1);
    expect(
      h.request.mock.calls.some(
        ([input]) =>
          input.action === 'close' && input.binding.hostSessionId === b.binding.hostSessionId,
      ),
    ).toBe(false);
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).toHaveBeenCalledTimes(1);
  });

  it('does not resurrect a pending retry explicitly discarded after remount when its late failure arrives', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' },
      release = vi.fn();
    const binding = {
      closureProjectId: 'novel-a',
      hostSessionId: 'retained-owner',
      documentId: 'retained-document',
    };
    retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding,
        projectPath: 'c:/projects/a',
        error: 'failed',
        status: 'failed',
      },
      release,
    );
    let finish!: (result: StudioWireResult) => void;
    const normal = h.request.getMockImplementation()!;
    h.request.mockImplementation((input: ImageStudioRequest) =>
      input.action === 'draft-handoff'
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : normal(input),
    );
    const first = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    fireEvent.click(first.getByText('imageStudio.retryDraft'));
    await waitFor(() => expect(readRetainedStudioDrafts('novel-a')[0]?.status).toBe('pending'));
    first.unmount();
    const next = render(<ImageStudioEditor />);
    await waitFor(() => expect(next.getByText('imageStudio.discardDraft')).toBeTruthy());
    fireEvent.click(next.getByText('imageStudio.discardDraft'));
    await waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    await act(async () =>
      finish({ ok: false, error: { code: 'conflict', message: 'late refusal' } }),
    );
    expect(readRetainedStudioDrafts('novel-a')).toEqual([]);
    expect(next.queryByText(/late refusal/)).toBeNull();
  });

  it('does not display or recover a different project path just because its novel UUID is shared', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' };
    retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding: { closureProjectId: 'novel-a', hostSessionId: 'old', documentId: 'old' },
        projectPath: 'c:/projects/a',
        error: 'original path only',
        status: 'failed',
      },
      () => {},
    );
    h.project = { path: 'C:/Projects/CopyA' };
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.has('c:/projects/copya')).toBe(true));
    expect(views.get('c:/projects/copya')!.binding.closureProjectId).toBe('novel-a');
    expect(rendered.queryByText('imageStudio.retryDraft')).toBeNull();
    expect(rendered.queryByText(/original path only/)).toBeNull();
    h.project = { path: 'C:/Projects/A' };
    rendered.rerender(<ImageStudioEditor />);
    await waitFor(() => expect(rendered.getByText(/original path only/)).toBeTruthy());
  });

  it('keeps the live native owner across a translated host rerender without reopening', async () => {
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    const binding = views.get('c:/projects/a')!.binding;
    h.locale = 'zh-CN';
    h.t = (key) => 'translated:' + key;
    rendered.rerender(<ImageStudioEditor />);
    expect(h.request.mock.calls.filter(([input]) => input.action === 'open')).toHaveLength(1);
    expect(h.request.mock.calls.some(([input]) => input.action === 'close')).toBe(false);
    fireEvent.click(rendered.getByRole('button', { name: 'translated:imageStudio.save' }));
    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'command', name: 'workbench.commit', binding }),
      ),
    );
  });

  it('retains distinct unresolved buffers through unrelated acknowledgements, failures, remount and selected discard', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' },
      released = vi.fn();
    const binding = {
      closureProjectId: 'novel-a',
      hostSessionId: 'old-owner',
      documentId: 'old-doc',
    };
    const a = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding,
        projectPath: 'c:/projects/a',
        error: 'older failed',
        status: 'failed',
      },
      released,
    );
    const b = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding: { ...binding, documentId: 'new-doc' },
        projectPath: 'c:/projects/a',
        error: '',
        status: 'pending',
      },
      released,
    );
    forgetRetainedStudioDraft('novel-a', b); // A different acknowledgement must not erase a.
    failStudioDraft('novel-a', b, 'late failure after acknowledgement');
    const c = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding,
        projectPath: 'c:/projects/a',
        error: 'newer failed',
        status: 'failed',
      },
      released,
    );
    expect(readRetainedStudioDrafts('novel-a').map((x) => x.bufferId)).toEqual([a, c]);
    expect(readRetainedStudioDrafts('novel-b')).toEqual([]);
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(rendered.getAllByText('imageStudio.discardDraft')).toHaveLength(2));
    fireEvent.click(rendered.getAllByText('imageStudio.discardDraft')[0]);
    await waitFor(() =>
      expect(readRetainedStudioDrafts('novel-a').map((x) => x.bufferId)).toEqual([c]),
    );
    rendered.unmount();
    const remount = render(<ImageStudioEditor />);
    await waitFor(() => expect(remount.getByText(/newer failed/)).toBeTruthy());
    expect(released).toHaveBeenCalledTimes(2);
  });

  it('retries only the explicitly selected retained buffer with its original native owner and retains a CAS conflict', async () => {
    const empty = { version: 2 as const, tabs: [], activeTabId: '' };
    const original = {
      closureProjectId: 'novel-a',
      hostSessionId: 'original-native-owner',
      documentId: 'original-document',
    };
    const id = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding: original,
        projectPath: 'c:/projects/a',
        error: 'save failed',
        status: 'failed',
      },
      () => {},
    );
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    h.request.mockImplementation(
      async (input: ImageStudioRequest): Promise<StudioWireResult> =>
        input.action === 'draft-handoff'
          ? { ok: false, error: { code: 'conflict', message: 'newer native work retained' } }
          : { ok: true, data: null, view: views.get('c:/projects/a')! },
    );
    fireEvent.click(rendered.getByText('imageStudio.retryDraft'));
    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'draft-handoff',
          binding: original,
          projectDir: 'c:/projects/a',
          base: empty,
          next: empty,
        }),
      ),
    );
    expect(readRetainedStudioDrafts('novel-a')[0].bufferId).toBe(id);
    expect(readRetainedStudioDrafts('novel-a')[0].error).toBe('newer native work retained');
    expect(readRetainedStudioDrafts('novel-b')).toEqual([]);
  });

  it('keeps ordinary clean editors open on a failing Studio prepare, then closes after an actual retry', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const normal = h.request.getMockImplementation()!;
    let refuseCommit = true;
    h.request.mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
      if (input.action === 'command' && input.name === 'workbench.commit' && refuseCommit) {
        return { ok: false, error: { code: 'response_failed', message: 'save refused' } };
      }
      return normal(input);
    });
    render(
      <>
        <Guard />
        <ImageStudioEditor />
      </>,
    );
    await waitFor(() => expect(views.size).toBe(1));
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).not.toHaveBeenCalled();
    expect(h.flushDirty).toHaveBeenCalledTimes(1);

    refuseCommit = false;
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).toHaveBeenCalledTimes(1);
    expect(h.flushDirty).toHaveBeenCalledTimes(2);
  });

  it('protects pending and failed retained drafts across close attempts until explicit close discard', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const guard = render(<Guard />);
    const empty = { version: 2 as const, tabs: [], activeTabId: '' };
    const binding = {
      closureProjectId: 'novel-a',
      hostSessionId: 'retained-owner',
      documentId: 'retained-doc',
    };
    const release = vi.fn();
    const id = retainStudioDraft(
      'novel-a',
      {
        base: empty,
        next: empty,
        binding,
        projectPath: 'c:/projects/a',
        error: '',
        status: 'pending',
      },
      release,
    );

    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).not.toHaveBeenCalled();

    failStudioDraft('novel-a', id, 'handoff refused');
    expect(readRetainedStudioDrafts('novel-a')[0]?.status).toBe('failed');
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).not.toHaveBeenCalled();

    vi.mocked(window.confirm).mockReturnValue(true);
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).toHaveBeenCalledTimes(1);
    expect(readRetainedStudioDrafts('novel-a')).toEqual([]);
    expect(release).toHaveBeenCalledTimes(1);
    guard.unmount();
    expect(h.beforeClose).toBeUndefined();
  });

  it('releases only owned close listeners and permits an ordinary clean close after Studio cleanup', async () => {
    const guard = render(<Guard />),
      editor = render(<ImageStudioEditor />);
    await waitFor(() => expect(views.size).toBe(1));
    editor.unmount();
    await waitFor(async () => expect(await prepareCloseSaveParticipants()).toEqual([]));
    await act(async () => {
      await h.beforeClose!();
    });
    expect(h.confirmClose).toHaveBeenCalledTimes(1);
    guard.unmount();
    expect(h.beforeClose).toBeUndefined();
  });

  it('opens a native-bound zero-iframe workbench without automatic generation commands', async () => {
    const rendered = render(<ImageStudioEditor />);
    await waitFor(() =>
      expect(h.request).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'open', projectDir: 'c:/projects/a' }),
      ),
    );
    expect(rendered.container.querySelector('iframe')).toBeNull();
    expect(
      h.request.mock.calls.some(
        ([input]) => input.action === 'command' && input.name.startsWith('generate.'),
      ),
    ).toBe(false);
  });

  it('keeps a late project-A open out of the mounted project-B document and closes project-A', async () => {
    let finish!: (value: StudioWireResult) => void;
    h.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const rendered = render(<ImageStudioEditor />);
    h.project = { path: 'C:/Projects/B' };
    rendered.rerender(<ImageStudioEditor />);
    await waitFor(() => expect(views.has('c:/projects/b')).toBe(true));
    await act(async () =>
      finish({ ok: true, data: null, view: view('c:/projects/a', 'old-document') }),
    );
    expect(h.request).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'close',
        binding: expect.objectContaining({ closureProjectId: 'novel-a' }),
      }),
    );
    expect(
      h.request.mock.calls.some(
        ([input]) => input.action === 'close' && input.binding.closureProjectId === 'novel-b',
      ),
    ).toBe(false);
  });

  it('surfaces an error alert and disables import/save when native Studio open fails', async () => {
    const normal = h.request.getMockImplementation()!;
    h.request.mockImplementation(async (input: ImageStudioRequest): Promise<StudioWireResult> => {
      if (input.action === 'open') {
        return { ok: false, error: { code: 'unavailable', message: 'Studio bundle unavailable' } };
      }
      return normal(input);
    });
    const rendered = render(<ImageStudioEditor />);
    await rendered.findByText('Studio bundle unavailable');
    expect(rendered.container.querySelector('iframe')).toBeNull();
    expect(
      (rendered.getByRole('button', { name: 'imageStudio.import' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      (rendered.getByRole('button', { name: 'imageStudio.save' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
