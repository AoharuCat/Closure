import {
  mineruResourceActionRequestSchema,
  mineruResourceProgressEventSchema,
  mineruResourceStatusSchema,
  type MineruResourceActionRequest,
  type MineruResourceProgressEvent,
  type MineruResourceStatus,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export function hasMineruResourcesBridge(): boolean {
  const research = getDesktopNamespace('research');
  return typeof research?.getMineruResourcesStatus === 'function';
}

export async function getMineruResourcesStatus(): Promise<MineruResourceStatus | null> {
  const fn = getDesktopNamespace('research')?.getMineruResourcesStatus;
  if (typeof fn !== 'function') return null;
  try {
    const parsed = mineruResourceStatusSchema.safeParse(await fn());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function runMineruResourcesAction(
  input: MineruResourceActionRequest,
): Promise<MineruResourceStatus | null> {
  const fn = getDesktopNamespace('research')?.runMineruResourcesAction;
  if (typeof fn !== 'function') return null;
  const checked = mineruResourceActionRequestSchema.safeParse(input);
  if (!checked.success) return null;
  try {
    const parsed = mineruResourceStatusSchema.safeParse(await fn(checked.data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function onMineruResourcesProgress(
  listener: (event: MineruResourceProgressEvent) => void,
): () => void {
  const fn = getDesktopNamespace('research')?.onMineruResourcesProgress;
  if (typeof fn !== 'function') return () => {};
  try {
    const unsubscribe = fn((raw) => {
      const parsed = mineruResourceProgressEventSchema.safeParse(raw);
      if (parsed.success) listener(parsed.data);
    });
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  } catch {
    return () => {};
  }
}
