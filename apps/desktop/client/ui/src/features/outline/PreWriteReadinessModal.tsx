import { useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { normalizeThemePalette, type PreWriteFailedCheck } from '@closure/shared-contracts';
import { FluentProvider } from '@fluentui/react-components';
import { Badge, Button, Dialog, DialogActions, DialogBody, DialogContent, DialogSurface, DialogTitle, FluentIcon } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { sameProjectPath } from '../../shared/store/projectRunBusy';
import { useToastStore } from '../../shared/store/toastStore';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useRetainedOpenValue } from '../../shared/hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { closurePaletteThemes, resolveTheme } from '../../shared/themes/fluentTheme';
import { openOrCreateChapterForEpisode } from './episodeWritingBridge';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { PreWriteSkipConfirmSection } from './PreWriteSkipConfirmSection';
import {
  buildLeaderAutoRemediatePrompt,
  registerPreWriteReadinessPortalEnsurer,
  resolveValveCheckJumpTarget,
  usePreWriteReadinessStore,
} from './preWriteReadinessStore';
import {
  formatPreWriteCheckAuthorHint,
  formatPreWriteCheckSummary,
  formatPreWriteResultSummary,
} from './preWriteReadinessI18n';
import './outlineMirrorPrecheck.css';
import { callDesktop, getDesktopNamespace } from '../../shared/api/callDesktop';
import { AlertBanner } from '../../shared/components/feedback';

let explicitValveMountCount = 0;
let valvePortalRoot: Root | null = null;
let valvePortalContainer: HTMLDivElement | null = null;

function ValvePortalRoot() {
  const preference = useAppStore((s) => s.theme);
  const palette = useAppStore((s) => normalizeThemePalette(s.themePalette));
  const systemDark =
    typeof window !== 'undefined'
      ? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false)
      : false;
  const resolved = resolveTheme(preference, systemDark);
  return (
    <FluentProvider theme={closurePaletteThemes[palette][resolved]}>
      <PreWriteReadinessModalInner />
    </FluentProvider>
  );
}

export function ensurePreWriteReadinessPortalMounted(): void {
  if (explicitValveMountCount > 0) return;
  if (typeof document === 'undefined') return;
  if (valvePortalRoot && valvePortalContainer?.isConnected) return;

  valvePortalContainer = document.createElement('div');
  valvePortalContainer.setAttribute('data-prewrite-valve-portal-host', 'true');
  document.body.appendChild(valvePortalContainer);
  valvePortalRoot = createRoot(valvePortalContainer);
  valvePortalRoot.render(<ValvePortalRoot />);
}

export function unmountPreWriteReadinessPortal(): void {
  if (valvePortalRoot) {
    valvePortalRoot.unmount();
    valvePortalRoot = null;
  }
  if (valvePortalContainer) {
    valvePortalContainer.remove();
    valvePortalContainer = null;
  }
}

registerPreWriteReadinessPortalEnsurer(ensurePreWriteReadinessPortalMounted);

const KNOWN_VALVE_SCHEMA_PAREN_TOKENS = new Set([
  'genre',
  'genre_tags',
  'rawrequirement',
  'story_decisions',
  'open story_decisions',
  'writing-rules.json',
  'scene_graph',
  'episode_outlines',
  'project.yaml',
]);

function isTechnicalValveSchemaParen(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  if (KNOWN_VALVE_SCHEMA_PAREN_TOKENS.has(trimmed.toLowerCase())) return true;
  const parts = trimmed.split(/\s*[/,、]\s*/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    if (KNOWN_VALVE_SCHEMA_PAREN_TOKENS.has(part.toLowerCase())) return true;
    // snake_case identifier (optionally prefixed with a single lowercase qualifier like "open story_decisions")
    if (/^(?:[a-z]+\s+)?[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/i.test(part)) return true;
    // camelCase schema field (e.g. rawRequirement, targetEpisodeId)
    if (/^[a-z][a-z0-9]*[A-Z][a-zA-Z0-9]*$/.test(part)) return true;
    // config/data filename (e.g. writing-rules.json, project.yaml)
    if (/^[a-z0-9_-]+\.(?:json|ya?ml|md)$/i.test(part)) return true;
    return false;
  });
}

/**
 * VIS-P2-2：将面向 AI/内部字段的作者拍板提示句转为自然第二人称作者语言，
 * 精准隐藏内部 Schema 字段/文件名/内部代理名（如 `(rawRequirement)`、`（genre/genre_tags）`、
 * `（open story_decisions）`、`character-architect`），同时完整保留 `(POV)`/`(R18)`/`(AI)` 与真实草稿标识 `（draft-01）`。
 */
export function humanizeValveAuthorHint(raw: string): string {
  return raw
    .replace(/请调用\s*character-architect\s*与作者共创/g, '请先创建')
    .replace(/调用\s*character-architect\s*/g, '')
    .replace(/\bcharacter-architect\b/g, '角色卡助手')
    .replace(/调用\s*configure_writing_style_and_rules(?:\([^)]*\))?\s*/g, '')
    .replace(/\bconfigure_writing_style_and_rules\b/g, '文风与规则页')
    .replace(/请先?与作者明确/g, '请先确认')
    .replace(/请与作者共建/g, '请先补充')
    .replace(/请先逐条请示作者拍板/g, '请先逐条拍板确认')
    .replace(/请作者确认/g, '请确认')
    .replace(/与作者确认/g, '确认')
    .replace(/[（(]([^（）()]+)[）)]/g, (full, inner: string) =>
      isTechnicalValveSchemaParen(inner) ? '' : full,
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function PreWriteReadinessModalInner() {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const setActivePage = useAppStore((s) => s.setActivePage);
  const setActiveSidebarPanel = useAppStore((s) => s.setActiveSidebarPanel);
  const setProjectTreeOpen = useAppStore((s) => s.setProjectTreeOpen);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const currentProject = useAppStore((s) => s.currentProject);
  const sendAgentMessage = useAppStore((s) => s.sendAgentMessage);
  const { t } = useI18n(resolvedLocale);

  const open = usePreWriteReadinessStore((s) => s.open);
  const payload = usePreWriteReadinessStore((s) => s.payload);
  const rechecking = usePreWriteReadinessStore((s) => s.rechecking);
  const updateValveResult = usePreWriteReadinessStore((s) => s.updateValveResult);
  const setRechecking = usePreWriteReadinessStore((s) => s.setRechecking);
  const closeValveModal = usePreWriteReadinessStore((s) => s.closeValveModal);
  const retained = useRetainedOpenValue(open ? payload : null);
  const dialogMotion = useDialogMotion(retained.open);
  useModalStackRegistration('prewrite-readiness-modal', retained.open, 'dialog', () => {
    if (!rechecking) closeValveModal();
  });

  if (!retained.mounted || !retained.value) return null;

  const { result, episode, projectPath, action, chapterId } = retained.value;

  const autoChecks: PreWriteFailedCheck[] =
    result.autoRemediableChecks ??
    result.remediation?.autoRemediable ??
    (result.failedChecks ?? []).filter((c) => c.remediationTrack === 'auto_remediable_by_leader');

  const authorChecks: PreWriteFailedCheck[] =
    result.authorInputChecks ??
    result.remediation?.requiresAuthorInput ??
    (result.failedChecks ?? []).filter((c) => c.remediationTrack === 'requires_author_input');

  const chapterNumber = (episode.index ?? 0) + 1;
  const episodeTitle = episode.title || episode.id;
  const totalFailed = (result.failedChecks?.length ?? 0) || autoChecks.length + authorChecks.length;
  const localizedResultSummary = formatPreWriteResultSummary(
    result,
    { chapterNumber, totalFailed, autoCount: autoChecks.length, authorCount: authorChecks.length },
    t,
  );

  const handleAutoRemediate = () => {
    if (autoChecks.length === 0) return;
    const prompt = buildLeaderAutoRemediatePrompt({
      episode,
      checks: autoChecks,
      locale: resolvedLocale,
    });
    setAgentPanelOpen(true);
    void sendAgentMessage(prompt);
    useToastStore.getState().showToast(t('outlinePage.readinessValve.autoDispatchedToast'), 'info');
    closeValveModal();
  };

  const handleJump = (check: PreWriteFailedCheck) => {
    const dest = resolveValveCheckJumpTarget(check);
    if (dest.kind === 'page') {
      setActivePage(dest.page);
    } else if (dest.kind === 'sidebar') {
      setProjectTreeOpen?.(true);
      setActiveSidebarPanel(dest.panel);
    } else if (dest.kind === 'settings') {
      openSettingsSection?.(dest.section);
    } else {
      setAgentPanelOpen(true);
    }
    closeValveModal();
  };

  const handleRecheck = async () => {
    if (rechecking) return;
    if (!getDesktopNamespace('chapter')?.checkPreWriteReadiness) {
      closeValveModal();
      void openOrCreateChapterForEpisode({
        episode,
        action,
        t,
        skipReadinessValve: true,
      });
      return;
    }

    setRechecking(true);
    try {
      const next = await callDesktop('chapter', 'checkPreWriteReadiness', {
        projectPath,
        episodeId: episode.id,
        ...(chapterId ? { chapterId } : {}),
        ...(typeof episode.index === 'number' && Number.isFinite(episode.index)
          ? { targetChapterNumber: episode.index + 1 }
          : {}),
      });
      const activePath = useAppStore.getState().currentProject?.path;
      if (activePath && !sameProjectPath(activePath, projectPath)) return;
      if (next.passed) {
        closeValveModal();
        useToastStore
          .getState()
          .showToast(t('outlinePage.readinessValve.recheckPassedToast'), 'success');
        await openOrCreateChapterForEpisode({
          episode,
          action,
          t,
          skipReadinessValve: true,
        });
      } else {
        updateValveResult(next);
        useToastStore.getState().showToast(
          t('outlinePage.readinessValve.recheckStillBlockedToast', {
            count: next.failedChecks.length,
          }),
          'warning',
        );
      }
    } catch (err) {
      const activePath = useAppStore.getState().currentProject?.path;
      if (activePath && !sameProjectPath(activePath, projectPath)) return;
      const detail =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : typeof err === 'string' && err.trim()
            ? err.trim()
            : t('overviewSetup.safeDelete_unknownIpcError');
      useToastStore
        .getState()
        .showToast(
          t('overviewSetup.safeDelete_operationFailedToast', { error: detail }),
          'error',
          3600,
        );
    } finally {
      setRechecking(false);
    }
  };

  return (
    <Dialog
      open={retained.open}
      {...dialogMotion.dialog}
      onOpenChange={(_, data) => {
        if (!data.open && !rechecking) closeValveModal();
      }}
    >
      <DialogSurface
        {...dialogMotion.surface}
        className="closure-global-dialog closure-global-dialog--lg outline-valve-dialog"
        data-testid="prewrite-readiness-valve-modal"
      >
        <DialogBody>
          <DialogTitle>{t('outlinePage.readinessValve.modalTitle')}</DialogTitle>

          <DialogContent className="outline-valve-content">
            <div className="outline-valve-head">
              <Badge appearance="tint" color="warning">
                {t('outlinePage.readinessValve.episodeBadge', {
                  index: chapterNumber,
                  title: episodeTitle,
                })}
              </Badge>
              <span className="outline-valve-summary">{localizedResultSummary}</span>
            </div>

            <AlertBanner intent="info">
{t('outlinePage.readinessValve.zeroOrphanPromise')}
</AlertBanner>

            {/* Track A: Auto-Remediable by Leader */}
            {autoChecks.length > 0 && (
              <section
                className="outline-valve-track outline-valve-track--auto"
                data-testid="valve-auto-remediable-section"
              >
                <div className="outline-valve-track__header">
                  <div>
                    <h4 className="outline-valve-track__title">
                      {t('outlinePage.readinessValve.autoSectionTitle', {
                        count: autoChecks.length,
                      })}
                    </h4>
                    <p className="outline-valve-track__hint">
                      {t('outlinePage.readinessValve.autoSectionHint')}
                    </p>
                  </div>
                  <Button
                    appearance="primary"
                    size="small"
                    icon={<FluentIcon name="sparkle" />}
                    data-testid="valve-auto-remediate-btn"
                    onClick={handleAutoRemediate}
                  >
                    {t('outlinePage.readinessValve.autoRemediateBtn')}
                  </Button>
                </div>

                <ul className="outline-valve-list">
                  {autoChecks.map((check) => (
                    <li
                      key={check.checkId}
                      className="outline-valve-item"
                      data-valve-check={check.checkId}
                    >
                      <div
                        className="outline-valve-item__main"
                        title={
                          check.suggestedTools.length > 0
                            ? t('outlinePage.readinessValve.suggestedToolsLabel', {
                                tools: check.suggestedTools.join(', '),
                              })
                            : undefined
                        }
                      >
                        <Badge appearance="outline" className="outline-valve-item__badge">
                          {t(`outlinePage.readinessValve.domain_${check.domain}`)}
                        </Badge>
                        <span>
                          {formatPreWriteCheckSummary(
                            check,
                            { chapterNumber, humanizeFallback: humanizeValveAuthorHint },
                            t,
                          )}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {/* Track B: Requires Author Decision */}
            {authorChecks.length > 0 && (
              <section
                className="outline-valve-track outline-valve-track--author"
                data-testid="valve-author-input-section"
              >
                <div className="outline-valve-track__header">
                  <div>
                    <h4 className="outline-valve-track__title">
                      {t('outlinePage.readinessValve.authorSectionTitle', {
                        count: authorChecks.length,
                      })}
                    </h4>
                    <p className="outline-valve-track__hint">
                      {t('outlinePage.readinessValve.authorSectionHint')}
                    </p>
                  </div>
                </div>

                <ul className="outline-valve-list">
                  {authorChecks.map((check) => {
                    const dest = resolveValveCheckJumpTarget(check);
                    const localizedAuthorHint = formatPreWriteCheckAuthorHint(
                      check,
                      {
                        chapterNumber,
                        episodeTitle,
                        humanizeFallback: humanizeValveAuthorHint,
                      },
                      t,
                    );
                    return (
                      <li
                        key={check.checkId}
                        className="outline-valve-item outline-valve-item--author"
                        data-valve-check={check.checkId}
                      >
                        <div className="outline-valve-item__body">
                          <div className="outline-valve-item__main">
                            <Badge
                              appearance="tint"
                              color="danger"
                              className="outline-valve-item__badge"
                            >
                              {t(`outlinePage.readinessValve.domain_${check.domain}`)}
                            </Badge>
                            <span>
                              {formatPreWriteCheckSummary(
                                check,
                                { chapterNumber, humanizeFallback: humanizeValveAuthorHint },
                                t,
                              )}
                            </span>
                          </div>
                          {localizedAuthorHint && (
                            <p className="outline-valve-item__hint">{localizedAuthorHint}</p>
                          )}
                        </div>
                        <Button
                          appearance="secondary"
                          size="small"
                          icon={<FluentIcon name="openInNew" />}
                          data-testid={`valve-jump-${check.checkId}`}
                          onClick={() => handleJump(check)}
                        >
                          {t(dest.labelKey)}
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            <PreWriteSkipConfirmSection
              checks={result.failedChecks ?? [...autoChecks, ...authorChecks]}
              isSandbox={isSandboxShowcaseMeta(currentProject)}
              disabled={rechecking}
              onConfirmSkip={() => {
                closeValveModal();
                void openOrCreateChapterForEpisode({
                  episode,
                  action,
                  t,
                  skipReadinessValve: true,
                });
              }}
              t={t}
            />
          </DialogContent>

          <DialogActions className="outline-valve-actions">
            <Button appearance="subtle" disabled={rechecking} onClick={closeValveModal}>
              {t('outlinePage.readinessValve.closeBtn')}
            </Button>
            <Button
              appearance="secondary"
              icon={<FluentIcon name="refresh" />}
              disabled={rechecking}
              data-testid="valve-recheck-btn"
              onClick={() => {
                void handleRecheck();
              }}
            >
              {rechecking
                ? t('outlinePage.readinessValve.recheckingBtn')
                : t('outlinePage.readinessValve.recheckAndContinueBtn')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

export function PreWriteReadinessModal() {
  useEffect(() => {
    explicitValveMountCount += 1;
    unmountPreWriteReadinessPortal();
    return () => {
      explicitValveMountCount = Math.max(0, explicitValveMountCount - 1);
    };
  }, []);

  return <PreWriteReadinessModalInner />;
}
