/**
 * W4（09-29 ui-fluent-acg-refresh，design §7.3 / §6.1）：项目选择页外观契约。
 *
 * - 时段问候、文字封面（首字 + 稳定渐变预设）纯函数；
 * - 欢迎区：立绘开 → 精英一 hero；立绘关 → logo 角标退路（布局类切换，不塌）；
 * - 星芒预算：立绘所在屏静态星芒 ≤2（空态线稿星芒只在立绘关闭时保留）；
 * - 卡片：文字封面 / 封面图 / 封面加载失败回落；键盘 Shift+F10 菜单行为不变。
 *
 * Run: `cd apps/desktop/client/ui && npx vitest run test/projectsPageVisual.test.tsx`
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectsPage } from '../src/pages/projects/ProjectsPage';
import { greetingKey, greetingPeriod } from '../src/pages/projects/greeting';
import { useAppStore } from '../src/shared/store/appStore';
import { ProjectCard } from '../src/widgets/projects/ProjectCard';
import { ProjectsWelcome } from '../src/widgets/projects/ProjectsWelcome';
import {
  COVER_PRESET_COUNT,
  coverInitial,
  coverPresetIndex,
} from '../src/widgets/projects/projectCover';

afterEach(() => cleanup());

describe('greeting', () => {
  it('按本地小时分早上 / 下午 / 晚上（凌晨归晚上）', () => {
    expect(greetingPeriod(5)).toBe('morning');
    expect(greetingPeriod(11)).toBe('morning');
    expect(greetingPeriod(12)).toBe('afternoon');
    expect(greetingPeriod(17)).toBe('afternoon');
    expect(greetingPeriod(18)).toBe('evening');
    expect(greetingPeriod(0)).toBe('evening');
    expect(greetingPeriod(4)).toBe('evening');
    expect(greetingKey(9)).toBe('projects.greetingMorning');
    expect(greetingKey(15)).toBe('projects.greetingAfternoon');
    expect(greetingKey(22)).toBe('projects.greetingEvening');
  });
});

describe('projectCover', () => {
  it('首字按码点取、拉丁转大写、空名为空串', () => {
    expect(coverInitial('  星海旅人')).toBe('星');
    expect(coverInitial('moonlight')).toBe('M');
    expect(coverInitial('𠀋字')).toBe('𠀋');
    expect(coverInitial('   ')).toBe('');
  });

  it('渐变预设按 key 稳定且落在预设范围内', () => {
    const keys = ['C:\\Projects\\A', 'C:\\Projects\\B', '/home/u/novel', ''];
    for (const key of keys) {
      const index = coverPresetIndex(key);
      expect(index).toBe(coverPresetIndex(key));
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(COVER_PRESET_COUNT);
    }
  });
});

describe('ProjectsWelcome', () => {
  const props = {
    greeting: 'Good morning',
    subtitle: 'What shall we write today?',
    newLabel: 'New Project',
    openLabel: 'Open Project',
  };

  it('立绘开：右侧渲染精英一 hero，主操作为 primary 新建 + secondary 打开', () => {
    useAppStore.setState({ showPortraits: true } as any);
    const onNew = vi.fn();
    const onOpen = vi.fn();
    const { container } = render(<ProjectsWelcome {...props} onNew={onNew} onOpen={onOpen} />);

    const section = screen.getByRole('region', { name: 'Good morning' });
    expect(section.classList.contains('projects-welcome--portrait')).toBe(true);
    expect(screen.getByRole('heading', { level: 1, name: 'Good morning' })).toBeTruthy();

    const art = container.querySelector('.projects-welcome-art') as HTMLElement;
    expect(art.getAttribute('aria-hidden')).toBe('true');
    const portrait = art.querySelector('img[data-portrait="e1"]');
    expect(portrait).not.toBeNull();
    expect(portrait!.classList.contains('closure-portrait--hero')).toBe(true);
    expect(portrait!.classList.contains('projects-welcome-portrait')).toBe(true);
    expect(art.querySelector('.projects-welcome-logo')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'New Project' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open Project' }));
    expect(onNew).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('立绘关：退回 ≤96px logo 角标，欢迎区切到 logo 布局（不塌）', () => {
    useAppStore.setState({ showPortraits: false } as any);
    const { container } = render(<ProjectsWelcome {...props} onNew={vi.fn()} onOpen={vi.fn()} />);

    const section = screen.getByRole('region', { name: 'Good morning' });
    expect(section.classList.contains('projects-welcome--logo')).toBe(true);
    const art = container.querySelector('.projects-welcome-art') as HTMLElement;
    expect(art.querySelector('img[data-portrait]')).toBeNull();
    const logo = art.querySelector('img.projects-welcome-logo');
    expect(logo).not.toBeNull();
    expect(logo!.getAttribute('alt')).toBe('');
    // 主操作不受立绘开关影响。
    expect(screen.getByRole('button', { name: 'New Project' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open Project' })).toBeTruthy();
  });
});

describe('ProjectCard', () => {
  const baseProject = {
    projectId: '00001',
    name: 'moonlight',
    path: 'C:\\Projects\\moonlight',
    type: 'novel' as const,
  };

  it('无封面：渐变文字封面（首字，装饰隐藏）；名称 / 类型 / 路径进入卡片', () => {
    const { container } = render(
      <ProjectCard
        project={baseProject}
        typeLabel="Novel"
        onOpen={vi.fn()}
        onMenuRequest={vi.fn()}
      />,
    );
    const card = screen.getByRole('button', { name: /moonlight/ });
    const cover = container.querySelector('.projects-card-cover') as HTMLElement;
    expect(cover.getAttribute('aria-hidden')).toBe('true');
    expect(cover.classList.contains('projects-card-cover--text')).toBe(true);
    expect(cover.dataset.coverPreset).toBe(String(coverPresetIndex(baseProject.path)));
    expect(within(cover).getByText('M')).toBeTruthy();
    expect(within(card).getByText('Novel')).toBeTruthy();
    expect(within(card).getByText(baseProject.path).getAttribute('title')).toBe(baseProject.path);
  });

  it('有封面：显示封面图；加载失败回落到文字封面', () => {
    const { container } = render(
      <ProjectCard
        project={{ ...baseProject, coverImage: 'C:\\Projects\\moonlight\\cover.png' }}
        typeLabel="Novel"
        onOpen={vi.fn()}
        onMenuRequest={vi.fn()}
      />,
    );
    const img = container.querySelector('img.projects-card-cover-img') as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.getAttribute('src')).toBe('orison-file:///C:/Projects/moonlight/cover.png');
    fireEvent.error(img);
    expect(container.querySelector('img.projects-card-cover-img')).toBeNull();
    expect(container.querySelector('.projects-card-cover--text')).not.toBeNull();
  });

  it('键盘 Shift+F10 / ContextMenu 仍请求菜单（外观改版不动交互）', () => {
    const onMenuRequest = vi.fn();
    render(
      <ProjectCard
        project={baseProject}
        typeLabel="Novel"
        onOpen={vi.fn()}
        onMenuRequest={onMenuRequest}
      />,
    );
    const card = screen.getByRole('button', { name: /moonlight/ });
    fireEvent.keyDown(card, { key: 'F10', shiftKey: true });
    fireEvent.keyDown(card, { key: 'ContextMenu' });
    expect(onMenuRequest).toHaveBeenCalledTimes(2);
    expect(onMenuRequest.mock.calls[0][0]).toEqual(baseProject);
  });
});

describe('ProjectsPage 外观', () => {
  beforeEach(() => {
    localStorage.clear();
    // 无 pathExists → 页面不做刷新扫描，只渲染缓存列表。
    (window as any).closureDesktop = {};
    useAppStore.setState({
      resolvedLocale: 'en-US',
      currentProject: null,
      recentProjects: [],
    } as any);
  });

  it('背景色块层纯装饰：aria-hidden，色块 class 带 closure- 前缀（命中减少动态效果总闸）', () => {
    useAppStore.setState({ showPortraits: true } as any);
    const { container } = render(<ProjectsPage />);
    const ambient = container.querySelector('.projects-ambient') as HTMLElement;
    expect(ambient.getAttribute('aria-hidden')).toBe('true');
    const blobs = ambient.querySelectorAll('span');
    expect(blobs.length).toBeGreaterThanOrEqual(2);
    expect(blobs.length).toBeLessThanOrEqual(3);
    blobs.forEach((blob) => expect(blob.className).toMatch(/\bclosure-projects-blob\b/));
  });

  it('空列表 → 统一 EmptyState；立绘开时整屏静态星芒 ≤2', () => {
    useAppStore.setState({ showPortraits: true } as any);
    const { container } = render(<ProjectsPage />);
    expect(screen.getByRole('group', { name: 'No projects yet' })).toBeTruthy();
    expect(container.querySelector('.closure-empty-state.projects-empty')).not.toBeNull();
    expect(container.querySelector('img[data-portrait="e1"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-sparkle]').length).toBeLessThanOrEqual(2);
  });

  it('立绘关：logo 退路 + 空态恢复星芒线稿（非立绘屏预算 ≤3）', () => {
    useAppStore.setState({ showPortraits: false } as any);
    const { container } = render(<ProjectsPage />);
    expect(container.querySelector('img[data-portrait]')).toBeNull();
    expect(container.querySelector('.projects-welcome-logo')).not.toBeNull();
    const sparkles = container.querySelectorAll('[data-sparkle]').length;
    expect(sparkles).toBeGreaterThan(2);
    expect(sparkles).toBeLessThanOrEqual(3);
  });

  it('有项目：新建 / 打开只在欢迎区出现一次，网格只放项目卡', () => {
    useAppStore.setState({
      showPortraits: true,
      recentProjects: [
        { projectId: '00001', name: 'Alpha', path: 'C:\\P\\Alpha', type: 'novel' },
        { projectId: '00002', name: 'Beta', path: 'C:\\P\\Beta', type: 'script' },
      ],
    } as any);
    const { container } = render(<ProjectsPage />);
    expect(screen.getAllByRole('button', { name: 'New Project' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Open Project' })).toHaveLength(1);
    const grid = container.querySelector('.projects-grid') as HTMLElement;
    expect(grid.querySelectorAll('.projects-card')).toHaveLength(2);
    expect(within(grid).queryByRole('button', { name: 'New Project' })).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'My Projects' })).toBeTruthy();
  });
});
