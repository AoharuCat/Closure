import {
  AtlasProjectStorage,
  type AtlasNativeReplace,
  type AtlasProjectAuthorization,
} from './projectStorage';
import { PortAtlasRepository } from './repository';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { isProjectLockHeld, withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { registerL5SelfWrite as registerSelfWrite } from '@closure/shell-core/core/l5CreativePorts';
import { notifyUI } from '@closure/shell-core/core/toolNotify';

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
