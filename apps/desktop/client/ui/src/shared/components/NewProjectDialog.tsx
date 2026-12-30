import { useEffect, useMemo, useRef, useState } from 'react';
import type { PostWriteDepthAxis } from '@closure/shared-contracts';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import { useToastStore } from '../store/toastStore';
import { ensureProjectRegistration, pickProjectParent } from '../api/projects';
import { resolveProjectCoverUrl } from '../utils/projectCoverUrl';
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  FluentIcon,
  Input,
  useId,
} from './fluent';
import { useDialogMotion } from './settings/useDialogMotion';
import { Collapsible } from './Collapsible';
import { SegmentedControl } from './SegmentedControl';
import { useModalStackRegistration } from '../store/modalStackStore';
import {
  evaluateEnhancedReadiness,
  requestEnhancedGenerationFocus,
} from '../../features/model-settings/rolesModel';
import {
  buildNewProjectCreativePreferences,
  NewProjectWorkingStyleFields,
  RECOMMENDED_POST_WRITE_DEPTH,
  type WorkingStylePresetKey,
} from './NewProjectWorkingStyleFields';
import { callDesktop, callDesktopOptional } from '../api/callDesktop';
import { AlertBanner } from './feedback';

type Props = {
  open?: boolean;
  onClose: () => void;
};

export function NewProjectDialog({ open = true, onClose }: Props) {
  const openProject = useAppStore((s) => s.openProject);
  const setAgentPanelOpen = useAppStore((s) => s.setAgentPanelOpen);
  const initProjectContentModeConfig = useAppStore((s) => s.initProjectContentModeConfig);
  const modelConfig = useAppStore((s) => s.modelConfig);
  const openSettingsSection = useAppStore((s) => s.openSettingsSection);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const enhancedReadiness = useMemo(() => evaluateEnhancedReadiness(modelConfig), [modelConfig]);

  const [name, setName] = useState('');
  const type = 'novel' as const;
  const [parentDir, setParentDir] = useState('');
  const [contentMode, setContentMode] = useState<'all_ages' | 'r18'>('all_ages');
  const [r18Confirmed, setR18Confirmed] = useState(false);
  const [workingStylePreset, setWorkingStylePreset] = useState<WorkingStylePresetKey>('backbone');
  const [postWriteDepth, setPostWriteDepth] = useState<PostWriteDepthAxis>(
    RECOMMENDED_POST_WRITE_DEPTH.backbone,
  );
  const [postWriteDepthManuallySet, setPostWriteDepthManuallySet] = useState(false);
  const [coverSrc, setCoverSrc] = useState<string | null>(null);
  const coverPreviewUrl = useMemo(() => resolveProjectCoverUrl(null, coverSrc), [coverSrc]);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const coverLabelId = useId('new-project-cover-label');
  const motion = useDialogMotion(open);
  useModalStackRegistration('new-project-dialog', open, 'dialog', () => {
    if (!creating) onClose();
  });

  useEffect(() => {
    if (!open) return;
    setName('');
    setParentDir('');
    setContentMode('all_ages');
    setR18Confirmed(false);
    setWorkingStylePreset('backbone');
    setPostWriteDepth(RECOMMENDED_POST_WRITE_DEPTH.backbone);
    setPostWriteDepthManuallySet(false);
    setCoverSrc(null);
    setCreating(false);
    setError(null);
    nameInputRef.current?.focus();
  }, [open]);

  const handlePickDir = async () => {
    try {
      const dir = await pickProjectParent();
      if (dir) setParentDir(dir);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      showToast(t('projects.pickLocationFailed', { reason }), 'error');
    }
  };

  const handlePickCover = async () => {
    const file = await callDesktopOptional('project', 'pickCoverImage');
    if (file) setCoverSrc(file);
  };

  const handleRemoveCover = () => setCoverSrc(null);

  const handleWorkingStyleChange = (nextPreset: WorkingStylePresetKey) => {
    setWorkingStylePreset(nextPreset);
    if (!postWriteDepthManuallySet) {
      setPostWriteDepth(RECOMMENDED_POST_WRITE_DEPTH[nextPreset]);
    }
  };

  const handlePostWriteDepthChange = (nextDepth: PostWriteDepthAxis) => {
    setPostWriteDepth(nextDepth);
    setPostWriteDepthManuallySet(true);
  };

  const canCreate = Boolean(name.trim()) && (contentMode !== 'r18' || r18Confirmed);

  const handleCreate = async () => {
    if (!canCreate || creating) return;
    setError(null);
    setCreating(true);
    try {
      // Round 13 P1 #1 / Round 17 BLOCKER-1 & P1-1: Safely close & unbind ANY active
      // project (ordinary or 00000 showcase sandbox) ONLY at commit time (never on dialog
      // open, so Cancel/Escape keeps the user inside the current project) before issuing
      // new-project directory/cover/meta write IPCs.
      if (useAppStore.getState().currentProject) {
        const closed = await useAppStore.getState().closeProject();
        if (!closed.closed) {
          if (closed.error || closed.failed.length > 0) {
            const reason =
              closed.error ??
              closed.failed.map((path) => path.split(/[\\/]/).pop() ?? path).join(', ');
            showToast(`${t('topbar.saveFailed')} — ${reason}`, 'error');
          }
          setCreating(false);
          return;
        }
      }

      const projectDir = await callDesktop(
        'project',
        'createProjectDirectory',
        parentDir,
        name.trim(),
      );

      let coverImage: string | undefined;
      if (coverSrc) {
        coverImage = await callDesktop('project', 'copyCoverImage', coverSrc, projectDir);
      }

      const rawProjectId = await ensureProjectRegistration({
        project: { name: name.trim(), type, path: projectDir, coverImage },
      });
      const projectId = typeof rawProjectId === 'string' ? rawProjectId.trim() : '';
      if (!projectId) {
        const message = t('projects.createFailed', {
          reason: 'Project registration did not return a valid project ID',
        });
        setError(message);
        showToast(message, 'error');
        setCreating(false);
        return;
      }

      const creativePreferences = buildNewProjectCreativePreferences(
        workingStylePreset,
        postWriteDepth,
        postWriteDepthManuallySet,
      );
      const meta = {
        name: name.trim(),
        type,
        coverImage: coverImage ?? null,
        projectId,
        creativeBrief: { rawRequirement: name.trim() },
        ...(creativePreferences ? { creativePreferences } : {}),
        ...(contentMode === 'r18'
          ? {
              projectContentRating: 'r18' as const,
              contentRating: {
                sex: 'S4' as const,
                violence: 'V2' as const,
                r18: true,
                origin: 'manual' as const,
              },
              tags: ['R18'],
            }
          : {}),
      };
      // CR-008：save-meta 失败返回 {ok:false,error}（不抛错），此处检查以保留错误可见性。
      const saveResult = await callDesktop('project', 'saveProjectMeta', projectDir, meta);
      if (!saveResult.ok) {
        throw new Error(saveResult.error);
      }

      // Wave 3A：初始化写作规则尺度档位（all_ages -> public_serialized；r18 -> adult_native_r18）
      await initProjectContentModeConfig(projectDir, contentMode);

      const result = await openProject({
        projectId,
        name: name.trim(),
        path: projectDir,
        type,
        coverImage,
      });
      if (!result.opened) {
        if (result.error || result.failed.length > 0) {
          const reason =
            result.error ??
            result.failed.map((path) => path.split(/[\\/]/).pop() ?? path).join(', ');
          showToast(`${t('topbar.saveFailed')} — ${reason}`, 'error');
        }
        setCreating(false);
        return;
      }
      // 新项目落地即见工作台（冷启动邀请卡入口）——即便本会话中作者关过面板也重开。
      setAgentPanelOpen(true);
      onClose();
    } catch (err) {
      // Disk/permission/path/registration failures must be visible, not a dead button.
      const reason = err instanceof Error ? err.message : String(err);
      const message = t('projects.createFailed', { reason });
      setError(message);
      showToast(message, 'error');
      setCreating(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(_, data) => {
        if (!data.open && !creating) onClose();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className={`closure-global-dialog closure-global-dialog--md closure-project-dialog new-project-dialog${contentMode === 'r18' ? ' new-project-dialog--r18' : ''}`}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                className="closure-dialog-close-btn"
                icon={<FluentIcon name="close" />}
                aria-label={t('common.cancel')}
                onClick={onClose}
                disabled={creating}
              />
            }
          >
            {t('projects.newProject')}
          </DialogTitle>
          <DialogContent className="closure-project-dialog-content new-project-fields">
            <p className="closure-dialog-description">{t('projects.newProjectHint')}</p>

            {error ? (
              <AlertBanner intent="error" data-testid="new-project-error-banner">
                {error}
              </AlertBanner>
            ) : null}

            <div className="new-project-top-grid">
              <Field label={t('projects.projectName')} required>
                <Input
                  ref={nameInputRef}
                  placeholder={t('projects.projectName')}
                  value={name}
                  onChange={(_, data) => setName(data.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void handleCreate();
                  }}
                  autoFocus
                />
              </Field>

              <Field label={t('projects.location')}>
                <div className="new-project-dir-row">
                  <Input
                    className="new-project-dir-input"
                    readOnly
                    value={parentDir}
                    title={parentDir || t('projects.locationDefaultTitle')}
                    placeholder={t('projects.locationDefaultPlaceholder')}
                  />
                  <Button
                    icon={<FluentIcon name="openFolder" />}
                    aria-label={t('projects.location')}
                    onClick={() => void handlePickDir()}
                    disabled={creating}
                  />
                </div>
              </Field>
            </div>

            <Field
              label={t('overviewSetup.newProjectContentModeLabel')}
              hint={t('overviewSetup.newProjectContentModeHint')}
            >
              <div className="new-project-working-style new-project-content-mode">
                <SegmentedControl<'all_ages' | 'r18'>
                  variant="pill"
                  size="md"
                  className="new-project-working-style-seg"
                  optionClassName="new-project-working-style-btn"
                  activeOptionClassName="is-active"
                  aria-label={t('overviewSetup.newProjectContentModeLabel')}
                  disabled={creating}
                  value={contentMode}
                  onChange={(nextMode) => {
                    setContentMode(nextMode);
                    if (nextMode === 'all_ages') setR18Confirmed(false);
                  }}
                  options={[
                    { value: 'all_ages', label: t('overviewSetup.newProjectModeAllAges') },
                    { value: 'r18', label: t('overviewSetup.newProjectModeR18') },
                  ]}
                />
                <p className="new-project-working-style-desc">
                  {t(
                    contentMode === 'r18'
                      ? 'overviewSetup.newProjectModeR18Desc'
                      : 'overviewSetup.newProjectModeAllAgesDesc',
                  )}
                </p>
                {contentMode === 'r18' ? (
                  <div className="new-project-r18-stack">
                    <Checkbox
                      checked={r18Confirmed}
                      disabled={creating}
                      required
                      data-testid="new-project-r18-age-confirm"
                      label={t('overviewSetup.newProjectR18AgeConfirm')}
                      onChange={(_, data) => setR18Confirmed(Boolean(data.checked))}
                    />
                    {!enhancedReadiness.r18ReadyForAdultMode ? (
                      <AlertBanner
                        intent="warning"
                        className="new-project-r18-bar"
                        data-testid="new-project-r18-enhanced-guide"
                        title={<>{t('modelRoles.r18ReadinessBannerTitle')}</>}
                        extraActions={
                          <Button
                            type="button"
                            size="small"
                            appearance="secondary"
                            data-testid="new-project-r18-jump-btn"
                            disabled={creating}
                            onClick={() => {
                              onClose();
                              requestEnhancedGenerationFocus();
                              openSettingsSection('agent');
                            }}
                          >
                            {t('modelRoles.r18ReadinessJumpAction')}
                          </Button>
                        }
                      >
                        {t('modelRoles.r18ReadinessMissingDesc')}
                      </AlertBanner>
                    ) : null}
                    <Collapsible
                      className="new-project-scale-details closure-disclosure"
                      headerClassName="new-project-scale-summary closure-disclosure__trigger"
                      bodyClassName="closure-disclosure__body"
                      chevron="start"
                      chevronIcons={{ closed: 'chevron_right', open: 'expand_more' }}
                      header={
                        <span className="closure-disclosure__label">
                          <FluentIcon name="info" />
                          <span>{t('modelRoles.r18ScaleComparisonToggle')}</span>
                        </span>
                      }
                    >
                      <p
                        data-testid="new-project-scale-comparison-note"
                        className="new-project-scale-note"
                      >
                        <strong>{t('modelRoles.r18ScaleComparisonTitle')}</strong>
                        {' · '}
                        {t('modelRoles.r18ScaleComparisonDesc')}
                      </p>
                    </Collapsible>
                  </div>
                ) : null}
              </div>
            </Field>

            <NewProjectWorkingStyleFields
              workingStylePreset={workingStylePreset}
              postWriteDepth={postWriteDepth}
              disabled={creating}
              onWorkingStyleChange={handleWorkingStyleChange}
              onPostWriteDepthChange={handlePostWriteDepthChange}
              t={t}
            />

            <div className="new-project-cover-row" role="group" aria-labelledby={coverLabelId}>
              <div className="new-project-cover-info">
                <div id={coverLabelId} className="new-project-cover-label">
                  <span>{t('projects.coverImage')}</span>
                  <span className="new-project-cover-optional">{t('projects.optional')}</span>
                </div>
                <p className="new-project-cover-hint">{t('projects.coverHint')}</p>
              </div>
              {coverSrc ? (
                <div className="new-project-cover-preview">
                  {coverPreviewUrl ? (
                    <img
                      src={coverPreviewUrl}
                      alt={t('projects.coverImage')}
                      className="new-project-cover-img"
                    />
                  ) : null}
                  <Button
                    appearance="subtle"
                    className="new-project-cover-remove"
                    icon={<FluentIcon name="close" />}
                    onClick={handleRemoveCover}
                    disabled={creating}
                    aria-label={t('common.delete')}
                  />
                </div>
              ) : (
                <Button
                  appearance="subtle"
                  className="new-project-cover-pick"
                  icon={<FluentIcon name="add" />}
                  onClick={() => void handlePickCover()}
                  disabled={creating}
                >
                  {t('projects.pickCover')}
                </Button>
              )}
            </div>
          </DialogContent>
          <DialogActions>
            <Button onClick={onClose} disabled={creating}>
              {t('projects.cancel')}
            </Button>
            <Button
              appearance="primary"
              onClick={() => void handleCreate()}
              disabled={!canCreate || creating}
            >
              {creating ? t('auth.pleaseWait') : t('projects.create')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
