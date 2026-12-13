import type { CommandSession } from '@closure/novelai-core/commands';
import type { ImageStudioBinding } from '@closure/shared-contracts/contracts/image-studio';
import { registerCloseSaveParticipant } from '../../../../shared/hooks/closeSaveParticipants';
import { normalizeProjectPathForCompare } from '../../../../shared/store/projectRunBusy';

// These are unacknowledged upstream CAS buffers, not a second editable recipe.
export interface RetainedStudioDraft {
  bufferId: string;
  projectPath: string;
  binding: ImageStudioBinding;
  base: CommandSession;
  next: CommandSession;
  error: string;
  status: 'pending' | 'failed';
}
interface Entry {
  draft: RetainedStudioDraft;
  release(): void | Promise<void>;
  unregister(): void;
}
const retained = new Map<string, Map<string, Entry>>();
const listeners = new Map<string, Set<() => void>>();
function changed(projectPath: string) {
  for (const fn of listeners.get(normalizeProjectPathForCompare(projectPath)) ?? []) fn();
}
export function retainStudioDraft(
  novelId: string,
  draft: Omit<RetainedStudioDraft, 'bufferId'>,
  release: () => void | Promise<void>,
): string {
  if (draft.binding.closureProjectId !== novelId)
    throw new Error('draft project identity mismatch');
  const bufferId = crypto.randomUUID(),
    drafts = retained.get(novelId) ?? new Map<string, Entry>();
  const entry: Entry = {
    draft: structuredClone({ ...draft, bufferId }),
    release,
    unregister: () => {},
  };
  entry.unregister = registerCloseSaveParticipant('studio-buffer/' + bufferId, {
    labelKey: 'imageStudio.title',
    async prepare() {
      throw new Error(entry.draft.error || 'Studio handoff pending');
    },
    discard() {
      forgetRetainedStudioDraft(novelId, bufferId);
    },
  });
  drafts.set(bufferId, entry);
  retained.set(novelId, drafts);
  changed(draft.projectPath);
  return bufferId;
}
export function failStudioDraft(novelId: string, bufferId: string, error: string): void {
  const entry = retained.get(novelId)?.get(bufferId);
  if (entry) {
    entry.draft.error = error;
    entry.draft.status = 'failed';
    changed(entry.draft.projectPath);
  }
}
export function readRetainedStudioDrafts(novelId: string): RetainedStudioDraft[] {
  return [...(retained.get(novelId)?.values() ?? [])].map((value) => structuredClone(value.draft));
}
export function readRetainedStudioDraftsForProject(
  projectPath: string,
  novelId?: string,
): RetainedStudioDraft[] {
  const key = normalizeProjectPathForCompare(projectPath);
  return [...retained.values()]
    .flatMap((drafts) => [...drafts.values()])
    .filter(
      (entry) =>
        normalizeProjectPathForCompare(entry.draft.projectPath) === key &&
        (!novelId || entry.draft.binding.closureProjectId === novelId),
    )
    .map((entry) => structuredClone(entry.draft));
}
/** Claim the existing buffer/capability once; never reconstruct authority from a new owner. */
export function beginStudioDraftRetry(
  projectPath: string,
  novelId: string,
  bufferId: string,
): RetainedStudioDraft | null {
  const entry = retained.get(novelId)?.get(bufferId);
  if (
    !entry ||
    entry.draft.status === 'pending' ||
    normalizeProjectPathForCompare(entry.draft.projectPath) !==
      normalizeProjectPathForCompare(projectPath)
  )
    return null;
  entry.draft.status = 'pending';
  entry.draft.error = '';
  changed(entry.draft.projectPath);
  return structuredClone(entry.draft);
}
/** Only a matching acknowledgement or explicitly selected discard removes a buffer. */
export async function forgetRetainedStudioDraft(
  novelId: string,
  bufferId: string,
): Promise<boolean> {
  const drafts = retained.get(novelId),
    entry = drafts?.get(bufferId);
  if (!entry) return false;
  drafts!.delete(bufferId);
  if (!drafts!.size) retained.delete(novelId);
  entry.unregister();
  try {
    await entry.release();
  } finally {
    changed(entry.draft.projectPath);
  }
  return true;
}
export function subscribeStudioDrafts(projectPath: string, listener: () => void): () => void {
  const key = normalizeProjectPathForCompare(projectPath);
  const set = listeners.get(key) ?? new Set();
  set.add(listener);
  listeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}
