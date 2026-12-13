import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentedControl, type SegmentedOption } from '../src/shared/components/SegmentedControl';

afterEach(() => {
  cleanup();
});

const BASIC_OPTIONS: SegmentedOption<'a' | 'b' | 'c'>[] = [
  { value: 'a', label: 'Alpha', testId: 'opt-a' },
  { value: 'b', label: 'Beta', testId: 'opt-b' },
  { value: 'c', label: 'Gamma', testId: 'opt-c' },
];

describe('SegmentedControl', () => {
  it('renders semantic radiogroup + radio buttons with roving tabindex', () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        aria-label="Mode"
        value="b"
        onChange={onChange}
        options={BASIC_OPTIONS}
        className="custom-track"
        optionClassName="custom-btn"
        activeOptionClassName="is-active"
        data-custom-group="yes"
      />,
    );

    const group = screen.getByRole('radiogroup', { name: 'Mode' });
    expect(group).toHaveClass('closure-segmented', 'closure-segmented--pill', 'custom-track');
    expect(group).toHaveAttribute('data-custom-group', 'yes');

    const a = screen.getByRole('radio', { name: 'Alpha' });
    const b = screen.getByRole('radio', { name: 'Beta' });
    const c = screen.getByRole('radio', { name: 'Gamma' });

    expect(a).toHaveAttribute('aria-checked', 'false');
    expect(a).toHaveAttribute('tabindex', '-1');
    expect(b).toHaveAttribute('aria-checked', 'true');
    expect(b).toHaveAttribute('tabindex', '0');
    expect(b).toHaveClass('custom-btn', 'is-active');
    expect(c).toHaveAttribute('aria-checked', 'false');
    expect(c).toHaveAttribute('tabindex', '-1');

    fireEvent.click(c);
    expect(onChange).toHaveBeenCalledWith('c');
  });

  it('supports keyboard navigation (ArrowRight/Left/Down/Up/Home/End) with wrap and disabled skipping', () => {
    function Controlled() {
      const [val, setVal] = useState<'a' | 'b' | 'c' | 'd'>('a');
      return (
        <SegmentedControl
          aria-label="Nav"
          value={val}
          onChange={setVal}
          options={[
            { value: 'a', label: 'One' },
            { value: 'b', label: 'Two', disabled: true },
            { value: 'c', label: 'Three' },
            { value: 'd', label: 'Four' },
          ]}
        />
      );
    }

    render(<Controlled />);
    const one = screen.getByRole('radio', { name: 'One' });
    const two = screen.getByRole('radio', { name: 'Two' });
    const three = screen.getByRole('radio', { name: 'Three' });
    const four = screen.getByRole('radio', { name: 'Four' });

    expect(two).toBeDisabled();
    one.focus();

    // ArrowRight skips disabled "Two" -> focuses and selects "Three"
    fireEvent.keyDown(one, { key: 'ArrowRight' });
    expect(three).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(three);

    // ArrowDown -> "Four"
    fireEvent.keyDown(three, { key: 'ArrowDown' });
    expect(four).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(four);

    // ArrowRight wraps to "One"
    fireEvent.keyDown(four, { key: 'ArrowRight' });
    expect(one).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(one);

    // ArrowLeft wraps backward to "Four"
    fireEvent.keyDown(one, { key: 'ArrowLeft' });
    expect(four).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(four);

    // Home -> first enabled ("One")
    fireEvent.keyDown(four, { key: 'Home' });
    expect(one).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(one);

    // End -> last enabled ("Four")
    fireEvent.keyDown(one, { key: 'End' });
    expect(four).toHaveAttribute('aria-checked', 'true');
    expect(document.activeElement).toBe(four);
  });

  it('gives first enabled option tabIndex=0 when value is unset and handles keyDown on group container', () => {
    const onChange = vi.fn();
    render(
      <SegmentedControl
        aria-label="Unset"
        value={undefined}
        onChange={onChange}
        options={BASIC_OPTIONS}
        trailing={<span data-testid="unset-hint">Unset</span>}
      />,
    );

    const a = screen.getByRole('radio', { name: 'Alpha' });
    const b = screen.getByRole('radio', { name: 'Beta' });
    expect(a).toHaveAttribute('tabindex', '0');
    expect(b).toHaveAttribute('tabindex', '-1');
    expect(screen.getByTestId('unset-hint')).toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('radiogroup', { name: 'Unset' }), { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('a');
  });

  it('supports custom renderOption without hijacking nested sibling button keys', () => {
    const onChange = vi.fn();
    const onSiblingAction = vi.fn();
    render(
      <SegmentedControl
        aria-label="Cards"
        variant="unstyled"
        value="a"
        onChange={onChange}
        options={BASIC_OPTIONS}
        renderOption={({ option, selected, buttonProps }) => (
          <div key={option.value} className={selected ? 'card is-selected' : 'card'}>
            <button {...buttonProps}>{option.label}</button>
            <button type="button" data-testid={`act-${option.value}`} onClick={onSiblingAction}>
              Action
            </button>
          </div>
        )}
      />,
    );

    const actionBtn = screen.getByTestId('act-a');
    actionBtn.focus();
    fireEvent.keyDown(actionBtn, { key: 'ArrowRight' });
    expect(onChange).not.toHaveBeenCalled();

    const radioA = screen.getByRole('radio', { name: 'Alpha' });
    radioA.focus();
    fireEvent.keyDown(radioA, { key: 'ArrowRight' });
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('renders rich option slots (icon, description, badge) and emptyState', () => {
    const { rerender } = render(
      <SegmentedControl
        aria-label="Rich"
        variant="card"
        value="a"
        onChange={vi.fn()}
        options={[
          {
            value: 'a',
            label: 'Card A',
            description: 'Details A',
            icon: <span data-testid="ic-a">*</span>,
            badge: <span data-testid="bd-a">Default</span>,
          },
        ]}
      />,
    );

    expect(screen.getByTestId('ic-a')).toBeInTheDocument();
    expect(screen.getByTestId('bd-a')).toBeInTheDocument();
    expect(screen.getByText('Details A')).toBeInTheDocument();

    rerender(
      <SegmentedControl
        aria-label="Empty"
        value={undefined}
        onChange={vi.fn()}
        options={[]}
        emptyState={<p>No items</p>}
      />,
    );
    expect(screen.getByText('No items')).toBeInTheDocument();
  });
});
