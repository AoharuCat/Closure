import type { ClosureDesktopApi } from '@closure/shared-contracts';

export function atlasToolEventSource(): ClosureDesktopApi['agent']['onToolEvent'] | undefined {
  return window.closureDesktop?.agent?.onToolEvent;
}
