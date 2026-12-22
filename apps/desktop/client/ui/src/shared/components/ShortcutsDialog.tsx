import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import { formatReplaceShortcut, formatShortcut } from '../platform/macosShortcuts';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
} from './fluent';
import { useDialogMotion } from './settings/useDialogMotion';
import { useModalStackRegistration } from '../store/modalStackStore';

type Props = { open?: boolean; onClose: () => void };

function buildShortcutSections() {
  return [
    {
      titleKey: 'topbar.menuFile',
      items: [
        { key: 'topbar.newProject', shortcut: formatShortcut({ mod: true, key: 'N' }) },
        { key: 'topbar.openProject', shortcut: formatShortcut({ mod: true, key: 'O' }) },
        { key: 'topbar.save', shortcut: formatShortcut({ mod: true, key: 'S' }) },
      ],
    },
    {
      titleKey: 'topbar.menuEdit',
      items: [
        { key: 'topbar.undo', shortcut: formatShortcut({ mod: true, key: 'Z' }) },
        { key: 'topbar.redo', shortcut: formatShortcut({ mod: true, shift: true, key: 'Z' }) },
        { key: 'shortcuts.find', shortcut: formatShortcut({ mod: true, key: 'F' }) },
        { key: 'shortcuts.replace', shortcut: formatReplaceShortcut() },
      ],
    },
    {
      titleKey: 'topbar.menuView',
      items: [
        { key: 'topbar.toggleProjectTree', shortcut: formatShortcut({ mod: true, key: 'B' }) },
        { key: 'topbar.toggleBottomPanel', shortcut: formatShortcut({ mod: true, key: 'J' }) },
        {
          key: 'workspace.toggleWorkbench',
          shortcut: formatShortcut({ mod: true, shift: true, key: 'A' }),
        },
        {
          key: 'shortcuts.commandPalette',
          shortcut: `${formatShortcut({ mod: true, shift: true, key: 'P' })} / ${formatShortcut({ mod: true, key: 'K' })}`,
        },
        { key: 'shortcuts.quickOpen', shortcut: formatShortcut({ mod: true, key: 'P' }) },
        {
          key: 'shortcuts.notifications',
          shortcut: formatShortcut({ mod: true, shift: true, key: 'M' }),
        },
      ],
    },
    {
      titleKey: 'shortcuts.tabs',
      items: [
        { key: 'fileEditor.close', shortcut: formatShortcut({ mod: true, key: 'W' }) },
        {
          key: 'fileEditor.reopenClosed',
          shortcut: formatShortcut({ mod: true, shift: true, key: 'T' }),
        },
        { key: 'shortcuts.nextTab', shortcut: formatShortcut({ ctrl: true, key: 'Tab' }) },
        {
          key: 'shortcuts.prevTab',
          shortcut: formatShortcut({ ctrl: true, shift: true, key: 'Tab' }),
        },
      ],
    },
  ];
}

export function ShortcutsDialog({ open = true, onClose }: Props) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const motion = useDialogMotion(open);
  const sections = buildShortcutSections();
  useModalStackRegistration('shortcuts-dialog', open, 'dialog', onClose);
  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--lg"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('common.cancel')}
                onClick={onClose}
              />
            }
          >
            {t('topbar.shortcuts')}
          </DialogTitle>
          <DialogContent className="shortcuts-dialog-body">
            {sections.map((sec) => (
              <div key={sec.titleKey} className="shortcuts-section">
                <h3 className="shortcuts-section-title">{t(sec.titleKey)}</h3>
                <dl className="shortcuts-list">
                  {sec.items.map((item) => (
                    <div key={item.key} className="shortcuts-row">
                      <dt>{t(item.key)}</dt>
                      <dd>
                        <kbd>{item.shortcut}</kbd>
                      </dd>
                    </div>
                  ))}
                </dl>
              </div>
            ))}
          </DialogContent>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
