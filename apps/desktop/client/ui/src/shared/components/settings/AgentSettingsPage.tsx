import { useEffect } from 'react';
import { resolveEffectiveLeaderPersonaConfig, type ModelConfig } from '@closure/shared-contracts';
import { ModelAssignmentSections } from '../../../features/model-settings/ModelAssignmentSections';
import { Button, FluentIcon } from '../fluent';
import { resolveActivePersonaShortLabel } from '../../store/agentSettingsSlice';
import { useAppStore } from '../../store/appStore';
import { normalizeProjectPathForCompare } from '../../store/projectRunBusy';
import { SettingsPageHeader } from './SettingsCard';

/**
 * 「模型分工」设置页（导航 id 为 `agent`）：首屏直达「预设」与各写作/检索环节模型路由；
 * 右上角提供当前「对话搭档」状态胶囊，一键跳转独立「对话人设」设置页。
 */
type Props = {
  /** 带 vars 插值的 t（思考档位元信息用到 {limit}/{min}/{max} 插值）。 */
  t: (key: string, vars?: Record<string, string | number>) => string;
  modelConfig: ModelConfig;
  setModelConfig: (config: ModelConfig) => Promise<void>;
  /** 预设 apply/delete 后的配置重读（store 的 loadModelConfig——只读回不回写）。 */
  reloadConfig?: () => Promise<ModelConfig | void>;
  /** 跳转到「对话人设」分页。 */
  onOpenPersona?: () => void;
  /** 外部请求直达「增强生成与尺度策略」子页的递增令牌。 */
  enhancedFocusRequest?: number;
};

export function AgentSettingsPage({
  t,
  modelConfig,
  setModelConfig,
  reloadConfig,
  onOpenPersona,
  enhancedFocusRequest,
}: Props) {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const globalLeaderPersona = useAppStore((s) => s.globalLeaderPersona);
  const projectLeaderPersonaByPath = useAppStore((s) => s.projectLeaderPersonaByPath);
  const loadLeaderPersonaSettings = useAppStore((s) => s.loadLeaderPersonaSettings);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);

  useEffect(() => {
    void loadLeaderPersonaSettings(projectPath);
  }, [loadLeaderPersonaSettings, projectPath]);

  const normKey = projectPath ? normalizeProjectPathForCompare(projectPath) : null;
  const projectOverride = normKey ? projectLeaderPersonaByPath[normKey] : undefined;
  const activePersona =
    projectPath && projectOverride?.mode === 'override'
      ? resolveEffectiveLeaderPersonaConfig(globalLeaderPersona, projectOverride)
      : globalLeaderPersona;
  const personaShortName = resolveActivePersonaShortLabel(activePersona, t);

  const handleOpenPersona = () => {
    if (onOpenPersona) {
      onOpenPersona();
      return;
    }
    openSettingsSection('persona');
  };

  return (
    <div className="settings-page model-roles-page">
      <SettingsPageHeader
        title={t('settings.agent')}
        description={t('modelRoles.pageSubtitle')}
        actions={
          <Button
            size="small"
            appearance="secondary"
            className="leader-persona-jump-pill"
            icon={<FluentIcon name="sparkle" />}
            onClick={handleOpenPersona}
          >
            {t('overviewSetup.personaJumpPillLabel', { name: personaShortName })}
          </Button>
        }
      />
      <ModelAssignmentSections
        t={t}
        modelConfig={modelConfig}
        setModelConfig={setModelConfig}
        reloadConfig={reloadConfig}
        enhancedFocusRequest={enhancedFocusRequest}
      />
    </div>
  );
}
