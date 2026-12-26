import type { ParticipationGear } from '@closure/shared-contracts';
import { useShallow } from 'zustand/react/shallow';
import { Button, Tooltip } from '../../shared/components/fluent';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { AgentCocreationOverlays } from '../cocreation/AgentCocreationSlot';
import { AgentFluentIcon } from './fluentAgentIcons';
import './workbench-quick-controls.css';

interface GearOption {
  readonly gear: ParticipationGear;
  readonly labelKey: string;
  readonly labelFallback: string;
  readonly titleKey: string;
  readonly titleFallback: string;
}

const GEAR_OPTIONS: readonly GearOption[] = [
  {
    gear: 'hands_off',
    labelKey: 'agent.quickGear.handsOff',
    labelFallback: '全自动',
    titleKey: 'agent.quickGear.handsOffTitle',
    titleFallback: '连续写完后统一汇总验收清单，减少中途打断',
  },
  {
    gear: 'balanced',
    labelKey: 'agent.quickGear.balanced',
    labelFallback: '关键确认',
    titleKey: 'agent.quickGear.balancedTitle',
    titleFallback: '仅在主角安危、关键信息差或剧情转向时停下确认',
  },
  {
    gear: 'steer',
    labelKey: 'agent.quickGear.steer',
    labelFallback: '逐步把关',
    titleKey: 'agent.quickGear.steerTitle',
    titleFallback: '每场动笔前先向你确认走向，精细掌控节奏',
  },
  {
    gear: 'smart',
    labelKey: 'agent.quickGear.smart',
    labelFallback: '智能',
    titleKey: 'agent.quickGear.smartTitle',
    titleFallback: '由模型判断重点场景停下询问，其余顺畅连写',
  },
];

export function WorkbenchQuickControls({
  projectPath: overlayProjectPath,
  sessionId: overlaySessionId,
}: {
  projectPath?: string | null;
  sessionId?: string | null;
} = {}) {
  const {
    resolvedLocale,
    agentParticipationGear,
    setAgentParticipationGear,
    agentCreationMode,
    setAgentCreationMode,
    activeSessionRunning,
    agentViewReadonly,
    presetDraft,
    projectPath,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      agentParticipationGear: s.agentParticipationGear,
      setAgentParticipationGear: s.setAgentParticipationGear,
      agentCreationMode: s.agentCreationMode === true,
      setAgentCreationMode: s.setAgentCreationMode,
      activeSessionRunning: s.activeSessionRunning,
      agentViewReadonly: s.agentViewReadonly,
      presetDraft: s.presetDraft,
      projectPath: s.currentProject?.path,
    })),
  );
  const showToast = useToastStore((s) => s.showToast);
  const { tOr } = useI18n(resolvedLocale);

  if (agentViewReadonly) {
    return overlayProjectPath !== undefined ? (
      <AgentCocreationOverlays
        projectPath={overlayProjectPath ?? undefined}
        sessionId={overlaySessionId ?? undefined}
      />
    ) : null;
  }

  const handleSelectGear = (gear: ParticipationGear) => {
    if (gear === agentParticipationGear) return;
    setAgentParticipationGear(gear);
  };

  const handleLaunchCouncil = () => {
    if (!agentCreationMode && !activeSessionRunning) {
      void setAgentCreationMode(true);
    }
    const promptTemplate = tOr(
      'agent.quickCouncil.promptTemplate',
      '请召开 PlotCouncil 多模型剧情议会，从冲突张力、人物动机、信息差与读者追读感几个视角讨论以下问题：\n\n议题：',
    );
    presetDraft(promptTemplate);
    showToast(
      tOr('agent.quickCouncil.readyToast', '已开启多模型模式并填入议会模板，补充议题后即可发送'),
      'info',
    );
  };

  return (
    <>
      {overlayProjectPath !== undefined && (
        <AgentCocreationOverlays
          projectPath={overlayProjectPath ?? undefined}
          sessionId={overlaySessionId ?? undefined}
        />
      )}
      <div
        className="wb-quick-controls"
        data-testid="workbench-quick-controls"
        aria-label={tOr('agent.quickControls.ariaLabel', '快捷创作控制')}
      >
        <div
          className="wb-quick-gear-capsule"
          role="group"
          aria-label={tOr('agent.quickGear.groupAriaLabel', '批量连写参与档位')}
        >
          {GEAR_OPTIONS.map((opt) => {
            const active = agentParticipationGear === opt.gear;
            const label = tOr(opt.labelKey, opt.labelFallback);
            const title = tOr(opt.titleKey, opt.titleFallback);
            return (
              <Tooltip key={opt.gear} label={title} placement="top">
                <Button
                  type="button"
                  appearance="subtle"
                  size="small"
                  className={`wb-quick-gear-btn${active ? ' is-active' : ''}`}
                  aria-pressed={active}
                  data-gear={opt.gear}
                  data-testid={`workbench-gear-${opt.gear}`}
                  onClick={() => handleSelectGear(opt.gear)}
                >
                  {label}
                </Button>
              </Tooltip>
            );
          })}
        </div>

        <Tooltip
          label={tOr(
            'agent.quickCouncil.title',
            '开启多模型讨论模式，并填入 PlotCouncil 剧情议会模板',
          )}
          placement="top"
        >
          <Button
            type="button"
            appearance="subtle"
            size="small"
            className={`wb-quick-council-btn${agentCreationMode ? ' is-active' : ''}`}
            icon={<AgentFluentIcon name="groups" />}
            disabled={!projectPath}
            data-testid="workbench-quick-council-btn"
            onClick={handleLaunchCouncil}
          >
            {tOr('agent.quickCouncil.label', '多模型议会')}
          </Button>
        </Tooltip>
      </div>
    </>
  );
}
