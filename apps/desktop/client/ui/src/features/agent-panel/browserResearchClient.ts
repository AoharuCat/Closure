import type {
  BrowserResearchControlRequest,
  BrowserResearchControlResult,
  BrowserResearchListRequest,
  BrowserResearchListResult,
} from '@closure/shared-contracts/contracts/browser-research-ui';
import { getDesktopBridge } from '../../shared/api/callDesktop';

type BrowserResearchDesktopBridge = {
  research?: {
    browserResearchList?: (input: BrowserResearchListRequest) => Promise<BrowserResearchListResult>;
    browserResearchControl?: (
      input: BrowserResearchControlRequest,
    ) => Promise<BrowserResearchControlResult>;
  };
};

export const BROWSER_RESEARCH_UPDATED_EVENT = 'closure:browser-research-updated';

export interface BrowserResearchUpdatedDetail {
  projectPath: string;
  sessionId: string;
  command: BrowserResearchControlRequest['command'];
  result: BrowserResearchControlResult;
}

function getBridge(): BrowserResearchDesktopBridge | undefined {
  return getDesktopBridge() as BrowserResearchDesktopBridge | undefined;
}

export function hasBrowserResearchListBridge(): boolean {
  return typeof getBridge()?.research?.browserResearchList === 'function';
}

export function hasBrowserResearchControlBridge(): boolean {
  return typeof getBridge()?.research?.browserResearchControl === 'function';
}

/**
 * Queries active host-managed browser research sessions for a project.
 * Returns `null` when no project is open or the preload method is not wired yet;
 * propagates real IPC errors when the bridge call rejects.
 */
export async function listBrowserResearchSessions(
  projectPath: string,
): Promise<BrowserResearchListResult | null> {
  if (!projectPath) return null;
  const fn = getBridge()?.research?.browserResearchList;
  if (typeof fn !== 'function') return null;
  return fn({ projectPath });
}

/**
 * Executes an author-initiated browser session control command (`takeover` | `resume` | `close`).
 * Never fabricates success: throws when the preload method is absent or rejects,
 * and broadcasts verified updates so tool cards and the workbench capsule stay synchronized.
 */
export async function controlBrowserResearchSession(
  input: BrowserResearchControlRequest,
): Promise<BrowserResearchControlResult> {
  const fn = getBridge()?.research?.browserResearchControl;
  if (typeof fn !== 'function') {
    throw new Error('browserResearchControl bridge unavailable');
  }
  const result = await fn(input);
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent<BrowserResearchUpdatedDetail>(BROWSER_RESEARCH_UPDATED_EVENT, {
        detail: {
          projectPath: input.projectPath,
          sessionId: input.sessionId,
          command: input.command,
          result,
        },
      }),
    );
  }
  return result;
}

export function subscribeBrowserResearchUpdates(
  listener: (detail: BrowserResearchUpdatedDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const custom = event as CustomEvent<BrowserResearchUpdatedDetail>;
    if (custom.detail) listener(custom.detail);
  };
  window.addEventListener(BROWSER_RESEARCH_UPDATED_EVENT, handler);
  return () => window.removeEventListener(BROWSER_RESEARCH_UPDATED_EVENT, handler);
}
