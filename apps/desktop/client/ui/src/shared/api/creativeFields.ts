import type { ClosureDesktopApi } from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

type CreativeFieldsApi = Pick<
  ClosureDesktopApi['setting'],
  'syncField' | 'toggleFieldLock' | 'applyAgentFieldPatch'
>;

export function creativeFieldsApi(): CreativeFieldsApi | undefined {
  return getDesktopNamespace('setting');
}
