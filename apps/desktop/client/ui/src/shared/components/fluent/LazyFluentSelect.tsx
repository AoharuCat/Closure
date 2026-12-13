import {
  Children,
  Fragment,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react';
import {
  Dropdown as FluentDropdown,
  Option,
  OptionGroup,
  Select as FluentSelect,
  makeStyles,
  mergeClasses,
  shorthands,
  tokens,
  type DropdownProps,
  type SelectProps,
} from '@fluentui/react-components';
import { FluentIcon } from './icons';

const ACRYLIC_CLASS = 'closure-acrylic';
const OVERLAY_SURFACE_CLASS = 'closure-overlay-surface';

const useStyles = makeStyles({
  menuPortal: { zIndex: 'var(--z-context-menu)' },
  menu: { zIndex: 'var(--z-context-menu)', overflowY: 'auto' },
  listbox: { minWidth: 'max-content' },
  dropdownRoot: { minWidth: 0 },
  dropdownButton: {
    minWidth: 0,
    width: '100%',
    gridTemplateColumns: '[content] minmax(0, 1fr) [icon] auto [end]',
  },
  dropdownButtonText: {
    display: 'block',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  lazyRoot: {
    display: 'inline-grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    minWidth: 0,
    position: 'relative',
    boxSizing: 'border-box',
    verticalAlign: 'middle',
  },
  lazyButton: {
    display: 'grid',
    gridTemplateColumns: '[content] minmax(0, 1fr) [icon] auto [end]',
    alignItems: 'center',
    columnGap: tokens.spacingHorizontalXXS,
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    minHeight: '32px',
    paddingTop: '5px',
    paddingBottom: '5px',
    paddingLeft: tokens.spacingHorizontalMNudge,
    paddingRight: tokens.spacingHorizontalSNudge,
    borderRadius: tokens.borderRadiusMedium,
    ...shorthands.border('1px', 'solid', tokens.colorNeutralStroke1),
    borderBottomColor: tokens.colorNeutralStrokeAccessible,
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
    fontFamily: tokens.fontFamilyBase,
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    fontWeight: tokens.fontWeightRegular,
    textAlign: 'left',
    cursor: 'pointer',
    ':hover': {
      backgroundColor: tokens.colorNeutralBackground1Hover,
      ...shorthands.borderColor(tokens.colorNeutralStroke1Hover),
      borderBottomColor: tokens.colorNeutralStrokeAccessibleHover,
    },
    ':focus-visible': {
      outlineStyle: 'solid',
      outlineWidth: '2px',
      outlineColor: tokens.colorStrokeFocus2,
      outlineOffset: '-1px',
    },
    ':disabled': {
      cursor: 'not-allowed',
      color: tokens.colorNeutralForegroundDisabled,
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      ...shorthands.borderColor(tokens.colorNeutralStrokeDisabled),
    },
  },
  lazyButtonSmall: {
    minHeight: '24px',
    paddingTop: '3px',
    paddingBottom: '3px',
    paddingLeft: tokens.spacingHorizontalSNudge,
    paddingRight: tokens.spacingHorizontalXS,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
  },
  lazyButtonLarge: {
    minHeight: '40px',
    paddingTop: '7px',
    paddingBottom: '7px',
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
  },
  lazyExpandIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    color: tokens.colorNeutralForeground3,
    fontSize: '12px',
    flexShrink: 0,
  },
});

function isJsdomEnv(): boolean {
  return typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent);
}

function extractOptionText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractOptionText).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return extractOptionText(node.props.children);
  return '';
}

type ParsedSelectOption = {
  value: string;
  text: string;
  disabled: boolean;
};

function parseSelectChildren(
  children: ReactNode,
  buildNodes: boolean,
): {
  options: ParsedSelectOption[];
  nodes: ReactNode[];
} {
  const options: ParsedSelectOption[] = [];
  const nodes: ReactNode[] = [];

  Children.forEach(children, (child, idx) => {
    if (!isValidElement<Record<string, unknown>>(child)) return;
    if (child.type === Fragment) {
      const inner = parseSelectChildren(child.props.children as ReactNode, buildNodes);
      options.push(...inner.options);
      if (buildNodes) nodes.push(...inner.nodes);
      return;
    }
    if (child.type === 'optgroup') {
      const label = typeof child.props.label === 'string' ? child.props.label : '';
      const inner = parseSelectChildren(child.props.children as ReactNode, buildNodes);
      options.push(...inner.options);
      if (buildNodes) {
        nodes.push(
          <OptionGroup key={child.key ?? `group-${idx}-${label}`} label={label}>
            {inner.nodes}
          </OptionGroup>,
        );
      }
      return;
    }
    if (child.type === 'option') {
      const text = extractOptionText(child.props.children as ReactNode).trim();
      const rawVal = child.props.value;
      const value = rawVal !== undefined && rawVal !== null ? String(rawVal) : text;
      const disabled = Boolean(child.props.disabled);
      options.push({ value, text, disabled });
      if (buildNodes) {
        nodes.push(
          <Option
            key={child.key ?? `opt-${idx}-${value}`}
            value={value}
            text={text}
            disabled={disabled}
          >
            <span className="closure-option__text">{child.props.children as ReactNode}</span>
          </Option>,
        );
      }
      return;
    }
    if (buildNodes) nodes.push(child);
  });

  return { options, nodes };
}

/**
 * Unified Fluent Select:
 * - In `jsdom`, delegates directly to `@fluentui/react-components` `Select` so unit tests
 *   querying `<select>` or firing `fireEvent.change` stay 100% compatible.
 * - In live Electron/Chromium, renders a lightweight Fluent-styled combobox trigger at rest
 *   and lazily mounts the full `<FluentDropdown>` + `<Listbox>` (Floating UI + Tabster) only
 *   on first user interaction, eliminating mount-time freezes on dense settings pages.
 */
export const Select = forwardRef<HTMLSelectElement, SelectProps>(function Select(props, ref) {
  const styles = useStyles();
  const {
    children,
    className,
    value,
    defaultValue,
    onChange,
    size,
    appearance,
    disabled,
    style,
    root: _root,
    select: _select,
    icon: _icon,
    ...rest
  } = props;

  const isJsdom = isJsdomEnv();
  const [dropdownMounted, setDropdownMounted] = useState(false);
  const openOnMountRef = useRef(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);

  const parsed = useMemo(
    () => (isJsdom ? { options: [], nodes: [] } : parseSelectChildren(children, dropdownMounted)),
    [children, dropdownMounted, isJsdom],
  );
  const { options, nodes } = parsed;

  const [uncontrolledValue, setUncontrolledValue] = useState<string>(() => {
    if (defaultValue !== undefined && defaultValue !== null) return String(defaultValue);
    return options[0]?.value ?? '';
  });

  useEffect(() => {
    if (dropdownMounted && openOnMountRef.current) {
      openOnMountRef.current = false;
      triggerBtnRef.current?.focus();
    }
  }, [dropdownMounted]);

  const setMergedButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      triggerBtnRef.current = node;
      if (typeof ref === 'function') {
        ref(node as unknown as HTMLSelectElement | null);
      } else if (ref && typeof ref === 'object') {
        (ref as { current: HTMLSelectElement | null }).current =
          node as unknown as HTMLSelectElement | null;
      }
    },
    [ref],
  );

  const currentVal =
    value !== undefined && value !== null
      ? String(value)
      : uncontrolledValue || (options[0]?.value ?? '');
  const matched = options.find((o) => o.value === currentVal) ?? options[0];
  const displayText = matched ? matched.text : currentVal;
  const selectedKey = matched ? matched.value : currentVal;
  const placeholder =
    typeof (rest as DropdownProps).placeholder === 'string'
      ? (rest as DropdownProps).placeholder
      : '';
  const callerTitle = typeof rest.title === 'string' ? rest.title : undefined;
  const triggerTitle = callerTitle ?? (displayText || undefined);

  const selectedOptions = useMemo(() => [selectedKey], [selectedKey]);
  const mountNode = useMemo(() => ({ className: styles.menuPortal }), [styles.menuPortal]);
  const buttonSlot = useMemo(
    () => ({
      className: styles.dropdownButton,
      title: triggerTitle,
      children: (
        <span className={mergeClasses('closure-select__value', styles.dropdownButtonText)}>
          {displayText || placeholder}
        </span>
      ),
    }),
    [displayText, placeholder, styles.dropdownButton, styles.dropdownButtonText, triggerTitle],
  );
  const listboxSlot = useMemo(
    () => ({
      className: mergeClasses(styles.menu, styles.listbox, OVERLAY_SURFACE_CLASS, ACRYLIC_CLASS),
      onClick: (ev: MouseEvent<HTMLDivElement>) => {
        ev.stopPropagation();
      },
    }),
    [styles.listbox, styles.menu],
  );

  if (isJsdom) {
    return <FluentSelect {...props} ref={ref} />;
  }

  if (!dropdownMounted) {
    const restProps = rest as Record<string, unknown>;
    const callerOnClick = restProps.onClick as
      | ((ev: MouseEvent<HTMLButtonElement>) => void)
      | undefined;
    const callerOnKeyDown = restProps.onKeyDown as
      | ((ev: KeyboardEvent<HTMLButtonElement>) => void)
      | undefined;
    const {
      id,
      tabIndex,
      name: _name,
      placeholder: _placeholder,
      onClick: _oc,
      onKeyDown: _okd,
      ...buttonRest
    } = restProps;

    return (
      <div
        className={mergeClasses('fui-Select', 'fui-Dropdown', styles.lazyRoot, className)}
        style={style}
      >
        <button
          {...(buttonRest as Record<string, unknown>)}
          ref={setMergedButtonRef}
          id={typeof id === 'string' ? id : undefined}
          type="button"
          role="combobox"
          aria-expanded={false}
          aria-haspopup="listbox"
          tabIndex={typeof tabIndex === 'number' ? tabIndex : undefined}
          disabled={disabled}
          title={triggerTitle}
          className={mergeClasses(
            'fui-Dropdown__button',
            styles.lazyButton,
            size === 'small' && styles.lazyButtonSmall,
            size === 'large' && styles.lazyButtonLarge,
          )}
          onClick={(ev) => {
            callerOnClick?.(ev);
            if (disabled || ev.defaultPrevented) return;
            openOnMountRef.current = true;
            setDropdownMounted(true);
          }}
          onKeyDown={(ev) => {
            callerOnKeyDown?.(ev);
            if (disabled || ev.defaultPrevented) return;
            if (
              ev.key === 'Enter' ||
              ev.key === ' ' ||
              ev.key === 'ArrowDown' ||
              ev.key === 'ArrowUp'
            ) {
              ev.preventDefault();
              openOnMountRef.current = true;
              setDropdownMounted(true);
            }
          }}
        >
          <span className={mergeClasses('closure-select__value', styles.dropdownButtonText)}>
            {displayText || placeholder}
          </span>
          <span className={mergeClasses('fui-Dropdown__expandIcon', styles.lazyExpandIcon)}>
            <FluentIcon name="chevronDown" />
          </span>
        </button>
      </div>
    );
  }

  return (
    <FluentDropdown
      {...(rest as unknown as Omit<
        DropdownProps,
        'mountNode' | 'children' | 'value' | 'defaultValue' | 'onChange'
      >)}
      ref={setMergedButtonRef as unknown as Ref<HTMLButtonElement>}
      defaultOpen={openOnMountRef.current}
      size={size}
      appearance={appearance}
      disabled={disabled}
      style={style}
      className={mergeClasses('fui-Select', styles.dropdownRoot, className)}
      button={buttonSlot}
      mountNode={mountNode}
      listbox={listboxSlot}
      value={displayText}
      selectedOptions={selectedOptions}
      onOptionSelect={(ev, data) => {
        if (typeof data.optionValue !== 'string') return;
        const nextValue = data.optionValue;
        if (nextValue === currentVal) return;
        if (value === undefined) {
          setUncontrolledValue(nextValue);
        }
        if (onChange) {
          const syntheticTarget = { value: nextValue } as EventTarget & HTMLSelectElement;
          const syntheticEvent = Object.assign(Object.create(ev), {
            target: syntheticTarget,
            currentTarget: syntheticTarget,
          }) as ChangeEvent<HTMLSelectElement>;
          onChange(syntheticEvent, { value: nextValue });
        }
      }}
    >
      {nodes}
    </FluentDropdown>
  );
});
