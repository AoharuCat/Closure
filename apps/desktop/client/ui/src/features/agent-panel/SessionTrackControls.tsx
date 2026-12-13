import {
  resolveAllowedSessionTrackScopes,
  type SessionTrackScope,
} from '@closure/shared-contracts/renderer';
import {
  Badge,
  Button,
  FluentIcon,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
} from '../../shared/components/fluent';
import type { TranslateVars } from '../../shared/i18n/useI18n';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import { isSandboxShowcaseMeta } from '../tour/sandboxGuard';
import { AgentFluentIcon } from './fluentAgentIcons';

type ProjectLike = {
  projectId?: string;
  path?: string;
  isSandboxShowcase?: boolean;
} | null;

type WritingRulesMap = Readonly<Record<string, { bookDistributionProfile?: string }>> | undefined;

export function resolveProjectBookDistributionProfile(
  projectPath: string | null | undefined,
  writingRulesByPath: WritingRulesMap,
): string | undefined {
  if (!projectPath || !writingRulesByPath) return undefined;
  const key = normalizeProjectPathForCompare(projectPath);
  return writingRulesByPath[key]?.bookDistributionProfile;
}

export function isDualTrackHybridProject(
  project: ProjectLike | undefined,
  writingRulesByPath: WritingRulesMap,
): boolean {
  const isSandbox = isSandboxShowcaseMeta(project);
  const profile = resolveProjectBookDistributionProfile(project?.path, writingRulesByPath);
  return resolveAllowedSessionTrackScopes(profile, isSandbox).length > 1;
}

export function SessionTrackBadge({
  trackScope,
  isDualTrack,
  t,
  testId,
  className,
}: {
  trackScope: SessionTrackScope | undefined;
  isDualTrack: boolean;
  t: (key: string, vars?: TranslateVars) => string;
  testId?: string;
  className?: string;
}) {
  if (!isDualTrack) return null;
  const effective: SessionTrackScope = trackScope === 'adult' ? 'adult' : 'public';
  const label =
    effective === 'adult' ? t('agent.sessionTrackAdultBadge') : t('agent.sessionTrackPublicBadge');
  return (
    <Badge
      appearance="tint"
      color={effective === 'adult' ? 'warning' : 'brand'}
      size="small"
      shape="rounded"
      className={className}
      data-testid={testId}
      data-track-scope={effective}
    >
      {label}
    </Badge>
  );
}

export function NewSessionTrackButton({
  isDualTrack,
  onCreateSession,
  t,
}: {
  isDualTrack: boolean;
  onCreateSession: (trackScope?: SessionTrackScope) => void;
  t: (key: string, vars?: TranslateVars) => string;
}) {
  if (!isDualTrack) {
    return (
      <Button
        type="button"
        appearance="subtle"
        size="small"
        className="agent-panel-icon-btn"
        data-testid="agent-new-session-btn"
        onClick={() => onCreateSession()}
        title={t('agent.newConversation')}
        aria-label={t('agent.newConversation')}
        icon={<AgentFluentIcon name="add" />}
      />
    );
  }

  return (
    <Menu positioning="below-end">
      <MenuTrigger disableButtonEnhancement>
        <Button
          type="button"
          appearance="subtle"
          size="small"
          className="agent-panel-icon-btn"
          data-testid="agent-new-session-btn"
          title={t('agent.newConversation')}
          aria-label={t('agent.newConversation')}
          icon={<AgentFluentIcon name="add" />}
        />
      </MenuTrigger>
      <MenuPopover data-testid="agent-new-session-track-menu">
        <MenuList>
          <MenuItem
            icon={<FluentIcon name="shield" />}
            subText={t('agent.newSessionTrackPublicDesc')}
            data-testid="agent-new-session-public"
            onClick={() => onCreateSession('public')}
          >
            {t('agent.newSessionTrackPublicTitle')}
          </MenuItem>
          <MenuItem
            icon={<FluentIcon name="sparkle" />}
            subText={t('agent.newSessionTrackAdultDesc')}
            data-testid="agent-new-session-adult"
            onClick={() => onCreateSession('adult')}
          >
            {t('agent.newSessionTrackAdultTitle')}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
