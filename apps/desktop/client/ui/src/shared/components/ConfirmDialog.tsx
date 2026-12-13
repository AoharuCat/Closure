import { useEffect, useRef, useState } from 'react';
import { useConfirmStore } from '../store/confirmStore';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogTitle,
  Field,
  Radio,
  RadioGroup,
  useId,
} from '@fluentui/react-components';
import { DangerButton, DialogSurface } from './fluent/overlays';
import { useDialogMotion } from './settings/useDialogMotion';
import { useModalStackRegistration } from '../store/modalStackStore';

export function ConfirmDialog() {
  const open = useConfirmStore((s) => s.confirmOpen);
  const options = useConfirmStore((s) => s.confirmOptions);
  const lastOptions = useRef(options);
  if (options) lastOptions.current = options;
  const visibleOptions = options ?? lastOptions.current;
  const resolve = useConfirmStore((s) => s.resolveConfirm);
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);
  const titleId = useId('confirm-title');
  const descriptionId = useId('confirm-description');
  const ConfirmButton = visibleOptions?.variant === 'danger' ? DangerButton : Button;
  const dialogOpen = open && !!options;
  const motion = useDialogMotion(dialogOpen);
  const [selectedChoice, setSelectedChoice] = useState<string>('');
  useModalStackRegistration('confirm-dialog', dialogOpen, 'confirm');

  useEffect(() => {
    if (!open || !options?.choice) {
      setSelectedChoice('');
      return;
    }
    setSelectedChoice(options.choice.defaultValue);
  }, [open, options]);

  const activeChoice = visibleOptions?.choice
    ? visibleOptions.choice.options.some((opt) => opt.value === selectedChoice)
      ? selectedChoice
      : visibleOptions.choice.defaultValue
    : undefined;

  return (
    <Dialog
      open={dialogOpen}
      modalType="alert"
      onOpenChange={(_, data) => {
        if (!data.open) resolve(false);
      }}
      {...motion.dialog}
    >
      <DialogSurface
        layer="confirm"
        className="closure-global-dialog closure-global-dialog--sm closure-confirm-dialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>{visibleOptions?.title}</DialogTitle>
          <DialogContent
            id={descriptionId}
            className="closure-dialog-description"
            style={visibleOptions?.preserveLineBreaks ? { whiteSpace: 'pre-line' } : undefined}
          >
            <div>{visibleOptions?.message}</div>
            {visibleOptions?.choice && (
              <Field label={visibleOptions.choice.label} style={{ marginTop: 12 }}>
                <RadioGroup
                  value={activeChoice}
                  onChange={(_, data) => setSelectedChoice(data.value)}
                >
                  {visibleOptions.choice.options.map((opt) => (
                    <Radio key={opt.value} value={opt.value} label={opt.label} />
                  ))}
                </RadioGroup>
              </Field>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => resolve(false)}>
              {visibleOptions?.cancelLabel || t('common.cancel')}
            </Button>
            <ConfirmButton
              appearance={visibleOptions?.variant === 'danger' ? 'secondary' : 'primary'}
              onClick={() => resolve(true, activeChoice)}
            >
              {visibleOptions?.confirmLabel || t('common.confirm')}
            </ConfirmButton>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
