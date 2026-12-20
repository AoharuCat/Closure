/**
 * Story 8.6 R8：NewProjectDialog 表单退役——structure_pattern 选择行删除，
 * creativeBrief 组装统一 `{rawRequirement: 项目名}`（真灵感待冷启动对话补）。
 * 2026-08-20 dogfood：项目类型行同退役（恒 novel；script 创建路径随选项消失，'script'
 * 仍是 schema 合法历史值）。同日 overlay 误关修复回归——从对话框内拖选文字、在遮罩上
 * 释放 → 不得关闭（dogfood 实录：选中项目名即丢输入）；纯遮罩按下+释放 → 关闭。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewProjectDialog } from '../src/shared/components/NewProjectDialog';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

const HERE = dirname(fileURLToPath(import.meta.url));

declare global {
  interface Window {
    closureDesktop: any;
  }
}

const saveProjectMeta = vi.fn();
const openProject = vi.fn();
const onClose = vi.fn();
const pickProjectParent = vi.fn();

beforeEach(() => {
  document.documentElement.dataset.motion = 'reduced';
  saveProjectMeta.mockReset().mockResolvedValue({ ok: true });
  openProject.mockReset().mockResolvedValue({ opened: true });
  onClose.mockReset();
  pickProjectParent.mockReset().mockResolvedValue(null);
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'zh-CN',
    openProject,
  } as any);
  (globalThis as any).window = globalThis as any;
  (window as any).closureDesktop = {
    project: {
      createProjectDirectory: vi.fn(async () => '/base/MyNovel'),
      pickProjectDirectory: vi.fn(async () => null),
      pickProjectParent,
      pickCoverImage: vi.fn(async () => null),
      copyCoverImage: vi.fn(async () => undefined),
      ensureProjectRegistration: vi.fn(async () => ({ projectId: 'p1' })),
      saveProjectMeta,
    },
  };
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  vi.restoreAllMocks();
});

async function createProject(name: string) {
  render(<NewProjectDialog onClose={onClose} />);
  const nameInput = screen.getByPlaceholderText('项目名称');
  await userEvent.type(nameInput, name);
  await userEvent.click(screen.getByRole('button', { name: '创建' }));
  // handleCreate is async — flush microtasks (IPC mocks resolve immediately).
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * 模态遮罩定位（CR-09-27-fluent2-shell-20：弃 `fui-DialogSurface__backdrop` 私有类名
 * 查询）。锚定公开契约：role="dialog" 的 surface 前一个兄弟即 modal 遮罩（aria-hidden，
 * Fluent DialogSurface portal 顺序 [backdrop, surface]）；遮罩可能被 motion 包裹一层，
 * 故向内下探到 aria-hidden 节点。Fluent 遮罩的 onClick 即关闭通道，指针事件须落在该
 * 元素上才能驱动真实的 backdropClick 行为。
 */
function modalBackdrop(): HTMLElement {
  let node: Element | null = screen.getByRole('dialog').previousElementSibling;
  while (
    node &&
    node.getAttribute('aria-hidden') !== 'true' &&
    !node.querySelector('[aria-hidden="true"]')
  ) {
    node = node.previousElementSibling;
  }
  if (!node) throw new Error('Fluent dialog backdrop not found next to role=dialog surface');
  return node.querySelector<HTMLElement>('[aria-hidden="true"]') ?? (node as HTMLElement);
}

describe('NewProjectDialog 表单退役', () => {
  it('表单无 structure_pattern 与项目类型选择行（选项均不渲染）', () => {
    render(<NewProjectDialog onClose={onClose} />);
    expect(screen.queryByText('结构 pattern')).toBeNull();
    expect(screen.queryByText(/空白起步/)).toBeNull();
    expect(screen.queryByText(/锚点单线/)).toBeNull();
    expect(screen.queryByText(/总分总莲花/)).toBeNull();
    expect(screen.queryByText('项目类型')).toBeNull();
    expect(screen.queryByRole('button', { name: '小说' })).toBeNull();
    expect(screen.queryByRole('button', { name: '剧本' })).toBeNull();
  });

  it('创建 → 默认选中「骨架先行」并向 saveProjectMeta 传入 creativePreferences', async () => {
    await createProject('我的小说');
    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    const meta = saveProjectMeta.mock.calls[0][1];
    expect(meta.type).toBe('novel');
    expect(meta.creativeBrief).toEqual({ rawRequirement: '我的小说' });
    expect(meta.creativeBrief.structure_pattern).toBeUndefined();
    expect(meta.creativePreferences).toEqual({
      outline_depth: 'volume',
      arc_timing: 'upfront',
      world_depth: 'shell',
      character_depth: 'framework',
      post_write_depth: 'adaptive',
    });
    expect(openProject).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('可切换「轻装上阵 / 深谋远虑 / 稍后再定」工作方式档位', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    const nameInput = screen.getByPlaceholderText('项目名称');
    await userEvent.type(nameInput, '测试作品');

    await userEvent.click(screen.getByRole('radio', { name: '深谋远虑' }));
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    expect(saveProjectMeta.mock.calls[0][1].creativePreferences).toEqual({
      outline_depth: 'chapter',
      arc_timing: 'upfront',
      world_depth: 'upfront',
      character_depth: 'full',
      post_write_depth: 'full',
    });
  });

  it('选择「稍后再定」时不向 saveProjectMeta 传 creativePreferences', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    const nameInput = screen.getByPlaceholderText('项目名称');
    await userEvent.type(nameInput, '留白作品');

    await userEvent.click(screen.getByRole('radio', { name: '稍后再定' }));
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    expect(saveProjectMeta.mock.calls[0][1].creativePreferences).toBeUndefined();
  });

  it('写后记忆同步（post_write_depth）默认折叠在高级创建选项内、展开后两档随工作方式预设联动且手动点击后不再被覆盖', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    expect(screen.queryByRole('radio', { name: '完整同步' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '智能分档' })).toBeNull();

    const advancedToggle = screen.getByRole('button', { name: /高级创建选项（可选）/ });
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(advancedToggle);
    expect(advancedToggle.getAttribute('aria-expanded')).toBe('true');

    const fullRadio = screen.getByRole('radio', { name: '完整同步' });
    const adaptiveRadio = screen.getByRole('radio', { name: '智能分档' });

    // 默认骨架先行 → 推荐智能分档
    expect(adaptiveRadio.getAttribute('aria-checked')).toBe('true');
    expect(fullRadio.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText(/成稿记录同样完整/)).toBeTruthy();
    expect(screen.queryByText(/全量五轴/)).toBeNull();
    expect(screen.queryByText(/15 项落盘目标/)).toBeNull();

    // 切至深谋远虑 → 自动联动为完整同步
    await userEvent.click(screen.getByRole('radio', { name: '深谋远虑' }));
    expect(fullRadio.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByText(/全面核对人物状态、伏笔与世界观变化/)).toBeTruthy();

    // 切至轻装上阵 → 自动联动为智能分档
    await userEvent.click(screen.getByRole('radio', { name: '轻装上阵' }));
    expect(adaptiveRadio.getAttribute('aria-checked')).toBe('true');

    // 切至稍后再定 → 自动联动为完整同步
    await userEvent.click(screen.getByRole('radio', { name: '稍后再定' }));
    expect(fullRadio.getAttribute('aria-checked')).toBe('true');

    // 手动点击覆盖为智能分档后，后续切换工作方式不再覆写写后同步档位
    await userEvent.click(adaptiveRadio);
    expect(adaptiveRadio.getAttribute('aria-checked')).toBe('true');
    await userEvent.click(screen.getByRole('radio', { name: '深谋远虑' }));
    expect(adaptiveRadio.getAttribute('aria-checked')).toBe('true');

    await userEvent.type(screen.getByPlaceholderText('项目名称'), '手动覆写作品');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    expect(saveProjectMeta.mock.calls[0][1].creativePreferences).toEqual({
      outline_depth: 'chapter',
      arc_timing: 'upfront',
      world_depth: 'upfront',
      character_depth: 'full',
      post_write_depth: 'adaptive',
    });
  });

  it('选择「稍后再定」但手动指定写后同步档位时，仅写入 { post_write_depth }', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    await userEvent.type(screen.getByPlaceholderText('项目名称'), '稍后再定配档');
    await userEvent.click(screen.getByRole('radio', { name: '稍后再定' }));
    await userEvent.click(screen.getByRole('button', { name: /高级创建选项（可选）/ }));
    await userEvent.click(screen.getByRole('radio', { name: '智能分档' }));
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await Promise.resolve();
    await Promise.resolve();

    expect(saveProjectMeta).toHaveBeenCalledTimes(1);
    expect(saveProjectMeta.mock.calls[0][1].creativePreferences).toEqual({
      post_write_depth: 'adaptive',
    });
  });
});

describe('overlay 误关（useOverlayDismiss 回归）', () => {
  it('从输入框拖选、在遮罩上释放 → 不关闭，输入保留', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    const nameInput = screen.getByPlaceholderText('项目名称');
    await userEvent.type(nameInput, '长标题小说名');
    const overlay = modalBackdrop();
    await userEvent.pointer([
      { keys: '[MouseLeft>]', target: nameInput },
      { keys: '[/MouseLeft]', target: overlay },
    ]);
    expect(onClose).not.toHaveBeenCalled();
    expect((nameInput as HTMLInputElement).value).toBe('长标题小说名');
  });

  it('纯遮罩点击（按下与释放均在遮罩上）→ 关闭', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    const overlay = modalBackdrop();
    await userEvent.pointer([
      { keys: '[MouseLeft>]', target: overlay },
      { keys: '[/MouseLeft]', target: overlay },
    ]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('NewProjectDialog 焦点、紧凑横向封面与纵向弹性布局契约', () => {
  it('初次打开时焦点自动落在「项目名称」输入框，而非右上角关闭按钮', () => {
    render(<NewProjectDialog onClose={onClose} />);
    const nameInput = screen.getByPlaceholderText('项目名称');
    const closeBtn = document.querySelector<HTMLElement>('.closure-dialog-close-btn');
    expect(closeBtn).not.toBeNull();
    expect(document.activeElement).toBe(nameInput);
    expect(document.activeElement).not.toBe(closeBtn);
  });

  it('紧凑横向封面卡片支持选取预览与移除重置', async () => {
    (window as any).closureDesktop.project.pickCoverImage.mockResolvedValueOnce('/mock/cover.png');
    render(<NewProjectDialog onClose={onClose} />);

    const coverGroup = screen.getByRole('group', { name: /封面图/ });
    expect(coverGroup.classList.contains('new-project-cover-row')).toBe(true);

    await userEvent.click(screen.getByRole('button', { name: '选择封面图片' }));
    const previewImg = screen.getByAltText('封面图') as HTMLImageElement;
    expect(previewImg.getAttribute('src')).toBe('orison-file:///mock/cover.png');
    expect(screen.queryByRole('button', { name: '选择封面图片' })).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '删除' }));
    expect(screen.queryByAltText('封面图')).toBeNull();
    expect(screen.getByRole('button', { name: '选择封面图片' })).toBeTruthy();
  });

  it('封面路径含 # / ? / % 时按段编码生成合法 orison-file:/// URL（防裂图）', async () => {
    (window as any).closureDesktop.project.pickCoverImage.mockResolvedValueOnce(
      'C:\\Books\\封面 #1\\100%?draft.png',
    );
    render(<NewProjectDialog onClose={onClose} />);

    await userEvent.click(screen.getByRole('button', { name: '选择封面图片' }));
    const previewImg = screen.getByAltText('封面图') as HTMLImageElement;
    expect(previewImg.getAttribute('src')).toBe(
      'orison-file:///C:/Books/%E5%B0%81%E9%9D%A2%20%231/100%25%3Fdraft.png',
    );
  });

  it('CSS 纵向弹性契约锁：DialogSurface/DialogBody/DialogContent 限高内滚，杜绝 DialogActions 悬空脱落', () => {
    const topbarCss = readFileSync(resolve(HERE, '../src/shared/styles/layout/topbar.css'), 'utf8');
    const projectsCss = readFileSync(
      resolve(HERE, '../src/shared/styles/layout/projects.css'),
      'utf8',
    );

    expect(topbarCss).toMatch(
      /\.fui-DialogSurface\.closure-global-dialog\s*\{[^}]*display:\s*flex;/,
    );
    expect(topbarCss).toMatch(
      /\.fui-DialogSurface\.closure-global-dialog\s*\{[^}]*flex-direction:\s*column;/,
    );
    expect(topbarCss).toMatch(
      /\.fui-DialogSurface\.closure-global-dialog\s*\{[^}]*max-height:\s*min\(86vh,\s*820px\);/,
    );
    expect(topbarCss).toMatch(
      /\.fui-DialogSurface\.closure-global-dialog\s*\{[^}]*overflow:\s*hidden;/,
    );

    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s*>\s*\.fui-DialogBody\.fui-DialogBody\s*\{[^}]*min-height:\s*0;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s*>\s*\.fui-DialogBody\.fui-DialogBody\s*\{[^}]*max-height:\s*100%;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s*>\s*\.fui-DialogBody\.fui-DialogBody\s*\{[^}]*overflow:\s*hidden;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s*>\s*\.fui-DialogBody\.fui-DialogBody\s*\{[^}]*grid-template-rows:\s*auto\s+minmax\(0,\s*1fr\)\s+auto;/,
    );

    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s+\.fui-DialogContent\.fui-DialogContent\s*\{[^}]*min-height:\s*0;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s+\.fui-DialogContent\.fui-DialogContent\s*\{[^}]*overflow-y:\s*auto;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s*>\s*\.fui-DialogBody\s*>\s*\.fui-DialogContent\.fui-DialogContent\s*\{[^}]*overflow-x:\s*hidden;/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s+\.fui-DialogActions\.fui-DialogActions\s*\{[^}]*width:\s*auto;/,
    );
    expect(topbarCss).toMatch(
      /:where\(\.closure-global-dialog\)\s*>\s*\.fui-DialogBody\.fui-DialogBody\s*\{[^}]*row-gap:\s*var\(--space-lg\);/,
    );
    expect(topbarCss).toMatch(
      /:where\(\.closure-global-dialog\)\s+\.fui-DialogActions\.fui-DialogActions\s*\{[^}]*justify-content:\s*flex-end;/,
    );
    expect(topbarCss).toMatch(
      /\.fui-DialogTitle__action\s+\.fui-Button\[data-fui-focus-visible\]:not\(:focus-visible\)/,
    );
    expect(topbarCss).toMatch(
      /\.closure-global-dialog\s+\.fui-Button\[data-fui-focus-visible\]:focus-visible/,
    );

    expect(projectsCss).toMatch(
      /\.closure-global-dialog\.new-project-dialog\.new-project-dialog\s*\{[^}]*width:\s*min\(600px,\s*calc\(100vw\s*-\s*2rem\)\);/,
    );
    expect(projectsCss).toMatch(/\.new-project-top-grid\s*\{[^}]*display:\s*grid;/);
    expect(projectsCss).toMatch(/\.new-project-cover-row\s*\{[^}]*display:\s*flex;/);
  });

  it('新建位置选择：取消保留原值，选中父目录更新位置并传给 createProjectDirectory', async () => {
    render(<NewProjectDialog onClose={onClose} />);
    const locationButton = screen.getByRole('button', { name: '存储位置' });

    await userEvent.click(locationButton);
    expect(pickProjectParent).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle('默认项目目录')).toBeTruthy();

    pickProjectParent.mockResolvedValueOnce('D:\\novelWorkspace');
    await userEvent.click(locationButton);
    expect(screen.getByDisplayValue('D:\\novelWorkspace')).toBeTruthy();

    await userEvent.type(screen.getByPlaceholderText('项目名称'), '外部目录小说');
    await userEvent.click(screen.getByRole('button', { name: '创建' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(window.closureDesktop.project.createProjectDirectory).toHaveBeenCalledWith(
      'D:\\novelWorkspace',
      '外部目录小说',
    );
  });

  it('新建位置被拒时以 toast 显示原因、保留原值且不进入创建流程', async () => {
    pickProjectParent.mockRejectedValueOnce(new Error('Chosen location cannot be a drive root'));
    render(<NewProjectDialog onClose={onClose} />);
    await userEvent.click(screen.getByRole('button', { name: '存储位置' }));
    await Promise.resolve();

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.level).toBe('error');
    expect(toasts[0]?.message).toContain('该文件夹不能用作项目位置');
    expect(toasts[0]?.message).toContain('Chosen location cannot be a drive root');
    expect(screen.getByTitle('默认项目目录')).toBeTruthy();
    expect(window.closureDesktop.project.createProjectDirectory).not.toHaveBeenCalled();
    expect(saveProjectMeta).not.toHaveBeenCalled();
  });
});
