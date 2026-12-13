import type { AtlasHostTarget } from '../../../../shared/store/panelsSlice';
import type { VisualStudioWorkspaceTab } from '../../../../shared/store/visualStudioSlice';

export const STUDIO_HANDSHAKE_TIMEOUT_MS = 9_000;
export const STUDIO_DOCUMENT_URL = 'closure-studio://local/index.html';

/** Legacy 5-submode union preserved for store/deep-link compatibility. */
export type VisualStudioSubmode = 'compose' | 'director' | 'evolution' | 'batch' | 'publish';

/** W4A converged 3-Tab top-level workspace modes (5 -> 3). */
export type VisualStudioWorkspaceTab3 = 'create' | 'batch' | 'publish';

/** Sub-views nested inside Workspace Tab 1 (`create`: 创作与导演). */
export type VisualStudioCreateSubview = 'compose' | 'director' | 'evolution';

export function resolveWorkspaceTabForSubmode(
  submode: VisualStudioSubmode,
): VisualStudioWorkspaceTab3 {
  if (submode === 'batch') return 'batch';
  if (submode === 'publish') return 'publish';
  return 'create';
}

export function isCreateSubview(
  submode: VisualStudioSubmode,
): submode is VisualStudioCreateSubview {
  return submode === 'compose' || submode === 'director' || submode === 'evolution';
}

export function mapStoreTabToSubmode(
  tab: VisualStudioWorkspaceTab | undefined,
): VisualStudioSubmode {
  switch (tab) {
    case 'director':
    case 'cover':
      return 'director';
    case 'style_explore':
      return 'evolution';
    case 'gallery':
      return 'batch';
    case 'publish':
      return 'publish';
    case 'composer':
    case 'codex':
    default:
      return 'compose';
  }
}

export function mapSubmodeToStoreTab(submode: VisualStudioSubmode): VisualStudioWorkspaceTab {
  switch (submode) {
    case 'director':
      return 'director';
    case 'evolution':
      return 'style_explore';
    case 'batch':
      return 'gallery';
    case 'publish':
      return 'publish';
    case 'compose':
    default:
      return 'composer';
  }
}

export function buildAtlasStudioPrefillPrompt(
  target: Extract<AtlasHostTarget, { host: 'imageStudio' }>,
  atmosphere: string | undefined,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const name =
    target.objectTitle?.trim() ||
    target.locationCardId ||
    target.objectId ||
    t('imageStudio.unknown');
  const parts: string[] = [
    target.intent === 'select-base-image'
      ? t('imageStudio.atlas.handoffPromptBaseMap', { name })
      : t('imageStudio.atlas.handoffPromptLandmark', { name }),
  ];
  if (target.storyStateSummary?.trim()) {
    parts.push(
      t('imageStudio.atlas.handoffPromptState', { state: target.storyStateSummary.trim() }),
    );
  }
  if (target.asOfStoryTime !== undefined && String(target.asOfStoryTime).trim() !== '') {
    parts.push(
      t('imageStudio.atlas.handoffPromptStoryTime', { time: String(target.asOfStoryTime) }),
    );
  }
  if (atmosphere?.trim()) {
    parts.push(t('imageStudio.atlas.handoffPromptAtmosphere', { atmosphere: atmosphere.trim() }));
  }
  return parts.join(' ');
}

export function readLocationCardAtmosphere(
  cards: unknown,
  locationCardId?: string,
): string | undefined {
  if (!locationCardId || !Array.isArray(cards)) return undefined;
  const matched = cards.find((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    return (entry as Record<string, unknown>).id === locationCardId;
  }) as Record<string, unknown> | undefined;
  if (!matched) return undefined;
  const snippets: string[] = [];
  for (const field of ['environment', 'atmosphere', 'sensory', 'description', 'summary'] as const) {
    const val = matched[field];
    if (typeof val === 'string' && val.trim()) {
      snippets.push(val.trim());
    }
  }
  return snippets.length > 0 ? snippets.slice(0, 2).join('；') : undefined;
}

const SANDBOX_BLOCKED_TESTIDS = new Set([
  'vs-director-assess-btn',
  'vs-propose-batch-btn',
  'vs-propose-missing-btn',
  'vs-auth-confirm-btn',
  'vs-asset-delete-confirm-btn',
  'vs-compose-direct-generate-btn',
  'vs-ops-propose-pipeline-btn',
  'vs-cover-export-composite-btn',
  'vs-cover-enqueue-draft-btn',
  'vs-spoiler-save-btn',
  'vs-run-explore-btn',
  'vs-run-backcross-btn',
  'vs-lock-book-style-btn',
  'vs-run-publish-pipeline-btn',
  'vs-export-epub-btn',
  'vs-export-pdf-btn',
  'vs-export-poster-btn',
]);

export function isSandboxBlockedStudioClick(
  target: EventTarget | null,
  blockedLabels: readonly string[],
): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const control = target.closest('button, [role="button"], input[type="file"]');
  if (!(control instanceof HTMLElement)) return false;
  if (control.getAttribute('role') === 'tab') return false;
  if (control instanceof HTMLInputElement && control.type === 'file') return true;
  const testId = control.getAttribute('data-testid') ?? '';
  if (SANDBOX_BLOCKED_TESTIDS.has(testId) || testId.startsWith('vs-enqueue-draft-')) {
    return true;
  }
  if (control.closest('[data-testid="cover-studio-panel"] .vs-section-head')) return true;
  if (control.closest('[data-director-candidate]')) return true;
  if (control.closest('[data-visual-job]')) return true;
  if (control.closest('[data-testid="vs-batch-auth-dialog"]')) return true;
  if (control.closest('[data-testid="vs-batch-queue-workspace"]')) {
    const label = control.textContent?.trim() ?? '';
    if (blockedLabels.some((entry) => entry && label.includes(entry))) return true;
  }
  return false;
}

export function isSandboxBlockedStudioChange(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement && target.type === 'file') return true;
  return Boolean(
    target.closest(
      '[data-testid="vs-director-policy-select"], [data-testid="vs-director-cadence-select"]',
    ),
  );
}
