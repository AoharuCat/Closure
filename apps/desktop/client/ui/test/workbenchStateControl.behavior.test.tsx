import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchStateControl } from '../src/features/agent-panel/WorkbenchStateControl';
import { translate } from '../src/shared/i18n/useI18n';

// Selecting execution requests the host question; it cannot grant writes or
// optimistically change the state displayed to the author.
afterEach(cleanup);

describe('host-confirmed workbench state', () => {
  it('keeps discussion displayed until a host state update arrives', async () => {
    const request = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <WorkbenchStateControl
        locale="zh-CN"
        state="discussion"
        pending={false}
        onStateRequest={request}
      />,
    );
    await user.click(screen.getByRole('button', { name: '协作模式' }));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(2);
    expect(screen.getByRole('menuitemradio', { name: '讨论' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('menuitemradio', { name: '执行' }));
    expect(request).toHaveBeenCalledExactlyOnceWith('execution');
    expect(screen.getByRole('button', { name: '协作模式' })).toHaveTextContent('讨论');
    rerender(
      <WorkbenchStateControl
        locale="zh-CN"
        state="execution"
        pending={false}
        onStateRequest={request}
      />,
    );
    expect(screen.getByRole('button', { name: '协作模式' })).toHaveTextContent('执行');
  });

  it('does not request a second transition for the current state', async () => {
    const request = vi.fn();
    const user = userEvent.setup();
    render(
      <WorkbenchStateControl
        locale="en-US"
        state="discussion"
        pending={false}
        onStateRequest={request}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Collaboration mode' }));
    await user.click(screen.getByRole('menuitemradio', { name: 'Discuss' }));
    expect(request).not.toHaveBeenCalled();
  });

  it('does not invent a state while the host state is unavailable', () => {
    const request = vi.fn();
    render(
      <WorkbenchStateControl
        locale="zh-CN"
        state={undefined}
        pending={false}
        onStateRequest={request}
      />,
    );
    expect(screen.getByRole('button', { name: '协作模式' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '协作模式' })).toHaveTextContent('状态暂不可用');
    expect(request).not.toHaveBeenCalled();
  });

  it('allows toggling a non-sandbox new conversation before host authority exists without inventing a grant', async () => {
    const request = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <WorkbenchStateControl
        locale="en-US"
        state={undefined}
        pending={false}
        emptySession
        draftMode="discussion"
        onStateRequest={request}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Collaboration mode' });
    expect(trigger).toHaveTextContent('Discuss');
    expect(trigger).toBeEnabled();
    expect(trigger).toHaveAttribute('data-workbench-state', 'none');
    expect(trigger).toHaveAttribute('data-draft-mode', 'discussion');
    expect(trigger).toHaveAttribute('title', translate('en-US', 'workbench.stateHelpDiscussion'));

    await user.click(trigger);
    expect(screen.getByRole('menuitemradio', { name: 'Discuss' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await user.click(screen.getByRole('menuitemradio', { name: 'Execute' }));
    expect(request).toHaveBeenCalledExactlyOnceWith('execution');

    view.rerender(
      <WorkbenchStateControl locale="en-US" state={undefined} pending onStateRequest={request} />,
    );
    expect(screen.getByRole('button', { name: 'Collaboration mode' })).toHaveTextContent(
      'Loading state',
    );
    expect(screen.getByRole('button', { name: 'Collaboration mode' })).toBeDisabled();
  });

  it('blocks duplicate choices while an already-open menu is waiting for the host', async () => {
    const request = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <WorkbenchStateControl
        locale="zh-CN"
        state="discussion"
        pending={false}
        onStateRequest={request}
      />,
    );
    await user.click(screen.getByRole('button', { name: '协作模式' }));
    rerender(
      <WorkbenchStateControl locale="zh-CN" state="discussion" pending onStateRequest={request} />,
    );
    const execution = screen.queryByRole('menuitemradio', { name: '执行' });
    if (execution) {
      expect(execution).toHaveAttribute('aria-disabled', 'true');
      await user.click(execution);
    }
    expect(request).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '协作模式' })).toBeDisabled();
  });

  it('returns keyboard focus on Escape without requesting a state change', async () => {
    const request = vi.fn();
    const user = userEvent.setup();
    render(
      <WorkbenchStateControl
        locale="en-US"
        state="discussion"
        pending={false}
        onStateRequest={request}
      />,
    );
    const trigger = screen.getByRole('button', { name: 'Collaboration mode' });
    trigger.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('menuitemradio', { name: 'Execute' });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(request).not.toHaveBeenCalled();
  });

  it('resolves every state-control label in both locales', () => {
    for (const locale of ['zh-CN', 'en-US']) {
      for (const key of [
        'stateMenu',
        'stateUnknown',
        'stateHelp',
        'stateHelpExecution',
        'stateHelpDiscussion',
        'discussion',
        'execution',
      ]) {
        expect(translate(locale, `workbench.${key}`)).not.toBe(`workbench.${key}`);
      }
    }
  });

  it('wraps the chevron icon in a dedicated container span so Fluent Button hover cannot override narrow display:none', () => {
    const { container } = render(
      <WorkbenchStateControl
        locale="zh-CN"
        state="discussion"
        pending={false}
        onStateRequest={vi.fn()}
      />,
    );
    const chevron = container.querySelector('.workbench-state-pill-chevron');
    expect(chevron).not.toBeNull();
    expect(chevron?.tagName).toBe('SPAN');
    expect(chevron?.classList.contains('fui-Icon-filled')).toBe(false);
    expect(chevron?.classList.contains('fui-Icon-regular')).toBe(false);
    expect(chevron?.querySelector('svg')).not.toBeNull();
  });
});
