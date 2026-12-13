import type { GuideRoute } from '@closure/shared-contracts';
import type { SettingsSection } from '../../shared/store/panelsSlice';
import type { ActivePage } from '../../shared/store/types';

export function navigateGuideRoute(
  route: GuideRoute,
  actions: {
    openSettingsSection: (section: SettingsSection, anchor?: 'doc-parser') => void;
    setActivePage: (page: ActivePage) => void;
    setAgentPanelOpen: (open: boolean) => void;
    closeGuide: () => void;
  },
) {
  if (route === 'settings:research:doc-parser') {
    actions.openSettingsSection('research', 'doc-parser');
    return;
  }
  if (route.startsWith('settings:')) {
    actions.openSettingsSection(route.slice(9) as SettingsSection);
    return;
  }
  if (route === 'workbench') actions.setAgentPanelOpen(true);
  else actions.setActivePage(route.slice(5) as ActivePage);
  actions.closeGuide();
}
