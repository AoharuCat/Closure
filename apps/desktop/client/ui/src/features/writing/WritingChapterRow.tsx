import { memo, useCallback, useState } from 'react';
import {
  Button,
  FluentIcon,
  Menu,
  MenuDivider,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
  makeStyles,
  tokens,
} from '../../shared/components/fluent';
import { StatusIndicator } from '../../shared/components/feedback';
import { useToastStore } from '../../shared/store/toastStore';
import { ensureSafeDeletePortalMounted, useSafeDeleteStore } from '../safe-delete';
import { notifySandboxReadonly } from '../tour/sandboxGuard';

const useChapterRowStyles = makeStyles({
  dangerItem: {
    color: tokens.colorStatusDangerForeground1,
    ':hover': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
    ':active': {
      color: tokens.colorStatusDangerForeground1,
      backgroundColor: tokens.colorStatusDangerBackground1,
    },
  },
});

/** Existing chapter/manuscript editor and factual chain history. Retired approval records never become actions. */
export type ChapterChainDot = 'running' | 'paused' | 'error' | 'done';

/** 章行衍生状态（W6 章卡）：undefined = 无查询行（查询在途 / 章不在 project.yaml）→ 无徽标无按钮。 */
export type ChapterDerivationView = { stale: boolean };

export type WritingChapterRowProps = {
  projectPath: string;
  chapterId: string;
  ordinal: string;
  label: string;
  isLatest: boolean;
  isIntermediateChapter: boolean;
  isSandboxShowcase: boolean;
  chainRunning: boolean;
  resolvedLocale: string;
  chainBusyHint: string;
  chainDot?: ChapterChainDot;
  chainDotTitle?: string;
  onClickChainDot?: () => void;
  derivation?: ChapterDerivationView;
  staleLabel?: string;
  storySyncDraftLabel?: string;
  selected?: boolean;
  onOpen: () => void;
  onOpenStorySyncDraft?: () => void;
  onShowSources?: () => void;
  sourcesLabel?: string;
  moreActionsLabel: string;
  safeDeleteLabel: string;
  rollbackLatestLabel: string;
  openTrashLabel: string;
  style?: React.CSSProperties;
  measureRef?: (el: HTMLLIElement | null) => void;
  virtualIndex?: number;
};

export const WritingChapterRow = memo(function WritingChapterRow({
  projectPath,
  chapterId,
  ordinal,
  label,
  isLatest,
  isIntermediateChapter,
  isSandboxShowcase,
  chainRunning,
  resolvedLocale,
  chainBusyHint,
  chainDot,
  chainDotTitle,
  onClickChainDot,
  derivation,
  staleLabel,
  storySyncDraftLabel,
  selected,
  onOpen,
  onOpenStorySyncDraft,
  onShowSources,
  sourcesLabel,
  moreActionsLabel,
  safeDeleteLabel,
  rollbackLatestLabel,
  openTrashLabel,
  style,
  measureRef,
  virtualIndex,
}: WritingChapterRowProps) {
  const styles = useChapterRowStyles();
  const [menuOpen, setMenuOpen] = useState(false);

  const handleSafeDelete = useCallback(() => {
    setMenuOpen(false);
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (chainRunning) {
      useToastStore.getState().showToast(chainBusyHint, 'warning');
      return;
    }
    ensureSafeDeletePortalMounted();
    useSafeDeleteStore.getState().openSafeDelete({
      projectPath,
      target: { kind: 'chapter', id: chapterId, label },
      isIntermediateChapter,
    });
  }, [
    isSandboxShowcase,
    resolvedLocale,
    chainRunning,
    chainBusyHint,
    projectPath,
    chapterId,
    label,
    isIntermediateChapter,
  ]);

  const handleRollbackLatest = useCallback(() => {
    setMenuOpen(false);
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    if (chainRunning) {
      useToastStore.getState().showToast(chainBusyHint, 'warning');
      return;
    }
    ensureSafeDeletePortalMounted();
    useSafeDeleteStore.getState().openChapterRollback({ projectPath, chapterId });
  }, [isSandboxShowcase, resolvedLocale, chainRunning, chainBusyHint, projectPath, chapterId]);

  const handleOpenTrash = useCallback(() => {
    setMenuOpen(false);
    if (isSandboxShowcase) {
      notifySandboxReadonly(resolvedLocale);
      return;
    }
    ensureSafeDeletePortalMounted();
    useSafeDeleteStore.getState().openTrashDrawer({ projectPath });
  }, [isSandboxShowcase, resolvedLocale, projectPath]);

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLLIElement>) => {
      if (!projectPath) return;
      e.preventDefault();
      if (isSandboxShowcase) {
        notifySandboxReadonly(resolvedLocale);
        return;
      }
      setMenuOpen(true);
    },
    [projectPath, isSandboxShowcase, resolvedLocale],
  );

  return (
    <li
      ref={measureRef}
      data-index={virtualIndex}
      style={style}
      className={`writing-chapter${selected ? ' is-selected' : ''}`}
      data-writing-chapter-id={chapterId}
      data-selected={selected ? 'true' : undefined}
      data-menu-open={menuOpen ? 'true' : undefined}
      data-chain-dot={chainDot ?? 'none'}
      data-derivation-stale={derivation?.stale === true ? 'true' : 'false'}
      onContextMenu={handleContextMenu}
    >
      <div className="writing-chapter-main">
        <Button
          appearance="transparent"
          size="small"
          type="button"
          className="writing-chapter-open"
          aria-current={selected ? 'true' : undefined}
          onClick={onOpen}
          title={label}
        >
          <span className="writing-chapter-num">{ordinal}</span>
          <span className="writing-chapter-title">{label}</span>
          {chainDot && !onClickChainDot ? (
            <StatusIndicator
              status={
                chainDot === 'paused'
                  ? 'warning'
                  : chainDot === 'error'
                    ? 'error'
                    : chainDot === 'running'
                      ? 'running'
                      : 'success'
              }
              static
              className="writing-chapter-dot"
              aria-hidden="true"
            />
          ) : null}
        </Button>
        {chainDot && onClickChainDot ? (
          <Button
            appearance="subtle"
            size="small"
            type="button"
            className="writing-chapter-dot-btn"
            data-testid={`writing-chapter-dot-btn-${chapterId}`}
            data-chain-dot-status={chainDot}
            title={chainDotTitle}
            aria-label={chainDotTitle}
            onClick={onClickChainDot}
          >
            <StatusIndicator
              status={
                chainDot === 'paused'
                  ? 'warning'
                  : chainDot === 'error'
                    ? 'error'
                    : chainDot === 'running'
                      ? 'running'
                      : 'success'
              }
              static
              className="writing-chapter-dot"
              aria-hidden="true"
            />
          </Button>
        ) : null}
        {derivation?.stale === true && staleLabel !== undefined ? (
          <Tooltip label={staleLabel}>
            <span className="writing-chapter-stale" aria-label={staleLabel}>
              {staleLabel}
            </span>
          </Tooltip>
        ) : null}
        {projectPath && !isSandboxShowcase ? (
          <Menu open={menuOpen} onOpenChange={(_, data) => setMenuOpen(data.open)}>
            <MenuTrigger disableButtonEnhancement>
              <Button
                appearance="subtle"
                size="small"
                type="button"
                className="writing-chapter-menu-btn"
                aria-label={moreActionsLabel}
                title={moreActionsLabel}
                data-testid={`writing-chapter-menu-btn-${chapterId}`}
                icon={<FluentIcon name="more" width={14} height={14} />}
                onClick={(e) => e.stopPropagation()}
              />
            </MenuTrigger>
            <MenuPopover>
              <MenuList>
                <MenuItem
                  icon={<FluentIcon name="shield" width={14} height={14} />}
                  className={chainRunning ? undefined : styles.dangerItem}
                  disabled={chainRunning}
                  subText={chainRunning ? chainBusyHint : undefined}
                  title={chainRunning ? chainBusyHint : undefined}
                  data-testid="writing-chapter-ctx-safe-delete"
                  onClick={handleSafeDelete}
                >
                  {safeDeleteLabel}
                </MenuItem>
                {isLatest ? (
                  <MenuItem
                    icon={<FluentIcon name="undo" width={14} height={14} />}
                    className={chainRunning ? undefined : styles.dangerItem}
                    disabled={chainRunning}
                    subText={chainRunning ? chainBusyHint : undefined}
                    title={chainRunning ? chainBusyHint : undefined}
                    data-testid="writing-chapter-ctx-rollback-latest"
                    onClick={handleRollbackLatest}
                  >
                    {rollbackLatestLabel}
                  </MenuItem>
                ) : null}
                <MenuDivider />
                <MenuItem
                  icon={<FluentIcon name="history" width={14} height={14} />}
                  data-testid="writing-chapter-ctx-open-trash"
                  onClick={handleOpenTrash}
                >
                  {openTrashLabel}
                </MenuItem>
              </MenuList>
            </MenuPopover>
          </Menu>
        ) : null}
      </div>
      {onOpenStorySyncDraft && (
        <Button
          className="writing-chapter-meta-action"
          appearance="subtle"
          size="small"
          onClick={onOpenStorySyncDraft}
        >
          {storySyncDraftLabel}
        </Button>
      )}
      {onShowSources && (
        <Button
          className="writing-chapter-meta-action writing-chapter-source-btn"
          appearance="subtle"
          size="small"
          onClick={onShowSources}
        >
          {sourcesLabel}
        </Button>
      )}
    </li>
  );
});
