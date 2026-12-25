import { useEffect, useState } from 'react';
import type { GitFileAtCommitDetail } from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Spinner,
  Tab,
  TabList,
} from '../../shared/components/fluent';
import { ContentTransition, CopyIconButton } from '../../shared/components/motion';
import { useToastStore } from '../../shared/store/toastStore';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { FieldError } from '../../shared/components/feedback';

type DrawerTab = 'diff' | 'content' | 'parent';

async function copyToClipboardSafe(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard-unavailable');
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.warn('TimelineFileDiffDrawer: clipboard write failed', err);
    return false;
  }
}

export function TimelineFileDiffDrawer(props: {
  open: boolean;
  projectDir: string;
  oid: string;
  filepath: string;
  loadFileDetail: (
    projectDir: string,
    oid: string,
    filepath: string,
  ) => Promise<GitFileAtCommitDetail | null>;
  onClose: () => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}) {
  const { open, projectDir, oid, filepath, loadFileDetail, onClose, t } = props;
  const showToast = useToastStore((s) => s.showToast);
  useModalStackRegistration('timeline-file-diff-drawer', open, 'dialog', onClose);
  const motion = useDialogMotion(open);

  const [tab, setTab] = useState<DrawerTab>('diff');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<GitFileAtCommitDetail | null>(null);

  useEffect(() => {
    if (!open || !projectDir || !oid || !filepath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setDetail(null);
    setTab('diff');

    void loadFileDetail(projectDir, oid, filepath)
      .then((res) => {
        if (cancelled) return;
        setDetail(res);
        if (res && !res.unifiedDiff && res.content !== null) {
          setTab('content');
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, projectDir, oid, filepath, loadFileDetail]);

  const [retainedMeta, setRetainedMeta] = useState({ oid, filepath });
  if (open && (retainedMeta.oid !== oid || retainedMeta.filepath !== filepath)) {
    setRetainedMeta({ oid, filepath });
  }
  const displayOid = open ? oid : retainedMeta.oid;
  const displayFilepath = open ? filepath : retainedMeta.filepath;

  const copyableContent =
    tab === 'parent'
      ? (detail?.parentContent ?? '')
      : (detail?.content ?? detail?.parentContent ?? '');

  const diffLines = detail?.unifiedDiff ? detail.unifiedDiff.split('\n') : [];

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open) onClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--lg timeline-file-drawer"
        data-testid="timeline-file-diff-drawer"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle>{t('timeline.fileDrawerTitle', { filepath: displayFilepath })}</DialogTitle>
          <DialogContent>
            <div className="timeline-drawer-body">
              <p className="timeline-drawer-subtitle">
                {t('timeline.fileDrawerSubtitle', { oid: displayOid.slice(0, 7) })}
              </p>

              <div className="timeline-drawer-toolbar">
                <TabList
                  size="small"
                  selectedValue={tab}
                  onTabSelect={(_, data) => {
                    if (
                      data.value === 'diff' ||
                      data.value === 'content' ||
                      data.value === 'parent'
                    ) {
                      setTab(data.value);
                    }
                  }}
                >
                  <Tab value="diff" data-testid="timeline-drawer-tab-diff">
                    {t('timeline.fileDrawerTabDiff')}
                  </Tab>
                  <Tab value="content" data-testid="timeline-drawer-tab-content">
                    {t('timeline.fileDrawerTabContent')}
                  </Tab>
                  {detail?.parentContent !== null && detail?.parentContent !== undefined && (
                    <Tab value="parent" data-testid="timeline-drawer-tab-parent">
                      {t('timeline.fileDrawerTabParent')}
                    </Tab>
                  )}
                </TabList>

                <div className="timeline-drawer-copy-actions">
                  {detail?.unifiedDiff && (
                    <CopyIconButton
                      size="small"
                      appearance="subtle"
                      iconOnly={false}
                      tooltip={false}
                      label={t('timeline.fileDrawerCopyDiff')}
                      copiedLabel={t('timeline.fileDrawerCopiedDiff')}
                      onCopy={async () => {
                        const ok = await copyToClipboardSafe(detail.unifiedDiff);
                        if (ok) showToast(t('timeline.fileDrawerCopiedDiff'), 'success');
                        return ok;
                      }}
                      data-testid="timeline-drawer-copy-diff"
                    />
                  )}
                  <CopyIconButton
                    size="small"
                    appearance="outline"
                    iconOnly={false}
                    tooltip={false}
                    disabled={!copyableContent}
                    label={t('timeline.fileDrawerCopyContent')}
                    copiedLabel={t('timeline.fileDrawerCopiedContent')}
                    onCopy={async () => {
                      const ok = await copyToClipboardSafe(copyableContent);
                      if (ok) showToast(t('timeline.fileDrawerCopiedContent'), 'success');
                      return ok;
                    }}
                    data-testid="timeline-drawer-copy-content"
                  />
                </div>
              </div>

              {loading && (
                <div className="timeline-drawer-state">
                  <Spinner size="small" label={t('timeline.loading')} />
                </div>
              )}

              {error && (
                <FieldError role="alert" className="timeline-onboard-error">
                  {error}
                </FieldError>
              )}

              {!loading && !error && detail && (
                <ContentTransition transitionKey={tab}>
                  {detail.truncated && tab === 'diff' && (
                    <div className="timeline-drawer-notice">
                      {t('timeline.fileDrawerTruncated')}
                    </div>
                  )}

                  {tab === 'diff' &&
                    (diffLines.length === 0 ? (
                      <p className="timeline-diff-hint">{t('timeline.fileDrawerNoDiff')}</p>
                    ) : (
                      <div className="timeline-drawer-diff" data-testid="timeline-drawer-diff-view">
                        {diffLines.map((line, idx) => {
                          let lineCls = 'timeline-diff-line';
                          if (line.startsWith('+++') || line.startsWith('---')) {
                            lineCls += ' is-meta';
                          } else if (line.startsWith('@@')) {
                            lineCls += ' is-hunk';
                          } else if (line.startsWith('+')) {
                            lineCls += ' is-add';
                          } else if (line.startsWith('-')) {
                            lineCls += ' is-del';
                          }
                          return (
                            <div key={idx} className={lineCls}>
                              {line || ' '}
                            </div>
                          );
                        })}
                      </div>
                    ))}

                  {tab === 'content' &&
                    (detail.status === 'deleted' && detail.content === null ? (
                      <div className="timeline-drawer-notice">
                        {t('timeline.fileDrawerDeletedNotice')}
                      </div>
                    ) : detail.content ? (
                      <pre
                        className="timeline-drawer-prose"
                        data-testid="timeline-drawer-content-view"
                      >
                        {detail.content}
                      </pre>
                    ) : (
                      <p className="timeline-diff-hint">{t('timeline.fileDrawerEmptyContent')}</p>
                    ))}

                  {tab === 'parent' &&
                    (detail.parentContent ? (
                      <pre
                        className="timeline-drawer-prose"
                        data-testid="timeline-drawer-parent-view"
                      >
                        {detail.parentContent}
                      </pre>
                    ) : (
                      <p className="timeline-diff-hint">{t('timeline.fileDrawerEmptyContent')}</p>
                    ))}
                </ContentTransition>
              )}

              {!loading && !error && !detail && (
                <p className="timeline-diff-hint">{t('timeline.fileDrawerEmptyContent')}</p>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={onClose} data-testid="timeline-drawer-close-btn">
              {t('timeline.fileDrawerClose')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
