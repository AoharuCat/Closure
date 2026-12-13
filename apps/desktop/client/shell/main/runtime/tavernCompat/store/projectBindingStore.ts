import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_TAVERN_PROJECT_BINDING,
  WORKSPACE_DIRECTORY_NAME,
  tavernProjectBindingSchema,
  type TavernProjectBinding,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assertStrictlyInside } from '../../../ipc/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  isShowcaseSandboxTarget,
} from '../../../ipc/showcaseExecutionPolicy';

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
 * Zero filesystem side effects; `00000` showcase sandbox hard short-circuits to all-disabled default.
 */
export function readProjectTavernBinding(projectPath: string): TavernProjectBinding {
  if (typeof projectPath !== 'string' || projectPath.trim().length === 0) {
    return cloneDefaultTavernBinding();
  }
  const resolvedRoot = path.resolve(projectPath);
  if (isShowcaseSandboxTarget({ projectPath: resolvedRoot, projectDir: resolvedRoot })) {
    return cloneDefaultTavernBinding();
  }

  let bindingPath: string;
  try {
    bindingPath = resolveProjectTavernBindingPath(resolvedRoot);
  } catch {
    return cloneDefaultTavernBinding();
  }

  if (!existsSync(bindingPath)) {
    return cloneDefaultTavernBinding();
  }

  try {
    const raw = readFileSync(bindingPath, 'utf-8');
    const parsed = tavernProjectBindingSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      return cloneDefaultTavernBinding();
    }
    return parsed.data;
  } catch {
    return cloneDefaultTavernBinding();
  }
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
      : import('../../../fs/projectWriteLock'),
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
