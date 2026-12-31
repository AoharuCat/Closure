import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useOpenProject } from '../src/shared/hooks/useOpenProject';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';

describe('useOpenProject', () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      openProject: vi.fn().mockResolvedValue({ opened: true, failed: [] }),
    } as any);

    (window as any).closureDesktop = {
      project: {
        pickProjectDirectory: vi.fn().mockResolvedValue('C:\\Projects\\Restored'),
        loadProjectMeta: vi.fn().mockResolvedValue({
          projectId: '00007',
          name: '已恢复项目',
          type: 'novel',
        }),
        ensureProjectRegistration: vi.fn().mockResolvedValue({
          projectId: '00007',
          name: '已恢复项目',
          type: 'novel',
        }),
        ensureProjectDocument: vi.fn().mockResolvedValue(undefined),
        saveProjectMeta: vi.fn().mockResolvedValue(undefined),
      },
    };
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('打开带持久项目编号的目录时仍会重新校验注册，以恢复软归档项目', async () => {
    const { result } = renderHook(() => useOpenProject());

    await act(async () => {
      await result.current();
    });

    expect(window.closureDesktop.project.ensureProjectRegistration).toHaveBeenCalledWith({
      projectId: '00007',
      name: '已恢复项目',
      type: 'novel',
      localFingerprint: 'C:\\Projects\\Restored',
      path: 'C:\\Projects\\Restored',
      coverImage: undefined,
    });
    expect(useAppStore.getState().openProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: '00007',
        path: 'C:\\Projects\\Restored',
      }),
    );
  });

  it('注册失败时提示错误并中止打开，不调用 saveProjectMeta 或 ensureProjectDocument', async () => {
    window.closureDesktop.project.ensureProjectRegistration.mockRejectedValueOnce(
      new Error('project-registration-manifest-missing'),
    );
    const { result } = renderHook(() => useOpenProject());

    await act(async () => {
      await result.current();
    });

    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.level).toBe('error');
    expect(useToastStore.getState().toasts[0]?.message).toContain(
      'project-registration-manifest-missing',
    );
    expect(window.closureDesktop.project.saveProjectMeta).not.toHaveBeenCalled();
    expect(window.closureDesktop.project.ensureProjectDocument).not.toHaveBeenCalled();
    expect(useAppStore.getState().openProject).not.toHaveBeenCalled();
  });

  it('注册返回空 projectId 时同样提示错误并中止打开', async () => {
    window.closureDesktop.project.ensureProjectRegistration.mockResolvedValueOnce({
      projectId: '   ',
    });
    const { result } = renderHook(() => useOpenProject());

    await act(async () => {
      await result.current();
    });

    expect(useToastStore.getState().toasts).toHaveLength(1);
    expect(useToastStore.getState().toasts[0]?.level).toBe('error');
    expect(useToastStore.getState().toasts[0]?.message).toContain(
      'Project registration did not return a valid project ID',
    );
    expect(window.closureDesktop.project.saveProjectMeta).not.toHaveBeenCalled();
    expect(window.closureDesktop.project.ensureProjectDocument).not.toHaveBeenCalled();
    expect(useAppStore.getState().openProject).not.toHaveBeenCalled();
  });
});
