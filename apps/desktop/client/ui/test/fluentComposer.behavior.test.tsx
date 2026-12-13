/** Composition/submit is an input state machine: selecting Chinese text must not send the draft. */
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FluentProvider } from '@fluentui/react-components';
import { Composer } from '../src/shared/components/fluent/Composer';
import { closureThemes } from '../src/shared/themes/fluentTheme';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('controlled Fluent Composer', () => {
  function Harness({
    onSubmit,
    disabled = false,
  }: {
    onSubmit: (value: string) => void;
    disabled?: boolean;
  }) {
    const [value, setValue] = useState('');
    const [mode, setMode] = useState('discuss');
    return (
      <FluentProvider theme={closureThemes.light}>
        <Composer
          value={value}
          onChange={setValue}
          onSubmit={onSubmit}
          disabled={disabled}
          label="Draft"
          submitLabel="Send"
          modeLabel="Mode"
          mode={mode}
          onModeChange={setMode}
          modes={[
            { value: 'discuss', label: 'Discuss' },
            { value: 'plan', label: 'Plan' },
          ]}
        />
      </FluentProvider>
    );
  }

  it('preserves text through composition, mode changes, Shift+Enter and submission', async () => {
    const submit = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSubmit={submit} />);
    const input = screen.getByRole('textbox', { name: 'Draft' });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '正在选词' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(submit).not.toHaveBeenCalled();
    fireEvent.compositionStart(input);
    fireEvent.blur(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(submit).toHaveBeenCalledExactlyOnceWith('正在选词');
    await user.click(screen.getByRole('combobox', { name: 'Mode' }));
    await user.click(await screen.findByRole('option', { name: 'Plan' }));
    expect(input).toHaveValue('正在选词');
    expect(screen.getByRole('combobox', { name: 'Mode' })).toHaveTextContent('Plan');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(input).toHaveValue('正在选词'); // Caller clears only after its own success/ack.
    fireEvent.change(input, { target: { value: '  ' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(submit).toHaveBeenCalledTimes(2);
  });
});
