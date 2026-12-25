import { Sparkle, StaggerGroup } from '../../shared/components/motion';
import { AgentAvatar } from './AgentAvatar';
import { Button } from '../../shared/components/fluent';

/**
 * 09-29 UI 美化 W3（design §7.2 / PRD R4.4）：新会话空态欢迎卡——头像 + 问候 + 阶段文案 +
 * 快捷建议 chip。**只换外观**：阶段判定（`emptyPhase`：loading / manuscript / outline /
 * brief）与 chip 行为（`sendAgentMessage(chip 文案)`，普通用户消息通道）全部沿用
 * AgentMessages 既有逻辑，由调用方传入；本组件零 store 读取、零新 AI 逻辑。
 *
 * 结构契约（既有测试护栏）：根节点保留 `.agent-messages-empty`；chip 是 `button.agent-empty-chip`
 * 且是卡内唯一的按钮（`within(empty).getAllByRole('button')` 计数即 chip 数）；loading 阶段零 chip。
 * 点缀预算（design §6）：欢迎卡头像 ≤ 1、静态星芒 1 处；chip 用 `StaggerGroup` 错峰入场
 *（减少动态效果下直接终态）。
 */
export type AgentWelcomeProps = {
  /** 当前界面语言（热切语言时重建 StaggerGroup，防止 PresenceGroup 残留上一语种的退出态快捷词按钮）。 */
  locale?: string;
  /** 问候（i18n 已解析）。 */
  greeting: string;
  /** 阶段标题（既有 emptyTitle / emptyPhase*Title）。 */
  title: string;
  /** 阶段说明（既有 emptyHint / 章节数 / 大纲提示）；loading 阶段为空。 */
  hint?: string;
  chips: string[];
  onChip: (chip: string) => void;
};

export function AgentWelcome({ locale, greeting, title, hint, chips, onChip }: AgentWelcomeProps) {
  return (
    <div className="agent-messages-empty closure-agent-welcome">
      <div className="closure-agent-welcome__art" aria-hidden="true">
        <AgentAvatar size="lg" status="idle" />
        <Sparkle className="closure-agent-welcome__sparkle" variant="filled" size="sm" />
      </div>
      <p className="closure-agent-welcome__greeting">{greeting}</p>
      <p className="agent-messages-empty-title">{title}</p>
      {hint ? <p className="closure-agent-welcome__hint">{hint}</p> : null}
      {chips.length > 0 && (
        <div className="agent-messages-empty-chips">
          <StaggerGroup key={locale ?? 'default'}>
            {chips.map((chip, index) => (
              <Button
                appearance="transparent"
                size="small"
                key={index}
                type="button"
                className="agent-empty-chip"
                onClick={() => onChip(chip)}
              >
                {chip}
              </Button>
            ))}
          </StaggerGroup>
        </div>
      )}
    </div>
  );
}
