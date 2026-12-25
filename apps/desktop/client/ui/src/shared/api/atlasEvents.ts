import type { ClosureDesktopApi } from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export function atlasToolEventSource(): ClosureDesktopApi['agent']['onToolEvent'] | undefined {
  return getDesktopNamespace('agent')?.onToolEvent;
}
