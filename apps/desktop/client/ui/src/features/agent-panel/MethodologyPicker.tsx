import './agent-methodology.css';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../../shared/store/appStore';
import { useDeepInquiryStore } from '../../shared/store/deepInquiryStore';
import { useToastStore } from '../../shared/store/toastStore';
import { useI18n } from '../../shared/i18n/useI18n';
import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Button,
  FluentIcon,
  Input,
} from '../../shared/components/fluent';
import type { ExpertProfileCatalogItem } from '@closure/shared-contracts/renderer';
import { dispatchDeepCreativeHandoff } from '../deep-creative/v2/deepCreativeHandoff';
import { Collapsible } from '../../shared/components/Collapsible';
// 09-29 UI 美化 W3（design §11 / R9）：子视图套统一面板族（错误/空态走 PanelError / PanelEmpty）。
import {
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelLoading,
  PanelShell,
} from '../../shared/components/panel';
import { methodologyDisplayName, methodologySearchAliases } from './methodologyPresentation';
import { FadeRise } from '../../shared/components/motion';
// 9.1 W1：9.2 W4 已落的 slice 纯函数直接消费（methodology 分组 + 来源徽章键——零逻辑迁移）。
import { agentSkillSourceBadgeKey, groupAgentSkills } from '../../shared/store/agentSkillSlice';
import { getMethodologyRecommendation } from '../../shared/api/agent';
// F4（fluent2 §5）：Material 字形 → Fluent SVG 的域内翻译层（图标单源）。
import { AgentFluentIcon } from './fluentAgentIcons';
import type {
  AgentSkillInfo,
  MethodologyRecommendationItem,
  MethodologyRecommendationPayload,
} from '../../shared/api/agent';

type Props = { onClose: () => void };

/**
 * 9.1 灵感入口 W1：方法论选择面（AgentPanel 动作区按钮 → 面板视图切换，mirror
 * AgentSettings 视图模式；9.8 创作模式入口将来同面不同入口，动作区留相邻位）。
 *
 * - 数据 = `agentSkills` 载荷（listSkills）经 groupAgentSkills 取 methodology 分组；
 *   三态来源徽章 + appliesTo/produces 元数据**展示不过滤**（D6 红线——appliesTo 是
 *   语义元数据，禁机械过滤键）。
 * - 空态（零方法论）= 缺省文案 + 编写指南提示（骨架见随包 resources/skills/README.md）。
 * - 选定 → 组装 `@skill <name>` **普通消息**走既有 sendAgentMessage（mirror 空态 chip
 *   先例——预载 + 纪律段同 turn 生效，零特例通道；手输 @skill 兼容不动）；发送 false
 *   （run 抢占/检视态等 no-op）**不关面板**留选择面（CR-2 发送失败守卫）。
 * - 挂载刷新期 start 禁用 + 加载失败错误态（重试钮）+ 含空白名条目禁启（CR-2/CR-4）。
 */
function isLearnedCrystallizedSkill(skill: AgentSkillInfo): boolean {
  if ((skill as { learned?: boolean }).learned) return true;
  const normalizedPath = (skill.location ?? '').replace(/\\/g, '/').toLowerCase();
  return normalizedPath.includes('/.closure/skills/learned-');
}

export function MethodologyPicker({ onClose }: Props) {
  const {
    resolvedLocale,
    agentSkills,
    agentSkillError,
    sendAgentMessage,
    loadAgentSkills,
    activeSessionRunning,
    agentViewReadonly,
    agentSessionId,
  } = useAppStore(
    useShallow((s) => ({
      resolvedLocale: s.resolvedLocale,
      agentSkills: s.agentSkills,
      agentSkillError: s.agentSkillError,
      sendAgentMessage: s.sendAgentMessage,
      loadAgentSkills: s.loadAgentSkills,
      activeSessionRunning: s.activeSessionRunning,
      agentViewReadonly: s.agentViewReadonly,
      agentSessionId: s.agentSessionId,
    })),
  );
  const { diExpertProfiles, diLoadExpertProfiles } = useDeepInquiryStore(
    useShallow((s) => ({
      diExpertProfiles: s.diExpertProfiles,
      diLoadExpertProfiles: s.diLoadExpertProfiles,
    })),
  );
  const { t } = useI18n(resolvedLocale);
  const showToast = useToastStore((s) => s.showToast);
  const [query, setQuery] = useState('');
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const sendingRef = useRef(false);
  const browserRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = browserRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? 0;
      if (width > 0) setNarrow(width < 660);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 挂载刷新一次（mirror AgentSettings 的 loadSkillPackages 挂载拉取）——面板挂载后
  // 新增/停用的技能即时可见。CR-2 刷新竞态：slice 无 loading 旗 → 组件本地 state 包
  // loadAgentSkills promise，载荷落 store 前 start 禁用（旧空表上可点 = 假动作）。
  const [refreshing, setRefreshing] = useState(true);
  useEffect(() => {
    let alive = true;
    void Promise.resolve(loadAgentSkills()).finally(() => {
      if (alive) setRefreshing(false);
    });
    return () => {
      alive = false;
    };
  }, [loadAgentSkills]);

  // 9.5 W3（design §4 D5-D6）：推荐拉取——与 loadAgentSkills 同批挂载拉取，本地 state +
  // 竞态守卫（alive 旗 mirror refreshing 模式）；**不入 zustand**（按需面——agentSkills 载荷
  // 已带全元数据）。null = 未判定过 / 判定降级（D6：UI 只暴露成功态）；拉取失败同落 null
  // ——推荐是增行面，零占位零错误态（视觉克制红线）。projectPath 变更重拉（切项目不残留）。
  const [recommendation, setRecommendation] = useState<MethodologyRecommendationPayload | null>(
    null,
  );
  const projectPath = useAppStore((s) => s.currentProject?.path) ?? null;
  useEffect(() => {
    let alive = true;
    if (!projectPath) {
      setRecommendation(null);
      return;
    }
    getMethodologyRecommendation(
      projectPath,
      agentViewReadonly ? undefined : (agentSessionId ?? undefined),
    )
      .then((payload) => {
        if (alive) setRecommendation(payload ?? null);
      })
      .catch(() => {
        if (alive) setRecommendation(null);
      });
    return () => {
      alive = false;
    };
  }, [projectPath, agentSessionId, agentViewReadonly]);

  useEffect(() => {
    if (typeof diLoadExpertProfiles !== 'function') return;
    void diLoadExpertProfiles({ projectPath: projectPath ?? undefined, includeBlocked: true });
  }, [projectPath, diLoadExpertProfiles]);

  const safeExpertProfiles = Array.isArray(diExpertProfiles) ? diExpertProfiles : [];
  const { methodologies, others } = useMemo(() => groupAgentSkills(agentSkills), [agentSkills]);
  const totalSkillCount = methodologies.length + others.length;
  const totalCatalogCount = totalSkillCount + safeExpertProfiles.length;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const matchesSkillQuery = (skill: AgentSkillInfo) =>
    `${methodologyDisplayName(skill.name, t)} ${methodologySearchAliases(skill.name)} ${skill.name} ${skill.description ?? ''} ${skill.appliesTo ?? ''} ${skill.produces ?? ''}`
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  const matchesExpertQuery = (profile: ExpertProfileCatalogItem) =>
    `${profile.name} ${profile.id} ${profile.focusDimension} ${profile.describe} ${(profile.domainTags ?? []).join(' ')}`
      .toLocaleLowerCase()
      .includes(normalizedQuery);
  const visibleMethods = methodologies.filter(matchesSkillQuery);
  const visibleOthers = others.filter(matchesSkillQuery);
  const visibleExperts = safeExpertProfiles.filter(matchesExpertQuery);
  const allVisibleSkills = [...visibleMethods, ...visibleOthers];
  const selected =
    allVisibleSkills.find((skill) => skill.name === selectedName) ?? allVisibleSkills[0];
  // 推荐条目过滤（9.5 W3）：item.name ∈ 当前方法论分组——推荐 skill 已删/停用 → 该条不渲染；
  // 全滤空 → 无推荐区。存在性过滤非类型过滤（不触先验非门禁红线——design §5）；推荐序保持
  // 判定 LLM 的优先次序（不重排）。CR-7（9.5 CR 批）：memo 旁同款元素级防御——坏元素
  //（null/非 string name/reason）逐个跳过不崩（api 层过滤是第一道，本组件直消费载荷，
  //  双防线 mirror listAgentSkills CR-1 哲学）。
  const recommendedEntries = useMemo(() => {
    if (!recommendation) return [];
    const byName = new Map(methodologies.map((skill) => [skill.name, skill] as const));
    const entries: { item: MethodologyRecommendationItem; skill: AgentSkillInfo }[] = [];
    for (const item of recommendation.items) {
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.name !== 'string' ||
        typeof item.reason !== 'string'
      ) {
        continue;
      }
      const skill = byName.get(item.name);
      if (skill) entries.push({ item, skill });
    }
    return entries;
  }, [recommendation, methodologies]);
  // InsightCard 纪律：sendAgentMessage 在 run 中静默 no-op——不显式禁用 = 点击假死。
  // 检视态（bg 子会话视图）同锁（sendAgentMessage 内同款守卫，此处显式呈现禁用态）。
  const startDisabled =
    refreshing ||
    submitting ||
    activeSessionRunning ||
    agentViewReadonly ||
    Boolean(agentSkillError);

  const handleStart = async (skill: AgentSkillInfo) => {
    if (startDisabled || sendingRef.current || /\s/.test(skill.name)) return;
    sendingRef.current = true;
    setSubmitting(true);
    // mirror 空态 chip：普通用户消息走正常 send 链路，runtime 侧 parseSkillInvocation
    // 解析（@skill 语法既有通道零改动）。
    try {
      const sent = await sendAgentMessage(`@skill ${skill.name}`);
      if (!sent) {
        // CR-2 发送失败守卫：false = run 抢占/检视态 no-op——留在选择面（关面板 = 用户
        // 丢选择语境），toast 告知；成功才回聊天面看预载与第一问。
        showToast(t('agent.methodologyPickerSendFailed'), 'error');
        return;
      }
      onClose();
    } catch {
      showToast(t('agent.methodologyPickerSendFailed'), 'error');
    } finally {
      sendingRef.current = false;
      setSubmitting(false);
    }
  };

  const handleInvokeExpertProfile = (profile: ExpertProfileCatalogItem) => {
    if (!profile.selectable || profile.securityVerdict === 'blocked' || startDisabled) return;
    dispatchDeepCreativeHandoff({
      target: 'leader_chat',
      sourceLabel: profile.name,
      prompt: t('agentPanorama.expertProfiles.invokeExpertPrompt', {
        name: profile.name,
        focus: profile.focusDimension,
      }),
    });
    onClose();
  };

  const renderExpertProfilesSection = () => {
    if (visibleExperts.length === 0) return null;
    return (
      <section
        className="agent-expert-profiles-section"
        data-testid="agent-expert-profiles-section"
      >
        <div className="agent-methodology-group-head">
          <FluentIcon name="people" />
          <span className="agent-methodology-group-title">
            {t('agentPanorama.expertProfiles.sectionTitle')}
          </span>
          <span className="agent-methodology-group-count">{visibleExperts.length}</span>
        </div>
        <div className="agent-expert-profiles-list">
          {visibleExperts.map((profile) => {
            const isBlocked = profile.securityVerdict === 'blocked' || !profile.selectable;
            const isWarn = profile.securityVerdict === 'warn';
            const blockedSummary = profile.blockedReasons.join('; ');
            const warnSummary = profile.warnings.join('; ');
            return (
              <article
                key={profile.id}
                className={`agent-expert-profile-item${isBlocked ? ' is-blocked' : ''}`}
                data-expert-profile-id={profile.id}
                data-security-verdict={profile.securityVerdict}
              >
                <div className="agent-expert-profile-head">
                  <strong className="agent-methodology-name">{profile.name}</strong>
                  <Badge appearance="outline" size="small" shape="rounded">
                    {t(`agentPanorama.expertProfiles.role_${profile.roleKind}`)}
                  </Badge>
                  <Badge appearance="outline" size="small" shape="rounded">
                    {t(`agentPanorama.expertProfiles.source_${profile.source}`)}
                  </Badge>
                  {isWarn && (
                    <Badge
                      appearance="tint"
                      color="warning"
                      size="small"
                      shape="rounded"
                      className="agent-expert-security-badge"
                      data-testid={`agent-expert-security-${profile.id}`}
                      data-security-verdict="warn"
                      title={t('agentPanorama.expertProfiles.securityWarnTooltip', {
                        warnings: warnSummary || profile.name,
                      })}
                    >
                      {t('agentPanorama.expertProfiles.securityWarnBadge')}
                    </Badge>
                  )}
                  {isBlocked && (
                    <Badge
                      appearance="tint"
                      color="danger"
                      size="small"
                      shape="rounded"
                      className="agent-expert-security-badge"
                      data-testid={`agent-expert-security-${profile.id}`}
                      data-security-verdict="blocked"
                      title={t('agentPanorama.expertProfiles.securityBlockedTooltip', {
                        reasons: blockedSummary || profile.name,
                      })}
                    >
                      {t('agentPanorama.expertProfiles.securityBlockedBadge')}
                    </Badge>
                  )}
                  <Button
                    type="button"
                    size="small"
                    appearance="secondary"
                    className="agent-expert-invoke-btn"
                    disabled={isBlocked || startDisabled}
                    data-testid={`agent-expert-invoke-${profile.id}`}
                    title={
                      isBlocked
                        ? t('agentPanorama.expertProfiles.securityBlockedTooltip', {
                            reasons: blockedSummary || profile.name,
                          })
                        : t('agentPanorama.expertProfiles.invokeExpertBtn')
                    }
                    onClick={() => handleInvokeExpertProfile(profile)}
                  >
                    {t('agentPanorama.expertProfiles.invokeExpertBtn')}
                  </Button>
                </div>
                <p className="agent-methodology-desc">
                  {`${profile.focusDimension} — ${profile.describe}`}
                </p>
                {isBlocked && blockedSummary && (
                  <p
                    className="agent-expert-profile-reason is-blocked"
                    data-testid={`agent-expert-blocked-reason-${profile.id}`}
                  >
                    {t('agentPanorama.expertProfiles.securityBlockedTooltip', {
                      reasons: blockedSummary,
                    })}
                  </p>
                )}
                {!isBlocked && isWarn && warnSummary && (
                  <p
                    className="agent-expert-profile-reason is-warn"
                    data-testid={`agent-expert-warn-reason-${profile.id}`}
                  >
                    {t('agentPanorama.expertProfiles.securityWarnTooltip', {
                      warnings: warnSummary,
                    })}
                  </p>
                )}
              </article>
            );
          })}
        </div>
      </section>
    );
  };

  return (
    <PanelShell as="div" className="agent-settings agent-methodology-picker">
      <PanelBody className="agent-settings-body">
        <FadeRise distance={4}>
          <div ref={browserRef} className="agent-methodology-content">
            <p className="agent-settings-note">{t('agent.methodologyPickerHint')}</p>
            <Input
              className="agent-methodology-search"
              value={query}
              onChange={(_, data) => setQuery(data.value)}
              contentBefore={<AgentFluentIcon name="search" />}
              aria-label={t('agent.searchMethods')}
              placeholder={t('agent.searchMethods')}
            />
            {agentSkillError ? (
              // CR-2 错误态：加载失败如实告知（替代空态引导——空态是「真的没有」，错误是
              // 「有但读不到」，两种降级不可混），重试钮重调 loadAgentSkills。
              <PanelError
                className="agent-methodology-error"
                role="alert"
                title={t('agent.methodologyPickerErrorTitle')}
                message={agentSkillError}
                onRetry={() => {
                  setRefreshing(true);
                  void Promise.resolve(loadAgentSkills()).finally(() => setRefreshing(false));
                }}
                retryLabel={t('agent.methodologyPickerRetry')}
              />
            ) : refreshing && totalCatalogCount === 0 ? (
              <PanelLoading label={t('agent.loading')} />
            ) : totalCatalogCount === 0 ? (
              <PanelEmpty
                className="agent-methodology-empty"
                icon={<AgentFluentIcon name="lightbulb" />}
                title={t('agent.methodologyPickerEmpty')}
                description={t('agent.methodologyPickerEmptyHint')}
              />
            ) : (
              <>
                {recommendedEntries.length > 0 && (
                  // 9.5 W3：推荐区置顶（分组列表上方）——只增行：列表排序/禁选逻辑零改动
                  //（AC7 红线）；启动钮走既有 handleStart（D8 人导演：推荐只呈现，启动恒经
                  // 作者点击，零新启动机械）。
                  <div className="agent-methodology-recommendation">
                    <div className="agent-methodology-recommendation-head">
                      <span className="agent-methodology-recommendation-title">
                        {t('agent.methodologyRecommendationTitle')}
                      </span>
                      <span className="agent-methodology-recommendation-basis">
                        {t('agent.methodologyRecommendationBasis')}
                      </span>
                    </div>
                    {recommendedEntries.map(({ item, skill }) => (
                      <div
                        key={`recommendation-${skill.name}`}
                        className="agent-methodology-recommendation-item"
                      >
                        <div className="agent-methodology-item-head">
                          <span className="agent-methodology-name">
                            {methodologyDisplayName(skill.name, t)}
                          </span>
                          <Button
                            type="button"
                            size="small"
                            className="agent-methodology-start"
                            onClick={() => handleStart(skill)}
                            disabled={startDisabled || /\s/.test(skill.name)}
                            title={
                              /\s/.test(skill.name)
                                ? t('agent.methodologyPickerNameWhitespace')
                                : t('agent.methodologyPickerStart')
                            }
                          >
                            {t('agent.methodologyPickerStart')}
                          </Button>
                        </div>
                        <p className="agent-methodology-desc">{item.reason}</p>
                      </div>
                    ))}
                  </div>
                )}
                {allVisibleSkills.length === 0 && visibleExperts.length === 0 ? (
                  <PanelEmpty title={t('agent.searchNoResults')} decorated={false} />
                ) : allVisibleSkills.length === 0 ? (
                  renderExpertProfilesSection()
                ) : narrow ? (
                  <div className="agent-methodology-narrow-groups">
                    {visibleMethods.length > 0 && (
                      <div className="agent-methodology-group" data-skill-group="methodologies">
                        <div className="agent-methodology-group-head">
                          <AgentFluentIcon name="lightbulb" />
                          <span className="agent-methodology-group-title">
                            {t('agent.skillGroupMethodology')}
                          </span>
                          <span className="agent-methodology-group-count">
                            {visibleMethods.length}
                          </span>
                        </div>
                        <Accordion
                          collapsible
                          className="wb-method-acc"
                          aria-label={t('agent.skillGroupMethodology')}
                        >
                          {visibleMethods.map((skill) => {
                            const badgeKey = agentSkillSourceBadgeKey(skill.source);
                            const nameBlocked = /\s/.test(skill.name);
                            return (
                              <AccordionItem
                                key={skill.name}
                                value={skill.name}
                                className="wb-method-acc-item"
                              >
                                <AccordionHeader className="wb-method-acc-head">
                                  <span className="agent-methodology-name">
                                    {methodologyDisplayName(skill.name, t)}
                                  </span>
                                  {badgeKey && (
                                    <span className="agent-methodology-badge">{t(badgeKey)}</span>
                                  )}
                                  {isLearnedCrystallizedSkill(skill) && (
                                    <Badge
                                      appearance="tint"
                                      color="informative"
                                      size="small"
                                      shape="rounded"
                                      className="agent-learned-skill-badge"
                                    >
                                      {t('agentPanorama.expertProfiles.learnedBadge')}
                                    </Badge>
                                  )}
                                </AccordionHeader>
                                <AccordionPanel className="wb-method-acc-panel">
                                  {skill.description && (
                                    <p className="agent-methodology-desc">{skill.description}</p>
                                  )}
                                  {(skill.appliesTo || skill.produces) && (
                                    <dl className="agent-methodology-meta">
                                      {skill.appliesTo && (
                                        <div>
                                          <dt>{t('agent.methodologySkillAppliesTo')}</dt>
                                          <dd>{skill.appliesTo}</dd>
                                        </div>
                                      )}
                                      {skill.produces && (
                                        <div>
                                          <dt>{t('agent.methodologySkillProduces')}</dt>
                                          <dd>{skill.produces}</dd>
                                        </div>
                                      )}
                                    </dl>
                                  )}
                                  <Button
                                    type="button"
                                    appearance="primary"
                                    size="small"
                                    className="agent-methodology-start"
                                    onClick={() => handleStart(skill)}
                                    disabled={startDisabled || nameBlocked}
                                    title={
                                      nameBlocked
                                        ? t('agent.methodologyPickerNameWhitespace')
                                        : t('agent.methodologyPickerStart')
                                    }
                                  >
                                    {t('agent.methodologyPickerStart')}
                                  </Button>
                                </AccordionPanel>
                              </AccordionItem>
                            );
                          })}
                        </Accordion>
                      </div>
                    )}
                    {visibleOthers.length > 0 && (
                      <div className="agent-methodology-group" data-skill-group="others">
                        <div className="agent-methodology-group-head">
                          <AgentFluentIcon name="extension" />
                          <span className="agent-methodology-group-title">
                            {t('agent.skillGroupOther')}
                          </span>
                          <span className="agent-methodology-group-count">
                            {visibleOthers.length}
                          </span>
                        </div>
                        <Accordion
                          collapsible
                          className="wb-method-acc"
                          aria-label={t('agent.skillGroupOther')}
                        >
                          {visibleOthers.map((skill) => {
                            const badgeKey = agentSkillSourceBadgeKey(skill.source);
                            const nameBlocked = /\s/.test(skill.name);
                            return (
                              <AccordionItem
                                key={skill.name}
                                value={skill.name}
                                className="wb-method-acc-item"
                              >
                                <AccordionHeader className="wb-method-acc-head">
                                  <span className="agent-methodology-name">
                                    {methodologyDisplayName(skill.name, t)}
                                  </span>
                                  {badgeKey && (
                                    <span className="agent-methodology-badge">{t(badgeKey)}</span>
                                  )}
                                  {isLearnedCrystallizedSkill(skill) && (
                                    <Badge
                                      appearance="tint"
                                      color="informative"
                                      size="small"
                                      shape="rounded"
                                      className="agent-learned-skill-badge"
                                    >
                                      {t('agentPanorama.expertProfiles.learnedBadge')}
                                    </Badge>
                                  )}
                                </AccordionHeader>
                                <AccordionPanel className="wb-method-acc-panel">
                                  {skill.description && (
                                    <p className="agent-methodology-desc">{skill.description}</p>
                                  )}
                                  {(skill.appliesTo || skill.produces) && (
                                    <dl className="agent-methodology-meta">
                                      {skill.appliesTo && (
                                        <div>
                                          <dt>{t('agent.methodologySkillAppliesTo')}</dt>
                                          <dd>{skill.appliesTo}</dd>
                                        </div>
                                      )}
                                      {skill.produces && (
                                        <div>
                                          <dt>{t('agent.methodologySkillProduces')}</dt>
                                          <dd>{skill.produces}</dd>
                                        </div>
                                      )}
                                    </dl>
                                  )}
                                  <Button
                                    type="button"
                                    appearance="primary"
                                    size="small"
                                    className="agent-methodology-start"
                                    onClick={() => handleStart(skill)}
                                    disabled={startDisabled || nameBlocked}
                                    title={
                                      nameBlocked
                                        ? t('agent.methodologyPickerNameWhitespace')
                                        : t('agent.methodologyPickerStart')
                                    }
                                  >
                                    {t('agent.methodologyPickerStart')}
                                  </Button>
                                </AccordionPanel>
                              </AccordionItem>
                            );
                          })}
                        </Accordion>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="agent-methodology-browser">
                    <div
                      className="agent-methodology-list"
                      aria-label={t('agent.methodologyPickerTitle')}
                    >
                      {visibleMethods.length > 0 && (
                        <div className="agent-methodology-group" data-skill-group="methodologies">
                          <div className="agent-methodology-group-head">
                            <AgentFluentIcon name="lightbulb" />
                            <span className="agent-methodology-group-title">
                              {t('agent.skillGroupMethodology')}
                            </span>
                            <span className="agent-methodology-group-count">
                              {visibleMethods.length}
                            </span>
                          </div>
                          {visibleMethods.map((skill) => {
                            const badgeKey = agentSkillSourceBadgeKey(skill.source);
                            // CR-4 空白名守卫：parseSkillInvocation 捕获 `[^\s]+` 会把含空白名截断成
                            // 首个 token → 误调他条。此类条目 start 禁用 + title 说明（名称展示不受影响）。
                            const nameBlocked = /\s/.test(skill.name);
                            return (
                              <div
                                key={skill.name}
                                className={`agent-methodology-item${selected?.name === skill.name ? ' is-selected' : ''}`}
                              >
                                <div className="agent-methodology-item-head">
                                  <Button
                                    appearance="subtle"
                                    className="agent-methodology-select"
                                    aria-pressed={selected?.name === skill.name}
                                    onClick={() => setSelectedName(skill.name)}
                                  >
                                    <span className="agent-methodology-name">
                                      {methodologyDisplayName(skill.name, t)}
                                    </span>
                                  </Button>
                                  {badgeKey && (
                                    <span className="agent-methodology-badge">{t(badgeKey)}</span>
                                  )}
                                  {isLearnedCrystallizedSkill(skill) && (
                                    <Badge
                                      appearance="tint"
                                      color="informative"
                                      size="small"
                                      shape="rounded"
                                      className="agent-learned-skill-badge"
                                    >
                                      {t('agentPanorama.expertProfiles.learnedBadge')}
                                    </Badge>
                                  )}
                                  <Button
                                    type="button"
                                    size="small"
                                    className="agent-methodology-start"
                                    onClick={() => handleStart(skill)}
                                    disabled={startDisabled || nameBlocked}
                                    title={
                                      nameBlocked
                                        ? t('agent.methodologyPickerNameWhitespace')
                                        : t('agent.methodologyPickerStart')
                                    }
                                  >
                                    {t('agent.methodologyPickerStart')}
                                  </Button>
                                </div>
                                {skill.description && (
                                  <p className="agent-methodology-desc">{skill.description}</p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {visibleOthers.length > 0 && (
                        <div className="agent-methodology-group" data-skill-group="others">
                          <div className="agent-methodology-group-head">
                            <AgentFluentIcon name="extension" />
                            <span className="agent-methodology-group-title">
                              {t('agent.skillGroupOther')}
                            </span>
                            <span className="agent-methodology-group-count">
                              {visibleOthers.length}
                            </span>
                          </div>
                          {visibleOthers.map((skill) => {
                            const badgeKey = agentSkillSourceBadgeKey(skill.source);
                            const nameBlocked = /\s/.test(skill.name);
                            return (
                              <div
                                key={skill.name}
                                className={`agent-methodology-item${selected?.name === skill.name ? ' is-selected' : ''}`}
                              >
                                <div className="agent-methodology-item-head">
                                  <Button
                                    appearance="subtle"
                                    className="agent-methodology-select"
                                    aria-pressed={selected?.name === skill.name}
                                    onClick={() => setSelectedName(skill.name)}
                                  >
                                    <span className="agent-methodology-name">
                                      {methodologyDisplayName(skill.name, t)}
                                    </span>
                                  </Button>
                                  {badgeKey && (
                                    <span className="agent-methodology-badge">{t(badgeKey)}</span>
                                  )}
                                  {isLearnedCrystallizedSkill(skill) && (
                                    <Badge
                                      appearance="tint"
                                      color="informative"
                                      size="small"
                                      shape="rounded"
                                      className="agent-learned-skill-badge"
                                    >
                                      {t('agentPanorama.expertProfiles.learnedBadge')}
                                    </Badge>
                                  )}
                                  <Button
                                    type="button"
                                    size="small"
                                    className="agent-methodology-start"
                                    onClick={() => handleStart(skill)}
                                    disabled={startDisabled || nameBlocked}
                                    title={
                                      nameBlocked
                                        ? t('agent.methodologyPickerNameWhitespace')
                                        : t('agent.methodologyPickerStart')
                                    }
                                  >
                                    {t('agent.methodologyPickerStart')}
                                  </Button>
                                </div>
                                {skill.description && (
                                  <p className="agent-methodology-desc">{skill.description}</p>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {selected && (
                      <section
                        className="agent-methodology-detail"
                        aria-label={t(
                          selected.kind === 'methodology'
                            ? 'agent.methodDetails'
                            : 'agent.skillDetails',
                        )}
                      >
                        <span className="agent-methodology-detail-eyebrow">
                          {t(
                            selected.kind === 'methodology'
                              ? 'agent.methodDetails'
                              : 'agent.skillDetails',
                          )}
                        </span>
                        <h3>{methodologyDisplayName(selected.name, t)}</h3>
                        {selected.description && <p>{selected.description}</p>}
                        {(selected.appliesTo || selected.produces) && (
                          <dl className="agent-methodology-meta">
                            {selected.appliesTo && (
                              <div>
                                <dt>{t('agent.methodologySkillAppliesTo')}</dt>
                                <dd>{selected.appliesTo}</dd>
                              </div>
                            )}
                            {selected.produces && (
                              <div>
                                <dt>{t('agent.methodologySkillProduces')}</dt>
                                <dd>{selected.produces}</dd>
                              </div>
                            )}
                          </dl>
                        )}
                        <Collapsible
                          className="wb-collapsible agent-methodology-identifier"
                          headerClassName="wb-collapsible-trigger"
                          bodyClassName="wb-collapsible-body"
                          header={t('agent.methodIdentifier')}
                        >
                          <code>{selected.name}</code>
                        </Collapsible>
                        <p className="agent-methodology-detail-hint">
                          {t('agent.methodStartHint')}
                        </p>
                        <Button
                          appearance="primary"
                          disabled={startDisabled || /\s/.test(selected.name)}
                          onClick={() => handleStart(selected)}
                        >
                          {t(
                            selected.kind === 'methodology'
                              ? 'agent.methodStartSelected'
                              : 'agent.skillStartSelected',
                          )}
                        </Button>
                      </section>
                    )}
                  </div>
                )}
                {allVisibleSkills.length > 0 && renderExpertProfilesSection()}
              </>
            )}
          </div>
        </FadeRise>
      </PanelBody>
    </PanelShell>
  );
}
