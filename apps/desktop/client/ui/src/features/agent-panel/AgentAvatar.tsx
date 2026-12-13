import logoUrl from '../../assets/logo.png';
import { PresenceBadge } from '../../shared/components/fluent';
import type { AgentAvatarStatus } from './agentAvatarStatus';

/**
 * 09-29 UI 美化 W3（design §6 / §7.2）：助手头像——`assets/logo.png`（可露希尔）圆形裁切 +
 * `accent → accent-2` 锥形渐变状态光环。纯展示：`aria-hidden`（状态语义由旁边的状态文字
 * 承载，头像本身不进读屏）。
 *
 * - `status`：光环配色（idle 淡环 / thinking 渐变环 / awaiting 渐变环 + 静态提示点 /
 *   error 错误色环）；取值见 `deriveAgentAvatarStatus`。
 * - `breathing`：光环呼吸（`closure-breathe` 循环）。只有调用方判定「本屏没有别的持续
 *   循环动画」时才打开（R3.4：长任务期间同屏最多一处循环动画——流式光标在闪时头像静止）。
 *   减少动态效果下由 motion.css 总闸即时化（class 含 closure-）。
 * - `size`：sm 20px（消息身份行 / 思考占位）、md 28px（面板头部）、lg 48px（欢迎卡）。
 */
export type AgentAvatarSize = 'sm' | 'md' | 'lg';

export type AgentAvatarProps = {
  status?: AgentAvatarStatus;
  breathing?: boolean;
  size?: AgentAvatarSize;
  className?: string;
};

export function AgentAvatar({
  status = 'idle',
  breathing = false,
  size = 'md',
  className,
}: AgentAvatarProps) {
  const classes = [
    'closure-agent-avatar',
    `closure-agent-avatar--${size}`,
    `closure-agent-avatar--${status}`,
    breathing ? 'closure-agent-avatar--breathing' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <span className={classes} data-status={status} aria-hidden="true">
      <span className="closure-agent-avatar__halo" />
      <img
        className="closure-agent-avatar__img"
        src={logoUrl}
        alt=""
        draggable={false}
        decoding="async"
      />
      {status === 'awaiting' && (
        <PresenceBadge
          size="extra-small"
          status="away"
          className="closure-agent-avatar__dot"
          aria-hidden="true"
        />
      )}
    </span>
  );
}
