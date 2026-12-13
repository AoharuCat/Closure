import type { DocParserV2View, LocalLlamaResourceStatus } from '@closure/shared-contracts';
import type { ProjectMeta } from '../store/types';
import { bindDesktop, callDesktop, callDesktopOptional } from './callDesktop';

export const readGuideModelConfig = bindDesktop(
  'settings',
  'loadModelConfig',
  'model-config-unavailable',
);
export const readGuideProjectCount = async (): Promise<number> =>
  (await bindDesktop('project', 'listRegisteredProjects', 'project-registry-unavailable')()).length;
export const readGuideParser = async (): Promise<DocParserV2View> => {
  const snapshot = await bindDesktop(
    'settings',
    'loadResearchConfig',
    'parser-owner-unavailable',
  )();
  if (!snapshot.docParserV2) throw new Error('parser-owner-unavailable');
  return snapshot.docParserV2;
};
export const readGuideImageTargets = bindDesktop(
  'imageStudio',
  'readTargets',
  'image-owner-unavailable',
);
export const readGuideLocalLlama: () => Promise<LocalLlamaResourceStatus> = bindDesktop(
  'localMl',
  'llamaGetStatus',
  'local-llama-unavailable',
);

function normalizeSandboxMeta(raw: unknown): ProjectMeta {
  if (raw && typeof raw === 'object') {
    const candidate = raw as Record<string, unknown>;
    const target =
      typeof candidate.name === 'string' && typeof candidate.path === 'string'
        ? candidate
        : candidate.project && typeof candidate.project === 'object'
          ? (candidate.project as Record<string, unknown>)
          : null;
    if (target && typeof target.name === 'string' && typeof target.path === 'string') {
      return { ...(target as unknown as ProjectMeta), isSandboxShowcase: true };
    }
  }
  throw new Error('showcase-sandbox-invalid-payload');
}

export const openShowcaseSandbox = async (): Promise<ProjectMeta> =>
  normalizeSandboxMeta(await callDesktop('system', 'openShowcaseSandbox' as never));
export const resetShowcaseSandbox = async (): Promise<ProjectMeta> =>
  normalizeSandboxMeta(await callDesktop('system', 'resetShowcaseSandbox' as never));
export const closeShowcaseSandbox = async (): Promise<void> => {
  await callDesktopOptional('system', 'closeShowcaseSandbox' as never);
};

export type OnboardingBridgeAction =
  | { type: 'start-showcase-tour' }
  | { type: 'open-showcase-only' }
  | { type: 'open-new-project' };

export function dispatchOnboardingAction(action: OnboardingBridgeAction): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<OnboardingBridgeAction>('closure:onboarding-action', { detail: action }),
    );
  }
}

export function onOnboardingAction(handler: (action: OnboardingBridgeAction) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<OnboardingBridgeAction>).detail;
    if (detail) handler(detail);
  };
  window.addEventListener('closure:onboarding-action', listener);
  return () => window.removeEventListener('closure:onboarding-action', listener);
}
