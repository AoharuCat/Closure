import type { ClosureDesktopApi } from '@closure/shared-contracts';

type CreativeFieldsApi = Pick<
  ClosureDesktopApi['setting'],
  'syncField' | 'toggleFieldLock' | 'applyAgentFieldPatch'
>;

export function creativeFieldsApi(): CreativeFieldsApi | undefined {
  return window.closureDesktop?.setting;
}
