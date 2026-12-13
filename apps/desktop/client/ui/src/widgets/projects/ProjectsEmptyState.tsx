import { EmptyState } from '../../shared/components/EmptyState';
import { FluentIcon } from '../../shared/components/fluent';

type ProjectsEmptyStateProps = {
  title: string;
  hint: string;
  /** 新建 / 打开已在欢迎区作主操作；这里只在调用方显式传入时才重复给出。 */
  newLabel?: string;
  openLabel?: string;
  onNew?: () => void;
  onOpen?: () => void;
  /** 实景示范书快捷起步入口（空书架时把下半屏留白转化为温暖引导，M-P2-21）。 */
  showcaseLabel?: string;
  onOpenShowcase?: () => void;
  /** 星芒线稿：立绘所在屏的静态星芒预算（≤2）由调用方权衡，默认开。 */
  decorated?: boolean;
};

/** 项目列表空态：统一 `EmptyState`（design §6 / §7.3）。 */
export function ProjectsEmptyState({
  title,
  hint,
  newLabel,
  openLabel,
  onNew,
  onOpen,
  showcaseLabel,
  onOpenShowcase,
  decorated = true,
}: ProjectsEmptyStateProps) {
  const primary =
    onNew && newLabel
      ? { label: newLabel, onClick: onNew, icon: <FluentIcon name="add" /> }
      : onOpenShowcase && showcaseLabel
        ? { label: showcaseLabel, onClick: onOpenShowcase, icon: <FluentIcon name="sparkle" /> }
        : undefined;
  const secondary =
    onOpen && openLabel
      ? { label: openLabel, onClick: onOpen, icon: <FluentIcon name="openFolder" /> }
      : onNew && newLabel && onOpenShowcase && showcaseLabel
        ? { label: showcaseLabel, onClick: onOpenShowcase, icon: <FluentIcon name="sparkle" /> }
        : undefined;
  return (
    <EmptyState
      className="projects-empty"
      iconName="library"
      title={title}
      description={hint}
      decorated={decorated}
      primaryAction={primary}
      secondaryAction={secondary}
    />
  );
}
