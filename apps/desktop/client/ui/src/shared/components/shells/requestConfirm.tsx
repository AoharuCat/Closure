import { useEffect, useState, useSyncExternalStore } from 'react';
import { useRetainedValue } from '../../hooks/useRetainedValue';
import { Button, DangerButton, Field, Radio, RadioGroup, type FluentIconName } from '../fluent';
import {
  useConfirmStore,
  type ConfirmChoiceConfig,
  type ConfirmChoiceOption,
  type ConfirmOptions,
  type ConfirmWithChoiceResult,
} from '../../store/confirmStore';
import { useAppStore } from '../../store/appStore';
import { useI18n } from '../../i18n/useI18n';
import { AppDialog, type AppDialogTone } from './AppDialog';

export type AppConfirmVariant = 'primary' | 'warning' | 'danger' | 'default';

export interface AppConfirmOptions extends Omit<ConfirmOptions, 'variant'> {
  variant?: AppConfirmVariant;
}

export type { ConfirmChoiceConfig, ConfirmChoiceOption, ConfirmWithChoiceResult };

let activeSemanticVariant: AppConfirmVariant = 'primary';
let activeSemanticToken = 0;
const variantListeners = new Set<() => void>();

function setSemanticVariant(variant: AppConfirmVariant): void {
  activeSemanticVariant = variant;
  for (const listener of variantListeners) listener();
}

function subscribeSemanticVariant(listener: () => void): () => void {
  variantListeners.add(listener);
  return () => variantListeners.delete(listener);
}

export function getActiveConfirmVariant(): AppConfirmVariant {
  return activeSemanticVariant;
}

function toStoreOptions(options: AppConfirmOptions): ConfirmOptions {
  const { variant, ...rest } = options;
  return {
    ...rest,
    variant: variant === 'danger' ? 'danger' : 'default',
  };
}

/**
 * Imperative async confirmation API backed by `confirmStore`.
 * Supports `primary`, `warning`, and `danger` semantic variants and returns `Promise<boolean>`.
 */
export function requestConfirm(options: AppConfirmOptions): Promise<boolean> {
  const token = ++activeSemanticToken;
  const semanticVariant: AppConfirmVariant = options.variant ?? 'primary';
  setSemanticVariant(semanticVariant);
  return useConfirmStore
    .getState()
    .requestConfirm(toStoreOptions(options))
    .finally(() => {
      if (activeSemanticToken === token) {
        setSemanticVariant('primary');
      }
    });
}

/**
 * Imperative async confirmation with radio choice selection.
 */
export function requestConfirmWithChoice(
  options: AppConfirmOptions,
): Promise<ConfirmWithChoiceResult> {
  const token = ++activeSemanticToken;
  const semanticVariant: AppConfirmVariant = options.variant ?? 'primary';
  setSemanticVariant(semanticVariant);
  return useConfirmStore
    .getState()
    .requestConfirmWithChoice(toStoreOptions(options))
    .finally(() => {
      if (activeSemanticToken === token) {
        setSemanticVariant('primary');
      }
    });
}

const VARIANT_ICON: Record<AppConfirmVariant, FluentIconName | undefined> = {
  danger: 'error',
  warning: 'warning',
  primary: 'info',
  default: undefined,
};

const VARIANT_TONE: Record<AppConfirmVariant, AppDialogTone> = {
  danger: 'danger',
  warning: 'warning',
  primary: 'default',
  default: 'default',
};

/**
 * Unified confirmation dialog shell rendered via `<AppDialog>` over `confirmStore`.
 * Preserves full compatibility with `useConfirmStore` and supports `danger` / `warning` / `primary`.
 */
export function AppConfirmDialog({ modalId = 'app-confirm-dialog' }: { modalId?: string }) {
  const open = useConfirmStore((s) => s.confirmOpen);
  const options = useConfirmStore((s) => s.confirmOptions);
  const resolve = useConfirmStore((s) => s.resolveConfirm);
  const semanticVariant = useSyncExternalStore(
    subscribeSemanticVariant,
    getActiveConfirmVariant,
    () => 'primary' as AppConfirmVariant,
  );
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const [selectedChoice, setSelectedChoice] = useState<string>('');

  const dialogOpen = open && Boolean(options);
  const liveVariant: AppConfirmVariant = options?.variant === 'danger' ? 'danger' : semanticVariant;
  // Retain the last active payload & variant so closing animations never flash blank or recolor.
  const retained = useRetainedValue(
    dialogOpen && options ? { options, variant: liveVariant } : null,
  );
  const displayOptions = dialogOpen && options ? options : (retained?.options ?? null);
  const effectiveVariant: AppConfirmVariant = dialogOpen
    ? liveVariant
    : (retained?.variant ?? 'primary');

  useEffect(() => {
    if (!dialogOpen || !options) return;
    setSelectedChoice(options.choice?.defaultValue ?? '');
  }, [dialogOpen, options]);

  const activeChoice = displayOptions?.choice
    ? displayOptions.choice.options.some((opt) => opt.value === selectedChoice)
      ? selectedChoice
      : displayOptions.choice.defaultValue
    : undefined;

  const ConfirmBtn = effectiveVariant === 'danger' ? DangerButton : Button;

  return (
    <AppDialog
      modalId={modalId}
      open={dialogOpen}
      onClose={() => resolve(false)}
      title={displayOptions?.title ?? ''}
      iconName={VARIANT_ICON[effectiveVariant]}
      tone={VARIANT_TONE[effectiveVariant]}
      size="sm"
      priority="confirm"
      layer="confirm"
      modalType="alert"
      className="closure-confirm-dialog"
      showCloseButton={false}
      closeOnBackdropClick={false}
      footer={
        <>
          <Button onClick={() => resolve(false)}>
            {displayOptions?.cancelLabel || t('common.cancel')}
          </Button>
          <ConfirmBtn
            appearance={effectiveVariant === 'danger' ? 'secondary' : 'primary'}
            onClick={() => resolve(true, activeChoice)}
          >
            {displayOptions?.confirmLabel || t('common.confirm')}
          </ConfirmBtn>
        </>
      }
    >
      <div
        className="closure-dialog-description"
        style={displayOptions?.preserveLineBreaks ? { whiteSpace: 'pre-line' } : undefined}
      >
        {displayOptions?.message}
      </div>
      {displayOptions?.choice && (
        <Field label={displayOptions.choice.label}>
          <RadioGroup value={activeChoice} onChange={(_, data) => setSelectedChoice(data.value)}>
            {displayOptions.choice.options.map((opt) => (
              <Radio key={opt.value} value={opt.value} label={opt.label} />
            ))}
          </RadioGroup>
        </Field>
      )}
    </AppDialog>
  );
}
