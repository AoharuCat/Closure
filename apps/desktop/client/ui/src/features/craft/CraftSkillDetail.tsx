/**
 * Wave 10 Batch 10.2 · 写作方法论（Skill）右侧详情与参考文档阅读器。
 * 支持 SKILL.md 与 `references/*.md` 切换阅览。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CraftKbSkillSummary } from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, Tab, TabList } from '../../shared/components/fluent';
import { ContentTransition, CopyIconButton } from '../../shared/components/motion';
import { PanelError, PanelLoading } from '../../shared/components/panel';
import { presetHubApi } from '../../shared/api/presetHubApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { stripFrontmatter } from '../../shared/utils/frontmatter';
import { renderMarkdown } from '../../shared/utils/markdown';
import { dispatchDeepCreativeHandoff } from '../../shared/utils/deepCreativeEntryBridge';
import { formatSkillDisplayTitle, formatSkillProducesLabel } from './CraftSkillsView';

export interface CraftSkillDetailProps {
  skillId: string;
}

const MAIN_DOC_TAB = '__skill__';

export function CraftSkillDetail({ skillId }: CraftSkillDetailProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [skill, setSkill] = useState<CraftKbSkillSummary | null>(null);
  const [activeDoc, setActiveDoc] = useState<string>(MAIN_DOC_TAB);
  const [markdown, setMarkdown] = useState('');
  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      reqSeqRef.current += 1;
    };
  }, []);

  const loadContent = useCallback(
    async (refFile?: string) => {
      const reqSeq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      const result = await presetHubApi.readSkill(
        refFile ? { skillId, referenceFile: refFile } : { skillId },
      );
      if (!mountedRef.current || reqSeqRef.current !== reqSeq) return;
      if (!result.found || !result.skill) {
        setError(result.error ?? 'skill-not-found');
        setLoading(false);
        return;
      }
      setSkill(result.skill);
      setMarkdown(refFile ? (result.referenceMarkdown ?? '') : (result.markdown ?? ''));
      setLoading(false);
    },
    [skillId],
  );

  useEffect(() => {
    setActiveDoc(MAIN_DOC_TAB);
    void loadContent();
  }, [loadContent]);

  const handleSelectDocTab = (tabValue: string) => {
    setActiveDoc(tabValue);
    void loadContent(tabValue === MAIN_DOC_TAB ? undefined : tabValue);
  };

  const handleCopyMarkdown = async (): Promise<boolean> => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard-unavailable');
      await navigator.clipboard.writeText(stripFrontmatter(markdown));
      showToast(t('craft.hub.skills.copiedToast'), 'success');
      return true;
    } catch (err) {
      console.warn('CraftSkillDetail: clipboard write failed', err);
      showToast(t('craft.hub.skills.copyFailedToast'), 'error');
      return false;
    }
  };

  const handleLaunchInChat = () => {
    const displayTitle = skill ? formatSkillDisplayTitle(skill, t) : skillId;
    const dispatched = dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: displayTitle,
      prompt: t('craft.hub.skills.launchInChatPrompt', {
        skillId,
        title: displayTitle,
      }),
    });
    if (dispatched) {
      showToast(t('craft.hub.skills.launchedInChatToast', { title: displayTitle }), 'success');
    }
  };

  const renderedHtml = useMemo(() => renderMarkdown(stripFrontmatter(markdown)), [markdown]);

  if (loading && skill === null) {
    return (
      <div className="craft-detail-content" data-craft-skill-detail={skillId}>
        <PanelLoading
          className="materials-state"
          rows={6}
          twoLine
          label={t('craft.list.loading')}
        />
      </div>
    );
  }

  if (error !== null && skill === null) {
    return (
      <div className="craft-detail-content" data-craft-skill-detail={skillId}>
        <PanelError
          className="materials-state"
          title={t('craft.list.error', { message: error })}
          onRetry={() => {
            void loadContent();
          }}
          retryLabel={t('craft.action.refresh')}
        />
      </div>
    );
  }

  return (
    <div className="craft-detail-content craft-hub-detail" data-craft-skill-detail={skillId}>
      <div className="craft-hub-detail-toolbar">
        <div className="craft-hub-detail-badges">
          {skill?.produces && (
            <Badge size="small" appearance="tint" color="informative">
              {formatSkillProducesLabel(skill.produces, t) ?? skill.produces}
            </Badge>
          )}
        </div>
        <div className="craft-hub-detail-actions">
          <Button
            type="button"
            size="small"
            appearance="primary"
            icon={<FluentIcon name="chat" />}
            onClick={handleLaunchInChat}
            data-craft-skill-action="launch-in-chat"
            data-testid="craft-skill-launch-chat-btn"
          >
            {t('craft.hub.skills.launchInChatAction', { skillId })}
          </Button>
          <CopyIconButton
            iconOnly={false}
            tooltip={false}
            size="small"
            appearance="secondary"
            label={t('craft.hub.skills.copyAction')}
            copiedLabel={t('craft.hub.skills.copiedToast')}
            onCopy={handleCopyMarkdown}
            data-craft-skill-action="copy"
          />
        </div>
      </div>

      {skill?.description && <p className="craft-hub-detail-summary">{skill.description}</p>}

      {skill && skill.referenceFiles.length > 0 && (
        <div className="craft-hub-subtabs">
          <TabList
            size="small"
            selectedValue={activeDoc}
            onTabSelect={(_, data) => handleSelectDocTab(String(data.value))}
          >
            <Tab value={MAIN_DOC_TAB} data-craft-skill-doc="main">
              {t('craft.hub.skills.mainDocTab')}
            </Tab>
            {skill.referenceFiles.map((refFile) => (
              <Tab key={refFile} value={refFile} data-craft-skill-doc={refFile}>
                {refFile}
              </Tab>
            ))}
          </TabList>
        </div>
      )}

      <ContentTransition
        transitionKey={`${skillId}:${activeDoc}:${loading ? 'loading' : error !== null ? 'error' : 'ready'}`}
        distance={loading || error !== null ? 0 : 4}
      >
        {loading ? (
          <PanelLoading
            className="materials-state"
            rows={5}
            twoLine
            label={t('craft.list.loading')}
          />
        ) : error !== null ? (
          <PanelError
            className="materials-state"
            title={t('craft.list.error', { message: error })}
          />
        ) : (
          <div
            className="craft-md-viewer agent-msg-md"
            data-craft-skill-markdown="true"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        )}
      </ContentTransition>
    </div>
  );
}
