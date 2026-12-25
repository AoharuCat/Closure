import { useEffect } from 'react';
import { subscribeTavernEvent } from '../../shared/api/tavernCompatApi';
import { showAppToast } from '../../shared/components/shells/AppToast';
import { translate } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import {
  matchesTavernEventProjectId,
  useTavernCompatStore,
} from '../../shared/store/tavernCompatStore';

function resolveScriptDisplayName(scriptId: string): string {
  const hit = useTavernCompatStore.getState().scripts.find((item) => item.id === scriptId);
  return hit?.name ?? scriptId;
}

/**
 * Lightweight App-level event bridge subscribing to `settings.onTavernEvent`.
 * Routes push events into `useTavernCompatStore` and surfaces attributed plugin toasts/faults.
 */
export function useTavernCompatEventBridge(): void {
  useEffect(() => {
    return subscribeTavernEvent((event) => {
      useTavernCompatStore.getState().applyPushEvent(event);

      if (event.type === 'sandbox_toast') {
        if (!matchesTavernEventProjectId(event.projectId)) return;
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        const scriptName = resolveScriptDisplayName(event.scriptId);
        const prefix = translate(locale, 'tavernCompat.scripts.sandboxToastTitle', {
          name: scriptName,
        });
        const body = event.title ? `${event.title}: ${event.message}` : event.message;
        showAppToast({
          level: event.level,
          message: `${prefix} ${body}`,
        });
        return;
      }

      if (event.type === 'sandbox_lane_fault') {
        if (!matchesTavernEventProjectId(event.projectId)) return;
        const locale = useAppStore.getState().resolvedLocale ?? 'zh-CN';
        const scriptName = resolveScriptDisplayName(event.scriptId);
        showAppToast({
          level: 'warning',
          message: translate(locale, 'tavernCompat.scripts.laneFaultToast', {
            name: scriptName,
            reason: event.reason,
          }),
        });
      }
    });
  }, []);
}
