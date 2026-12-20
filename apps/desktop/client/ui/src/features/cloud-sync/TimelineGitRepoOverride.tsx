import { useEffect, useState } from 'react';
import type { ProjectCloudSyncCommand, ProjectCloudSyncStatusDto } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Input } from '../../shared/components/fluent';
import { isLikelyPublicCloudUrl } from './cloudSyncFormHelpers';

export interface PendingGitRepoOverride {
  readonly customGitRepoUrl: string;
  readonly customGitBranch: string | null;
}

export interface TimelineGitRepoOverrideProps {
  projectPath: string;
  status: ProjectCloudSyncStatusDto;
  disabled: boolean;
  onExecuteCommand: (command: ProjectCloudSyncCommand) => Promise<unknown>;
  onRequestPublicCloudConfirm: (override: PendingGitRepoOverride) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function TimelineGitRepoOverride({
  projectPath,
  status,
  disabled,
  onExecuteCommand,
  onRequestPublicCloudConfirm,
  t,
}: TimelineGitRepoOverrideProps) {
  const [expanded, setExpanded] = useState(false);
  const [repoUrl, setRepoUrl] = useState(status.customGitRepoUrl ?? '');
  const [branch, setBranch] = useState(status.customGitBranch ?? '');

  useEffect(() => {
    setRepoUrl(status.customGitRepoUrl ?? '');
    setBranch(status.customGitBranch ?? '');
  }, [status.customGitBranch, status.customGitRepoUrl, projectPath]);

  const hasOverride = Boolean(status.customGitRepoUrl?.trim() || status.customGitBranch?.trim());
  const badgeLabel =
    status.customGitBranch?.trim() || status.gitBranch?.trim() || t('cloudSync.backend.git');

  const handleSave = () => {
    const trimmedUrl = repoUrl.trim();
    const trimmedBranch = branch.trim();
    const nextOverride: PendingGitRepoOverride = {
      customGitRepoUrl: trimmedUrl,
      customGitBranch: trimmedBranch || null,
    };
    const isChangingUrl = trimmedUrl !== (status.customGitRepoUrl?.trim() ?? '');
    if (
      trimmedUrl &&
      status.localModelOnly &&
      isLikelyPublicCloudUrl(trimmedUrl) &&
      (!status.publicCloudOverrideGranted || isChangingUrl)
    ) {
      onRequestPublicCloudConfirm(nextOverride);
      return;
    }
    void onExecuteCommand({
      action: 'set-policy',
      projectPath,
      customGitRepoUrl: trimmedUrl || null,
      customGitBranch: trimmedBranch || null,
    });
  };

  const handleClear = () => {
    setRepoUrl('');
    setBranch('');
    void onExecuteCommand({
      action: 'set-policy',
      projectPath,
      customGitRepoUrl: null,
      customGitBranch: null,
    });
  };

  return (
    <div className="timeline-cloud-sync__git-override" data-testid="timeline-git-repo-override">
      <div className="timeline-cloud-sync__git-override-header">
        <Button
          size="small"
          appearance="subtle"
          className="timeline-cloud-sync__git-override-toggle"
          icon={<FluentIcon name="branch" />}
          iconPosition="before"
          aria-expanded={expanded}
          disabled={disabled}
          data-testid="timeline-git-repo-toggle"
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="timeline-cloud-sync__git-override-label">
            <span>{t('cloudSync.timeline.customRepoToggle')}</span>
            <FluentIcon name={expanded ? 'chevronUp' : 'chevronDown'} />
          </span>
        </Button>
        {hasOverride && (
          <Badge appearance="outline" data-testid="timeline-git-repo-badge">
            {badgeLabel}
          </Badge>
        )}
      </div>

      {expanded && (
        <div
          className="timeline-cloud-sync__git-override-form"
          data-testid="timeline-git-repo-form"
        >
          <div className="cloud-sync-form-field">
            <span className="cloud-sync-field-label">{t('cloudSync.timeline.customRepoUrl')}</span>
            <Input
              size="small"
              value={repoUrl}
              disabled={disabled}
              placeholder="https://github.com/owner/book-vault.git"
              aria-label={t('cloudSync.timeline.customRepoUrl')}
              data-testid="timeline-git-repo-url-input"
              onChange={(_, d) => setRepoUrl(d.value)}
            />
          </div>
          <div className="cloud-sync-form-field">
            <span className="cloud-sync-field-label">{t('cloudSync.timeline.customBranch')}</span>
            <Input
              size="small"
              value={branch}
              disabled={disabled}
              placeholder="main"
              aria-label={t('cloudSync.timeline.customBranch')}
              data-testid="timeline-git-repo-branch-input"
              onChange={(_, d) => setBranch(d.value)}
            />
          </div>
          <div className="cloud-sync-actions-row">
            <Button
              size="small"
              appearance="primary"
              disabled={disabled}
              data-testid="timeline-git-repo-save-btn"
              onClick={handleSave}
            >
              {t('cloudSync.actions.saveConfig')}
            </Button>
            {(hasOverride || repoUrl.trim() || branch.trim()) && (
              <Button
                size="small"
                appearance="subtle"
                disabled={disabled}
                data-testid="timeline-git-repo-clear-btn"
                onClick={handleClear}
              >
                {t('cloudSync.timeline.customRepoClear')}
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
