import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { nativeGlobalMaterialBindingSchema } from '@closure/shared-contracts';
import type { GlobalMaterialOwnerRuntime } from '../runtime/piDurable/globalMaterialOwner';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { getProjectById } from '@closure/storage-engine/db/projectRepository';
import { derivedRelPathFor, normalizeMaterialRelPath } from '@closure/storage-engine/db/materialId';

let globalMaterialOwner: GlobalMaterialOwnerRuntime | undefined;

export function getGlobalMaterialOwner(): GlobalMaterialOwnerRuntime | undefined {
  return globalMaterialOwner;
}

export function setGlobalMaterialOwner(owner: GlobalMaterialOwnerRuntime | undefined): void {
  globalMaterialOwner = owner;
}

export function getGlobalMaterialsRoot(): string {
  return (
    globalMaterialOwner?.resourceRoots.materialsRoot ??
    path.join(resolveClosureDataDir(), 'materials')
  );
}

export function currentGlobalMaterialOwnerBinding():
  | GlobalMaterialOwnerRuntime['binding']
  | undefined {
  if (globalMaterialOwner === undefined) return undefined;
  return globalMaterialOwner.captureReadWitness().binding;
}

export function captureGlobalMaterialOwnerReadWitness(
  expected: GlobalMaterialOwnerRuntime['binding'] | undefined,
): ReturnType<GlobalMaterialOwnerRuntime['captureReadWitness']> {
  if (expected === undefined || globalMaterialOwner === undefined) {
    throw new Error('global-material-source-owner-unqualified');
  }
  const owner = globalMaterialOwner;
  const witness = owner.captureReadWitness();
  if (
    JSON.stringify(nativeGlobalMaterialBindingSchema.parse(witness.binding)) !==
    JSON.stringify(nativeGlobalMaterialBindingSchema.parse(expected))
  ) {
    throw new Error('global-material-source-owner-changed');
  }
  return Object.freeze({
    binding: witness.binding,
    assertCurrent() {
      witness.assertCurrent();
      if (globalMaterialOwner !== owner) throw new Error('global-material-source-owner-changed');
    },
  });
}

export function assertGlobalMaterialOwnerBinding(
  expected: GlobalMaterialOwnerRuntime['binding'] | undefined,
): void {
  captureGlobalMaterialOwnerReadWitness(expected).assertCurrent();
}

export function materialDerivedContentHash(
  scope: 'global' | 'project',
  sourcePath: string,
  projectId: string | null,
): string | undefined {
  const rawRel =
    scope === 'project'
      ? sourcePath.startsWith('materials/')
        ? sourcePath.slice('materials/'.length)
        : null
      : sourcePath;
  if (rawRel === null) return undefined;
  const rel = normalizeMaterialRelPath(rawRel);
  if (rel === null) return undefined;
  let materialsRoot: string;
  if (scope === 'global') {
    materialsRoot = getGlobalMaterialsRoot();
  } else {
    if (projectId === null || projectId === '') return undefined;
    const projectPath = getProjectById(projectId)?.path;
    if (projectPath === undefined || projectPath === null || projectPath === '') return undefined;
    materialsRoot = path.join(path.resolve(projectPath), 'materials');
  }
  let text: string;
  try {
    const raw = readFileSync(path.join(materialsRoot, derivedRelPathFor(rel)), 'utf-8');
    const stripped = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    text = stripped.replace(/\r\n?/g, '\n');
  } catch {
    return undefined;
  }
  return `sha256:${createHash('sha256').update(text, 'utf-8').digest('hex')}`;
}
