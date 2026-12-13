import { resolve } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

interface WriteQualification {
  readonly projectPath: string;
  readonly qualify: () => Promise<void>;
}
const currentWrite = new AsyncLocalStorage<WriteQualification>();
export const withWorkbenchWriteGuard = <T>(
  projectPath: string,
  qualify: () => Promise<void>,
  action: () => Promise<T>,
): Promise<T> => currentWrite.run({ projectPath: resolve(projectPath), qualify }, action);
/** Called after the existing project writer acquires its lock, before its first read/effect. */
export async function assertWorkbenchWriteGuard(projectPath: string): Promise<void> {
  const current = currentWrite.getStore();
  if (!current) return;
  if (current.projectPath !== resolve(projectPath))
    throw new Error('workbench-write-project-mismatch');
  await current.qualify();
}
