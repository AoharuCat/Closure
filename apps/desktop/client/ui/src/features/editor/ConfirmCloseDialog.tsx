import { useAppStore } from '../../shared/store/appStore';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { useShallow } from 'zustand/react/shallow';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';

type Props = {
  open?: boolean;
  fileName: string;
  filePath: string;
  onClose: () => void;
};

/**
 * F5（09-27-fluent2-writing-reviews D2）：迁 Fluent Dialog——旧自制 overlay
 * （topbar-new-dialog-overlay + useOverlayDismiss）退役，F1 shared DialogSurface 承载
 * 表面/遮罩/Escape/焦点回收。业务契约不变：**保存成功（saveFile 返 true）才关 tab**；
 * 丢弃路径直接关；取消只收起对话框。
 */
export function ConfirmCloseDialog({ open = true, fileName, filePath, onClose }: Props) {
  const { locale, saveFile, closeFile } = useAppStore(
    useShallow((s) => ({
      locale: s.resolvedLocale,
      saveFile: s.saveFile,
      closeFile: s.closeFile,
    })),
  );
  const { t } = useI18n(locale);
  const motion = useDialogMotion(open);
  useModalStackRegistration('confirm-close-dialog', open, 'confirm', onClose);

  const handleSaveAndClose = async () => {
    const ok = await saveFile(filePath);
    if (ok) {
      closeFile(filePath);
    }
    onClose();
  };

  const handleDiscard = () => {
    closeFile(filePath);
    onClose();
  };

  return (
    <Dialog
      open={open}
      {...motion.dialog}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
    >
      <DialogSurface {...motion.surface} className="closure-global-dialog confirm-close-dialog">
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                onClick={onClose}
                aria-label={t('fileEditor.cancel')}
              />
            }
          >
            {t('fileEditor.confirmCloseTitle')}
          </DialogTitle>
          <DialogContent>
            <p className="confirm-close-desc">
              {t('fileEditor.confirmCloseDesc', { name: fileName })}
            </p>
          </DialogContent>
          <DialogActions>
            <Button onClick={onClose}>{t('fileEditor.cancel')}</Button>
            <Button onClick={handleDiscard}>{t('fileEditor.dontSave')}</Button>
            <Button appearance="primary" onClick={handleSaveAndClose}>
              {t('fileEditor.save')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
