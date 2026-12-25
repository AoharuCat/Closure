import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TAVERN_PROJECT_BINDING,
  WORKSPACE_DIRECTORY_NAME,
  tavernProjectBindingSchema,
  type TavernProjectBinding,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

export const TAVERN_BINDING_FILENAME = 'tavern-binding.json';
export const TAVERN_BINDING_RELATIVE_PATH = `${WORKSPACE_DIRECTORY_NAME}/${TAVERN_BINDING_FILENAME}`;

export interface WriteProjectTavernBindingOptions {
  /** Optional lock runner override for isolated unit tests. */
  readonly withLock?: <T>(projectDir: string, op: () => Promise<T> | T) => Promise<T>;
}

/** Returns a fresh mutable clone of the all-disabled default project binding. */
export function cloneDefaultTavernBinding(): TavernProjectBinding {
  return {
    version: DEFAULT_TAVERN_PROJECT_BINDING.version,
    enabledTracks: {
      allAges: DEFAULT_TAVERN_PROJECT_BINDING.enabledTracks.allAges,
      r18: DEFAULT_TAVERN_PROJECT_BINDING.enabledTracks.r18,
    },
    activationPolicy: DEFAULT_TAVERN_PROJECT_BINDING.activationPolicy,
    styleSovereignty: DEFAULT_TAVERN_PROJECT_BINDING.styleSovereignty,
    routingMode: DEFAULT_TAVERN_PROJECT_BINDING.routingMode,
    activePresetId: DEFAULT_TAVERN_PROJECT_BINDING.activePresetId,
    enabledScriptIds: [...DEFAULT_TAVERN_PROJECT_BINDING.enabledScriptIds],
    isolatedScriptIds: [...DEFAULT_TAVERN_PROJECT_BINDING.isolatedScriptIds],
    enabledRegexIds: [...DEFAULT_TAVERN_PROJECT_BINDING.enabledRegexIds],
    sceneOverrides: { ...DEFAULT_TAVERN_PROJECT_BINDING.sceneOverrides },
    matrixUserOverrides: [...DEFAULT_TAVERN_PROJECT_BINDING.matrixUserOverrides],
    derivedLeaderExcerpts: [...DEFAULT_TAVERN_PROJECT_BINDING.derivedLeaderExcerpts],
    modelOverrides: [...DEFAULT_TAVERN_PROJECT_BINDING.modelOverrides],
  };
}

/** Resolves `<project>/.closure/tavern-binding.json` with strict containment check. */
export function resolveProjectTavernBindingPath(projectPath: string): string {
  const resolvedRoot = path.resolve(projectPath);
  const bindingPath = path.join(resolvedRoot, WORKSPACE_DIRECTORY_NAME, TAVERN_BINDING_FILENAME);
  assertStrictlyInside(resolvedRoot, bindingPath);
  return bindingPath;
}

/**
 * Pure-read loader for `<project>/.closure/tavern-binding.json`.
 * Returns `null` when no project override file exists (or on invalid/sandbox target),
 * distinguishing "inherits global binding" from an explicit project override.
 */
export function readProjectTavernBindingIfExists(projectPath: string): TavernProjectBinding | null {
  if (typeof projectPath !== 'string' || projectPath.trim().length === 0) {
    return null;
  }
  const resolvedRoot = path.resolve(projectPath);
  if (isShowcaseSandboxTarget({ projectPath: resolvedRoot, projectDir: resolvedRoot })) {
    return null;
  }

  let bindingPath: string;
  try {
    bindingPath = resolveProjectTavernBindingPath(resolvedRoot);
  } catch {
    return null;
  }

  if (!existsSync(bindingPath)) {
    return null;
  }

  try {
    const raw = readFileSync(bindingPath, 'utf-8');
    const parsed = tavernProjectBindingSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Pure-read loader for `<project>/.closure/tavern-binding.json`.
 * Zero filesystem side effects; `00000` showcase sandbox hard short-circuits to all-disabled default.
 */
export function readProjectTavernBinding(projectPath: string): TavernProjectBinding {
  return readProjectTavernBindingIfExists(projectPath) ?? cloneDefaultTavernBinding();
}

/**
 * Serialized, sandbox-guarded atomic writer for `<project>/.closure/tavern-binding.json`.
 * Enforces `assertNotShowcaseSandboxWrite` + `withProjectLock` + `registerSelfWrite` + `atomicWriteFileSync`.
 */
export async function writeProjectTavernBinding(
  projectPath: string,
  binding: TavernProjectBinding,
  options: WriteProjectTavernBindingOptions = {},
): Promise<TavernProjectBinding> {
  const resolvedRoot = path.resolve(projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: resolvedRoot, projectDir: resolvedRoot });

  const validated = tavernProjectBindingSchema.parse(binding);
  const bindingPath = resolveProjectTavernBindingPath(resolvedRoot);

  const [{ withProjectLock }, { registerSelfWrite }] = await Promise.all([
    options.withLock
      ? Promise.resolve({ withProjectLock: undefined })
      : import('@closure/storage-engine/fs/projectWriteLock'),
    import('../../../fs/projectWatcher'),
  ]);
  const lockRunner =
    options.withLock ??
    (<T>(dir: string, op: () => Promise<T> | T) =>
      withProjectLock!(dir, op, { allowReentrant: true }));

  return lockRunner(resolvedRoot, () => {
    assertNotShowcaseSandboxWrite({ projectPath: resolvedRoot, projectDir: resolvedRoot });

    const stamped: TavernProjectBinding = {
      ...validated,
      updatedAt: new Date().toISOString(),
    };

    mkdirSync(path.dirname(bindingPath), { recursive: true });
    registerSelfWrite(bindingPath);
    atomicWriteFileSync(bindingPath, `${JSON.stringify(stamped, null, 2)}\n`, 'utf-8');
    return stamped;
  });
}

/**
 * Removes `<project>/.closure/tavern-binding.json` so the project returns to inheriting
 * the global Tavern binding. Enforces `assertNotShowcaseSandboxWrite`, `withProjectLock`,
 * and `registerSelfWrite`.
 */
export async function deleteProjectTavernBinding(
  projectPath: string,
  options: WriteProjectTavernBindingOptions = {},
): Promise<{ readonly removed: boolean }> {
  const resolvedRoot = path.resolve(projectPath);
  assertNotShowcaseSandboxWrite({ projectPath: resolvedRoot, projectDir: resolvedRoot });

  const bindingPath = resolveProjectTavernBindingPath(resolvedRoot);
  const [{ withProjectLock }, { registerSelfWrite }] = await Promise.all([
    options.withLock
      ? Promise.resolve({ withProjectLock: undefined })
      : import('@closure/storage-engine/fs/projectWriteLock'),
    import('../../../fs/projectWatcher'),
  ]);
  const lockRunner =
    options.withLock ??
    (<T>(dir: string, op: () => Promise<T> | T) =>
      withProjectLock!(dir, op, { allowReentrant: true }));

  return lockRunner(resolvedRoot, () => {
    assertNotShowcaseSandboxWrite({ projectPath: resolvedRoot, projectDir: resolvedRoot });
    if (!existsSync(bindingPath)) {
      return { removed: false };
    }
    registerSelfWrite(bindingPath);
    unlinkSync(bindingPath);
    return { removed: true };
  });
}
