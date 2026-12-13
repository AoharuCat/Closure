import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';
import {
  Button,
  DangerButton,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';

type Props = {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  /** Disable destructive confirm action while prerequisite checks (e.g. cascade scan) are in flight. */
  confirmDisabled?: boolean;
  /**
   * U-501（task 09-25 W3）：可选补充区块（渲染在描述与按钮之间）——会话删除的
   * 「同时删除 N 个派生子会话」级联复选等；缺省零渲染（既有调用点零变）。
   */
  children?: ReactNode;
};

export function DeleteConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  confirmDisabled = false,
  children,
}: Props) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const stackId = useId();
  const titleId = useId();
  const descriptionId = useId();
  const motion = useDialogMotion(open);

  useModalStackRegistration(`delete-confirm-${stackId}`, open, 'confirm', onCancel);

  useEffect(() => {
    if (open) {
      // Destructive dialogs begin on the safe action after the surface mounts.
      const frame = requestAnimationFrame(() => cancelRef.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [open]);

  return (
    <Dialog
      open={open}
      modalType="alert"
      onOpenChange={(_, data) => {
        if (!data.open) onCancel();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--sm delete-confirm-dialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>{title}</DialogTitle>
          <DialogContent>
            <p id={descriptionId} className="delete-confirm-desc closure-dialog-description">
              {description}
            </p>
            {children}
          </DialogContent>
          <DialogActions>
            <Button ref={cancelRef} onClick={onCancel}>
              {cancelLabel}
            </Button>
            <DangerButton
              appearance="secondary"
              disabled={confirmDisabled}
              aria-busy={confirmDisabled || undefined}
              onClick={onConfirm}
            >
              {confirmLabel}
            </DangerButton>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
