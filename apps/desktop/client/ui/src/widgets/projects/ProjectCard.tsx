import { useState } from 'react';
import type { ProjectMeta } from '../../shared/store/appStore';
import { Button, FluentIcon, useRestoreFocusTarget } from '../../shared/components/fluent';
import { resolveProjectCoverUrl } from '../../shared/utils/projectCoverUrl';
import { coverInitial, coverPresetIndex } from './projectCover';

type ProjectCardProps = {
  project: ProjectMeta;
  typeLabel: string;
  moreLabel?: string;
  onOpen: (project: ProjectMeta) => void;
  onMenuRequest: (project: ProjectMeta, x: number, y: number) => void;
  contextActive?: boolean;
};

/**
 * 最近项目卡片（design §7.3）：16:10 封面区（封面图 / 预设渐变 + 书名首字）+ 名称 + 类型 + 路径
 * + 常驻低饱和右上角三点菜单触发器（无嵌套按钮，M-P2-23）。
 * 交互（打开、右键、ContextMenu / Shift+F10、焦点恢复标记）与改版前逐字一致。
 */
export function ProjectCard({
  project,
  typeLabel,
  moreLabel,
  onOpen,
  onMenuRequest,
  contextActive = false,
}: ProjectCardProps) {
  const confirmFocusTarget = useRestoreFocusTarget();
  // 记住加载失败的那张封面（而非布尔）：封面路径变更后自动重新尝试。
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const coverUrl = resolveProjectCoverUrl(project.path, project.coverImage);
  const showImage = Boolean(coverUrl) && coverUrl !== failedCover;
  const initial = coverInitial(project.name);
  return (
    <div className="projects-card-shell">
      <Button
        {...confirmFocusTarget}
        appearance="subtle"
        className={`projects-card${contextActive ? ' is-context-active' : ''}`}
        onClick={() => onOpen(project)}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.focus();
          onMenuRequest(project, event.clientX, event.clientY);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenuRequest(
            project,
            rect.left + Math.min(rect.width / 2, 48),
            rect.top + Math.min(rect.height / 2, 48),
          );
        }}
      >
        <span
          className={`projects-card-cover${showImage ? '' : ' projects-card-cover--text'}`}
          data-cover-preset={showImage ? undefined : coverPresetIndex(project.path)}
          aria-hidden="true"
        >
          {showImage && coverUrl ? (
            <img
              src={coverUrl}
              alt=""
              className="projects-card-cover-img"
              draggable={false}
              onError={() => setFailedCover(coverUrl)}
            />
          ) : initial ? (
            <span className="projects-card-cover-letter">{initial}</span>
          ) : (
            <FluentIcon name="book" className="projects-card-cover-icon" />
          )}
        </span>
        <span className="projects-card-body">
          <span className="projects-card-name">{project.name}</span>
          <span className="projects-card-meta">
            <span className="projects-card-type">{typeLabel}</span>
            <span className="projects-card-path" title={project.path}>
              {project.path}
            </span>
          </span>
        </span>
      </Button>
      <Button
        type="button"
        size="small"
        appearance="subtle"
        className="projects-card-more-btn"
        icon={<FluentIcon name="more" />}
        aria-label={moreLabel || 'More actions'}
        title={moreLabel || 'More actions'}
        onClick={(event) => {
          event.stopPropagation();
          const rect = event.currentTarget.getBoundingClientRect();
          onMenuRequest(project, rect.right, rect.bottom + 4);
        }}
      />
    </div>
  );
}
