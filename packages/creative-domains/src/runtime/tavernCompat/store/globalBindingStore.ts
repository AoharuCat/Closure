import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  resolveEffectiveTavernTrackConfig,
  tavernProjectBindingSchema,
  type EffectiveTavernTrackResolution,
  type EnhancedPolicyTrack,
  type TavernProjectBinding,
  type TavernSceneKey,
  type TavernTargetModelRef,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { cloneDefaultTavernBinding, readProjectTavernBindingIfExists } from './projectBindingStore';

export const TAVERN_GLOBAL_BINDING_FILENAME = 'tavern-global-binding.json';

let globalBindingPathOverrideForTest: string | null = null;
let globalWriteQueue: Promise<unknown> = Promise.resolve();

/** Test seam to redirect global Tavern binding persistence into an isolated temp path. */
export function _setGlobalTavernBindingPathForTest(filePath: string | null): void {
  globalBindingPathOverrideForTest = filePath ? path.resolve(filePath) : null;
}

/** Single-source path for the user-global Tavern primary binding (`<configDir>/tavern-global-binding.json`). */
export function resolveGlobalTavernBindingPath(): string {
  if (globalBindingPathOverrideForTest) {
    return globalBindingPathOverrideForTest;
  }
  return path.join(resolveClosureConfigDir(), TAVERN_GLOBAL_BINDING_FILENAME);
}

/**
 * Pure-read loader for the user-global Tavern binding.
 * Missing or malformed JSON safely falls back to an all-disabled default binding.
 */
export function readGlobalTavernBinding(): TavernProjectBinding {
  const bindingPath = resolveGlobalTavernBindingPath();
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
 * Serialized atomic writer for `<configDir>/tavern-global-binding.json`.
 * Uses an in-process promise queue + schema validation + `mkdirSync` + `atomicWriteFileSync`.
 */
export function writeGlobalTavernBinding(
  binding: TavernProjectBinding,
): Promise<TavernProjectBinding> {
  const validated = tavernProjectBindingSchema.parse(binding);
  const targetPath = resolveGlobalTavernBindingPath();

  const run = async (): Promise<TavernProjectBinding> => {
    const stamped: TavernProjectBinding = {
      ...validated,
      updatedAt: new Date().toISOString(),
    };
    mkdirSync(path.dirname(targetPath), { recursive: true });
    atomicWriteFileSync(targetPath, `${JSON.stringify(stamped, null, 2)}\n`, 'utf-8');
    return stamped;
  };

  const next = globalWriteQueue.then(run, run);
  globalWriteQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export interface ReadEffectiveTavernBindingForTrackInput {
  readonly projectPath?: string | null;
  readonly projectId?: string | null;
  readonly policyTrack: EnhancedPolicyTrack;
  readonly scene: TavernSceneKey;
  readonly targetModel?: TavernTargetModelRef | null;
  readonly readGlobalBinding?: () => TavernProjectBinding;
  readonly readProjectBindingIfExists?: (projectPath: string) => TavernProjectBinding | null;
}

/**
 * Single-source effective Tavern binding reader combining global primary config and
 * optional project override on a strictly isolated `policyTrack`.
 *
 * Showcase sandbox (`00000`) short-circuits first to an all-disabled default and never
 * inherits global Tavern settings.
 */
export function readEffectiveTavernBindingForTrack(
  input: ReadEffectiveTavernBindingForTrackInput,
): EffectiveTavernTrackResolution {
  const trimmedPath = typeof input.projectPath === 'string' ? input.projectPath.trim() : '';
  if (
    isShowcaseSandboxTarget({
      projectId: input.projectId ?? undefined,
      projectPath: trimmedPath || undefined,
      projectDir: trimmedPath || undefined,
    })
  ) {
    return resolveEffectiveTavernTrackConfig({
      globalBinding: cloneDefaultTavernBinding(),
      projectBinding: null,
      policyTrack: input.policyTrack,
      scene: input.scene,
      targetModel: input.targetModel,
    });
  }

  const globalBinding = (input.readGlobalBinding ?? readGlobalTavernBinding)();
  const projectBinding = trimmedPath
    ? (input.readProjectBindingIfExists ?? readProjectTavernBindingIfExists)(trimmedPath)
    : null;

  return resolveEffectiveTavernTrackConfig({
    globalBinding,
    projectBinding,
    policyTrack: input.policyTrack,
    scene: input.scene,
    targetModel: input.targetModel,
  });
}

/**
 * Single-source check for whether a project has Tavern armed on its active rating track
 * (accounting for global inheritance, project override, and channel/model preset rules).
 */
export function isProjectTavernArmed(
  projectPath: string | undefined,
  targetChapterId?: string,
  targetModel?: TavernTargetModelRef,
): boolean {
  if (!projectPath) return false;
  try {
    const tr = resolveProjectEffectiveRatingTrack(
      projectPath,
      targetChapterId ? { targetChapterId } : undefined,
    );
    const res = readEffectiveTavernBindingForTrack({
      projectPath,
      policyTrack: tr.allowAdult ? 'r18' : 'all_ages',
      scene: 'chapter_draft',
      ...(targetModel ? { targetModel } : {}),
    });
    if (!res.enabled || res.sceneDisabled) return false;
    const b = res.effectiveBinding;
    return Boolean(
      res.activePresetId ||
        (!targetModel &&
          res.effectiveTrack.modelOverrides.some(
            (r) => r.enabled !== false && Boolean(r.presetId),
          )) ||
        (b.inlineCustomPrompt?.enabled && b.inlineCustomPrompt.content.trim()) ||
        b.enabledScriptIds.length ||
        b.enabledRegexIds.length,
    );
  } catch {
    return false;
  }
}
