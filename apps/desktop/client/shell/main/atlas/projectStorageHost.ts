import {
  AtlasProjectStorage,
  type AtlasNativeReplace,
  type AtlasProjectAuthorization,
} from './projectStorage';
import { PortAtlasRepository } from './repository';
import { assertSafePath, assertWithinProject } from '../core/pathGuard';
import { isProjectLockHeld, withProjectLock } from '../fs/projectWriteLock';
import { registerSelfWrite } from '../fs/projectWatcher';
import { notifyUI } from '../core/toolNotify';

export function createAtlasProjectStorageHost(input: {
  projectId: string;
  workId: string;
  authorization: AtlasProjectAuthorization;
  nativeWriter: AtlasNativeReplace;
}) {
  const storage = new AtlasProjectStorage(input.authorization.projectPath, {
    projectId: input.projectId,
    workId: input.workId,
    authorization: input.authorization,
    nativeWriter: input.nativeWriter,
    pathGuard: { assertSafePath, assertWithinProject },
    lock: { withProjectLock, isProjectLockHeld },
    registerSelfWrite,
    invalidateAfterCommit: () =>
      notifyUI({
        type: 'file:changed',
        projectPath: input.authorization.projectPath,
        path: 'maps/atlas.json',
        paths: ['maps/atlas.json'],
      }),
  });
  const repository = new PortAtlasRepository(storage);
  return { storage, repository };
}
