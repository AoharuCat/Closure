import './agent-composer-menus.css';
import type { WorkbenchState } from '@closure/shared-contracts';
import { ShieldCheckmarkFilled, ShieldRegular } from '@fluentui/react-icons';
import {
  Button,
  FluentIcon,
  Menu,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';

export interface WorkbenchStateControlProps {
  locale: string;
  /** Only the state confirmed by the host; a menu selection is an intent. */
  state: WorkbenchState | undefined;
  pending: boolean;
  emptySession?: boolean;
  /** Default mode shown for a new unpersisted draft session before host authority is created. */
  draftMode?: WorkbenchState;
  /** True for the 00000 sandbox showcase project where execution mode is hard-disabled. */
  sandboxReadonly?: boolean;
  onStateRequest: (state: WorkbenchState) => void;
}

/**
 * Antigravity-style shield two-mode switcher (`execution` <-> `discussion`).
 * Human clicks directly request `workbench:set-mode` persistence; `00000` sandbox
 * disables execution mode with a clear readonly hint.
 */
export function WorkbenchStateControl({
  locale,
  state,
  pending,
  emptySession = false,
  draftMode,
  sandboxReadonly = false,
  onStateRequest,
}: WorkbenchStateControlProps) {
  const { t } = useI18n(locale);
  const resolvedDraftMode = !state && emptySession && !sandboxReadonly ? draftMode : undefined;
  const activeMode = sandboxReadonly ? 'discussion' : (state ?? resolvedDraftMode);
  const isExecution = !sandboxReadonly && activeMode === 'execution';
  const canToggle = !pending && !sandboxReadonly && (Boolean(state) || emptySession);
  const optionDisabled = pending || (!state && !emptySession);
  const executionDisabled = optionDisabled || sandboxReadonly;
  const triggerTitle = sandboxReadonly
    ? t('agent.composerSandboxExecutionDisabled')
    : activeMode === 'execution'
      ? t('workbench.stateHelpExecution')
      : activeMode === 'discussion'
        ? t('workbench.stateHelpDiscussion')
        : t('workbench.stateHelp');
  const labelKey = sandboxReadonly
    ? 'workbench.discussion'
    : state
      ? `workbench.${state}`
      : emptySession
        ? resolvedDraftMode
          ? `workbench.${resolvedDraftMode}`
          : 'workbench.stateNew'
        : pending
          ? 'workbench.stateUnknown'
          : 'workbench.stateUnavailable';

  return (
    <Menu
      positioning={{ position: 'above', align: 'end', offset: { mainAxis: 8 } }}
      checkedValues={{ state: activeMode ? [activeMode] : [] }}
    >
      <MenuTrigger disableButtonEnhancement>
        <Button
          appearance="subtle"
          size="small"
          className={`workbench-state-pill workbench-state-pill--${activeMode ?? 'none'}${sandboxReadonly ? ' is-sandbox-readonly' : ''}`}
          disabled={!canToggle}
          aria-label={t('workbench.stateMenu')}
          aria-busy={pending}
          title={triggerTitle}
          data-workbench-state={state ?? 'none'}
          data-draft-mode={resolvedDraftMode}
          data-sandbox-readonly={sandboxReadonly ? 'true' : 'false'}
        >
          <span className="workbench-state-pill-shield" aria-hidden="true">
            {isExecution ? <ShieldCheckmarkFilled /> : <ShieldRegular />}
          </span>
          <span className="workbench-state-pill-label">{t(labelKey)}</span>
          <span className="workbench-state-pill-chevron" aria-hidden="true">
            <FluentIcon name="chevronDown" />
          </span>
        </Button>
      </MenuTrigger>
      <MenuPopover className="workbench-state-popover">
        <MenuList>
          <MenuItemRadio
            name="state"
            value="discussion"
            disabled={optionDisabled}
            onClick={() => {
              if (activeMode !== 'discussion') onStateRequest('discussion');
            }}
          >
            {t('workbench.discussion')}
          </MenuItemRadio>
          <MenuItemRadio
            name="state"
            value="execution"
            disabled={executionDisabled}
            title={sandboxReadonly ? t('agent.composerSandboxExecutionDisabled') : undefined}
            onClick={() => {
              if (!sandboxReadonly && activeMode !== 'execution') onStateRequest('execution');
            }}
          >
            {t('workbench.execution')}
          </MenuItemRadio>
        </MenuList>
        {sandboxReadonly && (
          <div className="workbench-state-sandbox-hint" role="note">
            {t('agent.composerSandboxExecutionDisabled')}
          </div>
        )}
      </MenuPopover>
    </Menu>
  );
}
