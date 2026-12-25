import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { bindGlobalMaterialOwner } from '../../main/db/materialIndexer';
import { boot, mainFrame } from '../piDurable/globalMaterialOwnerFixture';
import { rmBestEffort } from '../rmBestEffort';

export interface BoundTestGlobalMaterialOwner {
  readonly materialsRoot: string;
  readonly registryStateRoot: string;
  captureAuthorization(): ReturnType<
    Awaited<ReturnType<typeof boot>>['captureAuthorizationForMainFrame']
  >;
  close(): Promise<void>;
}

/**
 * Boots and binds a real global material owner rooted under
 * `resolveClosureDataDir({ homedir: home })` so tests exercising
 * `upsertMaterialRow` / `registerMaterial` / decon pipelines satisfy the
 * production global-material owner admission invariant without touching any
 * real user profile.
 */
export async function bindTestGlobalMaterialOwner(
  home: string,
): Promise<BoundTestGlobalMaterialOwner> {
  const dataDir = resolveClosureDataDir({ homedir: home });
  const registryStateRoot = path.join(dataDir, 'data');
  const materialsRoot = path.join(dataDir, 'materials');
  const nativeDirectory = path.resolve(registryStateRoot, 'native', 'global-materials');
  rmBestEffort(nativeDirectory);
  mkdirSync(registryStateRoot, { recursive: true });
  mkdirSync(materialsRoot, { recursive: true });
  let owner: Awaited<ReturnType<typeof boot>> | undefined = await boot({
    registryStateRoot,
    materialsRoot,
  });
  bindGlobalMaterialOwner(owner);
  return {
    materialsRoot,
    registryStateRoot,
    captureAuthorization() {
      if (!owner) throw new Error('test global material owner already closed');
      return owner.captureAuthorizationForMainFrame(mainFrame().event);
    },
    async close() {
      const current = owner;
      owner = undefined;
      if (current) await current.closeForMaintenance();
    },
  };
}
