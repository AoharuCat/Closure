import { LeaderPersonaCardGroup } from './LeaderPersonaCardGroup';

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
};

/**
 * 「对话人设」独立设置页（导航 id: `persona`）：
 * 承载工作台主 Agent 官方预设（可露希尔 / 琉璃幻梦 / 沉稳责编 / 温柔共创）、
 * 多套自定义人设库与白盒编辑面板、作者称呼及口癖互动浓度。
 */
export function PersonaSettingsPage({ t }: Props) {
  return (
    <div className="settings-page persona-settings-page">
      <LeaderPersonaCardGroup t={t} asPage />
    </div>
  );
}
