import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import path from 'node:path';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  type PiNativeGlobalMaterialBinding,
} from '@closure/shared-contracts';
import {
  completedWorkspaceMigration,
  userWorkspaceIdentity,
} from '@closure/storage-engine/fs/identityMigrationProof';
import { isMacosSystemRootSymlinkAncestor } from '@closure/shell-core/platform/macosPath';
import type { GlobalMaterialRoots } from './globalMaterialOwner';

type PhysicalWitness = PiNativeGlobalMaterialBinding['rootWitness'];

export function noLinks(value: string, checked = new Set<string>()): BigIntStats | undefined {
  const resolved = path.resolve(value);
  const pending: string[] = [];
  for (let current = resolved; !checked.has(current); ) {
    pending.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let leaf: BigIntStats | undefined;
  // Ancestors first, leaf last: the final lstat is both no-link and physical evidence.
  for (const candidate of pending.reverse()) {
    try {
      const info = lstatSync(candidate, { bigint: true });
      const okLink = candidate !== resolved && isMacosSystemRootSymlinkAncestor(candidate);
      if (info.isSymbolicLink() && !okLink)
        throw new Error('global-material-root-link-substitution');
      if (candidate === resolved) leaf = info;
    } catch (error) {
      // A missing descendant still requires checking every existing ancestor before mkdir.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    checked.add(candidate);
  }
  return leaf;
}

export function physicalWitness(
  value: string,
  directory: boolean,
  checked?: Set<string>,
): PhysicalWitness {
  if (!path.isAbsolute(value)) throw new Error('global-material-root-not-absolute');
  const info = noLinks(value, checked) ?? lstatSync(value, { bigint: true });
  if (directory ? !info.isDirectory() : !info.isFile())
    throw new Error('global-material-physical-kind-mismatch');
  if (info.ino <= 0n || info.birthtimeNs <= 0n)
    throw new Error('global-material-physical-identity-unavailable');
  return {
    device: String(info.dev),
    inode: String(info.ino),
    birthtimeNs: String(info.birthtimeNs),
  };
}

export function canonicalDirectory(value: string, checked?: Set<string>): string {
  physicalWitness(value, true, checked);
  return path.normalize(realpathSync.native(value));
}

function sameWitness(left: PhysicalWitness, right: PhysicalWitness): boolean {
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    left.birthtimeNs === right.birthtimeNs
  );
}

export function globalMaterialsWorkIdentity(
  binding: PiNativeGlobalMaterialBinding | undefined,
):
  | { ok: true; identity: { namespace: 'project'; workId: string; registryId: string } }
  | { ok: false; errorKind: 'global-material-owner-unavailable' } {
  if (!binding) return { ok: false, errorKind: 'global-material-owner-unavailable' };
  return {
    ok: true,
    identity: {
      namespace: 'project',
      workId: `global-materials:${binding.scope.libraryId}`,
      registryId: `global-materials:${binding.scope.storeId}`,
    },
  };
}

/**
 * Admits a parent-directory relocation on the same physical volume when all three
 * physical witnesses (`dev:ino:birthtimeNs`) remain identical, no symlink/junction
 * substitution exists in either target path, and the directory layout stays isomorphic.
 */
function qualifySameIdentityParentRelocation(
  binding: PiNativeGlobalMaterialBinding,
  proposed: GlobalMaterialRoots,
  currentRegistry: string,
): GlobalMaterialRoots {
  const checked = new Set<string>();
  const journalPath = path.join(
    proposed.registryStateRoot,
    'native',
    'global-materials',
    'pi-durable.sqlite',
  );
  let registryWitness: PhysicalWitness;
  let journalWitness: PhysicalWitness;
  let materialsWitness: PhysicalWitness;
  try {
    registryWitness = physicalWitness(proposed.registryStateRoot, true, checked);
    journalWitness = physicalWitness(journalPath, false, checked);
    materialsWitness = physicalWitness(proposed.materialsRoot, true, checked);
  } catch (error) {
    if (error instanceof Error && error.message === 'global-material-root-link-substitution') {
      throw error;
    }
    throw new Error('global-material-relocation-unqualified', { cause: error });
  }
  if (
    !sameWitness(registryWitness, binding.registryRootWitness) ||
    !sameWitness(journalWitness, binding.journalWitness) ||
    !sameWitness(materialsWitness, binding.rootWitness)
  ) {
    throw new Error('global-material-relocation-unqualified');
  }
  const currentMaterials = path.normalize(realpathSync.native(proposed.materialsRoot));
  if (path.basename(currentRegistry) !== path.basename(binding.canonicalRegistryStateRoot)) {
    throw new Error('global-material-relocation-unqualified');
  }
  const oldRegistryParent = path.dirname(binding.canonicalRegistryStateRoot);
  const newRegistryParent = path.dirname(currentRegistry);
  const oldMaterialsWasSibling = path.dirname(binding.canonicalMaterialsRoot) === oldRegistryParent;
  if (oldMaterialsWasSibling) {
    if (
      path.dirname(currentMaterials) !== newRegistryParent ||
      path.basename(currentMaterials) !== path.basename(binding.canonicalMaterialsRoot)
    ) {
      throw new Error('global-material-relocation-unqualified');
    }
  } else if (
    currentMaterials !== binding.canonicalMaterialsRoot &&
    path.basename(currentMaterials) !== path.basename(binding.canonicalMaterialsRoot)
  ) {
    throw new Error('global-material-relocation-unqualified');
  }
  return { registryStateRoot: currentRegistry, materialsRoot: currentMaterials };
}

/**
 * Resolves qualified physical locators for an existing immutable binding:
 * 1) exact canonical match;
 * 2) completed `.orison` -> `.closure` namespace migration;
 * 3) same-physical-identity parent-directory relocation with all 3 witnesses intact.
 */
export function resolveQualifiedGlobalMaterialRoots(
  binding: PiNativeGlobalMaterialBinding,
  proposed: GlobalMaterialRoots,
): GlobalMaterialRoots {
  const currentRegistry = path.normalize(realpathSync.native(proposed.registryStateRoot));
  if (currentRegistry === binding.canonicalRegistryStateRoot) {
    return { registryStateRoot: currentRegistry, materialsRoot: binding.canonicalMaterialsRoot };
  }
  const namespace = path.dirname(currentRegistry);
  const parent = path.dirname(namespace);
  if (
    path.basename(namespace) === WORKSPACE_DIRECTORY_NAME &&
    path.basename(currentRegistry) === 'data' &&
    binding.canonicalRegistryStateRoot ===
      path.join(parent, LEGACY_WORKSPACE_DIRECTORY_NAME, 'data')
  ) {
    const proof = completedWorkspaceMigration(parent, 'user', userWorkspaceIdentity(parent));
    proof.assertOriginalFile('data/native/global-materials/pi-durable.sqlite');
    const oldMaterials = path.join(proof.oldRoot, 'materials');
    const materialsRoot =
      binding.canonicalMaterialsRoot === oldMaterials
        ? path.join(proof.root, 'materials')
        : binding.canonicalMaterialsRoot;
    return { registryStateRoot: currentRegistry, materialsRoot };
  }
  return qualifySameIdentityParentRelocation(binding, proposed, currentRegistry);
}
