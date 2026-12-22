import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';

type ProjectNameDialogProps = {
  open?: boolean;
  title: string;
  label: string;
  initialName: string;
  confirmLabel: string;
  busyLabel: string;
  cancelLabel: string;
  onSubmit: (name: string) => Promise<string | null>;
  onClose: () => void;
};

export function ProjectNameDialog({
  open = true,
  title,
  label,
  initialName,
  confirmLabel,
  busyLabel,
  cancelLabel,
  onSubmit,
  onClose,
}: ProjectNameDialogProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const motion = useDialogMotion(open);

  const handleClose = useCallback(() => {
    if (!submitting) onClose();
  }, [onClose, submitting]);

  useModalStackRegistration('project-name-dialog', open, 'dialog', handleClose);

  useEffect(() => {
    if (!open) return;
    setName(initialName);
    setError(null);
    setSubmitting(false);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, initialName]);

  const handleSubmit = async () => {
    const trimmed = name.trim();
    if (!trimmed || submitting) return;
    setError(null);
    setSubmitting(true);
    const nextError = await onSubmit(trimmed);
    if (nextError) {
      setError(nextError);
      setSubmitting(false);
      inputRef.current?.focus();
      return;
    }
    onClose();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) handleClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--md closure-project-dialog project-name-dialog"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                onClick={handleClose}
                aria-label={cancelLabel}
                disabled={submitting}
              />
            }
          >
            {title}
          </DialogTitle>
          <DialogContent className="closure-project-dialog-content">
            <Field
              label={label}
              validationMessage={error ?? undefined}
              validationState={error ? 'error' : 'none'}
            >
              <Input
                ref={inputRef}
                id="project-name-input"
                value={name}
                maxLength={120}
                disabled={submitting}
                aria-invalid={Boolean(error)}
                onChange={(_, data) => {
                  setName(data.value);
                  if (error) setError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
            </Field>
          </DialogContent>
          <DialogActions>
            <Button onClick={handleClose} disabled={submitting}>
              {cancelLabel}
            </Button>
            <Button
              appearance="primary"
              disabled={!name.trim() || submitting}
              onClick={() => void handleSubmit()}
            >
              {submitting ? busyLabel : confirmLabel}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
