// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ObservabilitySnapshot } from '@closure/shared-contracts';
import { PrivacySettingsPage } from '../src/features/observability/PrivacySettingsPage';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { loadLocale, translate } from '../src/shared/i18n/useI18n';
import { useAppStore } from '../src/shared/store/appStore';
import { useEnhancedGenerationRuntimeStore } from '../src/shared/store/enhancedGenerationRuntimeStore';

const ALL_10_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
] as const;

const SHORT_CAPSULE_KEYS = [
  'enhancedRuntime.capsule.standbyShort',
  'enhancedRuntime.capsule.directShort',
  'enhancedRuntime.capsule.tvdShort',
  'enhancedRuntime.capsule.runningDirectShort',
  'enhancedRuntime.capsule.runningTvdShort',
] as const;

const snapshot: ObservabilitySnapshot = {
  preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
  policyVersion: 1,
  noticeRequired: false,
  connection: 'ready',
  incidents: [],
  uploads: [],
  stagedAttachments: [],
  localFault: null,
};

describe('PrivacySettingsPage 10-locale enhanced mode badge (no regex / no duplicate colons)', () => {
  beforeEach(() => {
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    useEnhancedGenerationRuntimeStore.setState({ entries: {} } as never);
    useAppStore.setState({
      resolvedLocale: 'en-US',
      theme: 'light',
      animationEffects: false,
      observabilitySnapshot: snapshot,
      observabilityLoading: false,
      observabilityError: null,
      currentProject: null,
      modelConfig: { keys: [] },
    } as never);
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.motion;
    vi.unstubAllGlobals();
  });

  it('hides idle standby card and renders zero double-colon prefixes when an enhanced runtime goal is active across all 10 locales', async () => {
    const activeEntries = {
      'goal-1': {
        goal: {
          ref: {
            operation: {
              projectPath: 'C:/works/Demo',
              sessionId: 'sess-1',
              originalRequestId: 'req-1',
            },
            goalKey: 'goal-1',
          },
          family: 'write',
          executionMode: 'tvd',
          stage: 'executing',
          running: true,
          completed: false,
          canContinue: false,
        },
        busy: null,
      },
    };

    for (const loc of ALL_10_LOCALES) {
      await loadLocale(loc);

      // All 5 short mode keys exist and contain no colon prefix in any of the 10 locales
      for (const shortKey of SHORT_CAPSULE_KEYS) {
        const value = translate(loc, shortKey);
        expect(value, `[${loc}] ${shortKey}`).not.toBe(shortKey);
        expect(value.trim(), `[${loc}] ${shortKey}`).not.toBe('');
        expect(value, `[${loc}] ${shortKey}="${value}"`).not.toMatch(/[:：]/);
      }

      const tLoc = (key: string, vars?: Record<string, string | number>) =>
        translate(loc, key, vars);

      // 1) Idle state stays silent: no standby card at page bottom
      act(() => {
        useEnhancedGenerationRuntimeStore.setState({ entries: {} } as never);
        useAppStore.setState({ resolvedLocale: loc, observabilitySnapshot: snapshot });
      });
      const idleView = render(
        <ClosureFluentProvider>
          <PrivacySettingsPage t={tLoc} />
        </ClosureFluentProvider>,
      );
      expect(screen.queryByTestId('observability-enhanced-runtime-card')).toBeNull();
      idleView.unmount();

      // 2) Active running state surfaces status card with zero duplicate colons
      act(() => {
        useEnhancedGenerationRuntimeStore.setState({ entries: activeEntries } as never);
      });
      const activeView = render(
        <ClosureFluentProvider>
          <PrivacySettingsPage t={tLoc} />
        </ClosureFluentProvider>,
      );

      const card = screen.getByTestId('observability-enhanced-runtime-card');
      const shortMode = translate(loc, 'enhancedRuntime.capsule.runningTvdShort');
      const expectedBadge = translate(loc, 'enhancedRuntime.globalStatus.observabilityActive', {
        mode: shortMode,
        running: 1,
        paused: 0,
      });

      expect(card).toHaveTextContent(expectedBadge);
      const colons = expectedBadge.match(/[:：]/g) ?? [];
      expect(colons.length, `[${loc}] badge="${expectedBadge}"`).toBeLessThanOrEqual(1);
      activeView.unmount();
    }
  });
});
