import {
  promiseAuthorCommitInputSchema,
  promiseWorkspaceReadInputSchema,
  promiseWorkspaceOpenSourceInputSchema,
  type PromiseWorkspaceDesktopApi,
  type PromiseWorkspaceOpenSourceInput,
  type PromiseWorkspaceOpenSourceResult,
  type PromiseWorkspaceFailure,
} from '@closure/shared-contracts/contracts/promise-author-workspace';
import { useAppStore } from '../store/appStore';
import { sameProjectPath } from '../store/projectRunBusy';
import { flushPendingEditorContent } from '../store/editorContentFlush';
import { getDesktopNamespace } from './callDesktop';

function bridge(): PromiseWorkspaceDesktopApi {
  const setting = getDesktopNamespace('setting');
  if (!setting || typeof setting.readPromiseWorkspace !== 'function') {
    throw new Error('promise-workspace-bridge-unavailable');
  }
  const readFn = setting.readPromiseWorkspace;
  const commitFn = setting.commitPromiseWorkspace;
  const openSourceFn = setting.openPromiseSource;
  if (typeof readFn !== 'function' || typeof commitFn !== 'function') {
    throw new Error('promise-workspace-bridge-unavailable');
  }
  return {
    read: (input) => readFn(input),
    commit: (input) => commitFn(input),
    openSource: typeof openSourceFn === 'function' ? (input) => openSourceFn(input) : undefined,
  };
}

/** Main reopens registered source/accepted publications. Renderer arguments never grant authority. */
export const promiseWorkspaceApi: PromiseWorkspaceDesktopApi & {
  openSource(input: PromiseWorkspaceOpenSourceInput): Promise<PromiseWorkspaceOpenSourceResult>;
} = {
  read: async (input) => bridge().read(promiseWorkspaceReadInputSchema.parse(input)),
  commit: async (input) => bridge().commit(promiseAuthorCommitInputSchema.parse(input)),
  openSource: async (input) => {
    const openSourceFn = getDesktopNamespace('setting')?.openPromiseSource;
    if (typeof openSourceFn !== 'function') {
      throw new Error('promise-workspace-source-bridge-unavailable');
    }
    return openSourceFn(promiseWorkspaceOpenSourceInputSchema.parse(input));
  },
};

/** Main resolves accepted source bytes; this only consumes the existing current-project file-tab action. */
export async function locatePromiseOccurrence(
  input: PromiseWorkspaceOpenSourceInput,
): Promise<{ ok: true; status: 'opened' } | PromiseWorkspaceFailure> {
  const refused = (code: string, message: string): PromiseWorkspaceFailure => ({
    ok: false,
    code,
    message,
    effect: 'none',
  });
  const owner = useAppStore.getState().currentProject;
  if (!owner || !sameProjectPath(owner.path, input.projectDir))
    return refused('project-changed', 'Promise navigation project is no longer current');
  let retired = false;
  const unsubscribe = useAppStore.subscribe((state) => {
    if (state.currentProject !== owner) retired = true;
  });
  try {
    const result = await promiseWorkspaceApi.openSource(input);
    if (!result.ok) return result;
    flushPendingEditorContent();
    const state = useAppStore.getState();
    if (
      retired ||
      state.currentProject !== owner ||
      !sameProjectPath(result.target.projectDir, owner.path)
    )
      return refused('project-changed', 'Promise navigation project changed before opening');
    const existing = state.openFiles.find((file) => sameProjectPath(file.path, result.target.path));
    if (
      existing &&
      (existing.content !== existing.savedContent || existing.content !== result.target.content)
    )
      return refused(
        'editor-source-conflict',
        'The open editor contains unsaved or different source text',
      );
    state.openFile(result.target.path, result.target.name, result.target.content, {
      reveal: result.target.reveal,
    });
    return { ok: true, status: 'opened' };
  } catch (error) {
    return refused('source-open-refused', error instanceof Error ? error.message : String(error));
  } finally {
    unsubscribe();
  }
}
